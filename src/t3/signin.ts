import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { boardHomeDir } from "../cli/config";
import type { T3SignInStatus } from "../shared/types";
import { defaultT3Home } from "./reader";

const WAIT_MS = 10_000;
/** How long the human has on T3's page. */
const PENDING_MS = 10 * 60_000;
const SCOPES = ["orchestration:read", "orchestration:operate"];
const FULL = "full-access";
/** T3 says one of these when it was approved for less than the thread takes. */
const TOO_LITTLE = ["capability_denied", "runtime_mode_escalation_denied"];

export type SignInStep = { step: "start"; back: string } | { step: "finish"; state: string; code: string } | { step: "remove" };
/** What came of a step. Never holds the sign-in itself, and `error` is for the human to read. */
export interface StepResult {
  ok: boolean;
  error?: string;
  /** T3's page, and what it sends back with the human's answer. */
  url?: string;
  state?: string;
  /** Approved for less than everything, so some threads stay out of reach. */
  partly?: boolean;
}

interface Saved {
  token: string;
  until: string;
  partly: boolean;
  /** T3 no longer takes it, though its time isn't up. */
  ended: boolean;
}

interface Pending {
  issuer: string;
  clientId: string;
  verifier: string;
  back: string;
  until: number;
}

/** What T3 made of a call. `code` is null when there is no telling whether it did it. */
export type Called = { ok: true; value: unknown } | { ok: false; code: string | null };

const fail = (error: string): StepResult => ({ ok: false, error });
const secret = () => randomBytes(32).toString("base64url");

/**
 * Bodo's sign-in to the T3 on this machine, which only the human can give, on T3's own page. It is
 * what putting a message into a running turn takes. It stays in a file only its owner can read, and
 * goes nowhere but to this T3: not to the hub, not into the database and not into anything said here.
 */
export class T3SignIn {
  private pending = new Map<string, Pending>();
  private readonly file: string;
  private readonly t3Home: string;
  private readonly t3Url: string | null;

  constructor(opts: { t3Url: string | null; t3Home?: string; home?: string }) {
    this.t3Url = opts.t3Url?.replace(/\/$/, "") ?? null;
    this.t3Home = opts.t3Home ?? defaultT3Home();
    this.file = path.join(opts.home ?? boardHomeDir(), "t3-signin.json");
  }

  status(): T3SignInStatus {
    const saved = this.saved();
    if (!saved) return { state: "off" };
    const { until } = saved;
    if (saved.ended || !(Date.parse(until) > Date.now())) return { state: "ended", until };
    return { state: saved.partly ? "partly" : "on", until };
  }

  run(step: SignInStep): Promise<StepResult> {
    switch (step.step) {
      case "start":
        return this.start(step.back);
      case "finish":
        return this.finish(step.state, step.code);
      case "remove":
        return this.remove();
      default:
        return Promise.resolve(fail("Bodo doesn't know that step."));
    }
  }

  private async start(back: string): Promise<StepResult> {
    const issuer = this.t3Url;
    if (!issuer) return fail("T3 there has no address your phone can open. It needs Tailscale.");
    // Asked for the way a phone would, since that is where it has to open
    const about = await fetch(`${issuer}/.well-known/oauth-authorization-server`, { signal: AbortSignal.timeout(WAIT_MS) })
      .then((res) => res.json() as Promise<{ issuer?: unknown }>)
      .catch(() => null);
    if (about?.issuer !== issuer) return fail(`T3 has no approval page at ${issuer}. Check that it is running and up to date.`);
    const client = await this.post(issuer, "register", { client_name: "Bodo", redirect_uris: [back] });
    if (typeof client?.client_id !== "string") return fail("T3 didn't take the request. Try again.");

    const now = Date.now();
    for (const [state, p] of this.pending) if (p.until < now) this.pending.delete(state);
    if (this.pending.size >= 10) this.pending.delete(this.pending.keys().next().value!);
    const state = secret();
    const verifier = secret();
    this.pending.set(state, { issuer, clientId: client.client_id, verifier, back, until: now + PENDING_MS });
    const query = new URLSearchParams({
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: back,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      state,
      resource: `${issuer}/mcp`,
      scope: SCOPES.join(" "),
    });
    return { ok: true, url: `${issuer}/oauth/mcp/authorize?${query}`, state };
  }

  private async finish(state: string, code: string): Promise<StepResult> {
    const pending = this.pending.get(state);
    this.pending.delete(state);
    if (!pending || pending.until < Date.now()) return fail("That took too long. Start again from Settings.");
    const got = await this.post(pending.issuer, "token", new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: pending.back,
      client_id: pending.clientId,
      code_verifier: pending.verifier,
      resource: `${pending.issuer}/mcp`,
    }));
    const { access_token: token, expires_in: lasts, scope } = got ?? {};
    if (typeof token !== "string" || typeof lasts !== "number") return fail("T3 didn't finish it. Start again from Settings.");
    if (!String(scope).split(" ").includes("orchestration:operate")) {
      await this.revoke(token);
      return fail("Read only isn't enough to pass on an answer. Start again, and pick Full access.");
    }
    const about = await this.call("orchestrator_capabilities", {}, token);
    const level = about.ok ? (about.value as { runtimeMode?: unknown } | null)?.runtimeMode : FULL;
    const before = this.saved();
    const partly = level !== FULL;
    this.save({ token, until: new Date(Date.now() + lasts * 1000).toISOString(), partly, ended: false });
    if (before?.token) await this.revoke(before.token);
    return { ok: true, partly };
  }

  /** Takes it back in T3 first, so it is never forgotten here while it still works there. */
  private async remove(): Promise<StepResult> {
    const saved = this.saved();
    if (saved?.token && this.status().state !== "ended") {
      await this.revoke(saved.token);
      const after = await this.call("orchestrator_capabilities", {});
      if (after.ok || after.code !== "signed-out") return fail("T3 isn't answering there, so Bodo is still allowed. Try again when it runs.");
    }
    rmSync(this.file, { force: true });
    return { ok: true };
  }

  /** Has T3 do one thing. */
  async call(tool: string, args: Record<string, unknown>, token = this.current()): Promise<Called> {
    const base = this.server();
    if (!base || !token) return { ok: false, code: "unavailable" };
    const headers: Record<string, string> = {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    // One limit for all of it, since a hub that sent something waits for the answer
    const signal = AbortSignal.timeout(WAIT_MS);
    const say = (message: object) =>
      fetch(`${base}/mcp`, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", ...message }),
        signal,
      });
    let asked = false;
    try {
      const hello = await say({
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "Bodo", version: "1" } },
      });
      if (hello.status === 401) {
        this.mark(token, { token: "", ended: true });
        return { ok: false, code: "signed-out" };
      }
      const session = hello.headers.get("mcp-session-id");
      if (!hello.ok || !session) return { ok: false, code: "unavailable" };
      headers["mcp-session-id"] = session;
      await say({ method: "notifications/initialized" });
      asked = true;
      const res = await say({ id: 2, method: "tools/call", params: { name: tool, arguments: args } });
      const { result } = (await res.json()) as { result?: { isError?: boolean; content?: { text?: string }[] } };
      void fetch(`${base}/mcp`, { method: "DELETE", headers, signal: AbortSignal.timeout(WAIT_MS) }).catch(() => {});
      if (!result) return { ok: false, code: null };
      const value: unknown = JSON.parse(result.content?.[0]?.text ?? "null");
      if (!result.isError) return { ok: true, value };
      const code = String((value as { code?: unknown } | null)?.code ?? "refused");
      if (TOO_LITTLE.includes(code)) this.mark(token, { partly: true });
      return { ok: false, code };
    } catch {
      return { ok: false, code: asked ? null : "unavailable" };
    }
  }

  private async revoke(token: string): Promise<void> {
    if (this.t3Url) await this.post(this.t3Url, "revoke", new URLSearchParams({ token }));
  }

  /** T3's own sign-in, asked on this machine. It goes by the address the human approved it at. */
  private async post(issuer: string, what: string, body: object | URLSearchParams): Promise<Record<string, unknown> | null> {
    const base = this.server();
    if (!base) return null;
    const { host, protocol } = new URL(issuer);
    const form = body instanceof URLSearchParams;
    try {
      const res = await fetch(`${base}/oauth/mcp/${what}`, {
        method: "POST",
        headers: {
          host,
          "x-forwarded-proto": protocol.slice(0, -1),
          "content-type": form ? "application/x-www-form-urlencoded" : "application/json",
        },
        body: form ? body.toString() : JSON.stringify(body),
        signal: AbortSignal.timeout(WAIT_MS),
      });
      return res.ok ? ((await res.json()) as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }

  /** Where T3 listens, as it wrote down when it started. Always on this machine. */
  private server(): string | null {
    try {
      const { port } = JSON.parse(readFileSync(path.join(this.t3Home, "userdata", "server-runtime.json"), "utf8")) as { port?: unknown };
      return Number.isInteger(port) ? `http://127.0.0.1:${port}` : null;
    } catch {
      return null;
    }
  }

  /** What T3 should still take. */
  private current(): string | undefined {
    const { state } = this.status();
    return state === "on" || state === "partly" ? this.saved()?.token : undefined;
  }

  private saved(): Saved | null {
    try {
      const saved = JSON.parse(readFileSync(this.file, "utf8")) as Saved;
      return typeof saved.token === "string" && typeof saved.until === "string" ? saved : null;
    } catch {
      return null;
    }
  }

  /** Notes something about the sign-in that was used, unless another has taken its place. */
  private mark(token: string, change: Partial<Saved>): void {
    const saved = this.saved();
    if (saved && saved.token === token) this.save({ ...saved, ...change });
  }

  private save(saved: Saved): void {
    mkdirSync(path.dirname(this.file), { recursive: true });
    const next = `${this.file}.${process.pid}.new`;
    rmSync(next, { force: true });
    writeFileSync(next, `${JSON.stringify(saved)}\n`, { mode: 0o600, flag: "wx" });
    renameSync(next, this.file);
  }
}
