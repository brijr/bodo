import { useCallback, useEffect, useState } from "react";
import type { Task, TaskFiles } from "@shared/types";
import { api, errorMessage } from "../api";
import { FileViewer, formatSize } from "./FileViewer";
import { FileIcon, LinkIcon } from "./Icons";

/** File icon button with an attachment count badge; opens the task files popup. */
export function TaskFilesButton({ task }: { task: Task }) {
  const [files, setFiles] = useState<TaskFiles | null>(null);
  const [open, setOpen] = useState(false);

  const load = useCallback(() => {
    api.taskAttachments(task.id).then(setFiles).catch(() => setFiles(null));
  }, [task.id]);

  // Reload when the task changes (agents may drop outputs into the folder) and when the popup closes.
  useEffect(load, [load, task.updatedAt, open]);

  const count = files?.count ?? 0;
  return (
    <>
        <button
          className="btn small icon-btn"
          title={count ? `Task files (${count})` : "Task files"}
          aria-label="Task files"
          onClick={() => setOpen(true)}
        >
          <FileIcon />
          {count > 0 && <span className="count">{count}</span>}
        </button>
        {open && <TaskFilesModal task={task} initial={files} onClose={() => setOpen(false)} />}
    </>
  );
}

function TaskFilesModal({ task, initial, onClose }: { task: Task; initial: TaskFiles | null; onClose: () => void }) {
  const [files, setFiles] = useState<TaskFiles | null>(initial);
  const [error, setError] = useState<string | null>(null);
  const [addingLink, setAddingLink] = useState(false);
  const [linkTitle, setLinkTitle] = useState("");
  const [linkUrl, setLinkUrl] = useState("");
  const [viewing, setViewing] = useState<string | null>(null);
  const closeViewer = useCallback(() => setViewing(null), []);

  const run = (work: Promise<TaskFiles | void>): void => {
    work
      .then((result) => {
        if (result) setFiles(result);
        setError(null);
      })
      .catch((e: unknown) => setError(errorMessage(e)));
  };

  useEffect(() => run(api.taskAttachments(task.id)), [task.id]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const addLink = (): void => {
    if (!linkUrl.trim()) return;
    run(
      api.addTaskLink(task.id, { title: linkTitle, url: linkUrl }).then((result) => {
        setLinkTitle("");
        setLinkUrl("");
        setAddingLink(false);
        return result;
      }),
    );
  };

  return (
    <>
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div className="modal" onMouseDown={(e) => e.stopPropagation()} role="dialog" aria-label="Task files">
        <div className="row" style={{ gap: 10 }}>
          <h1 className="grow ellipsis" style={{ fontSize: 18 }}>
            Files · {task.title}
          </h1>
          <button className="btn small ghost" onClick={() => run(api.revealTaskFolder(task.id))}>
            Reveal in Finder
          </button>
        </div>

        <div className="files-list">
          {files && (
            <div className="files-row">
              <button className="open" onClick={() => setViewing(files.instructions)}>
                <FileIcon style={{ flexShrink: 0, color: "var(--muted)" }} />
                <span className="ellipsis mono">instructions.md</span>
              </button>
            </div>
          )}
          <div className="files-heading">Attached files</div>
          {files?.files.length ? (
            files.files.map((file) => (
              <div key={file.path} className="files-row">
                <button className="open" onClick={() => (file.name.endsWith("/") ? run(api.openTaskPath(file.path)) : setViewing(file.path))} title={file.path}>
                  <FileIcon style={{ flexShrink: 0, color: "var(--muted)" }} />
                  <span className="ellipsis">{file.name}</span>
                </button>
                {!file.name.endsWith("/") && <span className="dim" style={{ fontSize: 12 }}>{formatSize(file.size)}</span>}
              </div>
            ))
          ) : (
            <div className="files-row dim" style={{ fontSize: 13 }}>No files yet</div>
          )}
          <div className="files-heading">Links</div>
          {files?.links.length ? (
            files.links.map((link) => (
              <div key={link.url} className="files-row">
                <button className="open" onClick={() => run(api.openLink(link.url))} title={link.url}>
                  <LinkIcon style={{ flexShrink: 0, color: "var(--muted)" }} />
                  <span className="ellipsis">{link.title}</span>
                  {link.title !== link.url && (
                    <span className="dim ellipsis" style={{ fontSize: 12 }}>
                      {link.url}
                    </span>
                  )}
                </button>
                <button className="btn small ghost" title="Remove link" onClick={() => run(api.removeTaskLink(task.id, link.url))}>
                  Remove
                </button>
              </div>
            ))
          ) : (
            <div className="files-row dim" style={{ fontSize: 13 }}>No links yet</div>
          )}
        </div>

        {addingLink && (
          <form
            className="link-form"
            onSubmit={(e) => {
              e.preventDefault();
              addLink();
            }}
          >
            <input style={{ flex: 1 }} value={linkTitle} onChange={(e) => setLinkTitle(e.target.value)} placeholder="Title (optional)" />
            <input autoFocus style={{ flex: 2 }} value={linkUrl} onChange={(e) => setLinkUrl(e.target.value)} placeholder="https://…" />
            <button type="submit" className="btn small primary" disabled={!linkUrl.trim()}>
              Add
            </button>
          </form>
        )}

        {error && <div className="error">{error}</div>}

        <div className="row" style={{ gap: 8, justifyContent: "flex-end" }}>
          <button className="btn ghost" onClick={onClose}>
            Close
          </button>
          <button className="btn" onClick={() => setAddingLink((v) => !v)}>
            Add link
          </button>
          <button className="btn primary" onClick={() => run(api.attachFiles(task.id))}>
            Add file
          </button>
        </div>
      </div>
    </div>
    {viewing && <FileViewer path={viewing} onClose={closeViewer} />}
    </>
  );
}
