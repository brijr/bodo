import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Agent, AppState, Project, Task } from "@shared/types";

const PROJECT_COLORS = ["#6fa8ff", "#4cd08a", "#e8b04a", "#b78cff", "#ff8a7f", "#5fd4d4", "#a0a0a0"];

export class Store {
  private state: AppState;
  private listeners = new Set<() => void>();

  constructor(private readonly file: string) {
    this.state = this.load();
  }

  private load(): AppState {
    if (!existsSync(this.file)) return { projects: [], tasks: [], agents: [] };
    const parsed = JSON.parse(readFileSync(this.file, "utf8")) as Partial<AppState>;
    return { projects: parsed.projects ?? [], tasks: parsed.tasks ?? [], agents: parsed.agents ?? [] };
  }

  private save(): void {
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.state, null, 2));
    renameSync(tmp, this.file);
    for (const listener of this.listeners) listener();
  }

  onChange(listener: () => void): void {
    this.listeners.add(listener);
  }

  snapshot(): AppState {
    return structuredClone(this.state);
  }

  nextColor(): string {
    return PROJECT_COLORS[this.state.projects.length % PROJECT_COLORS.length] ?? "#a0a0a0";
  }

  project(id: string): Project {
    const project = this.state.projects.find((p) => p.id === id);
    if (!project) throw new Error(`Unknown project ${id}`);
    return project;
  }

  task(id: string): Task {
    const task = this.state.tasks.find((t) => t.id === id);
    if (!task) throw new Error(`Unknown task ${id}`);
    return task;
  }

  addProject(project: Project): void {
    this.state.projects.push(project);
    this.save();
  }

  removeProject(id: string): void {
    this.state.projects = this.state.projects.filter((p) => p.id !== id);
    this.state.tasks = this.state.tasks.filter((t) => t.projectId !== id);
    this.save();
  }

  agent(id: string): Agent {
    const agent = this.state.agents.find((a) => a.id === id);
    if (!agent) throw new Error(`Unknown agent ${id}`);
    return agent;
  }

  /** Adds any of these agents that are missing (by id); existing ones are left as the user has them. */
  seedAgents(agents: Agent[]): void {
    const missing = agents.filter((a) => !this.state.agents.some((existing) => existing.id === a.id));
    if (!missing.length) return;
    this.state.agents.push(...missing);
    this.save();
  }

  addTask(task: Task): void {
    this.state.tasks.push(task);
    this.save();
  }

  /** Pass touch: false to leave updatedAt alone (e.g. archiving should keep the done date). */
  updateTask(id: string, patch: Partial<Task>, { touch = true }: { touch?: boolean } = {}): Task {
    const task = this.task(id);
    Object.assign(task, patch, touch ? { updatedAt: new Date().toISOString() } : {});
    this.save();
    return structuredClone(task);
  }

  removeTask(id: string): void {
    this.state.tasks = this.state.tasks.filter((t) => t.id !== id);
    this.save();
  }
}
