import { useEffect, useMemo, useRef, useState } from "react";
import type { DiffLine, FileChange, Project, SearchHit, Task } from "@shared/types";
import { api, errorMessage } from "../api";
import { BranchIcon, ChevronIcon, FilesIcon, SearchIcon } from "./Icons";
import { TaskActions, type TaskHandlers } from "./TaskActions";

type Panel = "files" | "search" | "changes";

interface Props {
  task: Task;
  project: Project;
  backLabel: string;
  onBack: () => void;
  handlers: TaskHandlers;
}

const STATUS_STYLE: Record<Task["status"], [string, string, string]> = {
  todo: ["To do", "#1f1f1f", "var(--muted)"],
  progress: ["Running", "rgba(76,208,138,0.14)", "var(--green)"],
  review: ["Ready for review", "rgba(111,168,255,0.14)", "var(--blue)"],
  done: ["Done", "#1f1f1f", "var(--muted)"],
};

interface TreeNode {
  name: string;
  path: string;
  children: Map<string, TreeNode>;
  isFile: boolean;
}

function buildTree(paths: string[]): TreeNode {
  const root: TreeNode = { name: "", path: "", children: new Map(), isFile: false };
  for (const path of paths) {
    let node = root;
    const parts = path.split("/");
    parts.forEach((part, i) => {
      const childPath = parts.slice(0, i + 1).join("/");
      let child = node.children.get(part);
      if (!child) {
        child = { name: part, path: childPath, children: new Map(), isFile: i === parts.length - 1 };
        node.children.set(part, child);
      }
      node = child;
    });
  }
  return root;
}

function sortedChildren(node: TreeNode): TreeNode[] {
  return [...node.children.values()].sort((a, b) => (a.isFile === b.isFile ? a.name.localeCompare(b.name) : a.isFile ? 1 : -1));
}

function parentDirs(path: string): string[] {
  const parts = path.split("/");
  return parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join("/"));
}

function splitPath(path: string): { name: string; dir: string } {
  const i = path.lastIndexOf("/");
  return { name: path.slice(i + 1), dir: i > 0 ? path.slice(0, i) : "" };
}

export function TaskView({ task, project, backLabel, onBack, handlers }: Props) {
  const [panel, setPanel] = useState<Panel>("changes");
  const [changes, setChanges] = useState<FileChange[]>([]);
  const [files, setFiles] = useState<string[]>([]);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [selected, setSelected] = useState<string | null>(null);
  const [focusLine, setFocusLine] = useState<number | null>(null);
  const [diff, setDiff] = useState<DiffLine[] | null>(null);
  const [content, setContent] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [error, setError] = useState<string | null>(null);
  const focusRef = useRef<HTMLDivElement>(null);

  const changedByPath = useMemo(() => new Map(changes.map((c) => [c.path, c])), [changes]);

  useEffect(() => {
    let cancelled = false;
    const load = (): void => {
      api
        .changes(task.id)
        .then((next) => {
          if (cancelled) return;
          setChanges(next);
          setError(null);
          setSelected((current) => current ?? next[0]?.path ?? null);
        })
        .catch((e: unknown) => !cancelled && setError(errorMessage(e)));
    };
    load();
    const timer = window.setInterval(load, 3000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [task.id]);

  useEffect(() => {
    if (panel !== "files") return;
    void api.listFiles(task.id).then((list) => {
      setFiles(list);
      setExpanded((prev) => new Set([...prev, ...changes.flatMap((c) => parentDirs(c.path))]));
    });
  }, [panel, task.id, changes]);

  const selectedChange = selected ? changedByPath.get(selected) : undefined;
  const changeKey = selectedChange ? `${selectedChange.additions}-${selectedChange.deletions}` : "";

  useEffect(() => {
    if (!selected) {
      setDiff(null);
      setContent(null);
      return;
    }
    let cancelled = false;
    if (changedByPath.has(selected) && focusLine === null) {
      void api.fileDiff(task.id, selected).then((lines) => {
        if (cancelled) return;
        setDiff(lines);
        setContent(null);
      });
    } else {
      void api
        .readFile(task.id, selected)
        .then((text) => {
          if (cancelled) return;
          setContent(text);
          setDiff(null);
        })
        .catch((e: unknown) => !cancelled && setError(errorMessage(e)));
    }
    return () => {
      cancelled = true;
    };
  }, [selected, focusLine, task.id, changeKey, changedByPath]);

  useEffect(() => {
    focusRef.current?.scrollIntoView({ block: "center" });
  }, [content, focusLine]);

  const open = (path: string, line: number | null = null): void => {
    setSelected(path);
    setFocusLine(line);
  };

  const runSearch = (e: React.FormEvent): void => {
    e.preventDefault();
    void api.search(task.id, query).then(setHits);
  };

  const tree = useMemo(() => buildTree(files), [files]);
  const totals = changes.reduce((acc, c) => ({ add: acc.add + c.additions, del: acc.del + c.deletions }), { add: 0, del: 0 });
  const [statusLabel, statusBg, statusFg] = STATUS_STYLE[task.status];

  const renderTree = (node: TreeNode, depth: number): React.ReactNode =>
    sortedChildren(node).map((child) => {
      const change = changedByPath.get(child.path);
      const isOpen = expanded.has(child.path);
      return (
        <div key={child.path}>
          <button
            className={`tree-row ${selected === child.path ? "selected" : ""}`}
            style={{ paddingLeft: 12 + depth * 14, color: change ? "var(--fg)" : undefined }}
            onClick={() => {
              if (child.isFile) open(child.path);
              else {
                const next = new Set(expanded);
                if (isOpen) next.delete(child.path);
                else next.add(child.path);
                setExpanded(next);
              }
            }}
          >
            {!child.isFile && <ChevronIcon open={isOpen} style={{ width: 12, height: 12 }} />}
            <span className="grow ellipsis">{child.name}</span>
            {change && <span className={`status-${change.status}`} style={{ fontSize: 11, fontWeight: 600 }}>{change.status}</span>}
          </button>
          {!child.isFile && isOpen && renderTree(child, depth + 1)}
        </div>
      );
    });

  const { name, dir } = selected ? splitPath(selected) : { name: "", dir: "" };

  return (
    <div className="taskview">
      <div className="taskview-head">
        <button className="btn" onClick={onBack}>
          ← {backLabel}
        </button>
        <h1 style={{ fontSize: 18, userSelect: "text" }}>{task.title}</h1>
        <span className="row muted" style={{ gap: 6, fontSize: 12 }}>
          <span className="swatch" style={{ background: project.color, width: 8, height: 8 }} />
          {project.name}
        </span>
        <span className="chip">
          <BranchIcon />
          {task.branch}
        </span>
        <span className="pill" style={{ background: statusBg, color: statusFg }}>
          {statusLabel}
        </span>
        <span className="grow" />
        <span className="muted" style={{ fontSize: 12 }}>
          {changes.length} files · <span style={{ color: "var(--green)" }}>+{totals.add}</span>{" "}
          <span style={{ color: "var(--red)" }}>−{totals.del}</span>
        </span>
        <TaskActions task={task} handlers={handlers} showView={false} />
      </div>

      <div className="row grow" style={{ minHeight: 0, alignItems: "stretch" }}>
        <div className="explorer">
          <div className="explorer-tabs">
            <button aria-label="Files" className={`explorer-tab ${panel === "files" ? "active" : ""}`} onClick={() => setPanel("files")}>
              <FilesIcon />
            </button>
            <button aria-label="Search" className={`explorer-tab ${panel === "search" ? "active" : ""}`} onClick={() => setPanel("search")}>
              <SearchIcon />
            </button>
            <button aria-label="Changes" className={`explorer-tab ${panel === "changes" ? "active" : ""}`} onClick={() => setPanel("changes")}>
              <BranchIcon size={20} strokeWidth={1.7} />
            </button>
          </div>
          <div className="explorer-title">{panel === "files" ? "Explorer" : panel === "search" ? "Search" : "Changes"}</div>
          <div className="explorer-list">
            {panel === "files" && renderTree(tree, 0)}
            {panel === "changes" &&
              (changes.length === 0 ? (
                <div className="dim" style={{ padding: "4px 14px", fontSize: 13 }}>
                  No changes yet.
                </div>
              ) : (
                changes.map((c) => {
                  const parts = splitPath(c.path);
                  return (
                    <button key={c.path} className={`tree-row ${selected === c.path ? "selected" : ""}`} style={{ padding: "6px 14px" }} onClick={() => open(c.path)}>
                      <span className="stack grow" style={{ minWidth: 0 }}>
                        <span className="ellipsis" style={{ color: "var(--fg)" }}>{parts.name}</span>
                        <span className="ellipsis dim" style={{ fontSize: 11 }}>{parts.dir}</span>
                      </span>
                      <span style={{ fontSize: 11, color: "var(--green)" }}>+{c.additions}</span>
                      <span style={{ fontSize: 11, color: "var(--red)" }}>−{c.deletions}</span>
                      <span className={`status-${c.status}`} style={{ fontSize: 11, fontWeight: 600, width: 10 }}>{c.status}</span>
                    </button>
                  );
                })
              ))}
            {panel === "search" && (
              <div className="stack" style={{ gap: 6 }}>
                <form onSubmit={runSearch} style={{ padding: "0 12px" }}>
                  <input className="reply-input" style={{ width: "100%" }} aria-label="Search this branch" placeholder="Search this branch" value={query} onChange={(e) => setQuery(e.target.value)} />
                </form>
                {hits.map((hit) => (
                  <button key={`${hit.path}:${hit.line}`} className="tree-row" style={{ padding: "4px 14px", alignItems: "flex-start" }} onClick={() => open(hit.path, hit.line)}>
                    <span className="stack grow" style={{ minWidth: 0 }}>
                      <span className="ellipsis" style={{ fontSize: 12 }}>
                        {splitPath(hit.path).name}
                        <span className="dim">:{hit.line}</span>
                      </span>
                      <span className="ellipsis dim mono" style={{ fontSize: 11 }}>{hit.text.trim()}</span>
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>

        <div className="editor">
          <div className="editor-head">
            <span>{name}</span>
            <span className="dim" style={{ fontSize: 12 }}>{dir}</span>
            <span className="grow" />
            <span className="muted" style={{ fontSize: 12 }}>
              {diff ? (selectedChange?.status === "A" ? "New file" : "Changes") : content !== null ? "File" : ""}
            </span>
          </div>
          {error && <div className="error" style={{ padding: "10px 14px" }}>{error}</div>}
          <div className="code">
            {diff?.map((line, i) => (
              <div key={i} className={`code-line ${line.kind}`}>
                <span className="no">{line.kind === "hunk" ? "" : (line.newNo ?? line.oldNo)}</span>
                <span className="sign">{line.kind === "add" ? "+" : line.kind === "del" ? "−" : ""}</span>
                <span>{line.text}</span>
              </div>
            ))}
            {content !== null &&
              content.split("\n").map((text, i) => (
                <div key={i} ref={focusLine === i + 1 ? focusRef : undefined} className="code-line" style={focusLine === i + 1 ? { background: "rgba(232,176,74,0.15)" } : undefined}>
                  <span className="no">{i + 1}</span>
                  <span className="sign" />
                  <span>{text}</span>
                </div>
              ))}
          </div>
        </div>
      </div>
    </div>
  );
}
