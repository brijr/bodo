import { useEffect, useRef } from "react";
import { Terminal as XTerm } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { api } from "../api";

export function Terminal({ sessionId }: { sessionId: string }) {
  const host = useRef<HTMLDivElement>(null);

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
    const observer = new ResizeObserver(resize);
    observer.observe(element);
    term.focus();

    return () => {
      disposed = true;
      observer.disconnect();
      offData();
      offExit();
      input.dispose();
      term.dispose();
    };
  }, [sessionId]);

  return <div ref={host} style={{ height: "100%" }} />;
}
