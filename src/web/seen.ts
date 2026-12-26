import { ALWAYS_AUTHOR } from "../shared/always";
import { STREAM_LIMIT, type Post } from "../shared/types";
import { isAutoAnswered } from "./fold";
import type { StorageLike } from "./stateCache";

/** What this device has shown you. */
export interface Seen {
  /** Everything that came in up to here is over and done with. */
  since: number;
  /** Of what came in later, the posts you have seen: when each came in, and when you saw it. */
  posts: Record<string, [cameIn: number, seenAt: number]>;
}

export const SEEN_KEY = "bodo:seen";
/** When you last left the board. */
const LEFT_KEY = "bodo:lastSeenAt";
/** The last time you left for long enough that what you had seen is gone. */
const GONE_KEY = "bodo:newSince";
/** A shorter time away, or a reload, is still the same look. */
export const AWAY_MS = 60_000;
/** Past this many the oldest are forgotten, and count as seen along with everything before them. */
export const MAX_SEEN = 300;

/** When a post became something to look at. */
export const cameIn = (p: Post) => Date.parse((isAutoAnswered(p) && p.resolvedAt) || p.createdAt);

/** Your own posts, and what you answered or closed yourself, are never news. */
const isYours = (p: Post) =>
  p.agent.toLowerCase() === "you" ||
  ((p.state === "needs-you" || p.state === "blocked" || p.state === "todo") &&
    (p.resolvedBy === "you" || p.replies.some((r) => r.source === "human" && r.author !== ALWAYS_AUTHOR)));

/** Whether a post has yet to be seen. */
export const isUnseen = (seen: Seen, p: Post) => cameIn(p) > seen.since && !isYours(p) && !(p.id in seen.posts);

/**
 * Whether a post still counts as new. One you have seen does until you go away: `left` is when
 * you last did.
 */
export const isNew = (seen: Seen, p: Post, left: number) =>
  isUnseen(seen, p) || (cameIn(p) > seen.since && (seen.posts[p.id]?.[1] ?? 0) > left);

/** Records these posts as seen. Those already seen keep the time you first saw them. */
export function markSeen(seen: Seen, posts: Post[], now: number): Seen {
  const fresh = posts.filter((p) => cameIn(p) > seen.since && !(p.id in seen.posts));
  if (fresh.length === 0) return seen;
  return cap({
    since: seen.since,
    posts: { ...seen.posts, ...Object.fromEntries(fresh.map((p) => [p.id, [cameIn(p), now]])) },
  });
}

/** Moves `since` up to the oldest post that is still new. `posts` is everything there is from after it. */
export function compact(seen: Seen, posts: Post[], left: number): Seen {
  const later = posts.filter((p) => cameIn(p) > seen.since);
  if (later.length === 0) return seen;
  const news = later.filter((p) => isNew(seen, p, left)).map(cameIn);
  const since = news.length > 0 ? Math.min(...news) - 1 : Math.max(...later.map(cameIn));
  return since > seen.since ? from(since, seen) : seen;
}

/** What two tabs on this device have seen between them. */
export const mergeSeen = (a: Seen, b: Seen): Seen =>
  cap(from(Math.max(a.since, b.since), { since: 0, posts: { ...b.posts, ...a.posts } }));

function from(since: number, seen: Seen): Seen {
  return { since, posts: Object.fromEntries(Object.entries(seen.posts).filter(([, [at]]) => at > since)) };
}

function cap(seen: Seen): Seen {
  const times = Object.values(seen.posts).map(([at]) => at);
  if (times.length <= MAX_SEEN) return seen;
  return from(times.sort((a, b) => b - a)[MAX_SEEN]!, seen);
}

export function readSeen(storage: StorageLike | null): Seen | null {
  try {
    const { since, posts } = JSON.parse(storage?.getItem(SEEN_KEY) ?? "null") as Seen;
    if (!Number.isFinite(since) || !posts || typeof posts !== "object") return null;
    const kept = Object.entries(posts).filter(
      ([, t]) => Array.isArray(t) && t.length === 2 && t.every((n) => Number.isFinite(n))
    );
    return { since, posts: Object.fromEntries(kept) };
  } catch {
    return null;
  }
}

/** Saves it together with what another tab saved meanwhile. Returns both. */
export function writeSeen(storage: StorageLike | null, seen: Seen): Seen {
  const stored = readSeen(storage);
  const next = stored ? mergeSeen(seen, stored) : seen;
  try {
    storage?.setItem(SEEN_KEY, JSON.stringify(next));
  } catch {
    // Private mode or no room: it lasts as long as the page
  }
  return next;
}

/**
 * What a page starts with. The first visit starts from now. A device that only has the time it
 * last looked, from before single posts were kept, starts from that.
 */
export function openSeen(storage: StorageLike | null, now: number): { seen: Seen; left: number } {
  let left = now;
  try {
    const read = (key: string) => Number(storage?.getItem(key)) || 0;
    const last = read(LEFT_KEY);
    if (last > 0) left = now - last < AWAY_MS ? read(GONE_KEY) || last : last;
  } catch {
    // Private mode: every visit is the first
  }
  return { seen: readSeen(storage) ?? { since: left, posts: {} }, left };
}

const stamp = (key: string) => (storage: StorageLike | null, at: number) => {
  try {
    storage?.setItem(key, String(at));
  } catch {
    // It lasts as long as the page
  }
};
export const stampLeft = stamp(LEFT_KEY);
export const stampGone = stamp(GONE_KEY);

/** What only shows on Home: finished work, and what Bodo answered for you. */
export const isFinished = (p: Post) => p.state === "done" || isAutoAnswered(p);

/** Whether the board's latest posts go back to everything you have yet to see. */
export const reachesBack = (seen: Seen, stream: Post[]) =>
  stream.length < STREAM_LIMIT || Date.parse(stream.at(-1)!.createdAt) <= seen.since;

/**
 * The board carries the latest posts. Returns `older` with the finished ones that just dropped off
 * its end, or null when so much came in at once that some may be missing.
 */
export function keepOlder(older: Post[], before: Post[], stream: Post[]): Post[] | null {
  const ids = new Set(stream.map((p) => p.id));
  if (before.length > 0 && !before.some((p) => ids.has(p.id))) return null;
  const last = stream.at(-1);
  // Gone from the middle of the list means replaced, not pushed out
  const dropped = before.filter((p) => isFinished(p) && !ids.has(p.id) && last && p.createdAt <= last.createdAt);
  return dropped.length > 0 ? [...dropped, ...older] : older;
}

/** Whether most of a row can be seen between two edges, or it fills most of the space there is. */
export function mostlyVisible(row: { top: number; bottom: number }, view: { top: number; bottom: number }): boolean {
  const shown = Math.min(row.bottom, view.bottom) - Math.max(row.top, view.top);
  return shown > 0 && shown >= 0.6 * Math.min(row.bottom - row.top, view.bottom - view.top);
}

const LOOK_MS = 1000;

/** Works out which rows have been on screen long enough to count as seen. */
export class Looking {
  private from = new Map<string, number>();
  private last = -Infinity;

  /** Call a few times a second with the rows on screen now. Returns those there for a second. */
  step(now: number, onScreen: string[]): string[] {
    // The phone was asleep in between, or the tab was slowed down
    if (now - this.last > LOOK_MS) this.from.clear();
    this.last = now;
    const shown = new Set(onScreen);
    for (const id of this.from.keys()) if (!shown.has(id)) this.from.delete(id);
    for (const id of shown) if (!this.from.has(id)) this.from.set(id, now);
    return [...shown].filter((id) => now - this.from.get(id)! >= LOOK_MS);
  }
}
