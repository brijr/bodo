import { useCallback, useEffect, useState } from "react";
import { PM_AGENT_ID, type AgentStatus, type AppState, type NewTaskInput, type Question, type Task, type TmuxStatus } from "@shared/types";
import { api, errorMessage } from "./api";
import { CommandCenter } from "./components/CommandCenter";
import { NewTaskModal } from "./components/NewTaskModal";
import { ProjectBoard } from "./components/ProjectBoard";
import { Sidebar } from "./components/Sidebar";
import type { TaskHandlers } from "./components/TaskActions";
import { TaskView } from "./components/TaskView";
import { TerminalDock } from "./components/TerminalDock";

type Page = { kind: "cc" } | { kind: "project"; projectId: string };
type View = Page | { kind: "task"; taskId: string; from: Page };

const QUESTION_POLL_MS = 5000;
const TMUX_NOTICE_KEY = "bodo.tmuxNoticeDismissed";

function tmuxNoticeDismissed(): boolean {
  try {
    return localStorage.getItem(TMUX_NOTICE_KEY) === "1";
  } catch {
    return false;
  }
}

export function App() {
  const [state, setState] = useState<AppState>({ projects: [], tasks: [], agents: [] });
  const [agentId, setAgentId] = useState<string>(PM_AGENT_ID);
  const [agentStatus, setAgentStatus] = useState<Record<string, AgentStatus>>({});
  const [questions, setQuestions] = useState<Question[]>([]);
  const [view, setView] = useState<View>({ kind: "cc" });
  const [sessionTaskId, setSessionTaskId] = useState<string | null>(null);
  const [newTaskFor, setNewTaskFor] = useState<string | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [tmux, setTmux] = useState<TmuxStatus | null>(null);
  const [tmuxDismissed, setTmuxDismissed] = useState(tmuxNoticeDismissed);
  const [updateReady, setUpdateReady] = useState(false);

  useEffect(() => api.onUpdateReady(() => setUpdateReady(true)), []);

  const reload = useCallback(() => void api.getState().then(setState), []);

  useEffect(() => {
    reload();
    return api.onStateChanged(reload);
  }, [reload]);

  useEffect(() => {
    const load = (): void => void api.agentStatus().then(setAgentStatus);
    load();
    const offState = api.onStateChanged(load);
    const offExit = api.onSessionExit(load);
    return () => {
      offState();
      offExit();
    };
  }, []);

  useEffect(() => {
    void api.tmuxStatus().then(setTmux);
  }, []);

  const dismissTmuxNotice = (): void => {
    setTmuxDismissed(true);
    try {
      localStorage.setItem(TMUX_NOTICE_KEY, "1");
    } catch {
      return;
    }
  };

  useEffect(() => {
    const load = (): void => void api.questions().then(setQuestions);
    load();
    const timer = window.setInterval(load, QUESTION_POLL_MS);
    return () => window.clearInterval(timer);
  }, []);

  const guard = (work: Promise<unknown>): void => {
    work.then(() => setError(null)).catch((e: unknown) => setError(errorMessage(e)));
  };

  const page: Page = view.kind === "task" ? view.from : view;

  const handlers: TaskHandlers = {
    onView: (task) => {
      setView({ kind: "task", taskId: task.id, from: page });
      setSessionTaskId(task.id);
    },
    onStart: (task) => {
      guard(api.startTask(task.id));
      setSessionTaskId(task.id);
    },
    onDone: (task) => guard(api.setTaskStatus(task.id, "done")),
    onArchive: (task) => guard(api.setTaskArchived(task.id, true)),
  };

  const createTask = async (input: NewTaskInput): Promise<void> => {
    try {
      const task = await api.createTask(input);
      setNewTaskFor(undefined);
      if (input.start) setSessionTaskId(task.id);
    } catch (e) {
      setError(errorMessage(e));
    }
  };

  const answer = (question: Question, message: string): void => {
    setQuestions((qs) => qs.filter((q) => q.id !== question.id));
    guard(api.answer(question.id, message));
    // An idle task agent only sees Bodo replies when it next reads the board, so also type the answer into its terminal.
    const agentTask = question.branch ? state.tasks.find((t) => t.branch === question.branch && t.status !== "done") : undefined;
    if (agentTask) {
      api.writeSession(agentTask.id, message);
      window.setTimeout(() => api.writeSession(agentTask.id, "\r"), 150);
    }
  };

  const addProject = (): void =>
    guard(
      api.addProject().then((project) => {
        if (project) setView({ kind: "project", projectId: project.id });
      }),
    );

  const taskById = (id: string | null): Task | null => (id ? (state.tasks.find((t) => t.id === id) ?? null) : null);
  const openTask = view.kind === "task" ? taskById(view.taskId) : null;
  const sessionTask = taskById(sessionTaskId);
  const selectedAgent = state.agents.find((a) => a.id === agentId) ?? state.agents.find((a) => a.id === PM_AGENT_ID) ?? null;
  const projectFor = (task: Task | null) => (task ? (state.projects.find((p) => p.id === task.projectId) ?? null) : null);
  const backLabelFor = (from: Page): string =>
    from.kind === "cc" ? "Command Center" : (state.projects.find((p) => p.id === from.projectId)?.name ?? "Back");
  const boardTasks = state.tasks.filter((t) => !t.archivedAt);
  const boardProject = view.kind === "project" ? state.projects.find((p) => p.id === view.projectId) : undefined;

  return (
    <div className="app">
      <div className="titlebar">Bodo</div>
      <div className="body">
        {view.kind !== "task" && (
          <Sidebar
            projects={state.projects}
            tasks={boardTasks}
            waiting={questions.length + state.tasks.filter((t) => t.status === "progress" && t.waitingForUser).length}
            agents={state.agents}
            agentStatus={agentStatus}
            activeAgentId={sessionTask ? null : (selectedAgent?.id ?? null)}
            onAgent={(id) => {
              setAgentId(id);
              setSessionTaskId(null);
            }}
            active={page}
            onCommandCenter={() => setView({ kind: "cc" })}
            onProject={(projectId) => setView({ kind: "project", projectId })}
            onAddProject={addProject}
          />
        )}
        <div className="main">
          {tmux && !tmux.available && !tmuxDismissed && (
            <div className="row notice" style={{ gap: 12, padding: "10px 32px", borderBottom: "1px solid var(--border)" }}>
              <span className="grow">
                tmux is not installed, so task agents stop when Bodo quits. Install it to keep them running in the background:{" "}
                <code>{tmux.installCommand}</code>, then restart Bodo.
              </span>
              <button className="btn small" onClick={() => void navigator.clipboard.writeText(tmux.installCommand)}>
                Copy command
              </button>
              <button className="btn small ghost" onClick={dismissTmuxNotice}>
                Dismiss
              </button>
            </div>
          )}
          {error && (
            <div className="row error" style={{ gap: 12, padding: "10px 32px", borderBottom: "1px solid var(--border)" }}>
              <span className="grow">{error}</span>
              <button className="btn small ghost" onClick={() => setError(null)}>
                Dismiss
              </button>
            </div>
          )}
          {view.kind === "task" && openTask && projectFor(openTask) ? (
            <TaskView
              key={openTask.id}
              task={openTask}
              project={projectFor(openTask)!}
              backLabel={backLabelFor(view.from)}
              onBack={() => setView(view.from)}
              handlers={handlers}
            />
          ) : (
            <div className="scroll">
              {view.kind === "project" && boardProject ? (
                <ProjectBoard
                  project={boardProject}
                  tasks={boardTasks.filter((t) => t.projectId === boardProject.id)}
                  onNewTask={() => setNewTaskFor(boardProject.id)}
                  onRemove={() => {
                    guard(api.removeProject(boardProject.id));
                    setView({ kind: "cc" });
                  }}
                  handlers={handlers}
                />
              ) : (
                <CommandCenter
                  projects={state.projects}
                  tasks={state.tasks}
                  questions={questions}
                  onAnswer={answer}
                  onNewTask={() => setNewTaskFor(null)}
                  onRestore={(task) => guard(api.setTaskArchived(task.id, false))}
                  handlers={handlers}
                />
              )}
            </div>
          )}
        </div>
      </div>
      <TerminalDock
        task={sessionTask}
        project={projectFor(sessionTask)}
        agent={selectedAgent}
        onBackToAgent={() => setSessionTaskId(null)}
        onStart={handlers.onStart}
      />
      {updateReady && (
        <div className="modal-backdrop">
          <div className="modal" role="dialog" aria-labelledby="update-title">
            <div id="update-title" style={{ fontWeight: 600, fontSize: 15 }}>
              Restart Bodo to load the new version
            </div>
            <div className="muted" style={{ lineHeight: "20px" }}>
              A newer build of Bodo is ready. Task agents keep running through the restart; the PM chat starts fresh.
            </div>
            <div className="row" style={{ gap: 8, justifyContent: "flex-end" }}>
              <button className="btn ghost" onClick={() => setUpdateReady(false)}>
                Later
              </button>
              <button className="btn primary" autoFocus onClick={() => api.restartApp()}>
                Restart now
              </button>
            </div>
          </div>
        </div>
      )}
      {newTaskFor !== undefined && (
        <NewTaskModal projects={state.projects} defaultProjectId={newTaskFor} onCancel={() => setNewTaskFor(undefined)} onCreate={createTask} />
      )}
    </div>
  );
}
