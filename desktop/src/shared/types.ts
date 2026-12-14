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
}

export interface AppState {
  projects: Project[];
  tasks: Task[];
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

export const PM_SESSION_ID = "pm";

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
  deleteTask(taskId: string): Promise<void>;
  changes(taskId: string): Promise<FileChange[]>;
  fileDiff(taskId: string, path: string): Promise<DiffLine[]>;
  listFiles(taskId: string): Promise<string[]>;
  readFile(taskId: string, path: string): Promise<string>;
  search(taskId: string, query: string): Promise<SearchHit[]>;
  questions(): Promise<Question[]>;
  answer(questionId: string, message: string): Promise<void>;
  ensurePmSession(): Promise<void>;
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
