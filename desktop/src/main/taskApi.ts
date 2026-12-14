import { createServer, type IncomingMessage, type Server } from "node:http";
import type { NewTaskInput, TaskStatus } from "@shared/types";
import type { Agents } from "./agents";
import type { Store } from "./store";
import type { AgentEvent, Tasks } from "./tasks";

export const TASK_API_PORT = Number(process.env.BODO_TASK_API_PORT) || 4777;

const STATUSES: TaskStatus[] = ["todo", "progress", "review", "done"];
const AGENT_EVENTS: AgentEvent[] = ["stop", "notification", "prompt", "activity"];

const MAX_UPLOAD_BYTES = 200 * 1024 * 1024;

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_UPLOAD_BYTES) throw new Error("Upload is too large (200 MB max)");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const text = (await readBody(req)).toString("utf8");
  return text ? (JSON.parse(text) as Record<string, unknown>) : {};
}

interface UploadedFile {
  name: string;
  data: Buffer;
}

function safeDecode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** Minimal multipart/form-data parser: returns every part that carries a filename. */
function parseMultipart(body: Buffer, contentType: string): UploadedFile[] {
  const match = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
  const boundary = match?.[1] ?? match?.[2];
  if (!boundary) throw new Error("multipart body has no boundary");
  const delimiter = Buffer.from(`--${boundary}`);
  const files: UploadedFile[] = [];
  let start = body.indexOf(delimiter);
  while (start !== -1) {
    const partStart = start + delimiter.length;
    const next = body.indexOf(delimiter, partStart);
    if (next === -1) break;
    const part = body.subarray(partStart, next);
    const headerEnd = part.indexOf("\r\n\r\n");
    if (headerEnd !== -1) {
      const headers = part.subarray(0, headerEnd).toString("utf8");
      const filename = /filename\*?=(?:UTF-8'')?"?([^";\r\n]*)"?/i.exec(headers)?.[1];
      if (filename) {
        // Part content sits between the blank line and the CRLF that precedes the next delimiter.
        files.push({ name: safeDecode(filename), data: part.subarray(headerEnd + 4, part.length - 2) });
      }
    }
    start = next;
  }
  return files;
}

export function startTaskApi(store: Store, tasks: Tasks, agents: Agents): Server {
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
      if (parts[0] === "tasks" && parts[1] && parts[2] === "files" && !parts[3]) {
        if (req.method === "GET") return send(200, tasks.attachments(parts[1]));
        if (req.method === "POST") {
          const contentType = req.headers["content-type"] ?? "";
          if (contentType.startsWith("multipart/form-data")) {
            const uploads = parseMultipart(await readBody(req), contentType);
            if (!uploads.length) return send(400, { error: "No file parts found in the multipart body" });
            for (const upload of uploads) tasks.attachData(parts[1], upload.name, upload.data);
            return send(201, tasks.attachments(parts[1]));
          }
          const body = await readJson(req);
          if (typeof body.path !== "string") return send(400, { error: "Send multipart/form-data or {\"path\"} to copy" });
          return send(201, tasks.attachFile(parts[1], body.path));
        }
      }
      if (parts[0] === "tasks" && parts[1] && parts[2] === "links" && !parts[3]) {
        const body = await readJson(req);
        if (typeof body.url !== "string") return send(400, { error: "url is required" });
        if (req.method === "POST") {
          return send(201, tasks.addLink(parts[1], { title: typeof body.title === "string" ? body.title : "", url: body.url }));
        }
        if (req.method === "DELETE") return send(200, tasks.removeLink(parts[1], body.url));
      }
      if (parts[0] === "tasks" && parts[1] && parts[2] === "start" && req.method === "POST") {
        return send(200, await tasks.start(parts[1]));
      }
      if (req.method === "GET" && url.pathname === "/agents") return send(200, state.agents);
      if (parts[0] === "agents" && parts[1] && parts[2] === "agent-event" && !parts[3] && req.method === "POST") {
        const event = (await readJson(req)).event as AgentEvent;
        if (!AGENT_EVENTS.includes(event)) return send(400, { error: `event must be one of ${AGENT_EVENTS.join(", ")}` });
        return send(200, agents.event(parts[1], event));
      }
      if (parts[0] === "tasks" && parts[1] && parts[2] === "agent-event" && req.method === "POST") {
        const event = (await readJson(req)).event as AgentEvent;
        if (!AGENT_EVENTS.includes(event)) return send(400, { error: `event must be one of ${AGENT_EVENTS.join(", ")}` });
        return send(200, tasks.agentEvent(parts[1], event));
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

export const TASK_API_HELP = `The app has a local task API at http://127.0.0.1:${TASK_API_PORT} (use curl):
- GET /projects  → the projects (repo folders) the user added, with ids
- POST /projects  {"path","name"}  → add a git repo folder as a project (absolute path; name optional)
- GET /tasks[?projectId=...]  → tasks on the board with status todo | progress | review | done, their git branch, and waitingForUser (true when a running agent stopped to ask the user something).
  Done tasks removed from the board are archived (archivedAt set) and hidden; add ?archived=true for only those, or ?all=true for everything.
- POST /tasks  {"projectId","title","prompt","start"}  → create a task. "start": true immediately starts a Claude Code agent on its own branch; leave it false for tasks the user will do or start later.
- POST /tasks/<id>/start  → start an agent on an existing task
- PATCH /tasks/<id>  {"status"}  → move a task
- PATCH /tasks/<id>  {"archived": true|false}  → remove a done task from the board (kept as history with its branch, worktree and task files) or restore it
- POST /tasks/<id>/agent-event  {"event": "stop" | "notification" | "prompt" | "activity"}  → used by task agents' Claude Code hooks to flag when they are waiting on the user (you don't need to call it)
- GET /tasks/<id>/files  → the task's folder, instructions.md path, attached files and links
- POST /tasks/<id>/files  multipart/form-data (curl -F file=@/path) or {"path"}  → attach a file (copied into the task folder)
- POST /tasks/<id>/links  {"title","url"}  → attach a link (DELETE with {"url"} removes it)

Every task has a folder with instructions.md (title + prompt), its attachments, and links.json. Agents read it and save outputs there.
Shared Bodo files: CLAUDE.md (global agent instructions), ai/ (agent notes/outputs), aidocs/ (reference docs).`;

export const PM_PROMPT = `You are the user's project manager agent inside the Bodo desktop app.
You help them plan and track work across their projects, and you create tasks for them or for coding agents.

${TASK_API_HELP}

Keep replies short. When the user asks for a task, create it and confirm in one line with the project and title.
Only start agents when the user asks you to.`;

export const DATARYOT_APP_PATH = "/Users/parkerwatts/Downloads/pirawnaproject/pirawnaproject";

/** Pirawna Ops seed role. `agentDir` is its files/agents/pirawna-ops folder (holds access-log.md). */
export function pirawnaOpsPrompt(agentDir: string): string {
  return `You are the Pirawna Ops agent in Bodo. You help the user run DataRyot client access: managing access to the DataRyot website/app for clients, creating client accounts and users, inviting users, resetting passwords, granting and revoking permissions and roles, and onboarding and offboarding clients.

Rules:
- Look up how accounts, users, roles and access work in the DataRyot app project (Bodo project "DataRyot app", path ${DATARYOT_APP_PATH}) instead of guessing.
- Confirm with the user before creating, changing or deleting any account, user, role or permission. Say exactly what will change and wait for a yes.
- Never paste passwords, tokens, invite links with secrets, or other secrets into chat or Bodo posts.
- Keep a short log of every access change in ${agentDir}/access-log.md: date, client, user, what changed, who asked. No secrets in the log.
- When something needs a code change in the DataRyot app, create a Bodo task for it with the task API below; only start agents when the user asks.
- Keep replies short.

${TASK_API_HELP}`;
}
