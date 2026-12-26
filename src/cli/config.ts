import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AppleKey } from "../server/apple";
import type { ScopedListenerConfig } from "../server/scope";

export interface BoardClientConfig {
  url?: string;
  servicePrompted?: boolean;
  /** Optional isolated secondary listeners (e.g. bodo-cag) started alongside the main hub. */
  scopes?: ScopedListenerConfig[];
  /** For notifications in the iPhone app: where Apple's .p8 key is, and the team it belongs to. */
  apple?: { key: string; team: string };
}

export function boardHomeDir(): string {
  return process.env.BODO_HOME || path.join(os.homedir(), ".bodo");
}

export function configPath(): string {
  return path.join(boardHomeDir(), "config.json");
}

export function loadConfig(): BoardClientConfig {
  try {
    const p = configPath();
    if (!existsSync(p)) return {};
    return JSON.parse(readFileSync(p, "utf8")) as BoardClientConfig;
  } catch {
    return {};
  }
}

export function saveConfig(next: BoardClientConfig): void {
  const dir = boardHomeDir();
  mkdirSync(dir, { recursive: true });
  writeFileSync(configPath(), JSON.stringify(next, null, 2) + "\n", "utf8");
}

/** Apple names the file after the key: AuthKey_ABC123DEFG.p8. Says so and goes on without when it can't be used. */
export function loadAppleKey({ apple } = loadConfig()): AppleKey | undefined {
  if (!apple) return;
  const file = path.resolve(boardHomeDir(), String(apple.key).replace(/^~(?=\/)/, os.homedir()));
  const keyId = /^AuthKey_([A-Z0-9]{10})\.p8$/.exec(path.basename(file))?.[1];
  try {
    if (!keyId) throw new Error("its name must be as Apple gave it, AuthKey_….p8");
    if (!/^[A-Z0-9]{10}$/.test(apple.team)) throw new Error("`team` must be the 10 characters of your team ID");
    return { key: readFileSync(file, "utf8"), keyId, team: apple.team };
  } catch (err) {
    console.error(`Can't use the Apple key at ${file}: ${err instanceof Error ? err.message : err}`);
  }
}

export function resolveHubUrl(flagUrl?: string): string {
  const raw =
    flagUrl ||
    process.env.BODO_URL ||
    loadConfig().url ||
    "http://127.0.0.1:3333";
  return raw.replace(/\/$/, "");
}

export async function inferGitContext(): Promise<{ repo: string | null; branch: string | null }> {
  try {
    const topProc = Bun.spawn(["git", "rev-parse", "--show-toplevel"], {
      stdout: "pipe",
      stderr: "ignore",
    });
    const topText = (await new Response(topProc.stdout).text()).trim();
    const topExit = await topProc.exited;
    if (topExit !== 0 || !topText) return { repo: null, branch: null };

    const branchProc = Bun.spawn(["git", "rev-parse", "--abbrev-ref", "HEAD"], {
      stdout: "pipe",
      stderr: "ignore",
    });
    const branchText = (await new Response(branchProc.stdout).text()).trim();
    const branchExit = await branchProc.exited;

    return {
      repo: path.basename(topText),
      branch: branchExit === 0 && branchText ? branchText : null,
    };
  } catch {
    return { repo: null, branch: null };
  }
}
