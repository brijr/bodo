import { ALWAYS_AUTHOR } from "../shared/always";
import { sameRexBlock } from "../shared/rex";
import type { Post } from "../shared/types";

/** Whether `done` finished what `started` was part of: the same rules a "done" clears a row by. */
function finishes(done: Post, started: Post): boolean {
  if (done.agent.toLowerCase() !== started.agent.toLowerCase()) return false;
  if ((done.rexBlock || started.rexBlock) && !sameRexBlock(done, started)) return false;
  // An agent running several tasks names each one; a different name is a different task
  if (done.topic && started.topic) return done.topic.toLowerCase() === started.topic.toLowerCase();
  if (done.rexBlock) return true;
  if (done.threadId && started.threadId) return done.threadId === started.threadId;
  return (
    done.host === started.host &&
    done.repo?.toLowerCase() === started.repo?.toLowerCase() &&
    (!done.branch || !started.branch || done.branch === started.branch)
  );
}

/** Answered by a standing yes. The human never saw the question, so it stays in plain sight. */
export const isAutoAnswered = (p: Post) => p.resolvedBy === ALWAYS_AUTHOR;

/** Part of a task rather than its result: where it started, a question it asked, a note. */
const partOfTask = (p: Post) =>
  !p.to &&
  !isAutoAnswered(p) &&
  (p.state === "working" ||
    p.state === "note" ||
    ((p.state === "needs-you" || p.state === "blocked") && p.resolvedAt !== null));

/**
 * Puts each post that was part of a task (Started, an answered question, a note) inside the Done
 * that finished it. Takes posts newest first. A handoff to another agent, or a post `keep` holds
 * on to, stays a row.
 */
export function foldIntoDone(
  posts: Post[],
  keep: (post: Post) => boolean = () => false
): { rows: Post[]; partsBy: Map<string, Post[]> } {
  const rows: Post[] = [];
  const dones: Post[] = [];
  const partsBy = new Map<string, Post[]>();
  for (const p of posts) {
    if (partOfTask(p) && !keep(p)) {
      // The nearest one after it
      const done = dones.findLast((d) => finishes(d, p));
      if (done) {
        partsBy.set(done.id, [...(partsBy.get(done.id) ?? []), p]);
        continue;
      }
    }
    if (p.state === "done") dones.push(p);
    rows.push(p);
  }
  return { rows, partsBy };
}

const sameDay = (a: string, b: string) => new Date(a).toDateString() === new Date(b).toDateString();

/** A finished update nobody needs to read on its own: no replies, not for anyone. */
const routine = (p: Post) => p.state === "done" && p.replies.length === 0 && !p.to;

/**
 * Folds a run of finished updates from the same agent on the same repo, on the same day, into
 * the newest of them. Takes rows newest first; `keep` holds a post out as its own row.
 */
export function groupRepeats(
  rows: Post[],
  keep: (post: Post) => boolean = () => false
): { rows: Post[]; earlierBy: Map<string, Post[]> } {
  const out: Post[] = [];
  const earlierBy = new Map<string, Post[]>();
  for (const p of rows) {
    const lead = out.at(-1);
    if (
      lead &&
      routine(lead) &&
      ((!lead.rexBlock && !p.rexBlock) || sameRexBlock(lead, p)) &&
      routine(p) &&
      !keep(p) &&
      lead.agent.toLowerCase() === p.agent.toLowerCase() &&
      lead.repo?.toLowerCase() === p.repo?.toLowerCase() &&
      (lead.topic ?? "").toLowerCase() === (p.topic ?? "").toLowerCase() &&
      sameDay(lead.createdAt, p.createdAt)
    ) {
      earlierBy.set(lead.id, [...(earlierBy.get(lead.id) ?? []), p]);
      continue;
    }
    out.push(p);
  }
  return { rows: out, earlierBy };
}

/** The last thing you wrote on a post. */
export const lastSaid = (p: Post) => p.replies.findLast((r) => r.source === "human");

/**
 * An answer its agent never got. Long enough for a working agent to check in; after a day,
 * sending it on would only confuse. One that T3 has in line isn't late, unless it was refused before.
 */
export function isUndelivered(p: Post, now = Date.now()): boolean {
  // You can write on a task without finishing it
  const at = p.state === "todo" ? lastSaid(p)?.createdAt : p.resolvedAt;
  if (p.pickup !== "waiting" || p.nudgedAt || !at) return false;
  if (p.gaveUp) return true;
  const minutes = (now - Date.parse(at)) / 60_000;
  return ((minutes >= 15 && !p.delivering) || p.deliveryFailed === true) && minutes < 24 * 60;
}

/** What Bodo is doing about an answer that didn't get there, or null when that is up to you. */
export function deliveryNote(p: Post, now = Date.now()): string | null {
  if (p.delivering) return "Sent again. Waiting for it to start on it.";
  if (p.gaveUp) return "Bodo has stopped trying. Send it again if it still matters.";
  if (!p.retryAt) return null;
  const minutes = Math.round((Date.parse(p.retryAt) - now) / 60_000);
  // It is held back while its agent is on something else
  if (now > Date.parse(p.retryAt) + 10_000) return "Trying again once it is free.";
  if (minutes < 1) return "Trying again in a moment.";
  return `Trying again in ${minutes < 60 ? `${minutes} min` : "an hour"}.`;
}

/** Agents' notes to each other ("GO 400 MERGED (CAREFUL_SOLO…"): status codes and hashes, not a sentence. */
export function looksLikeLog(text: string): boolean {
  const start = text.trim().slice(0, 80);
  const shouting = /^[A-Z][A-Z0-9_]*(\s+[A-Z0-9_]+)+(?=\W|$)/.test(start);
  const hash = /\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{10,40}\b/.test(start);
  return shouting || hash;
}
