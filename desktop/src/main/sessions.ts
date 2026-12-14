import { spawn, type IPty } from "node-pty";

const MAX_BUFFER_CHARS = 400_000;

interface Session {
  pty: IPty;
  buffer: string;
  running: boolean;
}

function inheritedEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || key.startsWith("CLAUDE_CODE_") || key === "CLAUDECODE") continue;
    env[key] = value;
  }
  return env;
}

export interface SpawnOptions {
  cwd: string;
  command: string;
  env?: Record<string, string>;
}

export class Sessions {
  private sessions = new Map<string, Session>();

  constructor(
    private readonly onData: (id: string, data: string) => void,
    private readonly onExit: (id: string) => void,
  ) {}

  isRunning(id: string): boolean {
    return this.sessions.get(id)?.running ?? false;
  }

  spawn(id: string, options: SpawnOptions): void {
    if (this.isRunning(id)) return;
    const shell = process.env.SHELL || "/bin/zsh";
    const pty = spawn(shell, ["-l", "-i", "-c", options.command], {
      name: "xterm-256color",
      cols: 120,
      rows: 30,
      cwd: options.cwd,
      env: { ...inheritedEnv(), ...options.env, TERM: "xterm-256color", COLORTERM: "truecolor" },
    });
    const session: Session = { pty, buffer: this.sessions.get(id)?.buffer ?? "", running: true };
    this.sessions.set(id, session);
    pty.onData((data) => {
      session.buffer = (session.buffer + data).slice(-MAX_BUFFER_CHARS);
      this.onData(id, data);
    });
    pty.onExit(() => {
      session.running = false;
      this.onExit(id);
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

  kill(id: string): void {
    const session = this.sessions.get(id);
    if (session?.running) session.pty.kill();
  }

  killAll(): void {
    for (const id of this.sessions.keys()) this.kill(id);
  }
}
