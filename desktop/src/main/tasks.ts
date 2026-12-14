import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { basename, join } from "node:path";
import type { NewTaskInput, Project, Task, TaskFiles, TaskLink, TaskStatus } from "@shared/types";
import { type BodoFiles, INSTRUCTIONS_FILE } from "./files";
import * as git from "./git";
import type { Sessions } from "./sessions";
import type { Store } from "./store";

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
  ].join("\n");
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
    const taskDir = this.files.ensureTask(task);
    this.sessions.spawn(task.id, {
      cwd: task.worktreePath ?? project.path,
      command: resuming ? "exec claude --continue" : 'exec claude "$BODO_TASK_PROMPT"',
      env: {
        BODO_TASK_PROMPT: taskInstructions(task, project, this.files),
        BODO_FILES_DIR: this.files.root,
        BODO_TASK_DIR: taskDir,
      },
    });
    return this.store.updateTask(taskId, { status: "progress" });
  }

  setStatus(taskId: string, status: TaskStatus): Task {
    return this.store.updateTask(taskId, { status });
  }

  sessionEnded(taskId: string): void {
    const task = this.store.snapshot().tasks.find((t) => t.id === taskId);
    if (task?.status === "progress") this.store.updateTask(taskId, { status: "review" });
  }

  remove(taskId: string): void {
    this.sessions.kill(taskId);
    this.store.removeTask(taskId);
    this.files.removeTask(taskId);
  }

  removeProject(projectId: string): void {
    const doomed = this.store.snapshot().tasks.filter((t) => t.projectId === projectId);
    for (const task of doomed) this.sessions.kill(task.id);
    this.store.removeProject(projectId);
    for (const task of doomed) this.files.removeTask(task.id);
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

  worktree(taskId: string): { path: string; base: string } {
    const task = this.store.task(taskId);
    if (!task.worktreePath) throw new Error("This task has not started yet, so it has no code to show.");
    return { path: task.worktreePath, base: this.store.project(task.projectId).baseBranch };
  }
}
