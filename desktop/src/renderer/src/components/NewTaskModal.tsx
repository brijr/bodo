import { useState } from "react";
import type { NewTaskInput, Project } from "@shared/types";
import { Select } from "./Select";

interface Props {
  projects: Project[];
  defaultProjectId: string | null;
  onCancel: () => void;
  onCreate: (input: NewTaskInput) => Promise<void>;
}

export function NewTaskModal({ projects, defaultProjectId, onCancel, onCreate }: Props) {
  const [projectId, setProjectId] = useState(defaultProjectId ?? projects[0]?.id ?? "");
  const [title, setTitle] = useState("");
  const [prompt, setPrompt] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async (start: boolean): Promise<void> => {
    if (!title.trim() || !projectId) return;
    setBusy(true);
    try {
      await onCreate({ projectId, title, prompt, start });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop" onMouseDown={onCancel}>
      <form
        className="modal"
        onMouseDown={(e) => e.stopPropagation()}
        onSubmit={(e) => {
          e.preventDefault();
          void submit(false);
        }}
      >
        <h1 style={{ fontSize: 18 }}>New task</h1>
        <div className="field">
          Project
          <Select label="Project" value={projectId} onChange={setProjectId} options={projects.map((p) => ({ value: p.id, label: p.name, color: p.color }))} />
        </div>
        <label className="field">
          Title
          <input autoFocus value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Fix the shop picker on login" />
        </label>
        <label className="field">
          Details for the agent (optional)
          <textarea value={prompt} onChange={(e) => setPrompt(e.target.value)} placeholder="What should be done, and how you will check it" />
        </label>
        <div className="row" style={{ gap: 8, justifyContent: "flex-end" }}>
          <button type="button" className="btn ghost" onClick={onCancel}>
            Cancel
          </button>
          <button type="submit" className="btn" disabled={busy || !title.trim()}>
            Add to To do
          </button>
          <button type="button" className="btn primary" disabled={busy || !title.trim()} onClick={() => void submit(true)}>
            Start agent now
          </button>
        </div>
      </form>
    </div>
  );
}
