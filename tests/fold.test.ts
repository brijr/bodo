import { expect, test } from "bun:test";
import type { Post } from "../src/shared/types";
import { foldIntoDone, groupRepeats, deliveryNote, isUndelivered, looksLikeLog } from "../src/web/fold";

let n = 0;
const post = (state: Post["state"], extra: Partial<Post> = {}): Post => ({
  id: `p${n++}`, createdAt: "", agent: "claude", source: "mcp", host: "studio", repo: "shop", branch: "main",
  topic: null, to: null, state, message: "", details: null, threadId: null, choices: [], multiSelect: false, recommended: null,
  images: [], actionUrl: null, touches: [], expiresAt: null, resolvedBy: null,
  resolvedAt: null, pickup: null, nudgedAt: null, handoff: null, replies: [], ...extra,
});
/** Rows left over, and what is in each Done. */
const fold = (posts: Post[], keep?: (p: Post) => boolean) => {
  const { rows, partsBy } = foldIntoDone(posts, keep);
  return rows.map((r) => [r.id, ...(partsBy.get(r.id) ?? []).map((s) => s.id)].join(" "));
};

test("a Done takes in the Started posts it finished, newest first", () => {
  const [d2, w3, d1, w2, w1] = [post("done"), post("working"), post("done"), post("working"), post("working")];
  expect(fold([d2, w3, d1, w2, w1])).toEqual([`${d2.id} ${w3.id}`, `${d1.id} ${w2.id} ${w1.id}`]);
  // Started since
  const now = post("working");
  expect(fold([now, d1, w1])).toEqual([now.id, `${d1.id} ${w1.id}`]);
});

test("only the same session's work is folded", () => {
  const done = (extra = {}) => post("done", extra);
  for (const [d, w] of [
    [{}, { agent: "codex" }],
    [{}, { host: "laptop" }],
    [{}, { repo: "docs" }],
    [{ branch: "a" }, { branch: "b" }],
    [{ threadId: "t1" }, { threadId: "t2" }],
    [{}, { to: "codex" }],
  ] as Array<[Partial<Post>, Partial<Post>]>) {
    expect(fold([done(d), post("working", w)])).toHaveLength(2);
  }
  for (const [d, w] of [
    [{ agent: "Claude" }, {}],
    [{ repo: "Shop", branch: null }, {}],
    [{ threadId: "t1" }, {}],
    [{ threadId: "t1", repo: "docs", host: "laptop" }, { threadId: "t1" }],
  ] as Array<[Partial<Post>, Partial<Post>]>) {
    expect(fold([done(d), post("working", w)])).toHaveLength(1);
  }
  // A note folds in like Started; a question still open stays out
  expect(fold([done(), post("note"), post("needs-you"), post("working")])).toHaveLength(2);
  const held = post("working");
  expect(fold([done(), held], (p) => p === held)).toHaveLength(2);
});

test("a run of plain Done posts from one agent on one repo, the same day, becomes one row", () => {
  const at = (h: number) => new Date(2026, 11, 1, h).toISOString();
  const group = (rows: Post[], keep?: (p: Post) => boolean) => {
    const out = groupRepeats(rows, keep);
    return out.rows.map((r) => [r.id, ...(out.earlierBy.get(r.id) ?? []).map((e) => e.id)].join(" "));
  };
  const [a, b, c] = [post("done", { createdAt: at(9), agent: "codex" }), post("done", { createdAt: at(8), agent: "codex" }), post("done", { createdAt: at(7), agent: "Codex" })];
  expect(group([a, b, c])).toEqual([`${a.id} ${b.id} ${c.id}`]);
  // Anything that breaks the run, or needs reading on its own, stays a row
  const other = post("done", { createdAt: at(8), agent: "claude" });
  expect(group([a, other, c])).toEqual([a.id, other.id, c.id]);
  const replied = post("done", { createdAt: at(8), agent: "codex", replies: [{ id: "r", author: "you", message: "ok", createdAt: at(8), source: "human" }] as Post["replies"] });
  expect(group([a, replied, c])).toEqual([a.id, replied.id, c.id]);
  const yesterday = post("done", { createdAt: new Date(2026, 10, 30, 9).toISOString(), agent: "codex" });
  expect(group([a, yesterday])).toEqual([a.id, yesterday.id]);
  expect(group([a, b], (p) => p === b)).toEqual([a.id, b.id]);
});

test("a Done also takes in the questions and notes of its task, but not open questions or handoffs", () => {
  const answered = post("needs-you", { resolvedAt: "x", replies: [{ id: "r", postId: "", createdAt: "", author: "you", source: "human", message: "Ship it" }] as Post["replies"] });
  const note = post("note");
  const open = post("needs-you");
  const handoff = post("note", { to: "codex" });
  const d = post("done");
  expect(fold([d, answered, note, open, handoff])).toEqual([`${d.id} ${answered.id} ${note.id}`, open.id, handoff.id]);
});

test("an agent's tasks fold by topic, not into one bundle", () => {
  const posts = [
    post("done", { topic: "call bar", message: "bar done" }),
    post("note", { topic: "billing", message: "billing note" }),
    post("needs-you", { topic: "call bar", message: "bar ok?", resolvedAt: "x" }),
    post("working", { topic: "call bar", message: "bar start" }),
  ];
  const { rows, partsBy } = foldIntoDone(posts);
  expect(rows.map((p) => p.message)).toEqual(["bar done", "billing note"]);
  expect(partsBy.get(posts[0]!.id)!.map((p) => p.message)).toEqual(["bar ok?", "bar start"]);
});

test("Rex uses host and block even for matching topics and moved tabs", () => {
  const at = { topic: "sync", rexBlock: "block-A", createdAt: "2026-01-01T10:00:00Z" };
  const done = post("done", at);
  const start = post("working", { ...at, rexSession: "old name", branch: "old" });
  expect(fold([done, start])).toHaveLength(1);
  for (const other of [{ rexBlock: "block-B" }, { host: "other" }, { rexBlock: null }]) {
    expect(fold([done, post("working", { ...at, ...other })])).toHaveLength(2);
    expect(groupRepeats([done, post("done", { ...at, ...other })]).rows).toHaveLength(2);
  }
});

test("agents' status codes are told apart from sentences", () => {
  expect(looksLikeLog("GO 400 (#2500, 16c69a46a0bf) … fixed cutoff")).toBe(true);
  expect(looksLikeLog("GO 400 MERGED (CAREFUL_SOLO + Release AI workers)")).toBe(true);
  expect(looksLikeLog("Checked out 16c69a46a0bf and reran the suite")).toBe(true);
  expect(looksLikeLog("Running the integration suite, 41 of 63 passing")).toBe(false);
  expect(looksLikeLog("CI passed. Merging #212 next.")).toBe(false);
  expect(looksLikeLog("PR #45 is ready for review")).toBe(false);
  expect(looksLikeLog("API docs are live")).toBe(false);
});

test("an answer counts as undelivered until it is picked up, resent or a day old", () => {
  const now = Date.parse("2026-01-02T12:00:00Z");
  const base = { pickup: "waiting", nudgedAt: null, resolvedAt: "2026-01-02T11:00:00Z" } as unknown as Post;
  expect(isUndelivered(base, now)).toBe(true);
  expect(isUndelivered({ ...base, resolvedAt: "2026-01-02T11:55:00Z" }, now)).toBe(false);
  expect(isUndelivered({ ...base, resolvedAt: "2026-01-02T11:55:00Z", deliveryFailed: true } as Post, now)).toBe(true);
  expect(isUndelivered({ ...base, nudgedAt: "2026-01-02T11:30:00Z" } as Post, now)).toBe(false);
  expect(isUndelivered({ ...base, resolvedAt: "2026-01-01T11:00:00Z" }, now)).toBe(false);

  // A task you wrote on is still open, so it goes by when you wrote
  const said = (createdAt: string) => post("todo", {
    pickup: "waiting", createdAt: "2025-12-20T12:00:00Z",
    replies: [{ id: "r", postId: "p", createdAt, author: "you", source: "human", message: "Which one?" }],
  });
  expect(isUndelivered(said("2026-01-02T11:00:00Z"), now)).toBe(true);
  expect(isUndelivered(said("2026-01-02T11:55:00Z"), now)).toBe(false);
  expect(isUndelivered({ ...said("2026-01-02T11:00:00Z"), pickup: "picked-up" }, now)).toBe(false);
});

test("an answer Bodo is still sending says so, and is no alarm while it goes as it should", () => {
  const now = Date.parse("2026-01-02T12:00:00Z");
  const at = (ms: number) => new Date(now + ms).toISOString();
  const answered = (minutesAgo: number, extra: Partial<Post> = {}) =>
    ({ pickup: "waiting", nudgedAt: null, resolvedAt: at(-minutesAgo * 60_000), ...extra }) as Post;
  const says = (p: Post) => (isUndelivered(p, now) ? deliveryNote(p, now) : "not shown");

  // T3 has it, seconds ago or behind a long turn
  expect(says(answered(0.1, { delivering: true }))).toBe("not shown");
  expect(says(answered(50, { delivering: true }))).toBe("not shown");
  // It was refused
  const refused = (ms: number) => answered(5, { deliveryFailed: true, retryAt: at(ms) });
  expect(says(refused(12_000))).toBe("Trying again in a moment.");
  expect(says(refused(3 * 60_000))).toBe("Trying again in 3 min.");
  expect(says(refused(60 * 60_000))).toBe("Trying again in an hour.");
  expect(says(refused(-60_000))).toBe("Trying again once it is free.");
  expect(says(answered(5, { deliveryFailed: true, delivering: true }))).toBe("Sent again. Waiting for it to start on it.");
  expect(says(answered(26 * 60, { deliveryFailed: true, gaveUp: true }))).toBe("Bodo has stopped trying. Send it again if it still matters.");
  // Nothing tries for a pane, a webhook, or an answer from before this
  expect(says(answered(20))).toBeNull();
  expect(says({ ...refused(60_000), pickup: "picked-up" })).toBe("not shown");
});

test("a question answered by a standing yes stays a row, so it is seen", () => {
  const by = (resolvedBy: string) => post("needs-you", { resolvedAt: "x", resolvedBy });
  expect(fold([post("done"), by("you")])).toHaveLength(1);
  expect(fold([post("done"), by("always yes")])).toHaveLength(2);
});
