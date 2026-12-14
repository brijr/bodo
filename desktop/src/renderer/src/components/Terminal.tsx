import { useEffect, useRef, useState } from "react";
import { Terminal as XTerm } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { api } from "../api";

// Escape like Terminal.app does for dropped files, so Claude Code recognises the path.
function shellQuote(path: string): string {
  return path.replace(/[^A-Za-z0-9_\-.,/:@+=%~\u0080-\uffff]/g, "\\$&");
}

const hasFiles = (event: DragEvent): boolean => event.dataTransfer?.types.includes("Files") ?? false;

export function Terminal({ sessionId }: { sessionId: string }) {
  const host = useRef<HTMLDivElement>(null);
  const [dragging, setDragging] = useState(false);

  useEffect(() => {
    const element = host.current;
    if (!element) return;
    const term = new XTerm({
      fontFamily: 'ui-monospace, "SF Mono", Menlo, monospace',
      fontSize: 13,
      cursorBlink: true,
      allowProposedApi: true,
      theme: { background: "#070707", foreground: "#e4e4e4", cursor: "#4cd08a", selectionBackground: "#3a3a3a" },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(element);

    const resize = (): void => {
      try {
        fit.fit();
        api.resizeSession(sessionId, term.cols, term.rows);
      } catch {
        return;
      }
    };
    let disposed = false;
    void api.attachSession(sessionId).then(({ buffer }) => {
      if (disposed) return;
      term.write(buffer);
      resize();
    });
    const offData = api.onSessionData((id, data) => {
      if (id === sessionId) term.write(data);
    });
    const offExit = api.onSessionExit((id) => {
      if (id === sessionId) term.write("\r\n\x1b[90m[session ended]\x1b[0m\r\n");
    });
    const input = term.onData((data) => api.writeSession(sessionId, data));
    const typePaths = (paths: string[]): void => {
      if (paths.length === 0) return;
      term.paste(`${paths.map(shellQuote).join(" ")} `);
      term.focus();
    };

    let dragDepth = 0;
    const onDragEnter = (event: DragEvent): void => {
      if (!hasFiles(event)) return;
      dragDepth += 1;
      setDragging(true);
    };
    const onDragOver = (event: DragEvent): void => {
      if (!hasFiles(event) || !event.dataTransfer) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
    };
    const onDragLeave = (event: DragEvent): void => {
      if (!hasFiles(event)) return;
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) setDragging(false);
    };
    const onDrop = (event: DragEvent): void => {
      dragDepth = 0;
      setDragging(false);
      if (!hasFiles(event) || !event.dataTransfer) return;
      event.preventDefault();
      typePaths(Array.from(event.dataTransfer.files, (file) => api.pathForFile(file)).filter(Boolean));
    };
    // Image-only clipboard (e.g. a Cmd+Ctrl+Shift+4 screenshot): save it to a temp PNG and type its path.
    // Captured before xterm's own paste handler, which only understands text.
    const onPaste = (event: ClipboardEvent): void => {
      const data = event.clipboardData;
      if (!data || data.types.includes("text/plain")) return;
      if (!Array.from(data.items).some((item) => item.kind === "file" && item.type.startsWith("image/"))) return;
      event.preventDefault();
      event.stopPropagation();
      void api.saveClipboardImage().then((path) => {
        if (path && !disposed) typePaths([path]);
      });
    };
    element.addEventListener("dragenter", onDragEnter);
    element.addEventListener("dragover", onDragOver);
    element.addEventListener("dragleave", onDragLeave);
    element.addEventListener("drop", onDrop);
    element.addEventListener("paste", onPaste, true);

    const observer = new ResizeObserver(resize);
    observer.observe(element);
    term.focus();

    return () => {
      disposed = true;
      element.removeEventListener("dragenter", onDragEnter);
      element.removeEventListener("dragover", onDragOver);
      element.removeEventListener("dragleave", onDragLeave);
      element.removeEventListener("drop", onDrop);
      element.removeEventListener("paste", onPaste, true);
      observer.disconnect();
      offData();
      offExit();
      input.dispose();
      term.dispose();
    };
  }, [sessionId]);

  return <div ref={host} className={`terminal-drop${dragging ? " dragging" : ""}`} style={{ height: "100%" }} />;
}
