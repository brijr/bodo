import type { Project, Task, TaskStatus } from "@shared/types";
import { timeAgo } from "../api";
import { BranchIcon, PlusIcon } from "./Icons";
import { TaskActions, type TaskHandlers } from "./TaskActions";

const COLUMNS: { status: TaskStatus; label: string }[] = [
  { status: "todo", label: "To do" },
  { status: "progress", label: "In progress" },
  { status: "review", label: "Review" },
  { status: "done", label: "Done" },
];

interface Props {
  project: Project;
  tasks: Task[];
  onNewTask: () => void;
  onRemove: () => void;
  handlers: TaskHandlers;
}

export function ProjectBoard({ project, tasks, onNewTask, onRemove, handlers }: Props) {
  const count = (status: TaskStatus): number => tasks.filter((t) => t.status === status).length;
  return (
    <div className="stack" style={{ gap: 16 }}>
      <div className="row" style={{ gap: 12, flexWrap: "wrap" }}>
        <span className="swatch" style={{ background: project.color, width: 12, height: 12 }} />
        <h1>{project.name}</h1>
        <span className="mono muted" style={{ fontSize: 12 }}>
          {project.path}
        </span>
        <span className="dim" style={{ fontSize: 13 }}>
          {count("todo")} to do · {count("progress")} in progress · {count("review")} review · {count("done")} done
        </span>
        <span className="grow" />
        <button className="btn ghost small" onClick={onRemove}>
          Remove project
        </button>
        <button className="btn" onClick={onNewTask}>
          <span className="row" style={{ gap: 6 }}>
            <PlusIcon /> Task
          </span>
        </button>
      </div>
      <div style={{ overflowX: "auto" }}>
        <div className="kanban">
          {COLUMNS.map((col) => {
            const cards = tasks.filter((t) => t.status === col.status).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
            return (
              <div key={col.status} className="column">
                <div className="row muted" style={{ justifyContent: "space-between", fontSize: 12, padding: "2px 4px" }}>
                  <span style={{ fontWeight: 600 }}>{col.label}</span>
                  <span>{cards.length}</span>
                </div>
                {cards.map((task) => (
                  <div key={task.id} className="card">
                    <span style={{ fontSize: 13, lineHeight: "18px", userSelect: "text" }}>{task.title}</span>
                    {task.branch && (
                      <span className="branch" style={{ fontSize: 11 }}>
                        <BranchIcon size={11} />
                        <span className="ellipsis">{task.branch}</span>
                      </span>
                    )}
                    <div className="row" style={{ gap: 6 }}>
                      <span className="dim grow" style={{ fontSize: 12 }}>
                        {timeAgo(task.updatedAt)}
                      </span>
                      {task.status === "progress" && task.waitingForUser && <span className="badge">Needs you</span>}
                      <TaskActions task={task} handlers={handlers} />
                    </div>
                  </div>
                ))}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
