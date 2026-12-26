import type { NeedsYouItem, Post, SeenCard, SeenPost } from "./types";

export interface PostTarget {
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
