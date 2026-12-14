export type TaskStatus = "todo" | "progress" | "review" | "done";

export interface Project {
  id: string;
  name: string;
  path: string;
  color: string;
  baseBranch: string;
}

export interface Task {
  id: string;
  projectId: string;
  title: string;
  prompt: string;
  status: TaskStatus;
  branch: string | null;
  worktreePath: string | null;
  /** A running agent stopped to ask a question or is waiting on a permission prompt. */
  waitingForUser?: boolean;
  createdAt: string;
  updatedAt: string;
  /** Set when a done task is removed from the board. The task, its branch and worktree are kept as history. */
  archivedAt?: string;
}

/** A standing role agent (PM, Pirawna Ops, ...) that lives outside any task. */
export interface Agent {
  id: string;
  name: string;
  description: string;
  color: string;
  builtIn: boolean;
}

/** Runtime state of a standing agent (not persisted). */
export interface AgentStatus {
  running: boolean;
  /** The agent stopped and is waiting on the user. */
  waitingForUser: boolean;
}

export interface AppState {
  projects: Project[];
  tasks: Task[];
  agents: Agent[];
}

export interface Question {
  id: string;
  agent: string;
  repo: string | null;
  branch: string | null;
  message: string;
  choices: string[];
  recommended: string | null;
  createdAt: string;
}

export type FileStatus = "A" | "M" | "D" | "R";

export interface FileChange {
  path: string;
  status: FileStatus;
  additions: number;
  deletions: number;
}

export interface DiffLine {
  kind: "add" | "del" | "ctx" | "hunk";
  oldNo: number | null;
  newNo: number | null;
  text: string;
}

export interface SearchHit {
  path: string;
  line: number;
  text: string;
}

export interface NewTaskInput {
  projectId: string;
  title: string;
  prompt?: string;
  start?: boolean;
}

export interface TaskLink {
  title: string;
  url: string;
}

export interface TaskFileEntry {
  name: string;
  path: string;
  size: number;
}

export interface TaskFiles {
  dir: string;
  instructions: string;
  files: TaskFileEntry[];
  links: TaskLink[];
  /** Attached files plus links (instructions.md and links.json are not counted). */
  count: number;
}

export const PM_AGENT_ID = "pm";
export const PM_SESSION_ID = "pm";

/** Terminal session id for a standing agent. The PM keeps "pm" for compatibility. */
export function agentSessionId(agentId: string): string {
  return agentId === PM_AGENT_ID ? PM_SESSION_ID : `agent:${agentId}`;
}

/** True for standing agent sessions (never task sessions). */
export function isAgentSession(sessionId: string): boolean {
  return sessionId === PM_SESSION_ID || sessionId.startsWith("agent:");
}

export interface TmuxStatus {
  available: boolean;
  installCommand: string;
}

export interface BodoApi {
  getState(): Promise<AppState>;
  addProject(): Promise<Project | null>;
  removeProject(projectId: string): Promise<void>;
  createTask(input: NewTaskInput): Promise<Task>;
  startTask(taskId: string): Promise<Task>;
  setTaskStatus(taskId: string, status: TaskStatus): Promise<Task>;
  setTaskArchived(taskId: string, archived: boolean): Promise<Task>;
  deleteTask(taskId: string): Promise<void>;
  changes(taskId: string): Promise<FileChange[]>;
  fileDiff(taskId: string, path: string): Promise<DiffLine[]>;
  listFiles(taskId: string): Promise<string[]>;
  readFile(taskId: string, path: string): Promise<string>;
  search(taskId: string, query: string): Promise<SearchHit[]>;
  taskAttachments(taskId: string): Promise<TaskFiles>;
  attachFiles(taskId: string): Promise<TaskFiles>;
  addTaskLink(taskId: string, link: TaskLink): Promise<TaskFiles>;
  removeTaskLink(taskId: string, url: string): Promise<TaskFiles>;
  openTaskPath(path: string): Promise<void>;
  openLink(url: string): Promise<void>;
  revealTaskFolder(taskId: string): Promise<void>;
  questions(): Promise<Question[]>;
  answer(questionId: string, message: string): Promise<void>;
  ensurePmSession(): Promise<void>;
  /** Starts the standing agent's session if it is not running. */
  ensureAgentSession(agentId: string): Promise<void>;
  agentStatus(): Promise<Record<string, AgentStatus>>;
  tmuxStatus(): Promise<TmuxStatus>;
  attachSession(sessionId: string): Promise<{ buffer: string; running: boolean }>;
  writeSession(sessionId: string, data: string): void;
  resizeSession(sessionId: string, cols: number, rows: number): void;
  pathForFile(file: File): string;
  saveClipboardImage(): Promise<string | null>;
  onSessionData(listener: (sessionId: string, data: string) => void): () => void;
  onSessionExit(listener: (sessionId: string) => void): () => void;
  onStateChanged(listener: () => void): () => void;
  /** Fires when a newer build of Bodo is on disk than the one running. */
  onUpdateReady(listener: () => void): () => void;
  restartApp(): void;
}
