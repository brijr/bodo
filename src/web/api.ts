import type { AlwaysKind } from "../shared/always";
import type { AgentHookSummary, HookEvent, NeedsYouItem, T3ActionRequest } from "../shared/types";
import { parseErrorResponse } from "./utils";

/** `keepalive` lets a write that is still in flight survive the tab closing. */
async function post(path: string, body: unknown, fallback: string): Promise<Response> {
  const res = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body ?? {}),
    keepalive: true,
  });
  if (!res.ok && res.status !== 502) throw new Error(await parseErrorResponse(res, fallback));
  return res;
}

export async function replyToPost(postId: string, message: string, resolve = false): Promise<void> {
  await post(
    `/api/posts/${encodeURIComponent(postId)}/replies`,
    { message, author: "you", source: "human", resolve },
    "Could not send reply"
  );
}

export async function resolvePost(postId: string): Promise<void> {
  await post(`/api/posts/${encodeURIComponent(postId)}/resolve`, {}, "Could not mark done");
}

export async function deferToTodo(postId: string): Promise<void> {
  await post(`/api/posts/${encodeURIComponent(postId)}/todo`, {}, "Could not move to tasks");
}

export async function setAlwaysYes(repo: string, kind: AlwaysKind, on: boolean): Promise<void> {
  await post("/api/always-yes", { repo, kind, on }, "Could not change that");
}

export async function setAgentsWake(on: boolean): Promise<void> {
  await post("/api/settings", { agentsWake: on }, "Could not change that");
}

export async function dismissItem(id: string): Promise<void> {
  await post(`/api/items/${encodeURIComponent(id)}/dismiss`, {}, "Could not dismiss");
}

export async function nudge(postId: string): Promise<void> {
  const path = `/api/posts/${encodeURIComponent(postId)}/nudge`;
  const res = await post(path, {}, "Could not nudge");
  if (!res.ok) throw new Error(await parseErrorResponse(res, "Could not deliver the answer"));
}

export async function t3Action(req: T3ActionRequest, fallback: string): Promise<unknown> {
  const res = await post("/api/t3/action", req, fallback);
  const json = (await res.json()) as { ok: boolean; output?: unknown; error?: string };
  if (!json.ok) throw new Error(json.error || fallback);
  return json.output;
}

/** Sends an answer to wherever the question came from. */
export async function answerItem(item: NeedsYouItem, choice: string): Promise<void> {
  if (item.kind === "post") return replyToPost(item.postId, choice, true);
  if (item.kind === "t3-question") {
    await t3Action(
      {
        host: item.host,
        action: "signal",
        runId: item.runId,
        waitName: item.waitName,
        value: { choice },
      },
      "Failed to answer workflow"
    );
    return;
  }
  await t3Action(
    { host: item.host, action: "send", threadId: item.threadId, message: choice },
    "Failed to send message to T3"
  );
}

export async function saveAgentHook(input: {
  agent: string;
  url: string;
  secret?: string | null;
  events?: HookEvent[];
}): Promise<AgentHookSummary> {
  const res = await post("/api/hooks", input, "Could not save webhook");
  return (await res.json()) as AgentHookSummary;
}

export async function deleteAgentHook(agent: string): Promise<void> {
  const res = await fetch(`/api/hooks/${encodeURIComponent(agent)}`, {
    method: "DELETE",
    keepalive: true,
  });
  if (!res.ok) throw new Error(await parseErrorResponse(res, "Could not remove webhook"));
}

export async function testAgentHook(
  agent: string
): Promise<{ ok: boolean; status: number | null; error?: string }> {
  const res = await post(`/api/hooks/${encodeURIComponent(agent)}/test`, {}, "Could not test webhook");
  const json = (await res.json()) as { ok: boolean; status: number | null; error?: string };
  if (!res.ok || !json.ok) throw new Error(json.error || `Webhook returned HTTP ${json.status ?? "error"}`);
  return json;
}

export function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
