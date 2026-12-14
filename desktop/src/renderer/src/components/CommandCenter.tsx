import { useState } from "react";
import type { Project, Question, Task, TaskStatus } from "@shared/types";
import { timeAgo } from "../api";
import { BranchIcon, ChevronIcon, PlusIcon } from "./Icons";
import { TaskActions, type TaskHandlers } from "./TaskActions";

interface Props {
  projects: Project[];
  tasks: Task[];
  questions: Question[];
  onAnswer: (question: Question, message: string) => void;
  onNewTask: () => void;
  onRestore: (task: Task) => void;
  handlers: TaskHandlers;
}

const SECTIONS: { key: string; label: string; dot: string; statuses: TaskStatus[] }[] = [
  { key: "todo", label: "To do", dot: "var(--blue)", statuses: ["todo"] },
  { key: "progress", label: "In progress", dot: "var(--green)", statuses: ["progress"] },
  { key: "review", label: "Review", dot: "var(--amber)", statuses: ["review"] },
  { key: "done", label: "Done", dot: "var(--dim)", statuses: ["done"] },
];

const STATUS_LABEL: Record<TaskStatus, string> = { todo: "to do", progress: "running", review: "ready for review", done: "done" };

function QuestionCard({ question, onAnswer }: { question: Question; onAnswer: Props["onAnswer"] }) {
  const [reply, setReply] = useState("");
  return (
    <div className="question">
      <div className="stack grow" style={{ flexBasis: 360, gap: 6 }}>
        <div className="row muted" style={{ gap: 8, fontSize: 12, flexWrap: "wrap" }}>
          <span>{question.agent}</span>
          {question.repo && <span>· {question.repo}</span>}
          {question.branch && (
            <span className="branch">
              <BranchIcon />
              {question.branch}
            </span>
          )}
          <span>· {timeAgo(question.createdAt)}</span>
        </div>
        <div style={{ lineHeight: "20px", userSelect: "text" }}>{question.message}</div>
      </div>
      <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
        {question.choices.map((choice) => (
          <button key={choice} className={`btn choice ${choice === question.recommended ? "rec" : ""}`} onClick={() => onAnswer(question, choice)}>
            {choice}
            {choice === question.recommended && <span className="muted" style={{ marginLeft: 6, fontSize: 12 }}>Recommended</span>}
          </button>
        ))}
        <form
          className="row"
          style={{ gap: 6 }}
          onSubmit={(e) => {
            e.preventDefault();
            if (reply.trim()) onAnswer(question, reply.trim());
          }}
        >
          <input className="reply-input" aria-label="Reply" placeholder="Or type a reply…" value={reply} onChange={(e) => setReply(e.target.value)} />
        </form>
      </div>
    </div>
  );
}

function WaitingTaskCard({ task, project, onOpen }: { task: Task; project: Project | undefined; onOpen: () => void }) {
  return (
    <div className="question">
      <div className="stack grow" style={{ flexBasis: 360, gap: 6 }}>
        <div className="row muted" style={{ gap: 8, fontSize: 12, flexWrap: "wrap" }}>
          <span>{project?.name ?? "task agent"}</span>
          {task.branch && (
            <span className="branch">
              <BranchIcon />
              {task.branch}
            </span>
          )}
          <span>· {timeAgo(task.updatedAt)}</span>
        </div>
        <div style={{ lineHeight: "20px" }}>
          <span style={{ fontWeight: 600 }}>{task.title}</span>
          <span className="muted"> is waiting for your answer in its terminal.</span>
        </div>
      </div>
      <button className="btn choice rec" onClick={onOpen}>
        Open terminal
      </button>
    </div>
  );
}

export function CommandCenter({ projects, tasks, questions, onAnswer, onNewTask, onRestore, handlers }: Props) {
  const [open, setOpen] = useState<Record<string, boolean>>({ todo: true, progress: true, review: true, done: false });
  const [showHistory, setShowHistory] = useState(false);
  const projectById = new Map(projects.map((p) => [p.id, p]));
  const boardTasks = tasks.filter((t) => !t.archivedAt);
  const archived = tasks.filter((t) => t.archivedAt).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  // Agents asking in their terminal, unless they already asked the same thing on the Bodo board.
  const askedOnBoard = new Set(questions.map((q) => q.branch).filter(Boolean));
  const waitingTasks = tasks.filter((t) => t.status === "progress" && t.waitingForUser && !(t.branch && askedOnBoard.has(t.branch)));
  const waitingCount = questions.length + waitingTasks.length;

  return (
    <div className="stack" style={{ gap: 24 }}>
      <div className="stack" style={{ gap: 10 }}>
        <div className="row" style={{ gap: 12 }}>
          <h1 className="grow">{waitingCount === 0 ? "Nothing waiting on you" : `${waitingCount} waiting on you`}</h1>
          <button className="btn" onClick={onNewTask} disabled={projects.length === 0}>
            <span className="row" style={{ gap: 6 }}>
              <PlusIcon /> Task
            </span>
          </button>
        </div>
        {questions.map((q) => (
          <QuestionCard key={q.id} question={q} onAnswer={onAnswer} />
        ))}
        {waitingTasks.map((task) => (
          <WaitingTaskCard key={task.id} task={task} project={projectById.get(task.projectId)} onOpen={() => handlers.onView(task)} />
        ))}
      </div>

      {projects.length === 0 && <div className="muted">Add a project folder from the sidebar to start making tasks.</div>}

      <div className="stack" style={{ gap: 8 }}>
        {SECTIONS.map((section) => {
          const items = boardTasks
            .filter((t) => section.statuses.includes(t.status))
            .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
          const isOpen = open[section.key] ?? false;
          return (
            <div key={section.key} className="section">
              <button className="section-head" onClick={() => setOpen({ ...open, [section.key]: !isOpen })}>
                <ChevronIcon open={isOpen} />
                <span className="dot" style={{ background: section.dot }} />
                <span style={{ fontWeight: 600, width: 110 }}>{section.label}</span>
                <span className="muted" style={{ width: 28 }}>
                  {items.length}
                </span>
                <span className="dim ellipsis grow" style={{ fontSize: 13 }}>
                  {items
                    .slice(0, 3)
                    .map((t) => t.title)
                    .join("   ·   ")}
                </span>
              </button>
              {isOpen && items.length === 0 && <div className="empty">Nothing here.</div>}
              {isOpen &&
                items.map((task) => {
                  const project = projectById.get(task.projectId);
                  return (
                    <div key={task.id} className="task-row">
                      <span className="grow ellipsis" style={{ userSelect: "text" }}>
                        {task.title}
                      </span>
                      {task.status === "progress" && task.waitingForUser && <span className="badge">Needs you</span>}
                      <span className="row muted" style={{ gap: 6, fontSize: 12, width: 150 }}>
                        <span className="swatch" style={{ background: project?.color, width: 8, height: 8 }} />
                        <span className="ellipsis">{project?.name}</span>
                      </span>
                      <span className="branch ellipsis" style={{ width: 260 }}>
                        {task.branch && <BranchIcon style={{ flexShrink: 0 }} />}
                        <span className="ellipsis">{task.branch ?? ""}</span>
                      </span>
                      <span className="dim" style={{ fontSize: 12, width: 130, textAlign: "right" }}>
                        {STATUS_LABEL[task.status]} · {timeAgo(task.updatedAt)}
                      </span>
                      <span className="row" style={{ gap: 6, width: 170, justifyContent: "flex-end" }}>
                        <TaskActions task={task} handlers={handlers} />
                      </span>
                    </div>
                  );
                })}
              {isOpen && section.key === "done" && archived.length > 0 && (
                <div className="empty row" style={{ gap: 8 }}>
                  <button className="history-toggle row" style={{ gap: 6 }} onClick={() => setShowHistory(!showHistory)}>
                    <ChevronIcon open={showHistory} size={12} />
                    History · {archived.length} removed from board
                  </button>
                </div>
              )}
              {isOpen &&
                section.key === "done" &&
                showHistory &&
                archived.map((task) => {
                  const project = projectById.get(task.projectId);
                  return (
                    <div key={task.id} className="task-row" style={{ opacity: 0.75 }}>
                      <span className="grow ellipsis" style={{ userSelect: "text" }}>
                        {task.title}
                      </span>
                      <span className="row muted" style={{ gap: 6, fontSize: 12, width: 150 }}>
                        <span className="swatch" style={{ background: project?.color, width: 8, height: 8 }} />
                        <span className="ellipsis">{project?.name}</span>
                      </span>
                      <span className="branch ellipsis" style={{ width: 260 }}>
                        {task.branch && <BranchIcon style={{ flexShrink: 0 }} />}
                        <span className="ellipsis" style={{ userSelect: "text" }}>
                          {task.branch ?? ""}
                        </span>
                      </span>
                      <span className="dim" style={{ fontSize: 12, width: 130, textAlign: "right" }} title={new Date(task.updatedAt).toLocaleString()}>
                        done · {timeAgo(task.updatedAt)}
                      </span>
                      <span className="row" style={{ gap: 6, width: 170, justifyContent: "flex-end" }}>
                        <button className="btn small" onClick={() => onRestore(task)}>
                          Restore
                        </button>
                      </span>
                    </div>
                  );
                })}
            </div>
          );
        })}
      </div>
    </div>
  );
}
