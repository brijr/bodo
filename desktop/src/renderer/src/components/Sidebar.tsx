import type { Project, Task } from "@shared/types";
import { GridIcon, LogoIcon, PlusIcon } from "./Icons";

interface Props {
  projects: Project[];
  tasks: Task[];
  waiting: number;
  active: { kind: "cc" } | { kind: "project"; projectId: string };
  onCommandCenter: () => void;
  onProject: (projectId: string) => void;
  onAddProject: () => void;
}

export function Sidebar({ projects, tasks, waiting, active, onCommandCenter, onProject, onAddProject }: Props) {
  return (
    <nav aria-label="Main" className="sidebar">
      <div className="brand">
        <LogoIcon size={18} />
        Bodo
      </div>
      <button className={`nav-item ${active.kind === "cc" ? "active" : ""}`} onClick={onCommandCenter}>
        <GridIcon />
        <span className="grow">Command Center</span>
        {waiting > 0 && <span className="badge">{waiting}</span>}
      </button>
      <div className="nav-heading">
        <span>Projects</span>
        <button className="btn ghost small" aria-label="Add project" style={{ padding: "2px 6px" }} onClick={onAddProject}>
          <PlusIcon />
        </button>
      </div>
      {projects.map((project) => {
        const open = tasks.filter((t) => t.projectId === project.id && t.status !== "done").length;
        return (
          <button
            key={project.id}
            className={`nav-item ${active.kind === "project" && active.projectId === project.id ? "active" : ""}`}
            onClick={() => onProject(project.id)}
          >
            <span className="swatch" style={{ background: project.color }} />
            <span className="grow ellipsis">{project.name}</span>
            <span className="dim" style={{ fontSize: 12 }}>
              {open || ""}
            </span>
          </button>
        );
      })}
      {projects.length === 0 && (
        <button className="nav-item dim" onClick={onAddProject}>
          Add a repo folder…
        </button>
      )}
    </nav>
  );
}
