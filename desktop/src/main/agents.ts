import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Agent, type AgentStatus, agentSessionId, PM_AGENT_ID } from "@shared/types";
import type { Sessions } from "./sessions";
import type { Store } from "./store";
import { DATARYOT_APP_PATH, PM_PROMPT, TASK_API_PORT, pirawnaOpsPrompt } from "./taskApi";
import type { AgentEvent } from "./tasks";

interface BuiltIn {
  agent: Agent;
  /** Seed for CLAUDE.md, given the agent's files/agents/<id> folder. */
  seed: (agentDir: string) => string;
  /** Working directory to use when it exists (else userData/agents/<id>). */
  preferredCwd?: string;
}

const BUILT_IN: BuiltIn[] = [
  {
    agent: { id: PM_AGENT_ID, name: "PM agent", description: "Plans and tracks work across projects and creates tasks.", color: "#6fa8ff", builtIn: true },
    seed: () => PM_PROMPT,
  },
  {
    agent: {
      id: "pirawna-ops",
      name: "Pirawna Ops",
      description: "Runs DataRyot client access: accounts, users, invites, password resets, roles and on/offboarding.",
      color: "#4cd08a",
      builtIn: true,
    },
    seed: pirawnaOpsPrompt,
    preferredCwd: DATARYOT_APP_PATH,
  },
];

function hookCommand(agentId: string, event: AgentEvent): string {
  return (
    `curl -s -m 2 -X POST http://127.0.0.1:${TASK_API_PORT}/agents/${agentId}/agent-event ` +
    `-H 'Content-Type: application/json' -d '{"event":"${event}"}' >/dev/null 2>&1 || true`
  );
}

/**
 * Standing role agents (PM, Pirawna Ops, ...). Each has its role instructions in
 * files/agents/<id>/CLAUDE.md and runs as a direct pty that stops when Bodo quits.
 */
export class Agents {
  private waiting = new Set<string>();
  private listeners = new Set<() => void>();

  constructor(
    private readonly store: Store,
    private readonly sessions: Sessions,
    /** Bodo's shared files root (userData/files). */
    private readonly filesRoot: string,
    private readonly userData: string,
  ) {}

  /** Seeds the built-in agents into state and their CLAUDE.md files on disk (never overwriting edits). */
  ensureBuiltIns(): void {
    this.store.seedAgents(BUILT_IN.map((b) => b.agent));
    for (const { agent, seed } of BUILT_IN) {
      const dir = this.agentDir(agent.id);
      mkdirSync(dir, { recursive: true });
      const file = this.claudeMd(agent.id);
      if (!existsSync(file)) writeFileSync(file, `${seed(dir)}\n`);
    }
  }

  onChange(listener: () => void): void {
    this.listeners.add(listener);
  }

  private changed(): void {
    for (const listener of this.listeners) listener();
  }

  private checkId(id: string): void {
    if (!/^[\w-]+$/.test(id)) throw new Error(`Invalid agent id ${id}`);
    this.store.agent(id);
  }

  /** The agent's definition folder: files/agents/<id> (CLAUDE.md plus anything it keeps, e.g. logs). */
  agentDir(id: string): string {
    return join(this.filesRoot, "agents", id);
  }

  claudeMd(id: string): string {
    return join(this.agentDir(id), "CLAUDE.md");
  }

  /** The PM keeps its original userData/pm folder so its Claude history carries over. */
  cwd(id: string): string {
    if (id === PM_AGENT_ID) return join(this.userData, "pm");
    const preferred = BUILT_IN.find((b) => b.agent.id === id)?.preferredCwd;
    if (preferred && existsSync(preferred)) return preferred;
    return join(this.userData, "agents", id);
  }

  private prompt(id: string): string {
    try {
      const text = readFileSync(this.claudeMd(id), "utf8").trim();
      if (text) return text;
    } catch {
      // fall through to the built-in seed
    }
    return BUILT_IN.find((b) => b.agent.id === id)?.seed(this.agentDir(id)) ?? "";
  }

  /**
   * Writes a Claude Code settings file with hooks that tell Bodo when the agent is waiting on the user.
   * It lives in userData/agents/<id> and is passed with --settings, so nothing is written into the
   * agent's working directory (which may be a real repo the user also runs Claude in).
   */
  private writeHookSettings(id: string): string {
    const dir = join(this.userData, "agents", id);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "bodo-hooks.json");
    const hook = (event: AgentEvent) => [{ matcher: "", hooks: [{ type: "command", command: hookCommand(id, event) }] }];
    const settings = { hooks: { Stop: hook("stop"), Notification: hook("notification"), UserPromptSubmit: hook("prompt"), PostToolUse: hook("activity") } };
    writeFileSync(file, `${JSON.stringify(settings, null, 2)}\n`);
    return file;
  }

  ensure(id: string): void {
    this.checkId(id);
    const sessionId = agentSessionId(id);
    if (this.sessions.isRunning(sessionId)) return;
    const cwd = this.cwd(id);
    mkdirSync(cwd, { recursive: true });
    let settingsArg = "";
    const env: Record<string, string> = {};
    try {
      env.BODO_AGENT_SETTINGS = this.writeHookSettings(id);
      settingsArg = ' --settings "$BODO_AGENT_SETTINGS"';
    } catch (error) {
      console.error(`Could not write hook settings for agent ${id}`, error);
    }
    this.sessions.spawn(sessionId, {
      cwd,
      command: `exec claude --append-system-prompt "$BODO_AGENT_PROMPT"${settingsArg}`,
      env: { ...env, BODO_AGENT_PROMPT: this.prompt(id), BODO_AGENT_ID: id, BODO_AGENT_DIR: this.agentDir(id), BODO_FILES_DIR: this.filesRoot },
    });
    this.waiting.delete(id);
    this.changed();
  }

  /** Called when an agent's session ends. */
  sessionEnded(id: string): void {
    this.waiting.delete(id);
    this.changed();
  }

  /** Claude Code hook events from a standing agent. */
  event(id: string, event: AgentEvent): AgentStatus {
    this.checkId(id);
    const wasWaiting = this.waiting.has(id);
    if (event === "stop" || event === "notification") this.waiting.add(id);
    else this.waiting.delete(id);
    if (wasWaiting !== this.waiting.has(id)) this.changed();
    return this.statusOf(id);
  }

  private statusOf(id: string): AgentStatus {
    const running = this.sessions.isRunning(agentSessionId(id));
    return { running, waitingForUser: running && this.waiting.has(id) };
  }

  status(): Record<string, AgentStatus> {
    return Object.fromEntries(this.store.snapshot().agents.map((a) => [a.id, this.statusOf(a.id)]));
  }
}
