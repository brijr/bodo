import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** Dedicated tmux socket so Bodo never touches the user's own tmux server. */
export const TMUX_SOCKET = "bodo";
const SESSION_PREFIX = "bodo-";

const CANDIDATES = ["/opt/homebrew/bin/tmux", "/usr/local/bin/tmux", "/usr/bin/tmux"];

const CONFIG = `# Managed by Bodo. Applies only to the "bodo" tmux socket.
set -g history-limit 100000
set -g mouse on
set -g status off
set -g escape-time 0
set -g focus-events on
set -g default-terminal "xterm-256color"
set -as terminal-features ",xterm-256color:RGB"
set -g remain-on-exit off
set -g destroy-unattached off
set -g detach-on-destroy on
set -g window-size latest
set -g allow-rename off
set -g set-titles off
`;

/** Finds the tmux binary. Apps launched from Finder get a minimal PATH, so check Homebrew paths too. */
function findTmux(): string | null {
  for (const path of CANDIDATES) if (existsSync(path)) return path;
  try {
    const shell = process.env.SHELL || "/bin/zsh";
    const found = execFileSync(shell, ["-l", "-c", "command -v tmux"], { encoding: "utf8", timeout: 5000 }).trim();
    return found && existsSync(found) ? found : null;
  } catch {
    return null;
  }
}

export function sessionName(id: string): string {
  return `${SESSION_PREFIX}${id}`;
}

export class Tmux {
  constructor(
    readonly bin: string,
    private readonly configFile: string,
  ) {
    mkdirSync(dirname(configFile), { recursive: true });
    writeFileSync(configFile, CONFIG);
  }

  /** Returns null when tmux is missing (or BODO_DISABLE_TMUX=1), so callers fall back to direct ptys. */
  static detect(configFile: string): Tmux | null {
    if (process.env.BODO_DISABLE_TMUX === "1") return null;
    const bin = findTmux();
    return bin ? new Tmux(bin, configFile) : null;
  }

  /** Base args: UTF-8, dedicated socket, and Bodo's config (used when the server first starts). */
  args(...rest: string[]): string[] {
    return ["-u", "-L", TMUX_SOCKET, "-f", this.configFile, ...rest];
  }

  private run(args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
    return new Promise((resolve, reject) => {
      execFile(this.bin, this.args(...args), { encoding: "utf8", env }, (error, stdout, stderr) => {
        if (error) reject(new Error(stderr.trim() || error.message));
        else resolve(stdout);
      });
    });
  }

  async hasSession(id: string): Promise<boolean> {
    try {
      await this.run(["has-session", "-t", `=${sessionName(id)}`]);
      return true;
    } catch {
      return false;
    }
  }

  /** Ids (without the bodo- prefix) of live Bodo sessions on the socket. */
  async listSessions(): Promise<string[]> {
    try {
      const out = await this.run(["list-sessions", "-F", "#{session_name}"]);
      return out
        .split("\n")
        .filter((name) => name.startsWith(SESSION_PREFIX))
        .map((name) => name.slice(SESSION_PREFIX.length));
    } catch {
      return []; // no server running = no sessions
    }
  }

  /**
   * Starts `argv` in a detached session. The tmux server daemonizes, so it and the
   * agent keep running after Bodo quits.
   */
  async newSession(
    id: string,
    options: { cwd: string; argv: string[]; env: Record<string, string>; serverEnv: NodeJS.ProcessEnv },
  ): Promise<void> {
    const envArgs = Object.entries(options.env).flatMap(([key, value]) => ["-e", `${key}=${value}`]);
    await this.run(
      ["new-session", "-d", "-s", sessionName(id), "-c", options.cwd, "-x", "120", "-y", "30", ...envArgs, ...options.argv],
      options.serverEnv,
    );
    // Re-apply Bodo's options in case the server was started by an older config.
    await this.run(["source-file", this.configFile]).catch(() => undefined);
  }

  async killSession(id: string): Promise<void> {
    await this.run(["kill-session", "-t", `=${sessionName(id)}`]).catch(() => undefined);
  }
}
