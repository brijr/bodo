import type { AlwaysKind } from "../shared/always";
import type { AgentHookSummary, HookEvent, NeedsYouItem, T3ActionRequest } from "../shared/types";
import { parseErrorResponse } from "./utils";

/** Bodo never answered, so what was sent may or may not have arrived. */
class Unreachable extends Error {}

const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** `keepalive` lets a write that is still in flight survive the tab closing. */
async function post(path: string, body: unknown, fallback: string, relays = false): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body ?? {}),
      keepalive: true,
    });
  } catch {
    throw new Unreachable("Could not reach Bodo.");
  }
  if (res.ok) return res;
  // Bodo says 502 when the machine it passes something on to fails, with the reason in the body.
  // From anything else it means Bodo itself is not there
  const json = res.headers.get("content-type")?.includes("application/json");
  if (relays && res.status === 502 && json) return res;
  if (res.status >= 502 && res.status <= 504 && !json) throw new Unreachable("Could not reach Bodo.");
  throw new Error(await parseErrorResponse(res, fallback));
}

/** Names one thing you send, so Bodo keeps it once however often it is sent. */
export function newSendKey(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Sends again when the connection drops, as it does when a phone locks. Only for what carries a key. */
async function untilHeard<T>(key: string | undefined, send: () => Promise<T>): Promise<T> {
  for (const pause of key ? [1000, 3000] : []) {
    try {
      return await send();
    } catch (err) {
      if (!(err instanceof Unreachable)) throw err;
      await wait(pause);
    }
  }
  return send();
}

export async function replyToPost(postId: string, message: string, resolve = false, key?: string): Promise<void> {
  await untilHeard(key, () =>
    post(
      `/api/posts/${encodeURIComponent(postId)}/replies`,
      { message, author: "you", source: "human", resolve, key },
      "Could not send reply"
    )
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
  const res = await post(path, {}, "Could not nudge", true);
  if (!res.ok) throw new Error(await parseErrorResponse(res, "Could not deliver the answer"));
}

export async function t3Action(req: T3ActionRequest, fallback: string, key?: string): Promise<unknown> {
  const res = await untilHeard(key, () => post("/api/t3/action", { ...req, key }, fallback, true));
  const json = (await res.json()) as { ok: boolean; output?: unknown; error?: string };
  if (!json.ok) throw new Error(json.error || fallback);
  return json.output;
}

/** Where an answer goes. Kept with one that is on its way, so it can go out after a reload. */
export type AnswerTarget =
  | { kind: "post"; postId: string; resolve: boolean }
  | { kind: "t3-question"; host: string; runId: string; waitName: string }
  | { kind: "t3-request"; host: string; threadId: string };

export function answerTarget(item: NeedsYouItem): AnswerTarget {
  if (item.kind === "post") return { kind: "post", postId: item.postId, resolve: true };
  if (item.kind === "t3-question") {
    return { kind: "t3-question", host: item.host, runId: item.runId, waitName: item.waitName };
  }
  return { kind: "t3-request", host: item.host, threadId: item.threadId };
}

/** Sends an answer to wherever the question came from. */
export async function sendAnswer(to: AnswerTarget, text: string, key?: string): Promise<void> {
  if (to.kind === "post") return replyToPost(to.postId, text, to.resolve, key);
  if (to.kind === "t3-question") {
    const { host, runId, waitName } = to;
    await t3Action({ host, action: "signal", runId, waitName, value: { choice: text } }, "Failed to answer workflow", key);
    return;
  }
  await t3Action(
    { host: to.host, action: "send", threadId: to.threadId, message: text },
    "Failed to send message to T3",
    key
  );
}

export const answerItem = (item: NeedsYouItem, choice: string, key?: string): Promise<void> =>
  sendAnswer(answerTarget(item), choice, key);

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
  const res = await post(`/api/hooks/${encodeURIComponent(agent)}/test`, {}, "Could not test webhook", true);
  const json = (await res.json()) as { ok: boolean; status: number | null; error?: string };
  if (!res.ok || !json.ok) throw new Error(json.error || `Webhook returned HTTP ${json.status ?? "error"}`);
  return json;
}

export function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
