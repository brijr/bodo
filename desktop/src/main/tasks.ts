import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import type { NewTaskInput, Project, Task, TaskFiles, TaskLink, TaskStatus } from "@shared/types";
import { type BodoFiles, INSTRUCTIONS_FILE } from "./files";
import * as git from "./git";
import type { Sessions } from "./sessions";
import type { Store } from "./store";
import { TASK_API_PORT } from "./taskApi";

function slugify(text: string): string {
  return (
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "task"
  );
}

function shortId(): string {
  return randomBytes(3).toString("hex");
}

function taskInstructions(task: Task, project: Project, files: BodoFiles): string {
  const taskDir = files.taskDir(task.id);
  return [
    `You are working on this task for the "${project.name}" project: ${task.title}`,
    task.prompt && task.prompt !== task.title ? `\nDetails:\n${task.prompt}` : "",
    `\nYou are in a git worktree on branch ${task.branch}, created from ${project.baseBranch}.`,
    "Commit your work on this branch as you go. Do not push or open a pull request unless asked.",
    "If you need a decision from the user, post it to Bodo as needs-you with choices and a recommendation, then wait.",
    "\nBodo files (also in env vars BODO_FILES_DIR and BODO_TASK_DIR):",
    `- ${files.claudeMd}: global instructions for every task. Read it first and follow it.`,
    `- ${join(taskDir, INSTRUCTIONS_FILE)}: this task's instructions. Read it next. Attached files and links.json (attached links) sit in the same folder.`,
    `- ${taskDir}: this task's folder. Save any artifacts or outputs you produce (reports, exports, screenshots, notes) here, not in the repo unless they belong in the code.`,
    `- ${files.aiDir}: shared notes and outputs written by agents.`,
    `- ${files.aiDocsDir}: reference docs for agents (specs, guides).`,
    "\nWhen the task is fully complete (work committed, typecheck passing), run this as your very last step to move the task to review:",
    reviewCommand(task.id),
    "Do NOT run it when you are stopping to ask the user a question or waiting on them.",
  ].join("\n");
}

/** Uses the literal task id (not $BODO_TASK_ID) so Claude Code's permission check can match the allow rule. */
function reviewCommand(taskId: string): string {
  return `curl -s -X PATCH ${reviewUrl(taskId)} -H 'Content-Type: application/json' -d '{"status":"review"}'`;
}

function reviewUrl(taskId: string): string {
  return `http://127.0.0.1:${TASK_API_PORT}/tasks/${taskId}`;
}

export type AgentEvent = "stop" | "notification" | "prompt" | "activity";

function hookCommand(taskId: string, event: AgentEvent): string {
  return (
    `curl -s -m 2 -X POST http://127.0.0.1:${TASK_API_PORT}/tasks/${taskId}/agent-event ` +
    `-H 'Content-Type: application/json' -d '{"event":"${event}"}' >/dev/null 2>&1 || true`
  );
}

/**
 * Writes Claude Code hooks into the worktree's .claude/settings.local.json so Bodo learns when the
 * agent stops, waits on a prompt, or gets a new message. The file is kept out of git via info/exclude.
 */
function installAgentHooks(worktreePath: string, taskId: string): void {
  const file = join(worktreePath, ".claude", "settings.local.json");
  let settings: Record<string, unknown> = {};
  try {
    if (existsSync(file)) settings = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  } catch {
    settings = {};
  }
  const hook = (event: AgentEvent) => [{ matcher: "", hooks: [{ type: "command", command: hookCommand(taskId, event) }] }];
  settings.hooks = {
    ...((settings.hooks as Record<string, unknown> | undefined) ?? {}),
    Stop: hook("stop"),
    Notification: hook("notification"),
    UserPromptSubmit: hook("prompt"),
    PostToolUse: hook("activity"),
  };
  const permissions = (settings.permissions as { allow?: string[] } | undefined) ?? {};
  const allow = `Bash(curl -s -X PATCH ${reviewUrl(taskId)}:*)`;
  settings.permissions = { ...permissions, allow: [...new Set([...(permissions.allow ?? []), allow])] };
  mkdirSync(join(worktreePath, ".claude"), { recursive: true });
  writeFileSync(file, `${JSON.stringify(settings, null, 2)}\n`);
  try {
    const common = execFileSync("git", ["rev-parse", "--git-common-dir"], { cwd: worktreePath, encoding: "utf8" }).trim();
    const exclude = join(resolve(worktreePath, common), "info", "exclude");
    const line = ".claude/settings.local.json";
    const current = existsSync(exclude) ? readFileSync(exclude, "utf8") : "";
    if (!current.split("\n").includes(line)) {
      mkdirSync(join(resolve(worktreePath, common), "info"), { recursive: true });
      appendFileSync(exclude, `${current && !current.endsWith("\n") ? "\n" : ""}${line}\n`);
    }
  } catch (error) {
    console.error("Could not exclude agent hook settings from git", error);
  }
}

export class Tasks {
  constructor(
    private readonly store: Store,
    private readonly sessions: Sessions,
    private readonly worktreeRoot: string,
    readonly files: BodoFiles,
  ) {}

  async addProject(path: string, name?: string): Promise<Project> {
    if (!(await git.isRepo(path))) throw new Error(`${path} is not a git repository`);
    const existing = this.store.snapshot().projects.find((p) => p.path === path);
    if (existing) return existing;
    const project: Project = {
      id: `proj_${shortId()}`,
      name: name?.trim() || basename(path),
      path,
      color: this.store.nextColor(),
      baseBranch: await git.detectBaseBranch(path),
    };
    this.store.addProject(project);
    return project;
  }

  async create(input: NewTaskInput): Promise<Task> {
    this.store.project(input.projectId);
    const now = new Date().toISOString();
    const task: Task = {
      id: `task_${shortId()}`,
      projectId: input.projectId,
      title: input.title.trim(),
      prompt: (input.prompt ?? "").trim(),
      status: "todo",
      branch: null,
      worktreePath: null,
      createdAt: now,
      updatedAt: now,
    };
    this.store.addTask(task);
    this.files.ensureTask(task, true);
    return input.start ? this.start(task.id) : task;
  }

  async start(taskId: string): Promise<Task> {
    let task = this.store.task(taskId);
    const project = this.store.project(task.projectId);
    const resuming = Boolean(task.worktreePath && task.branch);
    if (!resuming) {
      const slug = `${slugify(task.title)}-${shortId()}`;
      const branch = `bodo/${slug}`;
      const worktreePath = join(this.worktreeRoot, project.id, slug);
      mkdirSync(join(this.worktreeRoot, project.id), { recursive: true });
      await git.addWorktree(project.path, worktreePath, branch, project.baseBranch);
      task = this.store.updateTask(taskId, { branch, worktreePath });
    }
    if (task.worktreePath) installAgentHooks(task.worktreePath, task.id);
    const taskDir = this.files.ensureTask(task);
    await this.sessions.spawnDetached(task.id, {
      cwd: task.worktreePath ?? project.path,
      command: resuming ? "exec claude --continue" : 'exec claude "$BODO_TASK_PROMPT"',
      env: {
        BODO_TASK_PROMPT: taskInstructions(task, project, this.files),
        BODO_TASK_ID: task.id,
        BODO_FILES_DIR: this.files.root,
        BODO_TASK_DIR: taskDir,
      },
    });
    return this.store.updateTask(taskId, { status: "progress", waitingForUser: false });
  }

  setStatus(taskId: string, status: TaskStatus): Task {
    // A task moved back out of done belongs on the board again.
    return this.store.updateTask(taskId, status === "done" ? { status, waitingForUser: false } : { status, waitingForUser: false, archivedAt: undefined });
  }

  /** Soft delete: hides a done task from the board but keeps the record, branch and worktree. */
  setArchived(taskId: string, archived: boolean): Task {
    const task = this.store.task(taskId);
    if (archived && task.status !== "done") throw new Error("Only done tasks can be removed from the board.");
    return this.store.updateTask(taskId, { archivedAt: archived ? new Date().toISOString() : undefined }, { touch: false });
  }

  /** Claude Code hook events from a task agent (see installAgentHooks). */
  agentEvent(taskId: string, event: AgentEvent): Task {
    const task = this.store.task(taskId);
    if (event === "stop" || event === "notification") {
      // Agent stopped without marking the task for review: it is waiting on the user.
      if (task.status === "progress" && !task.waitingForUser) return this.store.updateTask(taskId, { waitingForUser: true });
    } else if (event === "prompt") {
      if (task.status === "review") return this.store.updateTask(taskId, { status: "progress", waitingForUser: false });
      if (task.waitingForUser) return this.store.updateTask(taskId, { waitingForUser: false });
    } else if (task.waitingForUser) {
      return this.store.updateTask(taskId, { waitingForUser: false });
    }
    return structuredClone(task);
  }

  sessionEnded(taskId: string): void {
    const task = this.store.snapshot().tasks.find((t) => t.id === taskId);
    if (task?.status === "progress") this.store.updateTask(taskId, { status: "review", waitingForUser: false });
  }

  async remove(taskId: string): Promise<void> {
    await this.sessions.kill(taskId);
    this.store.removeTask(taskId);
    this.files.removeTask(taskId);
  }

  attachments(taskId: string): TaskFiles {
    this.files.ensureTask(this.store.task(taskId));
    return this.files.list(taskId);
  }

  attachFile(taskId: string, sourcePath: string): TaskFiles {
    this.files.copyIn(this.store.task(taskId), sourcePath);
    return this.files.list(taskId);
  }

  attachData(taskId: string, name: string, data: Buffer): TaskFiles {
    this.files.writeIn(this.store.task(taskId), name, data);
    return this.files.list(taskId);
  }

  addLink(taskId: string, link: TaskLink): TaskFiles {
    this.files.addLink(this.store.task(taskId), link);
    return this.files.list(taskId);
  }

  removeLink(taskId: string, url: string): TaskFiles {
    this.files.removeLink(this.store.task(taskId), url);
    return this.files.list(taskId);
  }

  async removeProject(projectId: string): Promise<void> {
    const tasks = this.store.snapshot().tasks.filter((t) => t.projectId === projectId);
    await Promise.all(tasks.map((t) => this.sessions.kill(t.id)));
    this.store.removeProject(projectId);
    for (const task of tasks) this.files.removeTask(task.id);
  }

  /**
   * On launch: reattach to task agents still running in tmux from a previous run of the app.
   * Running tasks whose session is gone finished while the app was closed, so they move to review.
   */
  async reconnect(): Promise<void> {
    const tmux = this.sessions.tmux;
    if (!tmux) return;
    const live = new Set(await tmux.listSessions());
    for (const task of this.store.snapshot().tasks) {
      if (live.has(task.id)) {
        this.sessions.reattach(task.id);
      } else {
        this.sessionEnded(task.id);
      }
    }
  }

  worktree(taskId: string): { path: string; base: string } {
    const task = this.store.task(taskId);
    if (!task.worktreePath) throw new Error("This task has not started yet, so it has no code to show.");
    return { path: task.worktreePath, base: this.store.project(task.projectId).baseBranch };
  }
}
