import { existsSync } from "node:fs";
import path from "node:path";
import { handleApiRequest } from "./api";
import { BoardDb, defaultDbPath } from "./db";
import { BoardHub } from "./hub";
import { startMaintenanceScheduler } from "./maintenance";
import { handleMcpRequest, renderLlmsTxt } from "./mcp";
import { rejectCrossSite } from "./origin";
import { callerIp, PeerLookup } from "./peers";
import { PushSender, type PushOptions } from "./push";
import {
  createScopeContext,
  type ScopeContext,
  type ScopedListenerConfig,
} from "./scope";

export interface StartServerOptions {
  port?: number;
  hostname?: string;
  dbPath?: string;
  hubHost: string;
  boardUrl?: string;
  notifyMacos?: boolean;
  /** Where the built web UI is served from (default dist/web). */
  webDir?: string;
  push?: PushOptions;
  peers?: PeerLookup;
  /** How long a waiting agent has to take an answer before it goes to its T3 thread. */
  deliveryGraceMs?: number;
  deliveryGaps?: number[];
  canSteer?: boolean;
  /** Per-thread cooldown between tool-approval alerts (default 10 minutes). */
  approvalCooldownMs?: number;
  /** Minutes after a direct human T3 message during which stop alerts are suppressed (default 15). */
  humanActiveWindowMinutes?: number;
  /** Run automatic daily SQLite backups and retention pruning (default true for file DBs). */
  maintenance?: boolean;
  /** Optional isolated secondary listeners sharing this DB/hub (e.g. bodo-cag). */
  scopedListeners?: ScopedListenerConfig[];
}

export interface RunningScopedListener {
  name: string;
  config: ScopedListenerConfig;
  scope: ScopeContext;
  server: ReturnType<typeof Bun.serve>;
  stop: () => void;
}

export interface RunningBoardServer {
  server: ReturnType<typeof Bun.serve>;
  hub: BoardHub;
  db: BoardDb;
  scoped: RunningScopedListener[];
  stop: () => void;
}

const DEFAULT_WEB_DIR = path.resolve(import.meta.dir, "..", "..", "dist", "web");
const INSTALL_SCRIPT_PATH = path.resolve(import.meta.dir, "..", "..", "install.sh");

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

/** Every name an agent is likely to try when looking for instructions. */
const LLMS_PATHS = new Set([
  "/llms.txt",
  "/llm.txt",
  "/llms-full.txt",
  "/.well-known/llms.txt",
  "/agents.md",
  "/claude.md",
  "/instructions",
]);

function createFetchHandler(
  hub: BoardHub,
  peers: PeerLookup,
  webDir: string,
  scope?: ScopeContext
) {
  return async (req: Request, server: ReturnType<typeof Bun.serve>): Promise<Response> => {
    const effectiveBoardUrl = scope ? scope.boardUrl : hub.boardUrl;
    const refused = rejectCrossSite(req, effectiveBoardUrl);
    if (refused) return Response.json({ error: refused }, { status: 403 });

    if (req.method === "OPTIONS") return new Response(null, { status: 204 });

    const url = new URL(req.url);
    const peer = () => peers.find(callerIp(req, server.requestIP(req)?.address));

    if (url.pathname === "/mcp") {
      return handleMcpRequest(req, hub, peer, scope);
    }

    if (LLMS_PATHS.has(url.pathname.toLowerCase())) {
      return new Response(renderLlmsTxt(hub, scope), {
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }

    if (
      (url.pathname === "/install.sh" || url.pathname === "/install") &&
      req.method === "GET" &&
      existsSync(INSTALL_SCRIPT_PATH)
    ) {
      return new Response(Bun.file(INSTALL_SCRIPT_PATH), {
        headers: {
          "content-type": "text/plain; charset=utf-8",
          "cache-control": "no-cache",
        },
      });
    }

    if (url.pathname.startsWith("/api/")) {
      const apiRes = await handleApiRequest(req, url, hub, peer, scope);
      if (apiRes) return apiRes;
      return Response.json(
        { error: `No ${req.method} endpoint at ${url.pathname}.`, help: `${effectiveBoardUrl}/llms.txt` },
        { status: 404 }
      );
    }

    // Serve bundled web UI
    const reqPath = url.pathname === "/" ? "/index.html" : url.pathname;
    const safePath = path.normalize(reqPath).replace(/^(\.\.[/\\])+/, "");
    const filePath = path.join(webDir, safePath);

    if (!existsSync(path.join(webDir, "index.html"))) {
      return new Response(
        "Web UI not built yet. Run `bun run build:web`.\n",
        { status: 503, headers: { "content-type": "text/plain" } }
      );
    }
    // The UI has no client-side routes, so anything else is a wrong path.
    if (!MIME[path.extname(filePath)] || !existsSync(filePath)) {
      return new Response(
        `Not found: ${url.pathname}\nAgents: instructions are at ${effectiveBoardUrl}/llms.txt\n`,
        { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } }
      );
    }

    const ext = path.extname(filePath);
    return new Response(Bun.file(filePath), {
      headers: {
        "content-type": MIME[ext] || "application/octet-stream",
        // Names aren't hashed, so always revalidate or a rebuild looks stale for minutes
        "cache-control": "no-cache",
        ...(ext === ".html" ? { link: '</llms.txt>; rel="alternate"; type="text/plain"' } : {}),
      },
    });
  };
}

export function startBoardServer(opts: StartServerOptions): RunningBoardServer {
  const port = opts.port ?? 3333;
  const hostname = opts.hostname ?? "127.0.0.1";
  const webDir = opts.webDir ?? DEFAULT_WEB_DIR;
  const dbPath = opts.dbPath ?? defaultDbPath();
  const db = new BoardDb(dbPath);
  const { moved, stayed } = db.moveImagesToFiles();
  if (moved > 0) console.log(`Moved ${moved} pictures out of the database into files.`);
  if (stayed.length > 0) console.error(`Left ${stayed.length} pictures in the database: ${stayed.join(", ")}`);
  const boardUrl = opts.boardUrl || `http://127.0.0.1:${port}`;
  const maintenance =
    dbPath !== ":memory:" && opts.maintenance !== false
      ? startMaintenanceScheduler(db, { dbPath })
      : null;

  const hub = new BoardHub(db, {
    hubHost: opts.hubHost,
    boardUrl,
    notifyMacos: opts.notifyMacos,
    push: new PushSender(db, opts.push),
    deliveryGraceMs: opts.deliveryGraceMs,
    deliveryGaps: opts.deliveryGaps,
    canSteer: opts.canSteer,
    approvalCooldownMs: opts.approvalCooldownMs,
    humanActiveWindowMinutes: opts.humanActiveWindowMinutes,
  });
  const peers = opts.peers ?? new PeerLookup();

  const server = Bun.serve({
    port,
    hostname,
    idleTimeout: 120,
    fetch: createFetchHandler(hub, peers, webDir),
  });

  const scoped: RunningScopedListener[] = [];
  for (const cfg of opts.scopedListeners ?? []) {
    const scopeHost = cfg.hostname ?? "127.0.0.1";
    const initialUrl = (cfg.url || "").trim().replace(/\/$/, "") || `http://127.0.0.1:${cfg.port}`;
    const scope = createScopeContext(cfg, initialUrl);
    hub.addScope(scope);
    const scopedServer = Bun.serve({
      port: cfg.port,
      hostname: scopeHost,
      idleTimeout: 120,
      fetch: createFetchHandler(hub, peers, webDir, scope),
    });
    if (!cfg.url && cfg.port === 0) {
      scope.boardUrl = `http://127.0.0.1:${scopedServer.port}`;
    }
    scoped.push({
      name: scope.policy.name,
      config: cfg,
      scope,
      server: scopedServer,
      stop: () => scopedServer.stop(true),
    });
  }

  return {
    server,
    hub,
    db,
    scoped,
    stop: () => {
      maintenance?.stop();
      hub.stop();
      for (const s of scoped) s.stop();
      server.stop(true);
      db.close();
    },
  };
}
