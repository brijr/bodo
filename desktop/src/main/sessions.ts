import { spawn, type IPty } from "node-pty";
import { sessionName, type Tmux } from "./tmux";

const MAX_BUFFER_CHARS = 400_000;
const MAX_REATTACH_ATTEMPTS = 3;

interface Session {
  pty: IPty;
  buffer: string;
  running: boolean;
  /** True when the pty is only a tmux client attached to a detached session. */
  tmux: boolean;
  /** Set when we drop the tmux client on purpose (app quit), so its exit is not treated as the agent ending. */
  detaching: boolean;
}

function inheritedEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || key.startsWith("CLAUDE_CODE_") || key === "CLAUDECODE") continue;
    if (key === "TMUX" || key === "TMUX_PANE") continue; // never nest inside a tmux Bodo was launched from
    env[key] = value;
  }
  // Apps launched from Finder often have no locale; tmux needs UTF-8 to draw Claude's UI.
  if (!env.LANG && !env.LC_ALL && !env.LC_CTYPE) env.LANG = "en_US.UTF-8";
  return env;
}

const TERM_ENV = { TERM: "xterm-256color", COLORTERM: "truecolor" };

export interface SpawnOptions {
  cwd: string;
  command: string;
  env?: Record<string, string>;
}

export class Sessions {
  private sessions = new Map<string, Session>();
  private reattachAttempts = new Map<string, number>();

  constructor(
    private readonly onData: (id: string, data: string) => void,
    private readonly onExit: (id: string) => void,
    /** When set, task agents run in detached tmux sessions that outlive the app. */
    readonly tmux: Tmux | null,
  ) {}

  isRunning(id: string): boolean {
    return this.sessions.get(id)?.running ?? false;
  }

  private shellArgv(command: string): string[] {
    return [process.env.SHELL || "/bin/zsh", "-l", "-i", "-c", command];
  }

  private track(id: string, pty: IPty, tmux: boolean, onExit: (session: Session) => void): Session {
    const session: Session = { pty, buffer: this.sessions.get(id)?.buffer ?? "", running: true, tmux, detaching: false };
    this.sessions.set(id, session);
    pty.onData((data) => {
      session.buffer = (session.buffer + data).slice(-MAX_BUFFER_CHARS);
      this.onData(id, data);
    });
    pty.onExit(() => {
      session.running = false;
      onExit(session);
    });
    return session;
  }

  /** Runs the command as a direct child pty. It dies with the app (used for the PM agent, and as the no-tmux fallback). */
  spawn(id: string, options: SpawnOptions): void {
    if (this.isRunning(id)) return;
    const [file, ...args] = this.shellArgv(options.command);
    const pty = spawn(file!, args, {
      name: "xterm-256color",
      cols: 120,
      rows: 30,
      cwd: options.cwd,
      env: { ...inheritedEnv(), ...options.env, ...TERM_ENV },
    });
    this.track(id, pty, false, () => this.onExit(id));
  }

  /**
   * Runs the command in a detached tmux session (bodo-<id>) that survives the app quitting,
   * then attaches an in-app terminal to it. If that session already exists, just reattaches.
   * Falls back to a direct pty when tmux is unavailable.
   */
  async spawnDetached(id: string, options: SpawnOptions): Promise<void> {
    if (!this.tmux) return this.spawn(id, options);
    if (this.isRunning(id)) return;
    if (!(await this.tmux.hasSession(id))) {
      await this.tmux.newSession(id, {
        cwd: options.cwd,
        argv: this.shellArgv(options.command),
        env: { ...options.env, COLORTERM: "truecolor" },
        serverEnv: inheritedEnv(),
      });
    }
    this.reattachAttempts.delete(id);
    this.attachTmux(id);
  }

  /** Reattaches to an existing detached session (e.g. after the app relaunches). */
  reattach(id: string): void {
    if (!this.tmux || this.isRunning(id)) return;
    this.reattachAttempts.delete(id);
    this.attachTmux(id);
  }

  private attachTmux(id: string): void {
    const tmux = this.tmux!;
    const pty = spawn(tmux.bin, tmux.args("attach-session", "-t", `=${sessionName(id)}`), {
      name: "xterm-256color",
      cols: 120,
      rows: 30,
      cwd: process.env.HOME || "/",
      env: { ...inheritedEnv(), ...TERM_ENV },
    });
    this.track(id, pty, true, (session) => {
      if (session.detaching) return;
      // The client exits when the agent's session ends, or if the client itself died.
      void tmux.hasSession(id).then((alive) => {
        const attempts = this.reattachAttempts.get(id) ?? 0;
        if (alive && attempts < MAX_REATTACH_ATTEMPTS) {
          this.reattachAttempts.set(id, attempts + 1);
          setTimeout(() => {
            if (!this.isRunning(id)) this.attachTmux(id);
          }, 500);
          return;
        }
        this.onExit(id);
      });
    });
  }

  attach(id: string): { buffer: string; running: boolean } {
    const session = this.sessions.get(id);
    return { buffer: session?.buffer ?? "", running: session?.running ?? false };
  }

  write(id: string, data: string): void {
    const session = this.sessions.get(id);
    if (session?.running) session.pty.write(data);
  }

  resize(id: string, cols: number, rows: number): void {
    const session = this.sessions.get(id);
    if (session?.running && cols > 0 && rows > 0) session.pty.resize(cols, rows);
  }

  /** Stops the agent for good: kills its tmux session (if any) and its pty. */
  async kill(id: string): Promise<void> {
    if (this.tmux) await this.tmux.killSession(id);
    const session = this.sessions.get(id);
    if (session?.running) session.pty.kill();
  }

  /**
   * App is quitting: kill direct ptys (the PM agent, or task agents in no-tmux fallback),
   * but only detach from tmux sessions so those agents keep running.
   */
  shutdown(): void {
    for (const session of this.sessions.values()) {
      if (!session.running) continue;
      if (session.tmux) session.detaching = true;
      session.pty.kill();
    }
  }
}
