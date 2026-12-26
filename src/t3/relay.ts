import type { BoardHub } from "../server/hub";
import type { T3ActionRequest } from "../shared/types";
import { executeLocalT3Action } from "./actions";
import { hasLocalT3, T3LocalReader } from "./reader";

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

  let lastHash = "";
  let lastPushAt = 0;
  let running = false;

  const refreshNow = async () => {
    if (running) return;
    running = true;
    try {
      const snap = await reader.readSnapshot();
      if (!snap) return;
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
          const body = (await req.json()) as T3ActionRequest;
          const res = await executeLocalT3Action(body, opts.t3Home);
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
      const snap = await reader.readSnapshot();
      if (!snap) return;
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
