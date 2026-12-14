import { join } from "node:path";
import { mkdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { app, BrowserWindow, dialog, ipcMain, shell } from "electron";
import { PM_SESSION_ID, type NewTaskInput, type TaskLink, type TaskStatus } from "@shared/types";
import { answerQuestion, fetchQuestions } from "./bodo";
import { BodoFiles } from "./files";
import * as git from "./git";
import { Sessions } from "./sessions";
import { Store } from "./store";
import { PM_PROMPT, startTaskApi } from "./taskApi";
import { Tasks } from "./tasks";

let window: BrowserWindow | null = null;

const send = (channel: string, ...args: unknown[]): void => {
  if (window && !window.isDestroyed()) window.webContents.send(channel, ...args);
};

const store = new Store(join(app.getPath("userData"), "state.json"));
const sessions = new Sessions(
  (id, data) => send("session:data", id, data),
  (id) => {
    send("session:exit", id);
    if (id !== PM_SESSION_ID) tasks.sessionEnded(id);
  },
);
const files = new BodoFiles(join(app.getPath("userData"), "files"));
const tasks = new Tasks(store, sessions, join(app.getPath("userData"), "worktrees"), files);
store.onChange(() => send("state:changed"));

function safeRelative(path: string): string {
  if (path.startsWith("/") || path.split("/").includes("..")) throw new Error("Invalid path");
  return path;
}

function registerIpc(): void {
  ipcMain.handle("state:get", () => store.snapshot());
  ipcMain.handle("project:add", async () => {
    if (!window) return null;
    const picked = await dialog.showOpenDialog(window, { properties: ["openDirectory"], title: "Add a project folder" });
    const path = picked.filePaths[0];
    if (picked.canceled || !path) return null;
    return tasks.addProject(path);
  });
  ipcMain.handle("project:remove", (_e, projectId: string) => tasks.removeProject(projectId));
  ipcMain.handle("task:create", (_e, input: NewTaskInput) => tasks.create(input));
  ipcMain.handle("task:start", (_e, taskId: string) => tasks.start(taskId));
  ipcMain.handle("task:status", (_e, taskId: string, status: TaskStatus) => tasks.setStatus(taskId, status));
  ipcMain.handle("task:delete", (_e, taskId: string) => tasks.remove(taskId));
  ipcMain.handle("task:changes", (_e, taskId: string) => {
    const wt = tasks.worktree(taskId);
    return git.changes(wt.path, wt.base);
  });
  ipcMain.handle("task:diff", (_e, taskId: string, path: string) => {
    const wt = tasks.worktree(taskId);
    return git.fileDiff(wt.path, wt.base, safeRelative(path));
  });
  ipcMain.handle("task:files", (_e, taskId: string) => git.listFiles(tasks.worktree(taskId).path));
  ipcMain.handle("task:read", (_e, taskId: string, path: string) =>
    readFile(join(tasks.worktree(taskId).path, safeRelative(path)), "utf8"),
  );
  ipcMain.handle("task:search", (_e, taskId: string, query: string) => git.search(tasks.worktree(taskId).path, query));
  ipcMain.handle("attachments:list", (_e, taskId: string) => tasks.attachments(taskId));
  ipcMain.handle("attachments:add-files", async (_e, taskId: string) => {
    if (!window) return tasks.attachments(taskId);
    const picked = await dialog.showOpenDialog(window, { properties: ["openFile", "multiSelections"], title: "Attach files to task" });
    for (const path of picked.canceled ? [] : picked.filePaths) tasks.attachFile(taskId, path);
    return tasks.attachments(taskId);
  });
  ipcMain.handle("attachments:add-link", (_e, taskId: string, link: TaskLink) => tasks.addLink(taskId, link));
  ipcMain.handle("attachments:remove-link", (_e, taskId: string, url: string) => tasks.removeLink(taskId, url));
  ipcMain.handle("attachments:open-path", async (_e, path: string) => {
    if (!files.contains(path)) throw new Error("Only files inside the Bodo files folder can be opened");
    const failure = await shell.openPath(path);
    if (failure) throw new Error(failure);
  });
  ipcMain.handle("attachments:open-link", (_e, url: string) => {
    if (!/^https?:\/\//i.test(url)) throw new Error("Only http(s) links can be opened");
    return shell.openExternal(url);
  });
  ipcMain.handle("attachments:reveal", (_e, taskId: string) => shell.showItemInFolder(tasks.attachments(taskId).instructions));
  ipcMain.handle("questions:list", () => fetchQuestions());
  ipcMain.handle("questions:answer", (_e, id: string, message: string) => answerQuestion(id, message));
  ipcMain.handle("pm:ensure", () => {
    const pmDir = join(app.getPath("userData"), "pm");
    mkdirSync(pmDir, { recursive: true });
    sessions.spawn(PM_SESSION_ID, {
      cwd: pmDir,
      command: 'exec claude --append-system-prompt "$BODO_PM_PROMPT"',
      env: { BODO_PM_PROMPT: PM_PROMPT },
    });
  });
  ipcMain.handle("session:attach", (_e, id: string) => sessions.attach(id));
  ipcMain.on("session:write", (_e, id: string, data: string) => sessions.write(id, data));
  ipcMain.on("session:resize", (_e, id: string, cols: number, rows: number) => sessions.resize(id, cols, rows));
}

function createWindow(): void {
  window = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 960,
    minHeight: 600,
    backgroundColor: "#0b0b0b",
    titleBarStyle: "hiddenInset",
    trafficLightPosition: { x: 14, y: 13 },
    webPreferences: {
      preload: join(__dirname, "../preload/index.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("https://")) void shell.openExternal(url);
    return { action: "deny" };
  });
  if (process.env.ELECTRON_RENDERER_URL) void window.loadURL(process.env.ELECTRON_RENDERER_URL);
  else void window.loadFile(join(__dirname, "../renderer/index.html"));
  window.on("closed", () => {
    window = null;
  });
}

app.whenReady().then(() => {
  if (!app.isPackaged) app.dock?.setIcon(join(__dirname, "../../build/icon.png"));
  files.ensureShared();
  files.backfill(store.snapshot().tasks);
  registerIpc();
  startTaskApi(store, tasks);
  createWindow();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("before-quit", () => sessions.killAll());
app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
