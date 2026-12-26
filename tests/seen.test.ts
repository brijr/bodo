import { describe, expect, test } from "bun:test";
import { STREAM_LIMIT, type Post } from "../src/shared/types";
import {
  AWAY_MS, Looking, MAX_SEEN, SEEN_KEY, cameIn, compact, isNew, isUnseen, keepOlder, markSeen, mergeSeen,
  mostlyVisible, openSeen, reachesBack, readSeen, stampGone, stampLeft, writeSeen, type Seen,
} from "../src/web/seen";
import type { StorageLike } from "../src/web/stateCache";

const NOON = Date.parse("2026-01-02T12:00:00Z");
const MIN = 60_000;
const at = (minutes: number) => new Date(NOON + minutes * MIN).toISOString();

const post = (id: string, minutes: number, extra: Partial<Post> = {}): Post => ({
  id, createdAt: at(minutes), agent: "claude", source: "mcp", host: "studio", repo: "shop", branch: "main",
  topic: null, to: null, state: "done", message: "", details: null, threadId: null, choices: [], multiSelect: false,
  recommended: null, images: [], actionUrl: null, touches: [], expiresAt: null, resolvedBy: null, resolvedAt: null,
  pickup: null, nudgedAt: null, handoff: null, replies: [], ...extra,
});

function device(entries: Record<string, string> = {}) {
  const saved = new Map(Object.entries(entries));
  const storage: StorageLike = { getItem: (k) => saved.get(k) ?? null, setItem: (k, v) => void saved.set(k, v) };
  return { saved, storage };
}
const broken: StorageLike = {
  getItem: () => { throw new Error("SecurityError"); },
  setItem: () => { throw new Error("QuotaExceededError"); },
};

/** A phone: rows that are looked at, and time away from them. */
function phone(posts: Post[], storage: StorageLike | null = device().storage) {
  let now = NOON;
  let { seen, left } = openSeen(storage, now);
  seen = writeSeen(storage, seen);
  stampGone(storage, left);
  return {
    news: () => posts.filter((p) => isNew(seen, p, left)).map((p) => p.id),
    look: (...ids: string[]) => {
      now += 1000;
      seen = writeSeen(storage, markSeen(seen, posts.filter((p) => ids.includes(p.id)), now));
    },
    wait: (ms: number) => void (now += ms),
    /** The page stays, hidden. */
    lock: (ms: number) => {
      stampLeft(storage, now);
      const from = now;
      now += ms;
      if (ms >= AWAY_MS) stampGone(storage, (left = from));
      seen = writeSeen(storage, compact(seen, posts, left));
    },
    /** The app is closed and opened again. */
    restart: (ms: number) => {
      stampLeft(storage, now);
      now += ms;
      ({ seen, left } = openSeen(storage, now));
      stampGone(storage, left);
      seen = writeSeen(storage, compact(seen, posts, left));
    },
  };
}

describe("finished work stays until it has been seen", () => {
  const posts = [post("c", 3), post("b", 2), post("a", 1)];

  test("across locks and restarts, however long", () => {
    const p = phone(posts);
    for (const away of [5_000, 2 * MIN, 24 * 60 * MIN]) {
      p.lock(away);
      p.restart(away);
      expect(p.news()).toEqual(["c", "b", "a"]);
    }
  });

  test("what was seen goes after a minute away, never before, and the rest stays", () => {
    const p = phone(posts);
    p.look("c", "b");
    p.wait(30 * MIN);
    expect(p.news()).toEqual(["c", "b", "a"]);
    p.lock(AWAY_MS - 1);
    p.restart(AWAY_MS - 1);
    expect(p.news()).toEqual(["c", "b", "a"]);
    p.lock(AWAY_MS);
    expect(p.news()).toEqual(["a"]);
    p.restart(24 * 60 * MIN);
    expect(p.news()).toEqual(["a"]);
    p.look("a");
    p.restart(AWAY_MS);
    expect(p.news()).toEqual([]);
  });

  test("a newer one that was seen doesn't take an older one with it", () => {
    const p = phone(posts);
    p.look("c");
    p.lock(5 * MIN);
    p.lock(5 * MIN);
    expect(p.news()).toEqual(["b", "a"]);
  });

  test("without storage it works for as long as the page is open", () => {
    for (const storage of [null, broken]) {
      const p = phone(posts, storage);
      p.look("c");
      expect(p.news()).toEqual(["c", "b", "a"]);
      p.lock(2 * MIN);
      expect(p.news()).toEqual(["b", "a"]);
    }
  });
});

test("a device that only knows when it last looked starts from there", () => {
  const old = post("old", -90);
  const fresh = post("fresh", -10);
  // Away since an hour ago
  const { storage } = device({ "bodo:lastSeenAt": String(NOON - 60 * MIN), "bodo:newSince": String(NOON - 600 * MIN) });
  const { seen, left } = openSeen(storage, NOON);
  expect([isNew(seen, old, left), isNew(seen, fresh, left)]).toEqual([false, true]);
  // The page reloaded to update itself, in the middle of a look
  const mid = openSeen(device({ "bodo:lastSeenAt": String(NOON - 1000), "bodo:newSince": String(NOON - 60 * MIN) }).storage, NOON);
  expect(isNew(mid.seen, fresh, mid.left)).toBe(true);
  // A first visit has nothing to catch up on
  const first = openSeen(device().storage, NOON);
  expect(isNew(first.seen, fresh, first.left)).toBe(false);
});

test("what you answered or wrote yourself is never news, what Bodo answered for you is", () => {
  const seen: Seen = { since: NOON, posts: {} };
  const reply = { id: "r", postId: "q", createdAt: at(6), author: "you", source: "human" as const, message: "Yes" };
  const question = (extra: Partial<Post>) => post("q", 5, { state: "needs-you", ...extra });
  expect(isUnseen(seen, question({ resolvedAt: at(6), resolvedBy: "you", replies: [reply] }))).toBe(false);
  expect(isUnseen(seen, post("t", 5, { agent: "you", state: "todo" }))).toBe(false);
  expect(isUnseen(seen, question({ resolvedAt: at(6), resolvedBy: "expired" }))).toBe(true);
  // By when it was answered, not asked
  const always = post("q", -5, { state: "needs-you", resolvedAt: at(6), resolvedBy: "always yes", replies: [{ ...reply, author: "always yes" }] });
  expect(cameIn(always)).toBe(NOON + 6 * MIN);
  expect(isUnseen(seen, always)).toBe(true);
});

test("what is kept stays small, and nothing still new is forgotten to make it so", () => {
  const posts = Array.from({ length: 50 }, (_, i) => post(`p${i}`, i + 1)).toReversed();
  let seen: Seen = markSeen({ since: NOON, posts: {} }, posts.slice(0, 40), NOON);
  expect(Object.keys(seen.posts)).toHaveLength(40);
  // Everything up to the oldest one still unseen is one moment in time
  seen = compact(seen, posts, NOON + 1);
  expect(isUnseen(seen, posts.at(-1)!)).toBe(true);
  seen = markSeen(seen, posts, NOON);
  seen = compact(seen, posts, NOON + 1);
  expect(seen).toEqual({ since: cameIn(posts[0]!), posts: {} });

  const many = Array.from({ length: MAX_SEEN + 100 }, (_, i) => post(`m${i}`, i + 1));
  const capped = markSeen({ since: NOON, posts: {} }, many, NOON);
  expect(Object.keys(capped.posts)).toHaveLength(MAX_SEEN);
  expect(many.some((p) => isUnseen(capped, p))).toBe(false);
});

test("two tabs add up, and nonsense in storage is ignored", () => {
  const { storage, saved } = device();
  const base: Seen = { since: NOON, posts: {} };
  writeSeen(storage, markSeen(base, [post("a", 1)], NOON));
  const both = writeSeen(storage, markSeen(base, [post("b", 2)], NOON + 1));
  expect(Object.keys(both.posts).toSorted()).toEqual(["a", "b"]);
  expect(readSeen(storage)).toEqual(both);
  // Cleared in one of them
  expect(mergeSeen(both, { since: NOON + 1 * MIN, posts: {} })).toMatchObject({ since: NOON + 1 * MIN, posts: { b: [NOON + 2 * MIN, NOON + 1] } });
  for (const junk of ["{", "null", "[]", '{"since":"x","posts":{}}', '{"since":1}']) {
    saved.set(SEEN_KEY, junk);
    expect(readSeen(storage)).toBeNull();
  }
  saved.set(SEEN_KEY, '{"since":1,"posts":{"a":[1],"b":[2,3],"c":"x"}}');
  expect(readSeen(storage)).toEqual({ since: 1, posts: { b: [2, 3] } });
});

test("finished work the board no longer carries is kept while it is unseen", () => {
  const stream = Array.from({ length: STREAM_LIMIT }, (_, i) => post(`s${i}`, 100 - i));
  expect(reachesBack({ since: NOON, posts: {} }, stream)).toBe(false);
  expect(reachesBack({ since: NOON + 50 * MIN, posts: {} }, stream)).toBe(true);
  expect(reachesBack({ since: 0, posts: {} }, stream.slice(1))).toBe(true);

  const next = [post("n1", 102), post("n2", 101), ...stream.slice(0, -2)];
  expect(keepOlder([], stream, next)!.map((p) => p.id)).toEqual(["s58", "s59"]);
  const earlier = [post("e", 1)];
  expect(keepOlder(earlier, stream, stream)).toBe(earlier);
  // Taken out from the middle, or never something finished
  expect(keepOlder([], stream, stream.toSpliced(10, 1))).toEqual([]);
  expect(keepOlder([], [...stream.slice(0, -1), post("w", 1, { state: "working" })], next)).not.toContainEqual(expect.objectContaining({ id: "w" }));
  // Nothing in common: there may be some in between
  expect(keepOlder([], stream, [post("far", 900)])).toBeNull();
});

test("a row counts once most of it has been on screen for a second", () => {
  const view = { top: 50, bottom: 650 };
  const row = (top: number, height: number) => mostlyVisible({ top, bottom: top + height }, view);
  expect(row(100, 80)).toBe(true);
  expect(row(620, 80)).toBe(false);
  expect(row(590, 80)).toBe(true);
  expect(row(-20, 80)).toBe(false);
  expect(row(900, 80)).toBe(false);
  // Taller than the screen
  expect(row(-400, 2000)).toBe(true);

  const looking = new Looking();
  expect(looking.step(0, ["a", "b"])).toEqual([]);
  for (const t of [250, 500, 750]) expect(looking.step(t, ["a", "b"])).toEqual([]);
  expect(looking.step(1000, ["a"])).toEqual(["a"]);
  // Scrolled away and back starts over
  expect(looking.step(1250, ["b"])).toEqual([]);
  expect(looking.step(2000, ["b"])).toEqual([]);
  expect(looking.step(2250, ["b"])).toEqual(["b"]);
  // The phone slept with it on screen
  const slept = new Looking();
  slept.step(0, ["a"]);
  expect(slept.step(600_000, ["a"])).toEqual([]);
});
