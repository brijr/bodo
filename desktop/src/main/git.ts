import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { DiffLine, FileChange, FileStatus, SearchHit } from "@shared/types";

const run = promisify(execFile);
const MAX_BUFFER = 32 * 1024 * 1024;

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await run("git", args, { cwd, maxBuffer: MAX_BUFFER });
  return stdout;
}

export async function isRepo(path: string): Promise<boolean> {
  try {
    return (await git(path, ["rev-parse", "--is-inside-work-tree"])).trim() === "true";
  } catch {
    return false;
  }
}

export async function detectBaseBranch(repo: string): Promise<string> {
  try {
    const ref = (await git(repo, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"])).trim();
    return ref.replace(/^origin\//, "");
  } catch {
    return (await git(repo, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
  }
}

export async function addWorktree(repo: string, worktreePath: string, branch: string, base: string): Promise<void> {
  await git(repo, ["worktree", "add", "-b", branch, worktreePath, base]);
}

async function mergeBase(worktree: string, base: string): Promise<string> {
  for (const ref of [`origin/${base}`, base]) {
    try {
      return (await git(worktree, ["merge-base", "HEAD", ref])).trim();
    } catch {
      continue;
    }
  }
  return "HEAD";
}

function toLines(text: string): string[] {
  if (text.length === 0) return [];
  return text.replace(/\n$/, "").split("\n");
}

async function untracked(worktree: string): Promise<string[]> {
  const out = await git(worktree, ["ls-files", "--others", "--exclude-standard"]);
  return out.split("\n").filter(Boolean);
}

async function countLines(path: string): Promise<number> {
  try {
    return toLines(await readFile(path, "utf8")).length;
  } catch {
    return 0;
  }
}

export async function changes(worktree: string, base: string): Promise<FileChange[]> {
  const from = await mergeBase(worktree, base);
  const [numstat, nameStatus, newFiles] = await Promise.all([
    git(worktree, ["diff", "--numstat", from]),
    git(worktree, ["diff", "--name-status", from]),
    untracked(worktree),
  ]);
  const counts = new Map<string, { additions: number; deletions: number }>();
  for (const line of numstat.split("\n").filter(Boolean)) {
    const [add, del, ...rest] = line.split("\t");
    counts.set(rest.join("\t"), { additions: Number(add) || 0, deletions: Number(del) || 0 });
  }
  const result: FileChange[] = [];
  for (const line of nameStatus.split("\n").filter(Boolean)) {
    const parts = line.split("\t");
    const code = (parts[0] ?? "M").charAt(0) as FileStatus;
    const path = parts[parts.length - 1] ?? "";
    const count = counts.get(path) ?? { additions: 0, deletions: 0 };
    result.push({ path, status: code === "R" ? "R" : code === "A" ? "A" : code === "D" ? "D" : "M", ...count });
  }
  for (const path of newFiles) {
    result.push({ path, status: "A", additions: await countLines(join(worktree, path)), deletions: 0 });
  }
  return result.sort((a, b) => a.path.localeCompare(b.path));
}

function parseUnified(diff: string): DiffLine[] {
  const lines: DiffLine[] = [];
  let oldNo = 0;
  let newNo = 0;
  for (const raw of diff.split("\n")) {
    const hunk = raw.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/);
    if (hunk) {
      oldNo = Number(hunk[1]);
      newNo = Number(hunk[2]);
      lines.push({ kind: "hunk", oldNo: null, newNo: null, text: raw });
      continue;
    }
    if (lines.length === 0) continue;
    if (raw.startsWith("+")) lines.push({ kind: "add", oldNo: null, newNo: newNo++, text: raw.slice(1) });
    else if (raw.startsWith("-")) lines.push({ kind: "del", oldNo: oldNo++, newNo: null, text: raw.slice(1) });
    else if (raw.startsWith(" ")) lines.push({ kind: "ctx", oldNo: oldNo++, newNo: newNo++, text: raw.slice(1) });
  }
  return lines;
}

export async function fileDiff(worktree: string, base: string, path: string): Promise<DiffLine[]> {
  const newFiles = await untracked(worktree);
  if (newFiles.includes(path)) {
    const text = await readFile(join(worktree, path), "utf8");
    return toLines(text).map((line, i) => ({ kind: "add", oldNo: null, newNo: i + 1, text: line }));
  }
  const from = await mergeBase(worktree, base);
  return parseUnified(await git(worktree, ["diff", from, "--", path]));
}

export async function listFiles(worktree: string): Promise<string[]> {
  const [tracked, newFiles] = await Promise.all([git(worktree, ["ls-files"]), untracked(worktree)]);
  return [...tracked.split("\n").filter(Boolean), ...newFiles].sort();
}

export async function search(worktree: string, query: string): Promise<SearchHit[]> {
  if (!query.trim()) return [];
  try {
    const out = await git(worktree, ["grep", "-n", "-I", "-F", "--untracked", "-e", query]);
    return out
      .split("\n")
      .filter(Boolean)
      .slice(0, 300)
      .map((line) => {
        const first = line.indexOf(":");
        const second = line.indexOf(":", first + 1);
        return { path: line.slice(0, first), line: Number(line.slice(first + 1, second)), text: line.slice(second + 1) };
      });
  } catch {
    return [];
  }
}
