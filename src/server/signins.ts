import { randomBytes } from "node:crypto";
import { ticketFor } from "../shared/ticket";
import type { SignInStep, StepResult } from "../t3/signin";
import type { BoardHub } from "./hub";

const MINUTE = 60_000;
/** Where T3 sends the human back to. */
export const BACK_PATH = "/api/t3/signin/back";

/**
 * Letting Bodo into the T3 on a machine. The machine itself makes the request and keeps what T3
 * gives it, so the board only sends the human to T3's page and hands on what comes back.
 */
export class SignIns {
  /** Requests the human has open in T3, by the word T3 sends back with the answer. */
  private open = new Map<string, { host: string; until: number }>();
  /** What was just sent to another machine, for it to check that it came from here. */
  private tickets = new Map<string, { is: string; until: number }>();

  constructor(private hub: BoardHub) {}

  /** A word that lets `host` make sure that this request came from its hub. Good once, for this request only. */
  ticket(host: string, request: object): string {
    const now = Date.now();
    for (const [old, { until }] of this.tickets) if (until < now) this.tickets.delete(old);
    const ticket = randomBytes(32).toString("base64url");
    this.tickets.set(ticket, { is: ticketFor(host, request), until: now + 2 * MINUTE });
    return ticket;
  }

  confirm(ticket: unknown, is: unknown): boolean {
    const known = typeof ticket === "string" ? this.tickets.get(ticket) : undefined;
    if (!known) return false;
    this.tickets.delete(ticket as string);
    return known.is === is && known.until >= Date.now();
  }

  /** Returns T3's page, where the human says what Bodo may do. */
  async start(host: string): Promise<StepResult> {
    const back = `${this.hub.boardUrl}${BACK_PATH}`;
    const { protocol, hostname } = new URL(back);
    if (protocol !== "https:" && hostname !== "127.0.0.1" && hostname !== "localhost") {
      return { ok: false, error: "T3 only answers a Bodo that has an https address." };
    }
    const res = await this.step(host, { step: "start", back });
    if (!res.ok || !res.url || !res.state) return { ok: false, error: res.error ?? "T3 didn't answer. Try again." };
    // Any agent can say it is a machine. So one may only ask for a sign-in to the T3 at its own address
    const relay = host === this.hub.hubHost ? null : this.hub.db.getT3Node(host)?.relayUrl;
    const url = URL.canParse(res.url) ? new URL(res.url) : null;
    const same = !relay || new URL(relay).hostname === url?.hostname;
    if (!url || !same || !/^https?:$/.test(url.protocol) || url.pathname !== "/oauth/mcp/authorize" || url.searchParams.get("redirect_uri") !== back) {
      return { ok: false, error: `The answer from ${host} doesn't look right, so Bodo stopped there.` };
    }
    const now = Date.now();
    for (const [state, { until }] of this.open) if (until < now) this.open.delete(state);
    if (this.open.size >= 50) this.open.delete(this.open.keys().next().value!);
    this.open.set(res.state, { host, until: now + 10 * MINUTE });
    return { ok: true, url: res.url };
  }

  /** Takes what T3 sent the human back with. */
  async finish(answer: URLSearchParams): Promise<StepResult & { host?: string }> {
    const state = answer.get("state") ?? "";
    const known = this.open.get(state);
    this.open.delete(state);
    if (!known || known.until < Date.now()) return { ok: false, error: "This was already used, or took too long. Start again from Settings." };
    const { host } = known;
    const code = answer.get("code");
    if (!code) return { ok: false, host, error: "You didn't allow it, so nothing has changed." };
    return { ...(await this.step(host, { step: "finish", state, code })), host };
  }

  remove(host: string): Promise<StepResult> {
    return this.step(host, { step: "remove" });
  }

  private async step(host: string, step: SignInStep): Promise<StepResult> {
    const { hub } = this;
    if (host === hub.hubHost) {
      if (!hub.localSignIn) return { ok: false, error: `There is no T3 on ${host}.` };
      const res = await hub.localSignIn.run(step);
      await hub.refreshLocalT3();
      return res;
    }
    const node = hub.db.getT3Node(host);
    if (!node?.relayUrl || !node.payload.signIn) return { ok: false, error: `Bodo can't do this on ${host}. It may need a newer Bodo.` };
    try {
      const res = await fetch(`${node.relayUrl.replace(/\/$/, "")}/signin`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...step, ticket: this.ticket(host, step) }),
        signal: AbortSignal.timeout(45_000),
      });
      const { ok, error, url, state, partly } = (await res.json()) as StepResult;
      return { ok: ok === true, error, url, state, partly };
    } catch {
      return { ok: false, error: `${host} can't be reached. Check that it is awake, and try again.` };
    }
  }
}

const escape = (text: string) => text.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

/** What the human sees between T3 and the board. It opens on its own, outside the board. */
export function signInPage(title: string, text: string, boardUrl: string, status = 200): Response {
  const html = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="light dark">
<title>${escape(title)}</title>
<style>
  :root { --back: #fff; --text: #171717; --quiet: #666; --button: #171717; --on: #fff }
  @media (prefers-color-scheme: dark) { :root { --back: #0a0a0a; --text: #ededed; --quiet: #a1a1a1; --button: #ededed; --on: #0a0a0a } }
  body { margin: 0; padding: max(64px, env(safe-area-inset-top)) 20px 40px; background: var(--back); color: var(--text); font: 15px/1.5 -apple-system, system-ui, sans-serif }
  main { max-width: 26rem; margin: 0 auto }
  h1 { margin: 0; font-size: 22px; line-height: 1.25; font-weight: 600; letter-spacing: -0.01em; text-wrap: balance }
  p { margin: 8px 0 0; color: var(--quiet); text-wrap: pretty; overflow-wrap: anywhere }
  a { display: inline-flex; align-items: center; min-height: 44px; margin-top: 24px; padding: 0 16px; border-radius: 10px; background: var(--button); color: var(--on); font-weight: 500; text-decoration: none }
</style>
<main>
  <h1>${escape(title)}</h1>
  <p>${escape(text)}</p>
  <a href="${escape(boardUrl)}/">Back to Bodo</a>
</main>
</html>`;
  return new Response(html, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
    },
  });
}
