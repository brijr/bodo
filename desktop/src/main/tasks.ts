import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { basename, join } from "node:path";
import type { NewTaskInput, Project, Task, TaskStatus } from "@shared/types";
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

function taskInstructions(task: Task, project: Project): string {
  return [
    `You are working on this task for the "${project.name}" project: ${task.title}`,
    task.prompt && task.prompt !== task.title ? `\nDetails:\n${task.prompt}` : "",
    `\nYou are in a git worktree on branch ${task.branch}, created from ${project.baseBranch}.`,
    "Commit your work on this branch as you go. Do not push or open a pull request unless asked.",
    "If you need a decision from the user, post it to Bodo as needs-you with choices and a recommendation, then wait.",
  ].join("\n");
}

export class Tasks {
  constructor(
    private readonly store: Store,
    private readonly sessions: Sessions,
    private readonly worktreeRoot: string,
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
    this.sessions.spawn(task.id, {
      cwd: task.worktreePath ?? project.path,
      command: resuming ? "exec claude --continue" : 'exec claude "$BODO_TASK_PROMPT"',
      env: { BODO_TASK_PROMPT: taskInstructions(task, project) },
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
  }

  worktree(taskId: string): { path: string; base: string } {
    const task = this.store.task(taskId);
    if (!task.worktreePath) throw new Error("This task has not started yet, so it has no code to show.");
    return { path: task.worktreePath, base: this.store.project(task.projectId).baseBranch };
  }
}
