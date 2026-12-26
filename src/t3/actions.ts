import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { T3ActionRequest } from "../shared/types";
import { defaultT3Home, readRun } from "./reader";

const STALE_BINARY_RE = /no such file or directory|cannot execute|not found|enoent/i;
const MIGRATION_MISMATCH_RE = /MigrationError|does not support database migration/i;
const CLI_LOG_PREFIX_RE = /^\[\d{2}:\d{2}:\d{2}(?:\.\d+)?\]\s+(?:ERROR|WARN|FATAL)(?:\s+\(#\d+\))?:\s*/;

/** A send that takes longer than this is stuck, and would hold up what comes after it. */
const SEND_TIMEOUT_MS = 60_000;

/** Whether `steer` below can do anything yet. The choice stays off the board until it can. */
export const CAN_STEER = false;

const resolvedBinCache = new Map<string, string>();

function isRetryableBinaryFailure(exit: number | null, message: string): boolean {
  if (exit === 126 || exit === 127) return true;
  return STALE_BINARY_RE.test(message) || MIGRATION_MISMATCH_RE.test(message);
}

/** Strips noisy Effect/Node timestamps and stack frames before showing CLI errors in the UI. */
export function formatT3CliError(raw: string): string {
  const lines = raw.trim().split(/\r?\n/);
  const kept: string[] = [];
  for (const line of lines) {
    if (/^\s+at\s+/.test(line)) break;
    kept.push(line);
  }
  const cleaned = (kept.length > 0 ? kept.join("\n") : raw.trim())
    .replace(CLI_LOG_PREFIX_RE, "")
    .trim();
  return cleaned || raw.trim();
}

/**
 * Resolves fallback `t3` binaries under `t3Home`:
 * 1. `t3Home/bin/t3` (written by T3 Code Desktop; always tracks the installed `.app` bundle)
 * 2. `service-state.json`'s `activeVersion` under `t3Home/runtime/versions/`
 * 3. Remaining installed `t3Home/runtime/versions/*` binaries ordered newest-first.
 */
export function resolveFallbackT3Binaries(t3Home = defaultT3Home()): string[] {
  const binName = process.platform === "win32" ? "t3.exe" : "t3";
  const desktopBinNames = process.platform === "win32" ? ["t3.cmd", "t3.exe"] : ["t3"];
  const versionsDir = path.join(t3Home, "runtime", "versions");
  const candidates: string[] = [];
  const seen = new Set<string>();

  const pushIfPresent = (p: string) => {
    const resolved = path.resolve(p);
    if (seen.has(resolved)) return;
    try {
      const st = statSync(resolved);
      if (st.isFile()) {
        seen.add(resolved);
        candidates.push(resolved);
      }
    } catch {
      // Missing or unreadable
    }
  };

  for (const name of desktopBinNames) {
    pushIfPresent(path.join(t3Home, "bin", name));
  }

  const stateFile = path.join(t3Home, "runtime", "service-state.json");
  if (existsSync(stateFile)) {
    try {
      const parsed = JSON.parse(readFileSync(stateFile, "utf8")) as { activeVersion?: unknown };
      if (typeof parsed.activeVersion === "string" && parsed.activeVersion.trim()) {
        pushIfPresent(path.join(versionsDir, parsed.activeVersion.trim(), binName));
      }
    } catch {
      // Malformed service-state.json — fall through to scanning versionsDir
    }
  }

  if (existsSync(versionsDir)) {
    try {
      const entries = readdirSync(versionsDir, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => {
          const binPath = path.join(versionsDir, e.name, binName);
          let mtimeMs = -1;
          try {
            const st = statSync(binPath);
            if (st.isFile()) mtimeMs = st.mtimeMs;
          } catch {
            // Missing binary in this version dir
          }
          return { name: e.name, binPath, mtimeMs };
        })
        .filter((e) => e.mtimeMs >= 0)
        .sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));

      for (const entry of entries) {
        pushIfPresent(entry.binPath);
      }
    } catch {
      // Unreadable versionsDir
    }
  }

  return candidates;
}

async function spawnT3(
  bin: string,
  args: string[],
  timeout?: number
): Promise<{ ok: boolean; exit: number | null; output?: unknown; error?: string }> {
  try {
    const proc = Bun.spawn([bin, ...args], {
      stdout: "pipe",
      stderr: "pipe",
      timeout,
    });
    const [stdout, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    const exit = await proc.exited;
    if (exit !== 0) {
      return {
        ok: false,
        exit,
        error: stderr.trim() || stdout.trim() || `t3 exited with code ${exit}`,
      };
    }
    const trimmed = stdout.trim();
    if (!trimmed) return { ok: true, exit: 0, output: { ok: true } };
    try {
      return { ok: true, exit: 0, output: JSON.parse(trimmed) };
    } catch {
      return { ok: true, exit: 0, output: trimmed };
    }
  } catch (err) {
    return {
      ok: false,
      exit: null,
      error: `Failed to execute t3 CLI: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

async function runT3Cli(
  args: string[],
  t3Home: string,
  primaryBin = "t3",
  timeout?: number
): Promise<{ ok: boolean; output?: unknown; error?: string }> {
  const cacheKey = `${path.resolve(t3Home)}\0${primaryBin}`;
  const cached = resolvedBinCache.get(cacheKey);

  const candidates: string[] = [];
  const seen = new Set<string>();
  const addCandidate = (bin: string) => {
    if (!bin || seen.has(bin)) return;
    seen.add(bin);
    candidates.push(bin);
  };

  if (cached) addCandidate(cached);
  addCandidate(primaryBin);
  for (const fallbackBin of resolveFallbackT3Binaries(t3Home)) {
    addCandidate(fallbackBin);
  }

  let firstError: string | undefined;

  for (const bin of candidates) {
    const res = await spawnT3(bin, args, timeout);
    if (res.ok) {
      if (bin !== primaryBin) {
        resolvedBinCache.set(cacheKey, bin);
      } else if (cached) {
        resolvedBinCache.delete(cacheKey);
      }
      return { ok: true, output: res.output };
    }

    const rawError = res.error ?? "t3 CLI failed";
    if (!isRetryableBinaryFailure(res.exit, rawError)) {
      return { ok: false, error: formatT3CliError(rawError) };
    }
    if (bin === cached) {
      resolvedBinCache.delete(cacheKey);
    }
    if (!firstError) firstError = rawError;
  }

  return { ok: false, error: formatT3CliError(firstError ?? "t3 CLI failed") };
}

/**
 * Puts a message into the turn a thread is running, or returns null when that can't be done and
 * nothing was sent. The `t3` command only queues, and T3's own way in takes a sign-in Bodo doesn't
 * have. Whatever goes here must not stop the turn: T3's "steer" restarts one that can't read along.
 */
async function steer(_req: T3ActionRequest, _t3Home: string): Promise<{ ok: boolean; output?: unknown; error?: string } | null> {
  return null;
}

export async function executeLocalT3Action(
  req: T3ActionRequest,
  t3Home = defaultT3Home(),
  t3Bin = "t3"
): Promise<{ ok: boolean; output?: unknown; error?: string }> {
  const baseArgs = ["--base-dir", t3Home];

  switch (req.action) {
    case "start": {
      if (!req.project?.trim() || !req.message?.trim()) {
        return { ok: false, error: "`project` and `message` are required for T3 start." };
      }
      const args = ["thread", "start", ...baseArgs, "--json"];
      if (req.title?.trim()) {
        args.push("--title", req.title.trim());
      } else {
        args.push("--generate-title");
      }
      if (req.worktree?.trim()) {
        args.push("--worktree", req.worktree.trim());
      }
      if (req.branch?.trim()) {
        args.push("--branch", req.branch.trim());
      }
      args.push(req.project.trim(), req.message.trim());
      return runT3Cli(args, t3Home, t3Bin);
    }

    case "send": {
      if (!req.threadId?.trim() || !req.message?.trim()) {
        return { ok: false, error: "`threadId` and `message` are required for T3 send." };
      }
      const steered = req.mode === "steer" ? await steer(req, t3Home) : null;
      if (steered) return steered;
      return runT3Cli(
        [
          "thread",
          "send",
          ...baseArgs,
          "--json",
          req.threadId.trim(),
          req.message.trim(),
        ],
        t3Home,
        t3Bin,
        SEND_TIMEOUT_MS
      );
    }

    case "run":
      return { ok: true, output: readRun(t3Home, req) };

    case "show": {
      if (!req.threadId?.trim()) {
        return { ok: false, error: "`threadId` is required for T3 show." };
      }
      return runT3Cli(["thread", "show", ...baseArgs, "--json", req.threadId.trim()], t3Home, t3Bin);
    }

    case "signal": {
      if (!req.runId?.trim() || !req.waitName?.trim()) {
        return { ok: false, error: "`runId` and `waitName` are required for T3 signal." };
      }
      const payload = JSON.stringify(req.value ?? {});
      return runT3Cli(
        [
          "workflow",
          "signal",
          ...baseArgs,
          "--run",
          req.runId.trim(),
          "--wait",
          req.waitName.trim(),
          payload,
        ],
        t3Home,
        t3Bin
      );
    }

    default:
      return { ok: false, error: `Unknown T3 action: ${String(req.action)}` };
  }
}
