import { useEffect, useState } from "react";
import { PM_SESSION_ID, type Project, type Task } from "@shared/types";
import { api } from "../api";
import { Terminal } from "./Terminal";

interface Props {
  task: Task | null;
  project: Project | null;
  onBackToPm: () => void;
  onStart: (task: Task) => void;
}

const HEIGHT_KEY = "bodo.terminalHeight";
const MIN_HEIGHT = 120;
const TOP_RESERVE = 220;

function savedHeight(): number {
  const saved = Number(localStorage.getItem(HEIGHT_KEY));
  return saved >= MIN_HEIGHT ? saved : 240;
}

export function TerminalDock({ task, project, onBackToPm, onStart }: Props) {
  const [open, setOpen] = useState(true);
  const [height, setHeight] = useState(savedHeight);
  const [dragging, setDragging] = useState(false);
  const [running, setRunning] = useState(true);
  const sessionId = task ? task.id : PM_SESSION_ID;
  const started = !task || task.status !== "todo";

  useEffect(() => {
    let cancelled = false;
    const refresh = (): void => {
      void api.attachSession(sessionId).then((s) => {
        if (!cancelled) setRunning(s.running);
      });
    };
    if (task) refresh();
    else void api.ensurePmSession().then(refresh);
    const offExit = api.onSessionExit((id) => {
      if (id === sessionId) setRunning(false);
    });
    const offState = api.onStateChanged(refresh);
    return () => {
      cancelled = true;
      offExit();
      offState();
    };
  }, [sessionId, task]);

  const startResize = (e: React.MouseEvent): void => {
    e.preventDefault();
    const startY = e.clientY;
    const startHeight = open ? height : 0;
    setOpen(true);
    setDragging(true);
    let latest = startHeight;
    const move = (ev: MouseEvent): void => {
      const max = window.innerHeight - TOP_RESERVE;
      latest = Math.round(Math.min(max, Math.max(MIN_HEIGHT, startHeight + startY - ev.clientY)));
      setHeight(latest);
    };
    const up = (): void => {
      setDragging(false);
      localStorage.setItem(HEIGHT_KEY, String(latest));
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  };

  const restart = (): void => {
    if (task) onStart(task);
    else void api.ensurePmSession().then(() => setRunning(true));
  };

  return (
    <div className="terminal-dock">
      <div
        className={`terminal-resize ${dragging ? "dragging" : ""}`}
        role="separator"
        aria-orientation="horizontal"
        aria-label="Resize terminal"
        onMouseDown={startResize}
        onDoubleClick={() => setOpen(!open)}
      />
      <div className="terminal-head">
        {task && (
          <button className="btn small" onClick={onBackToPm}>
            ← PM agent
          </button>
        )}
        <span style={{ color: running && started ? "var(--green)" : "var(--dim)" }}>●</span>
        <span style={{ color: "var(--fg)" }}>{task ? task.title : "PM agent"}</span>
        <span className="ellipsis">{task ? `claude · ${project?.name ?? ""} · ${task.branch ?? "not started"}` : "claude · personal account"}</span>
        <span className="grow" />
        {started && !running && (
          <button className="btn small" onClick={restart}>
            {task ? "Resume agent" : "Restart"}
          </button>
        )}
        <button className="btn small ghost" onClick={() => setOpen(!open)}>
          {open ? "Collapse" : "Expand"}
        </button>
      </div>
      {open &&
        (started ? (
          <div className="terminal-body" style={{ height }}>
            <Terminal key={`${sessionId}-${running}`} sessionId={sessionId} />
          </div>
        ) : (
          <div className="terminal-note" style={{ height }}>
            This task has not started yet.
            {task && (
              <button className="btn small primary" onClick={() => onStart(task)}>
                Start agent
              </button>
            )}
          </div>
        ))}
    </div>
  );
}
