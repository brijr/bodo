import type { Task } from "@shared/types";
import { XIcon } from "./Icons";
import { TaskFilesButton } from "./TaskFiles";

export interface TaskHandlers {
  onView: (task: Task) => void;
  onStart: (task: Task) => void;
  onDone: (task: Task) => void;
  onArchive: (task: Task) => void;
}

export function TaskActions({ task, handlers, showView = true }: { task: Task; handlers: TaskHandlers; showView?: boolean }) {
  if (task.status === "todo") {
    return (
      <>
        <TaskFilesButton task={task} />
        <button className="btn small" onClick={() => handlers.onDone(task)}>
          Done
        </button>
        <button className="btn small primary" onClick={() => handlers.onStart(task)}>
          Start
        </button>
      </>
    );
  }
  return (
    <>
      <TaskFilesButton task={task} />
      {showView && task.branch && (
        <button className="btn small" onClick={() => handlers.onView(task)}>
          View
        </button>
      )}
      {task.status === "review" && (
        <button className="btn small" onClick={() => handlers.onDone(task)}>
          Done
        </button>
      )}
      {showView && task.status === "done" && (
        <button className="remove-btn" title="Remove from board" aria-label="Remove from board" onClick={() => handlers.onArchive(task)}>
          <XIcon />
        </button>
      )}
    </>
  );
}
