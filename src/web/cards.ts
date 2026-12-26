import type { NeedsYouItem, Post } from "../shared/types";
import { isUndelivered } from "./fold";

type Question = Extract<NeedsYouItem, { kind: "post" }>;

/** What can wait: a task an agent left, or a question put off. It has a card like any question. */
export type Task = Omit<Question, "state"> & {
  state: "todo";
  /** What you wrote on it didn't reach its agent, and can be sent again. */
  notSent?: boolean;
};

export type Card = NeedsYouItem | Task;

const asTask = (p: Post): Task => ({
  ...p,
  // The same as while it was a question, so its card moves when you put it off
  id: `post:${p.id}`,
  kind: "post",
  postId: p.id,
  state: "todo",
  actor: p.agent,
  title: p.topic || p.repo || p.agent,
  t3Url: p.t3Url ?? null,
  notSent: p.canNudge && !p.delivering && isUndelivered(p),
});

/** The board's own, and questions put off a moment ago that it doesn't have there yet. The oldest first. */
export function tasksFrom(todos: Post[], putOff: Question[]): Task[] {
  const byId = new Map<string, Task>();
  for (const q of putOff) byId.set(q.id, { ...q, state: "todo", alwaysKind: undefined, askedAnyway: undefined });
  for (const p of todos) byId.set(`post:${p.id}`, asTask(p));
  return [...byId.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}
