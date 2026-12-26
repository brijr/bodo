import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { startBoardServer } from "../src/server";
import type { NeedsYouItem, Post, T3ActionRequest, T3Thread } from "../src/shared/types";
import { newSendKey, replyToPost } from "../src/web/api";
import { withReply } from "../src/web/feed";

const GRACE = 20;
const key = (n: number) => `k3y00000000000000000${n}`;
const stops: Array<() => void> = [];
afterEach(() => stops.splice(0).reverse().forEach((stop) => stop()));

function start(dbPath = ":memory:") {
  const { hub, db, server, stop } = startBoardServer({ port: 0, dbPath, hubHost: "studio", deliveryGraceMs: GRACE });
  stops.push(stop);
  const base = `http://127.0.0.1:${server.port}`;
  const send = async (path: string, body: unknown = {}, headers: Record<string, string> = { origin: base }) => {
    const res = await fetch(`${base}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
    return { status: res.status, ...((await res.json()) as { ok?: boolean; error?: string; replies?: Post["replies"] }) };
  };
  const sent: T3ActionRequest[] = [];
  const t3 = { ok: true, ms: 0 };
  hub.runT3Action = async (req) => {
    sent.push(req);
    await Bun.sleep(t3.ms);
    return t3.ok ? { ok: true } : { ok: false, error: "asleep" };
  };
  const sync = (extra: Partial<T3Thread>, workflowQuestions: any[] = []) =>
    hub.syncT3Node({
      host: "studio", t3Url: null, relayUrl: null, projects: [], workflowQuestions,
      threads: [{
        id: "t1", host: "studio", t3Url: null, projectId: "p", projectTitle: "shop", title: "t1", provider: "claude",
        branch: null, worktreePath: null, isSubagent: false, parentThreadId: null, runStatus: "idle",
        latestMessage: null, updatedAt: new Date().toISOString(), pullRequests: [], pendingRequests: [], ...extra,
      }],
    });
  const make = (extra: object = {}) =>
    hub.createPost({ agent: "claude", host: "studio", repo: "shop", state: "needs-you", message: "Delete the old database?", ...extra } as never).id;
  const reply = (id: string, message: string, extra: object = {}, headers?: Record<string, string>) =>
    send(`/api/posts/${id}/replies`, { message, author: "you", source: "human", resolve: true, ...extra }, headers);
  const said = (id: string) => db.getPost(id)!.replies.map((r) => r.message);
  const arrived = async (k: string) => ((await (await fetch(`${base}/api/sent/${k}`)).json()) as { sent: boolean }).sent;
  return { hub, db, base, send, sent, t3, sync, make, reply, said, arrived };
}

const NOTHING = { replies: [] as string[], open: true };

test("an answer written before a newer one is turned down, and says why", async () => {
  const b = start();
  const id = b.make();
  expect((await b.reply(id, "No, keep it", { key: key(1), seen: NOTHING })).status).toBe(201);
  const late = await b.reply(id, "Yes, delete it", { key: key(2), seen: NOTHING });
  expect(late).toMatchObject({ status: 409, error: "You already answered “No, keep it”." });
  expect(b.said(id)).toEqual(["No, keep it"]);
  // The first one again, from a phone that never heard back, is still fine
  expect((await b.reply(id, "No, keep it", { key: key(1), seen: NOTHING })).status).toBe(200);

  // Changing your mind with that answer in front of you
  const on = { replies: [`rep_${key(1)}`], open: false };
  expect((await b.reply(id, "Yes after all", { key: key(3), seen: on })).status).toBe(201);
  expect(b.said(id)).toEqual(["No, keep it", "Yes after all"]);
});

test("a few quick replies on a post in the feed all arrive, before the feed has the first one", async () => {
  const b = start();
  const id = b.make({ state: "note", message: "Moved the photos" });
  const old = b.db.getPost(id)!;
  const real = fetch;
  const page = spyOn(globalThis, "fetch").mockImplementation(((path: string, init: RequestInit = {}) =>
    real(`${b.base}${path}`, { ...init, headers: { ...init.headers, origin: b.base } })) as typeof fetch);
  stops.push(() => page.mockRestore());
  const keys: string[] = [];
  let shown = old;
  for (const text of ["Thanks", "And the videos?", "No rush"]) {
    const key = newSendKey();
    // `old` is all the feed has until its pages load again
    const back = await replyToPost(old, text, false, key, keys);
    keys.push(key);
    shown = withReply(old, back);
    expect(shown.replies.map((r) => r.id)).toEqual(keys.map((k) => `rep_${k}`));
  }
  expect(b.said(id)).toEqual(["Thanks", "And the videos?", "No rush"]);
  // What Bodo gave back is enough by itself
  await replyToPost(shown, "Bye", false, newSendKey(), []);
  await expect(replyToPost(old, "Hello?", false, newSendKey(), [])).rejects.toThrow("You already wrote “Bye”.");

  // Once the feed has caught up it knows better, such as whether the agent has seen it
  const now = { ...b.db.getPost(id)!, pickup: "picked-up" } as Post;
  expect(withReply(now, shown)).toBe(now);
});

test("two answers at the same moment: one arrives", async () => {
  const b = start();
  const id = b.make();
  const both = await Promise.all([1, 2].map((n) => b.reply(id, `Answer ${n}`, { key: key(n), seen: NOTHING })));
  expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
  expect(b.said(id)).toHaveLength(1);
});

test("an answer to something that closed meanwhile is turned down", async () => {
  const b = start();
  const [question, task] = [b.make(), b.make({ state: "todo", message: "Send the address" })];
  for (const id of [question, task]) await b.send(`/api/posts/${id}/resolve`);
  expect((await b.reply(question, "Yes", { seen: NOTHING })).error).toBe("This question is already closed.");
  expect((await b.reply(task, "1 Main Street", { seen: NOTHING })).error).toBe("This task is already done.");
  // Written with the closed one in front of you
  expect((await b.reply(question, "Yes", { seen: { replies: [], open: false } })).status).toBe(201);
});

test("what an agent wrote, or two replies in a row, don't stand in the way", async () => {
  const b = start();
  const id = b.make({ state: "todo", message: "Send the address" });
  await b.reply(id, "Any news?", { author: "claude", source: "mcp", resolve: false }, {});
  // One after the other: sent together, either could get there first
  const both = [
    await b.reply(id, "1 Main Street", { resolve: false, key: key(1), seen: NOTHING }),
    // You wrote it with the first in front of you, before the feed had that one
    await b.reply(id, "Second floor", { resolve: false, key: key(2), seen: { replies: [`rep_${key(1)}`], open: true } }),
  ];
  expect(both.map((r) => r.status)).toEqual([201, 201]);
  // One you took back never arrives, and isn't missed
  const next = { replies: [`rep_${key(2)}`, `rep_${key(3)}`], open: true };
  expect((await b.reply(id, "Ring twice", { resolve: false, key: key(4), seen: next })).status).toBe(201);
  const late = await b.reply(id, "Never mind", { resolve: false, key: key(5), seen: NOTHING });
  expect(late.error).toBe("You already wrote “Ring twice”.");
});

test("agents and scripts that don't say what they saw answer as before", async () => {
  const b = start();
  const id = b.make();
  expect((await b.reply(id, "No, keep it", { seen: NOTHING })).status).toBe(201);
  expect((await b.reply(id, "Yes", { source: "cli" }, {})).status).toBe(201);
  expect((await b.reply(id, "Noted", { author: "codex", source: "http" }, {})).status).toBe(201);
  // Only the board says it
  expect((await b.reply(id, "Yes", { seen: NOTHING }, {})).status).toBe(400);
  for (const seen of [{}, { replies: "x", open: true }, { replies: [1], open: true }, { replies: [] }]) {
    expect((await b.reply(id, "Yes", { seen })).status).toBe(400);
  }
});

test("Bodo's own yes counts as an answer", async () => {
  const b = start();
  const id = b.make();
  b.hub.createReply({ postId: id, message: "Merge it", author: "always yes", source: "human", resolve: true });
  expect((await b.reply(id, "No", { seen: NOTHING })).error).toContain("already answered “Merge it”");
});

/** What is waiting in T3 now, as its card on the board carries it. */
const card = (b: ReturnType<typeof start>) =>
  b.hub.getState().needsYou.find((i) => i.kind !== "post") as Exclude<NeedsYouItem, { kind: "post" }>;
const stopped = (id: string, message: string): Partial<T3Thread> => ({
  runStatus: "completed", latestMessage: message, latestMessageFull: message, latestMessageId: id, latestMessageAt: new Date().toISOString(),
});

test("an answer for a thread is turned down once it stopped on something else", async () => {
  const b = start();
  const act = (message: string, n: number, seen: unknown) =>
    b.send("/api/t3/action", { host: "studio", action: "send", threadId: "t1", message, key: key(n), seen });
  b.sync(stopped("m1", "Should I merge it?"));
  const first = card(b).seen!;
  expect((await act("Yes", 1, first)).ok).toBe(true);
  expect(b.sent[0]).toEqual({ host: "studio", action: "send", threadId: "t1", message: "Yes" });

  // Sent again by a phone that never heard back, and by one that had an older look at it
  expect((await act("Yes", 1, first)).ok).toBe(true);
  expect(await act("No", 2, first)).toMatchObject({ status: 409, error: "You already answered “Yes”." });
  expect(b.sent).toHaveLength(1);
  // With that answer in front of you, there is nothing against another
  expect((await act("And push it", 3, card(b).seen)).ok).toBe(true);

  b.sync({ ...stopped("m1", "Should I merge it?"), runStatus: "running" });
  expect(await act("No", 4, card(b)?.seen ?? { ...first, replies: [key(3)] })).toMatchObject({
    status: 409, error: "This question is no longer waiting for an answer.",
  });
  // The same words again are for the question it asks now
  b.sync(stopped("m2", "Merged. Should I deploy it too?"));
  expect((await act("No", 5, { ...first, replies: [key(3)] })).status).toBe(409);
  expect((await act("Yes", 6, card(b).seen)).ok).toBe(true);
  expect(b.sent.map((r) => r.message)).toEqual(["Yes", "And push it", "Yes"]);
});

test("the same goes for a request, a thread that waits, and a workflow's question", async () => {
  const b = start();
  const waits: Array<[Parameters<typeof b.sync>, Parameters<typeof b.sync>]> = [
    [
      [{ runStatus: "running", pendingRequests: [{ id: "r1", threadId: "t1", kind: "command", summary: "Run it?", createdAt: "2026-01-02T12:00:00Z" }] }],
      [{ runStatus: "running", pendingRequests: [{ id: "r2", threadId: "t1", kind: "command", summary: "Run that?", createdAt: "2026-01-02T12:00:00Z" }] }],
    ],
    // Its card keeps one name for whatever the thread waits for
    [[{ ...stopped("m1", "Which one?"), runStatus: "waiting" }], [{ ...stopped("m2", "Which colour?"), runStatus: "waiting" }]],
    [
      [{}, [{ runId: "w1", waitName: "plan", workflowName: "Launch", prompt: "Which plan?", choices: ["A"], createdAt: "2026-01-02T12:00:00Z" }]],
      [{}, []],
    ],
  ];
  let n = 0;
  for (const [now, later] of waits) {
    b.sync(...now);
    const { seen } = card(b);
    b.sync(...later);
    const late = await b.send("/api/t3/action", { host: "studio", action: "send", threadId: "t1", message: "A", key: key(n++), seen });
    expect(late.error).toBe("This question is no longer waiting for an answer.");
    b.sync(...now);
    expect((await b.send("/api/t3/action", { host: "studio", action: "send", threadId: "t1", message: "A", key: key(n++), seen: card(b).seen })).ok).toBe(true);
  }
  expect(b.sent).toHaveLength(3);
});

test("a dismissed card takes no late answer, and one that failed can be tried again", async () => {
  const b = start();
  b.sync(stopped("m1", "Should I merge it?"));
  const { id, seen } = card(b);
  const act = (n: number) => b.send("/api/t3/action", { host: "studio", action: "send", threadId: "t1", message: "Yes", key: key(n), seen });
  b.t3.ok = false;
  expect((await act(1)).ok).toBe(false);
  expect(await b.arrived(key(1))).toBe(false);
  b.t3.ok = true;
  b.t3.ms = 20;
  // Two taps on two devices, the second while the first is still going out
  const both = await Promise.all([act(1), act(2)]);
  expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
  b.hub.dismissItem(id);
  expect((await act(3)).status).toBe(409);
});

test("what went to T3 is remembered across a restart, for a day", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "bodo-"));
  stops.push(() => rmSync(dir, { recursive: true, force: true }));
  const act = (b: ReturnType<typeof start>, n: number) =>
    b.send("/api/t3/action", { host: "studio", action: "send", threadId: "t1", message: "Yes", key: key(n) });
  const one = start(path.join(dir, "bodo.sqlite"));
  expect((await act(one, 1)).ok).toBe(true);
  stops.pop()!();
  const two = start(path.join(dir, "bodo.sqlite"));
  expect((await act(two, 1)).ok).toBe(true);
  expect(two.sent).toHaveLength(0);
  expect(await two.arrived(key(1))).toBe(true);
  two.db.db.query("UPDATE t3_sends SET sent_at = ?").run(new Date(Date.now() - 25 * 3_600_000).toISOString());
  await act(two, 2);
  expect(await two.arrived(key(1))).toBe(false);
  expect(await two.arrived(key(2))).toBe(true);
});

test("Bodo says whether something you sent arrived", async () => {
  const b = start();
  const id = b.make();
  expect(await b.arrived(key(1))).toBe(false);
  await b.reply(id, "Yes", { key: key(1), seen: NOTHING });
  expect(await b.arrived(key(1))).toBe(true);
});
