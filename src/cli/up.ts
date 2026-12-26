import { existsSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { startBoardServer } from "../server";
import { setupPrompt } from "../shared/prompt";
import type { NeedsYouItem, Post, Reply } from "../shared/types";
import {
  configureTailscaleServe,
  detectLocalT3Url,
  getLocalHostname,
  getTailscaleInfo,
} from "../shared/tailscale";
import {
  isValidTsnetHostname,
  startTsnetProxy,
  tsnetStateDir,
  type TsnetProxyHandle,
} from "../shared/tsnet";
import { hasLocalT3 } from "../t3/reader";
import { startLocalT3Watcher } from "../t3/relay";
import { loadAppleKey, loadConfig, saveConfig } from "./config";
import {
  installLaunchdService,
  isMacOS,
  isServiceInstalled,
  isServiceRunning,
  promptYesNo,
} from "./service";
import {
  ansi,
  clockNow,
  copyToClipboard,
  formatNeedsYouAlert,
  formatPostEvent,
  formatReplyEvent,
  formatT3Log,
  kvLine,
  link,
  openUrlInBrowser,
  renderActiveSnapshot,
} from "./ui";

export interface UpFlags {
  port: number;
  httpsPort: number;
  tailscale: boolean;
  t3: boolean;
  notify: boolean;
  service: boolean;
  noPrompt: boolean;
  dbPath?: string;
  name?: string;
  url?: string;
  bind?: string;
}

async function ensureWebBuilt(): Promise<void> {
  const root = path.resolve(import.meta.dir, "..", "..");
  const indexHtml = path.join(root, "dist", "web", "index.html");
  if (existsSync(indexHtml)) return;
  const proc = Bun.spawn(["bun", "run", path.join(root, "scripts", "build-web.ts")], {
    cwd: root,
    stdout: "ignore",
    stderr: "pipe",
  });
  await proc.exited;
}

export async function runUp(flags: UpFlags): Promise<void> {
  await ensureWebBuilt();

  const tsnetName = flags.name?.trim().toLowerCase() || undefined;
  const publicUrl =
    (flags.url || process.env.BODO_PUBLIC_URL || "").trim().replace(/\/$/, "") || undefined;

  if (tsnetName && !isValidTsnetHostname(tsnetName)) {
    console.error(
      `Invalid --name "${flags.name}". Use lowercase letters, numbers, and hyphens (e.g. "bodo").`
    );
    process.exit(1);
  }

  const ts = await getTailscaleInfo();
  const hubHost = ts.hostName || getLocalHostname();

  // Handle macOS launchd service detection & first-run opt-in prompt
  if (!flags.service && isMacOS()) {
    const svc = await isServiceRunning();
    if (svc.running) {
      const cfg = loadConfig();
      const url = cfg.url || `http://127.0.0.1:${flags.port}`;
      console.log("");
      console.log(
        `  ${ansi.green("●")} ${ansi.bold("Bodo")} ${ansi.dim(
          `service already running${svc.pid ? ` (pid ${svc.pid})` : ""}`
        )}`
      );
      console.log("");
      console.log(kvLine("UI", link(url)));
      console.log(kvLine("MCP", ansi.cyan(link(`${url}/mcp`))));
      console.log("");
      console.log(
        `  ${ansi.dim("Use")} ${ansi.bold("bodo watch")} ${ansi.dim("to follow live, or")} ${ansi.bold(
          "bodo service restart"
        )} ${ansi.dim("to reload.")}`
      );
      console.log("");
      return;
    }

    const cfg = loadConfig();
    if (!isServiceInstalled() && !cfg.servicePrompted && !flags.noPrompt && process.stdin.isTTY) {
      console.log("");
      const yes = await promptYesNo("Run Bodo in the background across reboots (launchd)?");
      saveConfig({ ...cfg, servicePrompted: true });
      if (yes) {
        const installed = await installLaunchdService({
          port: flags.port,
          httpsPort: flags.httpsPort,
          tailscale: flags.tailscale,
          t3: flags.t3,
          notify: flags.notify,
          dbPath: flags.dbPath,
          name: tsnetName,
          url: publicUrl,
          bind: flags.bind,
        });
        if (!installed.ok) {
          console.error(`  ${ansi.red("✖")} Failed to install launchd service: ${installed.error}`);
          console.log(ansi.dim("  Falling back to foreground mode…"));
        } else {
          // Wait briefly for the launched daemon to write config/start listening
          for (let i = 0; i < 15; i++) {
            try {
              const r = await fetch(`http://127.0.0.1:${flags.port}/api/health`);
              if (r.ok) {
                const h = (await r.json()) as { mcpUrl?: string };
                const mcpUrl = h.mcpUrl || `http://127.0.0.1:${flags.port}/mcp`;
                const uiUrl = mcpUrl.replace(/\/mcp$/, "");
                console.log("");
                console.log(`  ${ansi.green("●")} ${ansi.bold("Bodo")} ${ansi.dim(`· ${hubHost} · launchd`)}`);
                console.log("");
                console.log(kvLine("UI", link(uiUrl)));
                console.log(kvLine("MCP", ansi.cyan(link(mcpUrl))));
                console.log("");
                console.log(
                  `  ${ansi.dim("Manage with")} ${ansi.bold("bodo service status")} ${ansi.dim("/")} ${ansi.bold(
                    "uninstall"
                  )} ${ansi.dim("· follow live with")} ${ansi.bold("bodo watch")}`
                );
                console.log("");
                return;
              }
            } catch {
              // Wait for startup
            }
            await Bun.sleep(200);
          }
          console.log(`  ${ansi.green("✓")} Installed launchd service (${installed.plist})`);
          console.log(`  ${ansi.dim("logs:")} ${installed.logPath}`);
          return;
        }
      }
    }
  }

  let boardUrl = `http://127.0.0.1:${flags.port}`;
  // Whoever can reach this can start agents, so stay off the local network
  let bind = "127.0.0.1";
  const direct = `http://${ts.dnsName}:${flags.port}`;
  let serveNote: string | null = null;
  if (publicUrl) {
    boardUrl = publicUrl;
  } else if (tsnetName) {
    boardUrl = ts.tailnetName
      ? `https://${tsnetName}.${ts.tailnetName}`
      : `http://127.0.0.1:${flags.port}`;
  } else if (flags.tailscale && ts.available && ts.dnsName) {
    const served = await configureTailscaleServe(flags.port, flags.httpsPort);
    if (served.ok && served.url) {
      boardUrl = served.url;
    } else {
      boardUrl = direct;
      if (served.error) serveNote = served.error;
    }
  } else if (ts.available && ts.dnsName) {
    boardUrl = direct;
  }
  if (boardUrl === direct && ts.ipv4) bind = ts.ipv4;

  const configuredScopes = loadConfig().scopes ?? [];

  const running = startBoardServer({
    port: flags.port,
    hostname: flags.bind ?? bind,
    dbPath: flags.dbPath,
    hubHost,
    boardUrl,
    notifyMacos: flags.notify,
    scopedListeners: configuredScopes,
    push: { apple: loadAppleKey() },
  });

  const scopedTsnetHandles: TsnetProxyHandle[] = [];
  for (const listener of running.scoped) {
    const scopeTsnet = listener.config.tsnetName?.trim().toLowerCase();
    if (!scopeTsnet) continue;
    if (!isValidTsnetHostname(scopeTsnet)) {
      console.error(
        `  ${ansi.yellow("!")} scope "${listener.name}": invalid tsnetName "${listener.config.tsnetName}", skipping tsnet.`
      );
      continue;
    }
    const authUrlPath = path.join(tsnetStateDir(scopeTsnet), "auth-url.txt");
    const handle = await startTsnetProxy({
      hostname: scopeTsnet,
      target: `http://127.0.0.1:${listener.server.port}`,
      onAuthUrl: (authUrl) => {
        try {
          writeFileSync(authUrlPath, authUrl + "\n", { encoding: "utf8", mode: 0o600 });
        } catch {
          // Best-effort
        }
        console.log("");
        console.log(`  ${ansi.yellow("●")} ${ansi.bold(`Authorize scoped node "${scopeTsnet}" (${listener.name}):`)}`);
        console.log(`    ${ansi.cyan(link(authUrl))}`);
        console.log("");
      },
      onReady: (url) => {
        try {
          rmSync(authUrlPath, { force: true });
        } catch {
          // Ignore
        }
        const effectiveUrl = listener.config.url?.trim().replace(/\/$/, "") || url;
        listener.scope.boardUrl = effectiveUrl;
        console.log(`  ${ansi.green("✓")} tsnet [scope:${listener.name}] ready at ${effectiveUrl}`);
      },
      onError: (msg) => {
        console.error(`  ${ansi.yellow("!")} tsnet [scope:${listener.name}]: ${msg}`);
      },
    });
    scopedTsnetHandles.push(handle);
    void handle.ready.then((res) => {
      if (!res.ok) {
        console.error(`  ${ansi.red("✖")} tsnet [scope:${listener.name}] failed: ${res.error}`);
      }
    });
  }

  let tsnetHandle: TsnetProxyHandle | null = null;
  if (tsnetName) {
    if (!flags.service) {
      console.log(`\n  ${ansi.dim(`Starting Tailscale node "${tsnetName}"…`)}`);
    }
    tsnetHandle = await startTsnetProxy({
      hostname: tsnetName,
      target: `http://127.0.0.1:${flags.port}`,
      onAuthUrl: (authUrl) => {
        console.log("");
        console.log(`  ${ansi.yellow("●")} ${ansi.bold(`Authorize "${tsnetName}" on your tailnet:`)}`);
        console.log(`    ${ansi.cyan(link(authUrl))}`);
        console.log("");
      },
      onReady: (url) => {
        boardUrl = publicUrl || url;
        running.hub.setBoardUrl(boardUrl);
        saveConfig({ ...loadConfig(), url: boardUrl });
        if (flags.service) {
          console.log(`  ${ansi.green("✓")} tsnet ready at ${boardUrl}`);
        }
      },
      onError: (msg) => {
        console.error(`  ${ansi.yellow("!")} tsnet: ${msg}`);
      },
    });

    if (!flags.service) {
      const res = await tsnetHandle.ready;
      if (!res.ok) {
        console.error(`  ${ansi.red("✖")} tsnet failed: ${res.error}`);
        tsnetHandle.stop();
        running.stop();
        process.exit(1);
      }
      if (res.url && !publicUrl) {
        boardUrl = res.url;
        running.hub.setBoardUrl(boardUrl);
      }
    } else {
      void tsnetHandle.ready.then((res) => {
        if (!res.ok) {
          console.error(`  ${ansi.red("✖")} tsnet failed: ${res.error}`);
        }
      });
    }
  }

  const existingCfg = loadConfig();
  if (
    publicUrl ||
    tsnetName ||
    !existingCfg.url ||
    existingCfg.url.startsWith("http://127.0.0.1")
  ) {
    saveConfig({ ...existingCfg, url: boardUrl });
  }

  let t3Watcher: ReturnType<typeof startLocalT3Watcher> = null;
  let t3Label = "";
  if (flags.t3 && hasLocalT3()) {
    const t3Url = await detectLocalT3Url();
    t3Watcher = startLocalT3Watcher(running.hub, { host: hubHost, t3Url });
    await t3Watcher?.refreshNow();
    const localNode = running.hub.db.getT3Node(hubHost);
    const pCount = localNode?.payload.projects.length ?? 0;
    t3Label = ` · T3 (${pCount})`;
  }

  const mcpUrl = running.hub.mcpUrl;

  console.log("");
  console.log(`  ${ansi.green("●")} ${ansi.bold("Bodo")} ${ansi.dim(`· ${hubHost}${t3Label}`)}`);
  console.log("");
  console.log(kvLine("UI", link(running.hub.boardUrl)));
  console.log(kvLine("MCP", ansi.cyan(link(mcpUrl))));
  for (const listener of running.scoped) {
    console.log(
      kvLine(
        `Scope:${listener.name}`,
        `${link(listener.scope.boardUrl)} ${ansi.dim(`(127.0.0.1:${listener.server.port})`)}`
      )
    );
  }
  if (serveNote && !flags.service) {
    console.log("");
    console.log(`  ${ansi.yellow("!")} ${ansi.dim(`HTTPS via tailscale serve wasn't enabled (${serveNote.split("\n")[0]}).`)}`);
  }

  if (!flags.service && process.stdin.isTTY) {
    console.log("");
    console.log(
      ansi.dim("  ") +
        `${ansi.bold("c")} ${ansi.dim("copy mcp")}  ` +
        `${ansi.bold("s")} ${ansi.dim("status")}  ` +
        `${ansi.bold("o")} ${ansi.dim("open")}  ` +
        `${ansi.bold("q")} ${ansi.dim("quit")}`
    );
  }
  console.log("");

  const unsub = running.hub.subscribe((ev) => {
    if (ev.type === "post") {
      console.log(formatPostEvent(ev.data as Post));
    } else if (ev.type === "reply") {
      console.log(formatReplyEvent(ev.data as Reply));
    } else if (ev.type === "needs_you") {
      const item = ev.data as NeedsYouItem;
      if (item.kind !== "post") {
        console.log(formatNeedsYouAlert(item));
      }
    } else if (ev.type === "t3_sync") {
      const info = ev.data as {
        host: string;
        projectCount: number;
        activeCount: number;
        firstSync: boolean;
      };
      if (info.firstSync && info.host !== hubHost) {
        console.log(formatT3Log(info.host, `joined · ${info.projectCount} projects`));
      } else if (!info.firstSync) {
        console.log(formatT3Log(info.host, `${info.activeCount} active`));
      }
    }
  });

  const shutdown = () => {
    if (!flags.service && process.stdin.isTTY) {
      try {
        process.stdin.setRawMode(false);
      } catch {
        // Ignore
      }
    }
    unsub();
    t3Watcher?.stop();
    tsnetHandle?.stop();
    for (const h of scopedTsnetHandles) h.stop();
    running.stop();
    console.log(`\n${ansi.gray(clockNow())}  ${ansi.dim("Stopped.")}`);
    process.exit(0);
  };

  if (!flags.service && process.stdin.isTTY) {
    try {
      process.stdin.setRawMode(true);
      process.stdin.resume();
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", async (chunk: string) => {
        if (chunk === "\u0003" || chunk === "q" || chunk === "Q") {
          shutdown();
          return;
        }
        if (chunk === "c" || chunk === "C") {
          const ok = await copyToClipboard(setupPrompt(running.hub.boardUrl));
          console.log(
            `  ${ansi.gray(clockNow())}  ${ok ? ansi.green("✓") : ansi.yellow("·")} ${
              ok ? "Copied setup prompt." : "Clipboard unavailable."
            }`
          );
          return;
        }
        if (chunk === "o" || chunk === "O") {
          openUrlInBrowser(running.hub.boardUrl);
          return;
        }
        if (chunk === "s" || chunk === "S") {
          console.log("");
          console.log(renderActiveSnapshot(running.hub.getState()));
          console.log("");
        }
      });
    } catch {
      // Non-fatal
    }
  }

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
