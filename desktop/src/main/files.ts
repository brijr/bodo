import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, extname, isAbsolute, join, relative, resolve } from "node:path";
import type { Task, TaskFileContent, TaskFileEntry, TaskFiles, TaskLink } from "@shared/types";

export const INSTRUCTIONS_FILE = "instructions.md";
const LINKS_FILE = "links.json";
const RESERVED = new Set([INSTRUCTIONS_FILE, LINKS_FILE]);

const CLAUDE_MD_SEED = `# Bodo global instructions

Every task agent started by Bodo reads this file before it begins work.
Edit it to add rules, conventions, or context that should apply to all tasks.

- \`ai/\` holds notes and outputs written by agents.
- \`aidocs/\` holds reference docs for agents (specs, guides).
- \`tasks/<taskId>/\` holds each task's instructions.md, attachments, links.json and outputs.
`;

function instructionsFor(task: Task): string {
  const body = task.prompt && task.prompt !== task.title ? `\n${task.prompt}\n` : "";
  return `# ${task.title}\n${body}`;
}

/** Text beyond this is cut off in the in-app viewer. */
const TEXT_LIMIT = 2 * 1024 * 1024;
/** Images and PDFs larger than this are only offered in the default app. */
const BINARY_LIMIT = 50 * 1024 * 1024;

const IMAGE_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".avif": "image/avif",
};
const MARKDOWN_EXTS = new Set([".md", ".markdown", ".mdx"]);
/** Formats that are never shown as text even if their first bytes happen to decode. */
const BINARY_EXTS = new Set([".zip", ".gz", ".tgz", ".dmg", ".pkg", ".exe", ".docx", ".xlsx", ".pptx", ".key", ".pages", ".numbers", ".mp3", ".mp4", ".mov", ".wav", ".heic", ".tiff", ".sqlite"]);

function readHead(path: string, bytes: number): Buffer {
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(bytes);
    const read = readSync(fd, buffer, 0, bytes, 0);
    return buffer.subarray(0, read);
  } finally {
    closeSync(fd);
  }
}

/** Decode as UTF-8 text, or null when the bytes look binary. A multi-byte char cut at the end is tolerated. */
function decodeText(data: Buffer): string | null {
  if (data.subarray(0, 8192).includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(data, { stream: true });
  } catch {
    return null;
  }
}

/** Turn an arbitrary name into a safe single path segment. */
function safeName(name: string): string {
  const cleaned = basename(name).replace(/[\u0000-\u001f/\\:]/g, "_").trim();
  return cleaned && cleaned !== "." && cleaned !== ".." ? cleaned : "file";
}

/** Bodo's shared file system under userData/files. */
export class BodoFiles {
  constructor(readonly root: string) {}

  get claudeMd(): string {
    return join(this.root, "CLAUDE.md");
  }
  get aiDir(): string {
    return join(this.root, "ai");
  }
  get aiDocsDir(): string {
    return join(this.root, "aidocs");
  }

  ensureShared(): void {
    for (const dir of [this.root, this.aiDir, this.aiDocsDir, join(this.root, "tasks")]) mkdirSync(dir, { recursive: true });
    if (!existsSync(this.claudeMd)) writeFileSync(this.claudeMd, CLAUDE_MD_SEED);
  }

  taskDir(taskId: string): string {
    if (!/^[\w-]+$/.test(taskId)) throw new Error(`Invalid task id ${taskId}`);
    return join(this.root, "tasks", taskId);
  }

  /** Create the task folder and instructions.md (overwrites only when `force`). */
  ensureTask(task: Task, force = false): string {
    const dir = this.taskDir(task.id);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, INSTRUCTIONS_FILE);
    if (force || !existsSync(file)) writeFileSync(file, instructionsFor(task));
    return dir;
  }

  backfill(tasks: Task[]): void {
    for (const task of tasks) this.ensureTask(task);
  }

  removeTask(taskId: string): void {
    rmSync(this.taskDir(taskId), { recursive: true, force: true });
  }

  private readLinks(dir: string): TaskLink[] {
    const file = join(dir, LINKS_FILE);
    if (!existsSync(file)) return [];
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
      if (!Array.isArray(parsed)) return [];
      return parsed.filter(
        (l): l is TaskLink => typeof l === "object" && l !== null && typeof (l as TaskLink).url === "string",
      ).map((l) => ({ title: typeof l.title === "string" && l.title ? l.title : l.url, url: l.url }));
    } catch {
      return [];
    }
  }

  list(taskId: string): TaskFiles {
    const dir = this.taskDir(taskId);
    const files: TaskFileEntry[] = [];
    if (existsSync(dir)) {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (RESERVED.has(entry.name) || entry.name.startsWith(".")) continue;
        const path = join(dir, entry.name);
        files.push({ name: entry.isDirectory() ? `${entry.name}/` : entry.name, path, size: entry.isFile() ? statSync(path).size : 0 });
      }
    }
    files.sort((a, b) => a.name.localeCompare(b.name));
    const links = this.readLinks(dir);
    return { dir, instructions: join(dir, INSTRUCTIONS_FILE), files, links, count: files.length + links.length };
  }

  private freePath(dir: string, name: string): string {
    const safe = safeName(name);
    const ext = extname(safe);
    const stem = safe.slice(0, safe.length - ext.length);
    let candidate = safe;
    for (let i = 2; RESERVED.has(candidate) || existsSync(join(dir, candidate)); i++) candidate = `${stem} ${i}${ext}`;
    return join(dir, candidate);
  }

  copyIn(task: Task, sourcePath: string): string {
    if (!existsSync(sourcePath) || !statSync(sourcePath).isFile()) throw new Error(`${sourcePath} is not a file`);
    const target = this.freePath(this.ensureTask(task), basename(sourcePath));
    copyFileSync(sourcePath, target);
    return target;
  }

  writeIn(task: Task, name: string, data: Buffer): string {
    const target = this.freePath(this.ensureTask(task), name);
    writeFileSync(target, data);
    return target;
  }

  addLink(task: Task, link: TaskLink): void {
    const url = link.url.trim();
    if (!/^https?:\/\//i.test(url)) throw new Error("Links must start with http:// or https://");
    const dir = this.ensureTask(task);
    const links = this.readLinks(dir).filter((l) => l.url !== url);
    links.push({ title: link.title.trim() || url, url });
    writeFileSync(join(dir, LINKS_FILE), JSON.stringify(links, null, 2));
  }

  removeLink(task: Task, url: string): void {
    const dir = this.ensureTask(task);
    writeFileSync(join(dir, LINKS_FILE), JSON.stringify(this.readLinks(dir).filter((l) => l.url !== url), null, 2));
  }

  /** Read a file inside the Bodo files root for the in-app viewer. */
  read(path: string): TaskFileContent {
    if (!this.contains(path)) throw new Error("Only files inside the Bodo files folder can be viewed");
    const full = resolve(path);
    const stat = statSync(full);
    if (!stat.isFile()) throw new Error(`${basename(full)} is not a file`);
    const base = { name: basename(full), path: full, size: stat.size };
    const ext = extname(full).toLowerCase();

    const image = IMAGE_TYPES[ext];
    if (image || ext === ".pdf") {
      if (stat.size > BINARY_LIMIT) return { ...base, kind: "other", reason: "This file is too large to preview in Bodo." };
      const data = new Uint8Array(readFileSync(full));
      return image ? { ...base, kind: "image", mime: image, data } : { ...base, kind: "pdf", data };
    }
    if (BINARY_EXTS.has(ext)) return { ...base, kind: "other" };

    const text = decodeText(readHead(full, TEXT_LIMIT));
    if (text === null) return { ...base, kind: "other" };
    return { ...base, kind: "text", text, truncated: stat.size > TEXT_LIMIT, markdown: MARKDOWN_EXTS.has(ext) };
  }

  /** True when `path` is inside the Bodo files root (guards opening, viewing and revealing files). */
  contains(path: string): boolean {
    const rel = relative(this.root, resolve(path));
    return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
  }
}
