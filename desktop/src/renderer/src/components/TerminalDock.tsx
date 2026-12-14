import { useEffect, useState } from "react";
import { agentSessionId, type Agent, type Project, type Task } from "@shared/types";
import { api } from "../api";
import { Terminal } from "./Terminal";

interface Props {
  task: Task | null;
  project: Project | null;
  /** The standing agent shown when no task terminal is open. */
  agent: Agent | null;
  onBackToAgent: () => void;
  onStart: (task: Task) => void;
}

const HEIGHT_KEY = "bodo.terminalHeight";
const MIN_HEIGHT = 120;
const TOP_RESERVE = 220;

function savedHeight(): number {
  const saved = Number(localStorage.getItem(HEIGHT_KEY));
  return saved >= MIN_HEIGHT ? saved : 240;
}

export function TerminalDock({ task, project, agent, onBackToAgent, onStart }: Props) {
  const [open, setOpen] = useState(true);
  const [height, setHeight] = useState(savedHeight);
  const [dragging, setDragging] = useState(false);
  const [running, setRunning] = useState(true);
  const agentId = agent?.id ?? "pm";
  const agentName = agent?.name ?? "PM agent";
  const sessionId = task ? task.id : agentSessionId(agentId);
  const started = !task || task.status !== "todo";

  useEffect(() => {
    let cancelled = false;
    const refresh = (): void => {
      void api.attachSession(sessionId).then((s) => {
        if (!cancelled) setRunning(s.running);
      });
    };
    if (task) refresh();
    else void api.ensureAgentSession(agentId).then(refresh);
    const offExit = api.onSessionExit((id) => {
      if (id === sessionId) setRunning(false);
    });
    const offState = api.onStateChanged(refresh);
    return () => {
      cancelled = true;
      offExit();
      offState();
    };
  }, [sessionId, task, agentId]);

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
    else void api.ensureAgentSession(agentId).then(() => setRunning(true));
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
          <button className="btn small" onClick={onBackToAgent}>
            ← {agentName}
          </button>
        )}
        <span style={{ color: running && started ? "var(--green)" : "var(--dim)" }}>●</span>
        <span style={{ color: "var(--fg)" }}>{task ? task.title : agentName}</span>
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
