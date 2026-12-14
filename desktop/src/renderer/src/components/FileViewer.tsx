import { useEffect, useMemo, useState, type MouseEvent, type ReactNode } from "react";
import DOMPurify from "dompurify";
import { marked } from "marked";
import type { TaskFileContent } from "@shared/types";
import { api, errorMessage } from "../api";
import { FileIcon } from "./Icons";

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** Large in-app viewer for a file in the Bodo files folder (markdown, text, images, PDF). */
export function FileViewer({ path, onClose }: { path: string; onClose: () => void }) {
  const [file, setFile] = useState<TaskFileContent | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [raw, setRaw] = useState(false);
  const name = path.split("/").pop() ?? path;

  useEffect(() => {
    setFile(null);
    setError(null);
    setRaw(false);
    api.readTaskPath(path).then(setFile).catch((e: unknown) => setError(errorMessage(e)));
  }, [path]);

  // Capture phase so Escape closes only the viewer, not the files popup underneath.
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  const run = (work: Promise<void>): void => {
    work.then(() => setError(null)).catch((e: unknown) => setError(errorMessage(e)));
  };

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div className="modal viewer" onMouseDown={(e) => e.stopPropagation()} role="dialog" aria-label={name}>
        <div className="row" style={{ gap: 8 }}>
          <FileIcon style={{ flexShrink: 0, color: "var(--muted)" }} />
          <h1 className="grow ellipsis" style={{ fontSize: 16 }} title={path}>
            {name}
          </h1>
          {file && <span className="dim" style={{ fontSize: 12 }}>{formatSize(file.size)}</span>}
          {file?.kind === "text" && file.markdown && (
            <button className="btn small ghost" onClick={() => setRaw((v) => !v)}>
              {raw ? "Formatted" : "Raw"}
            </button>
          )}
          <button className="btn small ghost" onClick={() => run(api.revealTaskPath(path))}>
            Reveal in Finder
          </button>
          <button className="btn small ghost" onClick={() => run(api.openTaskPath(path))}>
            Open in default app
          </button>
          <button className="btn small" onClick={onClose} title="Close (Esc)">
            Close
          </button>
        </div>
        {error && <div className="error">{error}</div>}
        <div className="viewer-body">{file ? <FileBody file={file} raw={raw} onOpen={() => run(api.openTaskPath(path))} /> : !error && <div className="dim viewer-empty">Loading…</div>}</div>
      </div>
    </div>
  );
}

function FileBody({ file, raw, onOpen }: { file: TaskFileContent; raw: boolean; onOpen: () => void }) {
  switch (file.kind) {
    case "text":
      return (
        <>
          {file.truncated && <div className="viewer-note">Showing the first 2 MB of {formatSize(file.size)}. Open in the default app to see all of it.</div>}
          {file.markdown && !raw ? <Markdown text={file.text} /> : <CodeLines text={file.text} />}
        </>
      );
    case "image":
      return <BlobView data={file.data} mime={file.mime} render={(url) => <img className="viewer-image" src={url} alt={file.name} />} />;
    case "pdf":
      return <BlobView data={file.data} mime="application/pdf" render={(url) => <iframe className="viewer-pdf" src={url} title={file.name} />} />;
    case "other":
      return (
        <div className="viewer-empty">
          <FileIcon size={32} style={{ color: "var(--muted)" }} />
          <div>{file.name}</div>
          <div className="dim" style={{ fontSize: 13 }}>
            {formatSize(file.size)} · {file.reason ?? "Bodo can't preview this kind of file."}
          </div>
          <button className="btn primary" onClick={onOpen}>
            Open in default app
          </button>
        </div>
      );
  }
}

/** Monospace lines with line numbers, styled like the file view in TaskView. */
function CodeLines({ text }: { text: string }) {
  const lines = useMemo(() => text.split("\n"), [text]);
  return (
    <div className="code">
      {lines.map((line, i) => (
        <div key={i} className="code-line">
          <span className="no">{i + 1}</span>
          <span className="sign" />
          <span>{line}</span>
        </div>
      ))}
    </div>
  );
}

function Markdown({ text }: { text: string }) {
  const html = useMemo(() => DOMPurify.sanitize(marked.parse(text, { async: false, gfm: true })), [text]);
  // Links open in the browser (http/https only); in-page anchors scroll; anything else is ignored.
  const onClick = (e: MouseEvent<HTMLDivElement>): void => {
    const link = (e.target as HTMLElement).closest("a");
    if (!link) return;
    const href = link.getAttribute("href") ?? "";
    if (href.startsWith("#")) return;
    e.preventDefault();
    if (/^https?:\/\//i.test(href)) void api.openLink(href).catch(() => undefined);
  };
  return <div className="markdown" onClick={onClick} dangerouslySetInnerHTML={{ __html: html }} />;
}

/** Hands `render` an object URL for the bytes, revoked when the view goes away. */
function BlobView({ data, mime, render }: { data: Uint8Array; mime: string; render: (url: string) => ReactNode }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    const next = URL.createObjectURL(new Blob([data as BlobPart], { type: mime }));
    setUrl(next);
    return () => URL.revokeObjectURL(next);
  }, [data, mime]);
  return url ? <>{render(url)}</> : null;
}
