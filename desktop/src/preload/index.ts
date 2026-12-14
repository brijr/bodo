import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from "electron";
import type { BodoApi } from "@shared/types";

function subscribe<Args extends unknown[]>(channel: string, listener: (...args: Args) => void): () => void {
  const handler = (_event: IpcRendererEvent, ...args: unknown[]): void => listener(...(args as Args));
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
}

const api: BodoApi = {
  getState: () => ipcRenderer.invoke("state:get"),
  addProject: () => ipcRenderer.invoke("project:add"),
  removeProject: (projectId) => ipcRenderer.invoke("project:remove", projectId),
  createTask: (input) => ipcRenderer.invoke("task:create", input),
  startTask: (taskId) => ipcRenderer.invoke("task:start", taskId),
  setTaskStatus: (taskId, status) => ipcRenderer.invoke("task:status", taskId, status),
  setTaskArchived: (taskId, archived) => ipcRenderer.invoke("task:archive", taskId, archived),
  deleteTask: (taskId) => ipcRenderer.invoke("task:delete", taskId),
  changes: (taskId) => ipcRenderer.invoke("task:changes", taskId),
  fileDiff: (taskId, path) => ipcRenderer.invoke("task:diff", taskId, path),
  listFiles: (taskId) => ipcRenderer.invoke("task:files", taskId),
  readFile: (taskId, path) => ipcRenderer.invoke("task:read", taskId, path),
  search: (taskId, query) => ipcRenderer.invoke("task:search", taskId, query),
  taskAttachments: (taskId) => ipcRenderer.invoke("attachments:list", taskId),
  attachFiles: (taskId) => ipcRenderer.invoke("attachments:add-files", taskId),
  addTaskLink: (taskId, link) => ipcRenderer.invoke("attachments:add-link", taskId, link),
  removeTaskLink: (taskId, url) => ipcRenderer.invoke("attachments:remove-link", taskId, url),
  openTaskPath: (path) => ipcRenderer.invoke("attachments:open-path", path),
  readTaskPath: (path) => ipcRenderer.invoke("attachments:read-path", path),
  revealTaskPath: (path) => ipcRenderer.invoke("attachments:reveal-path", path),
  openLink: (url) => ipcRenderer.invoke("attachments:open-link", url),
  revealTaskFolder: (taskId) => ipcRenderer.invoke("attachments:reveal", taskId),
  questions: () => ipcRenderer.invoke("questions:list"),
  answer: (questionId, message) => ipcRenderer.invoke("questions:answer", questionId, message),
  ensurePmSession: () => ipcRenderer.invoke("pm:ensure"),
  tmuxStatus: () => ipcRenderer.invoke("tmux:status"),
  attachSession: (sessionId) => ipcRenderer.invoke("session:attach", sessionId),
  writeSession: (sessionId, data) => ipcRenderer.send("session:write", sessionId, data),
  resizeSession: (sessionId, cols, rows) => ipcRenderer.send("session:resize", sessionId, cols, rows),
  pathForFile: (file) => webUtils.getPathForFile(file),
  saveClipboardImage: () => ipcRenderer.invoke("clipboard:save-image"),
  onSessionData: (listener) => subscribe<[string, string]>("session:data", listener),
  onSessionExit: (listener) => subscribe<[string]>("session:exit", listener),
  onStateChanged: (listener) => subscribe<[]>("state:changed", listener),
  onUpdateReady: (listener) => subscribe<[]>("app:update-ready", listener),
  restartApp: () => ipcRenderer.send("app:restart"),
};

contextBridge.exposeInMainWorld("bodo", api);
