import { createServer, type IncomingMessage, type Server } from "node:http";
import type { NewTaskInput, TaskStatus } from "@shared/types";
import type { Store } from "./store";
import type { Tasks } from "./tasks";

export const TASK_API_PORT = Number(process.env.BODO_TASK_API_PORT) || 4777;

const STATUSES: TaskStatus[] = ["todo", "progress", "review", "done"];

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? (JSON.parse(text) as Record<string, unknown>) : {};
}

export function startTaskApi(store: Store, tasks: Tasks): Server {
  const server = createServer(async (req, res) => {
    const send = (status: number, body: unknown): void => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.headers.origin) return send(403, { error: "Browser requests are not allowed" });
    try {
      const url = new URL(req.url ?? "/", `http://127.0.0.1:${TASK_API_PORT}`);
      const parts = url.pathname.split("/").filter(Boolean);
      const state = store.snapshot();

      if (req.method === "GET" && url.pathname === "/projects") return send(200, state.projects);
      if (req.method === "POST" && url.pathname === "/projects") {
        const body = await readJson(req);
        if (typeof body.path !== "string") return send(400, { error: "path is required" });
        return send(201, await tasks.addProject(body.path, typeof body.name === "string" ? body.name : undefined));
      }
      if (req.method === "GET" && url.pathname === "/tasks") {
        const projectId = url.searchParams.get("projectId");
        const all = url.searchParams.get("all") === "true";
        const archived = url.searchParams.get("archived") === "true";
        return send(
          200,
          state.tasks.filter(
            (t) => (!projectId || t.projectId === projectId) && (all || Boolean(t.archivedAt) === archived),
          ),
        );
      }
      if (req.method === "POST" && url.pathname === "/tasks") {
        const body = await readJson(req);
        if (typeof body.projectId !== "string" || typeof body.title !== "string" || !body.title.trim()) {
          return send(400, { error: "projectId and title are required" });
        }
        const input: NewTaskInput = {
          projectId: body.projectId,
          title: body.title,
          prompt: typeof body.prompt === "string" ? body.prompt : undefined,
          start: body.start === true,
        };
        return send(201, await tasks.create(input));
      }
      if (parts[0] === "tasks" && parts[1] && parts[2] === "start" && req.method === "POST") {
        return send(200, await tasks.start(parts[1]));
      }
      if (parts[0] === "tasks" && parts[1] && !parts[2] && req.method === "PATCH") {
        const body = await readJson(req);
        const hasStatus = body.status !== undefined;
        const hasArchived = body.archived !== undefined;
        if (!hasStatus && !hasArchived) return send(400, { error: "Send status and/or archived" });
        if (hasStatus && !STATUSES.includes(body.status as TaskStatus)) {
          return send(400, { error: `status must be one of ${STATUSES.join(", ")}` });
        }
        if (hasArchived && typeof body.archived !== "boolean") return send(400, { error: "archived must be true or false" });
        let task = hasStatus ? tasks.setStatus(parts[1], body.status as TaskStatus) : store.task(parts[1]);
        if (hasArchived) task = tasks.setArchived(parts[1], body.archived as boolean);
        return send(200, task);
      }
      return send(404, { error: "Not found" });
    } catch (error) {
      return send(500, { error: error instanceof Error ? error.message : String(error) });
    }
  });
  server.on("error", (error) => console.error(`Task API could not listen on port ${TASK_API_PORT}`, error));
  server.listen(TASK_API_PORT, "127.0.0.1");
  return server;
}

export const PM_PROMPT = `You are the user's project manager agent inside the Bodo desktop app.
You help them plan and track work across their projects, and you create tasks for them or for coding agents.

The app has a local task API at http://127.0.0.1:${TASK_API_PORT} (use curl):
- GET /projects  → the projects (repo folders) the user added, with ids
- POST /projects  {"path","name"}  → add a git repo folder as a project (absolute path; name optional)
- GET /tasks[?projectId=...]  → tasks on the board with status todo | progress | review | done and their git branch.
  Done tasks removed from the board are archived (archivedAt set) and hidden; add ?archived=true for only those, or ?all=true for everything.
- POST /tasks  {"projectId","title","prompt","start"}  → create a task. "start": true immediately starts a Claude Code agent on its own branch; leave it false for tasks the user will do or start later.
- POST /tasks/<id>/start  → start an agent on an existing task
- PATCH /tasks/<id>  {"status"}  → move a task
- PATCH /tasks/<id>  {"archived": true|false}  → remove a done task from the board (kept as history with its branch and worktree) or restore it

Keep replies short. When the user asks for a task, create it and confirm in one line with the project and title.
Only start agents when the user asks you to.`;
