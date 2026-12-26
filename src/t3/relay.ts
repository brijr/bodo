import type { BoardHub } from "../server/hub";
import { ticketFor } from "../shared/ticket";
import type { T3ActionRequest } from "../shared/types";
import { executeLocalT3Action } from "./actions";
import { hasLocalT3, T3LocalReader } from "./reader";
import { T3SignIn, type SignInStep } from "./signin";

export interface LocalT3Watcher {
  stop: () => void;
  refreshNow: () => Promise<void>;
}

export function startLocalT3Watcher(
  hub: BoardHub,
  opts: { host: string; t3Url: string | null; intervalMs?: number; t3Home?: string }
): LocalT3Watcher | null {
  if (!hasLocalT3(opts.t3Home)) return null;

  const reader = new T3LocalReader({
    host: opts.host,
    t3Url: opts.t3Url,
    relayUrl: null,
    t3Home: opts.t3Home,
  });

  const signIn = new T3SignIn({ t3Url: opts.t3Url, t3Home: opts.t3Home });
  hub.localSignIn = signIn;

  let lastHash = "";
  let lastPushAt = 0;
  let running = false;

  const refreshNow = async () => {
    if (running) return;
    running = true;
    try {
      const read = await reader.readSnapshot();
      if (!read) return;
      const snap = { ...read, signIn: signIn.status() };
      const serialized = JSON.stringify(snap);
      const now = Date.now();
      if (serialized !== lastHash || now - lastPushAt >= 20_000) {
        lastHash = serialized;
        lastPushAt = now;
        hub.syncT3Node(snap);
      }
    } finally {
      running = false;
    }
  };

  hub.setLocalT3Refresh(async () => {
    lastHash = "";
    await refreshNow();
  });

  void refreshNow();
  const timer = setInterval(() => {
    void refreshNow();
  }, opts.intervalMs ?? 4_000);

  return {
    refreshNow,
    stop: () => {
      hub.setLocalT3Refresh(null);
      hub.localSignIn = null;
      clearInterval(timer);
      reader.close();
    },
  };
}

export interface RemoteT3RelayOptions {
  hubUrl: string;
  host: string;
  t3Url: string | null;
  relayPort?: number;
  relayPublicUrl?: string | null;
  /** Address to listen on. Anyone who can reach it can start agents on this machine. */
  bind?: string;
  intervalMs?: number;
  t3Home?: string;
  t3Bin?: string;
}

export function startRemoteT3Relay(opts: RemoteT3RelayOptions): { stop: () => void; relayUrl: string } {
  const port = opts.relayPort ?? 3334;
  const hubBase = opts.hubUrl.replace(/\/$/, "");
  const relayUrl = opts.relayPublicUrl || `http://${opts.host}:${port}`;

  const reader = new T3LocalReader({
    host: opts.host,
    t3Url: opts.t3Url,
    relayUrl,
    t3Home: opts.t3Home,
  });

  const signIn = new T3SignIn({ t3Url: opts.t3Url, t3Home: opts.t3Home });

  /** Whether the hub really asked for this just now. Any agent on the tailnet can call here too. */
  const fromHub = async (request: object, ticket: unknown): Promise<boolean> => {
    if (typeof ticket !== "string") return false;
    try {
      const res = await fetch(`${hubBase}/api/t3/confirm`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ticket, is: ticketFor(opts.host, request) }),
        signal: AbortSignal.timeout(8_000),
      });
      return res.ok && ((await res.json()) as { ok?: unknown }).ok === true;
    } catch {
      return false;
    }
  };

  const actionServer = Bun.serve({
    port,
    hostname: opts.bind ?? "127.0.0.1",
    async fetch(req) {
      // Only the hub calls this relay. A browser always sends Origin on a POST.
      if (req.headers.has("origin")) {
        return Response.json({ ok: false, error: "Browser requests are not allowed." }, { status: 403 });
      }
      const url = new URL(req.url);
      if (url.pathname === "/health" && req.method === "GET") {
        return Response.json({ ok: true, host: opts.host });
      }
      if (url.pathname === "/action" && req.method === "POST") {
        try {
          const { ticket, ...body } = (await req.json()) as T3ActionRequest & { ticket?: unknown };
          if (body.mode !== undefined && !(await fromHub(body, ticket))) {
            // Without a ticket it isn't from a hub at all. With one, the message still counts, and waits its turn
            if (ticket === undefined) return Response.json({ ok: false, error: "`mode` is not something you can ask for." }, { status: 403 });
            delete body.mode;
          }
          const res = await executeLocalT3Action(body, opts.t3Home, opts.t3Bin, signIn);
          // Immediately sync updated state back to hub. Asking about a run changes nothing
          if (body.action !== "run") void pushSnapshot(true);
          return Response.json(res, { status: res.ok ? 200 : 502 });
        } catch (err) {
          return Response.json(
            { ok: false, error: err instanceof Error ? err.message : String(err) },
            { status: 400 }
          );
        }
      }
      if (url.pathname === "/signin" && req.method === "POST") {
        const { ticket, ...step } = ((await req.json().catch(() => null)) ?? {}) as SignInStep & { ticket?: unknown };
        if (!(await fromHub(step, ticket))) {
          return Response.json({ ok: false, error: "Only its own Bodo can ask for this." }, { status: 403 });
        }
        const res = await signIn.run(step);
        await pushSnapshot(true);
        return Response.json(res);
      }
      return new Response("Not found", { status: 404 });
    },
  });

  let lastHash = "";
  let lastPushAt = 0;
  let busy = false;

  const pushSnapshot = async (force = false) => {
    if (busy) return;
    busy = true;
    try {
      const read = await reader.readSnapshot();
      if (!read) return;
      const snap = { ...read, signIn: signIn.status() };
      const serialized = JSON.stringify(snap);
      const now = Date.now();
      if (!force && serialized === lastHash && now - lastPushAt < 20_000) {
        return;
      }
      const res = await fetch(`${hubBase}/api/nodes/sync`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: serialized,
        signal: AbortSignal.timeout(8_000),
      });
      if (res.ok) {
        lastHash = serialized;
        lastPushAt = now;
      }
    } catch {
      // Transient tailnet disconnect; will retry on next tick
    } finally {
      busy = false;
    }
  };

  void pushSnapshot(true);
  const timer = setInterval(() => {
    void pushSnapshot(false);
  }, opts.intervalMs ?? 4_000);

  return {
    relayUrl,
    stop: () => {
      clearInterval(timer);
      actionServer.stop(true);
      reader.close();
    },
  };
}
