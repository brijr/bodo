import type { AlwaysKind } from "../shared/always";
import type { AgentHookSummary, BoardSettings, HookEvent, NeedsYouItem, Post, SeenCard, SeenPost, T3ActionRequest } from "../shared/types";
import { isStale } from "./drafts";
import { parseErrorResponse } from "./utils";

/** Bodo never answered, so what was sent may or may not have arrived. */
export class Unreachable extends Error {}

const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** A computer that fell asleep can take the call and never answer. Passing something on to another one takes longer. */
const ANSWER_WAIT_MS = 12_000;
const RELAY_WAIT_MS = 40_000;

export interface Sending {
  /** Gives up on a try. One that can be given up on also has a limited time to be answered. */
  signal?: AbortSignal;
  /** How long after the tap it may still go out by itself. */
  limit?: number;
}

/** `keepalive` lets a write that is still in flight survive the tab closing. */
const post = (path: string, body: unknown, fallback: string, relays = false, signal?: AbortSignal): Promise<Response> =>
  call(
    path,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body ?? {}),
      keepalive: true,
      signal,
    },
    fallback,
    relays
  );

async function call(path: string, init: RequestInit, fallback: string, relays = false): Promise<Response> {
  let res: Response;
  const limit = AbortSignal.timeout(relays ? RELAY_WAIT_MS : ANSWER_WAIT_MS);
  const signal = init.signal && ("any" in AbortSignal ? AbortSignal.any([init.signal, limit]) : limit);
  try {
    res = await fetch(path, { ...init, signal });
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

/** Names one tap on Send or on an answer, so Bodo keeps it once however often it is sent. Starts with when that was. */
export function newSendKey(): string {
  const random = Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, "0"));
  return Date.now().toString(36).padStart(9, "0") + random.join("");
}
const madeAt = (key: string) => parseInt(key.slice(0, 9), 36);

/**
 * Sends again when the connection drops, as it does when a phone locks. That goes on for an hour,
 * also if the page slept through most of it. Later than that it only asks whether it arrived.
 * Gives back what Bodo said, unless all it knows is that it arrived.
 */
async function untilHeard<T>(key: string, send: () => Promise<T>, { signal, limit }: Sending = {}): Promise<T | undefined> {
  for (const pause of [1000, 3000, 0]) {
    if (isStale(madeAt(key), Date.now(), limit)) {
      await untilKnown(key, limit);
      return;
    }
    try {
      return await send();
    } catch (err) {
      if (!(err instanceof Unreachable) || signal?.aborted) throw err;
      if (pause > 0) await wait(pause);
      // It may be only the word back that got lost, so ask before saying it wasn't sent
      else if (!(await wasSent(key).catch(() => false))) throw err;
      if (signal?.aborted) throw err;
    }
  }
}

/** Whether what was sent under this key has arrived. */
export async function wasSent(key: string): Promise<boolean> {
  const signal = AbortSignal.timeout(ANSWER_WAIT_MS);
  const res = await call(`/api/sent/${key}`, { cache: "no-store", signal }, "Could not check whether it was sent");
  return ((await res.json()) as { sent: boolean }).sent;
}

/** It may have arrived without word of that getting back, and only Bodo can say. */
async function untilKnown(key: string, limit = 3_600_000): Promise<void> {
  for (;;) {
    try {
      if (await wasSent(key)) return;
      break;
    } catch (err) {
      if (!(err instanceof Unreachable)) throw err;
      await wait(10_000);
    }
  }
  const hours = limit / 3_600_000;
  throw new Error(`That was over ${hours === 1 ? "an hour" : `${hours} hours`} ago, so it didn’t go out by itself.`);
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

export async function changeSettings(settings: Partial<BoardSettings>): Promise<void> {
  await post("/api/settings", settings, "Could not change that");
}

export async function dismissItem(id: string): Promise<void> {
  await post(`/api/items/${encodeURIComponent(id)}/dismiss`, {}, "Could not dismiss");
}

export async function nudge(postId: string): Promise<void> {
  const path = `/api/posts/${encodeURIComponent(postId)}/nudge`;
  const res = await post(path, {}, "Could not nudge", true);
  if (!res.ok) throw new Error(await parseErrorResponse(res, "Could not deliver the answer"));
}

export async function t3Action(
  req: T3ActionRequest & { key?: string; seen?: SeenCard },
  fallback: string,
  signal?: AbortSignal
): Promise<unknown> {
  const res = await post("/api/t3/action", req, fallback, true, signal);
  const json = (await res.json()) as { ok: boolean; output?: unknown; error?: string };
  if (!json.ok) throw new Error(json.error || fallback);
  return json.output;
}

interface PostTarget {
  kind: "post";
  postId: string;
  resolve: boolean;
  seen: SeenPost;
}

/**
 * Where an answer goes, and what you had in front of you when you gave it. Kept with one that is on
 * its way, so it can go out after a reload.
 */
export type AnswerTarget =
  | PostTarget
  | { kind: "t3-question"; host: string; runId: string; waitName: string; seen: SeenCard | undefined }
  | { kind: "t3-request"; host: string; threadId: string; seen: SeenCard | undefined };

/** `onItsWay` has the keys of what you wrote on it that Bodo doesn't show yet. */
export function postTarget(
  { id, replies, resolvedAt }: Pick<Post, "id" | "replies" | "resolvedAt">,
  resolve: boolean,
  onItsWay: string[] = []
): PostTarget {
  const yours = replies.filter((r) => r.source === "human" || r.source === "cli").map((r) => r.id);
  return {
    kind: "post",
    postId: id,
    resolve,
    seen: { replies: [...yours, ...onItsWay.map((key) => `rep_${key}`)], open: resolvedAt === null },
  };
}

export function answerTarget(item: NeedsYouItem): AnswerTarget {
  if (item.kind === "post") return postTarget({ id: item.postId, replies: item.replies, resolvedAt: null }, true);
  if (item.kind === "t3-question") {
    return { kind: "t3-question", host: item.host, runId: item.runId, waitName: item.waitName, seen: item.seen };
  }
  return { kind: "t3-request", host: item.host, threadId: item.threadId, seen: item.seen };
}

/** Gives back the post with the reply on it. */
async function writeOn(
  { postId, resolve, seen }: PostTarget,
  text: string,
  key?: string,
  signal?: AbortSignal
): Promise<Post | undefined> {
  const res = await post(
    `/api/posts/${encodeURIComponent(postId)}/replies`,
    { message: text, author: "you", source: "human", resolve, key, seen },
    "Could not send reply",
    false,
    signal
  );
  // It arrived, also when the rest of the answer gets lost
  return (res.json() as Promise<Post>).catch(() => undefined);
}

/** Sends an answer to wherever the question came from. Bodo turns it down when it is no longer the question you saw. */
export async function sendAnswer(to: AnswerTarget, text: string, key?: string, sending: Sending = {}): Promise<void> {
  const { signal } = sending;
  const send = (): Promise<unknown> => {
    if (to.kind === "post") return writeOn(to, text, key, signal);
    const answer = { host: to.host, key, seen: to.seen };
    return to.kind === "t3-question"
      ? t3Action(
          { ...answer, action: "signal", runId: to.runId, waitName: to.waitName, value: { choice: text } },
          "Failed to answer workflow",
          signal
        )
      : t3Action({ ...answer, action: "send", threadId: to.threadId, message: text }, "Failed to send message to T3", signal);
  };
  await (key ? untilHeard(key, send, sending) : send());
}

/** Writes on a post in the feed, and gives it back with that on it. `earlier` has the keys of what you wrote on it before. */
export const replyToPost = (
  on: Parameters<typeof postTarget>[0],
  message: string,
  resolve: boolean,
  key: string,
  earlier: string[]
): Promise<Post | undefined> => untilHeard(key, () => writeOn(postTarget(on, resolve, earlier), message, key));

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
