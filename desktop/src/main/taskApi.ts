import { createServer, type IncomingMessage, type Server } from "node:http";
import type { NewTaskInput, TaskStatus } from "@shared/types";
import type { Store } from "./store";
import type { AgentEvent, Tasks } from "./tasks";

export const TASK_API_PORT = Number(process.env.BODO_TASK_API_PORT) || 4777;

const STATUSES: TaskStatus[] = ["todo", "progress", "review", "done"];
const AGENT_EVENTS: AgentEvent[] = ["stop", "notification", "prompt", "activity"];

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
        return send(200, projectId ? state.tasks.filter((t) => t.projectId === projectId) : state.tasks);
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
      if (parts[0] === "tasks" && parts[1] && parts[2] === "agent-event" && req.method === "POST") {
        const event = (await readJson(req)).event as AgentEvent;
        if (!AGENT_EVENTS.includes(event)) return send(400, { error: `event must be one of ${AGENT_EVENTS.join(", ")}` });
        return send(200, tasks.agentEvent(parts[1], event));
      }
      if (parts[0] === "tasks" && parts[1] && !parts[2] && req.method === "PATCH") {
        const body = await readJson(req);
        const status = body.status as TaskStatus;
        if (!STATUSES.includes(status)) return send(400, { error: `status must be one of ${STATUSES.join(", ")}` });
        return send(200, tasks.setStatus(parts[1], status));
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
- GET /tasks[?projectId=...]  → tasks with status todo | progress | review | done, their git branch, and waitingForUser (true when a running agent stopped to ask the user something)
- POST /tasks  {"projectId","title","prompt","start"}  → create a task. "start": true immediately starts a Claude Code agent on its own branch; leave it false for tasks the user will do or start later.
- POST /tasks/<id>/start  → start an agent on an existing task
- PATCH /tasks/<id>  {"status"}  → move a task
- POST /tasks/<id>/agent-event  {"event": "stop" | "notification" | "prompt" | "activity"}  → used by task agents' Claude Code hooks to flag when they are waiting on the user (you don't need to call it)

Keep replies short. When the user asks for a task, create it and confirm in one line with the project and title.
Only start agents when the user asks you to.`;
