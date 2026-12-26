import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { startBoardServer, type StartServerOptions } from "../src/server";
import { GAPS, nextTry, nextUp, outcomeOf, startedRun, type Delivery } from "../src/server/delivery";
import { executeLocalT3Action } from "../src/t3/actions";
import { tasksFrom } from "../src/web/cards";
import { isUndelivered } from "../src/web/fold";
import type { BoardState, Post, T3ActionRequest, T3Run, T3SignInStatus, T3Thread } from "../src/shared/types";

const GRACE = 40;
const SEC = 1000;
const MIN = 60 * SEC;
/** Longer than any test, so a retry only comes when something calls for it. */
const NEVER = [10 * MIN];
/** What T3 says of a run that was refused as it started, and of one that is well under way. */
const REFUSED: T3Run = { status: "failed", ranMs: 120 };
const WORKING: T3Run = { status: "running", ranMs: 2 * MIN };

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const clean of cleanups.splice(0).reverse()) clean();
});
const tempDir = () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "bodo-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

/** A board whose T3 gives every message a run, `r1` and up, which goes as `runs` or `next` says. */
function start(opts: Partial<StartServerOptions> = {}, firstRun = 1) {
  const running = startBoardServer({
    port: 0, dbPath: ":memory:", hubHost: "studio", maintenance: false, deliveryGraceMs: GRACE, deliveryGaps: [GRACE], ...opts,
  });
  let stopped = false;
  const stop = () => {
    if (!stopped) running.stop();
    stopped = true;
  };
  cleanups.push(stop);
  const base = `http://127.0.0.1:${running.server.port}`;
  const http = async <T = any>(method: string, url: string, body?: unknown, headers = {}) => {
    const res = await fetch(`${base}${url}`, {
      method, headers: { "content-type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as T };
  };
  const mcp = async (name: string, args: Record<string, unknown>) =>
    (await http("POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }))
      .json.result.content[0].text as string;
  const thread = (id: string, extra: Partial<T3Thread> = {}): T3Thread => ({
    id, host: "studio", t3Url: null, projectId: "p", projectTitle: "shop", title: id, provider: "claude",
    branch: null, worktreePath: null, isSubagent: false, parentThreadId: null, runStatus: "idle",
    latestMessage: null, updatedAt: new Date().toISOString(), pullRequests: [], pendingRequests: [], ...extra,
  });
  const sync = (threads: T3Thread[], host = "studio", signIn?: T3SignInStatus) =>
    running.hub.syncT3Node({ host, t3Url: null, relayUrl: host === "studio" ? null : `http://${host}`, projects: [], workflowQuestions: [], threads, signIn });

  const sent: T3ActionRequest[] = [];
  const asks: T3ActionRequest[] = [];
  const t3 = {
    /** How runs go, by id, and how the next ones go. */
    runs: {} as Record<string, T3Run | null>,
    next: WORKING as T3Run | null,
    delivery: "started",
    /** T3 that says nothing of the run, or a machine whose Bodo doesn't know the question. */
    names: true, knows: true, ok: true,
  };
  running.hub.runT3Action = async (req) => {
    if (req.action === "run") {
      asks.push(req);
      if (!t3.knows) return { ok: false, error: "Unknown T3 action: run" };
      return { ok: true, output: t3.runs[req.runId!] };
    }
    sent.push(req);
    if (!t3.ok) return { ok: false, error: "asleep" };
    if (!t3.names) return { ok: true, output: { threadId: req.threadId } };
    const runId = `r${firstRun + sent.length - 1}`;
    t3.runs[runId] ??= t3.next;
    return { ok: true, output: { threadId: req.threadId, runId, messageId: `m-${runId}`, delivery: t3.delivery } };
  };
  const ask = async (extra = {}) =>
    (await http<Post>("POST", "/api/posts", {
      agent: "claude", host: "studio", repo: "shop", state: "needs-you", message: "Ship it?", threadId: "t1", ...extra,
    })).json.id;
  const answer = async (id: string, message = "Yes") => {
    await Bun.sleep(2);
    await http("POST", `/api/posts/${id}/replies`, { message, author: "you", source: "human" }, { origin: base });
  };
  const post = (id: string) => running.db.getPost(id)!;
  const shown = async (id: string) => (await http<BoardState>("GET", "/api/state")).json.undelivered.find((p) => p.id === id);
  const said = () => sent.map((s) => [...s.message!.matchAll(/^Answer: (.*)$/gm)].map((m) => m[1]).join("+"));
  /** Makes what waits to be sent again due now. */
  const due = () => running.db.db.exec("UPDATE deliveries SET next_at = 0 WHERE next_at IS NOT NULL");
  const until = async (what: () => unknown, ms = 2000) => {
    for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(5)) if (await what()) return;
    throw new Error(`Never happened: ${what}`);
  };
  return { ...running, stop, base, http, mcp, thread, sync, sent, asks, t3, ask, answer, post, shown, said, due, until };
}

// ---- When and what to send

const row = (postId: string, extra: Partial<Delivery> = {}): Delivery => ({
  postId, host: "studio", threadId: "t1", message: null, byHuman: true, fails: 0, nextAt: 0, runs: [], gaveUpAt: null, ...extra,
});
const run = (runId: string) => ({ runId, messageId: null, replyIds: [], sentAt: "", steered: false, claim: null });

test("a run only counts once it can't have been refused", () => {
  const cases: [T3Run, string][] = [
    [{ status: "queued", ranMs: null }, "going"],
    [{ status: "preparing", ranMs: null }, "early"],
    [{ status: "starting", ranMs: 200 }, "early"],
    // T3 says running before it has asked the agent to start
    [{ status: "running", ranMs: 150 }, "early"],
    [{ status: "running", ranMs: 20 * SEC }, "going"],
    [{ status: "running", ranMs: MIN }, "had"],
    [{ status: "completed", ranMs: 3 * SEC }, "had"],
    [{ status: "waiting", ranMs: 3 * SEC }, "had"],
    [{ status: "failed", ranMs: 120 }, "refused"],
    [{ status: "failed", ranMs: null }, "refused"],
    // It had worked on it for a while before it broke
    [{ status: "failed", ranMs: 5 * MIN }, "had"],
    // Somebody stopped it, so don't start it again
    [{ status: "interrupted", ranMs: 10 * SEC }, "had"],
    [{ status: "interrupted", ranMs: null }, "dropped"],
    [{ status: "cancelled", ranMs: null }, "dropped"],
  ];
  for (const [state, outcome] of cases) expect([state, outcomeOf(state)]).toEqual([state, outcome as never]);

  // One put into a turn that has run for an hour isn't there until the agent has read it
  expect(outcomeOf({ status: "running", ranMs: 60 * MIN }, true)).toBe("going");
  expect(outcomeOf({ status: "running", ranMs: 60 * MIN, read: true }, true)).toBe("had");
  // Also when Bodo never heard that it went in
  expect(outcomeOf({ status: "running", ranMs: 60 * MIN, read: false })).toBe("going");
  expect(outcomeOf({ status: "completed", ranMs: 60 * MIN }, true)).toBe("had");
  expect(outcomeOf({ status: "failed", ranMs: 60 * MIN }, true)).toBe("refused");
  expect(outcomeOf({ status: "interrupted", ranMs: 60 * MIN }, true)).toBe("dropped");
  // T3 gave it a turn of its own after all, and that worked for a while before it broke
  expect(outcomeOf({ status: "failed", ranMs: 5 * MIN, own: true }, true)).toBe("had");
});

test("the gaps grow to an hour, and end after a day", () => {
  expect(GAPS).toEqual([15 * SEC, MIN, 3 * MIN, 10 * MIN, 30 * MIN, 60 * MIN]);
  let now = 0;
  const tries: number[] = [];
  for (let at = nextTry(1, now, 0); at !== null; at = nextTry(tries.length + 1, now, 0)) tries.push((now = at));
  expect(tries.slice(0, 7).map((t) => t / SEC)).toEqual([15, 75, 255, 855, 2655, 6255, 9855]);
  expect(tries.at(-1)!).toBeLessThan(24 * 60 * MIN);
  expect(tries.at(-1)!).toBeGreaterThan(23 * 60 * MIN);
});

test("one thing at a time goes to a thread, and one that refused is left alone while it is busy", () => {
  const none = new Set<string>();
  const ids = (rows: Delivery[], unsure = none, busy = none) => nextUp(rows, 100, unsure, busy).map((d) => d.postId);
  expect(ids([row("b", { nextAt: 20 }), row("a", { nextAt: 10 }), row("other", { threadId: "t2" })]).sort()).toEqual(["a", "other"]);
  expect(ids([row("a", { nextAt: 101 }), row("b", { nextAt: null })])).toEqual([]);
  expect(ids([row("a")], new Set(["t1"]))).toEqual([]);
  // T3 puts a first try in line by itself
  expect(ids([row("a"), row("b", { threadId: "t2", fails: 1 })], none, new Set(["t1", "t2"]))).toEqual(["a"]);
  expect(ids([row("a", { fails: 1, runs: [run("r1")] })])).toEqual([]);
  expect(ids([row("a", { fails: 1, runs: [run("")] })])).toEqual(["a"]);
});

test("what T3 says about a send", () => {
  expect(startedRun({ runId: "r1", messageId: "m1", delivery: "queued" })).toEqual({ runId: "r1", messageId: "m1", steered: false, read: false });
  expect(startedRun({ runId: "r1", delivery: "steered", read: true })).toEqual({ runId: "r1", messageId: null, steered: true, read: true });
  // It went to a question the thread was waiting on, or this T3 is from before runs were named
  for (const output of [{ requestId: "q", delivery: "answered" }, {}, null, undefined, "ok"]) expect(startedRun(output)).toBeNull();
});

// ---- On a board

test("an answer whose run fails at once is sent again, and counts once a run holds", async () => {
  const b = start({ deliveryGaps: NEVER });
  b.sync([b.thread("t1")]);
  b.t3.runs.r1 = REFUSED;
  const id = await b.ask();
  await b.answer(id);
  await b.until(async () => (await b.shown(id))?.deliveryFailed);
  expect(b.said()).toEqual(["Yes"]);
  expect(b.asks[0]).toMatchObject({ action: "run", host: "studio", threadId: "t1", runId: "r1", messageId: "m-r1" });
  expect(b.post(id)).toMatchObject({ pickup: "waiting", nudgedAt: null });
  const at = Date.parse((await b.shown(id))!.retryAt!);
  expect(at - Date.now()).toBeGreaterThan(9 * MIN);
  const waits = (await b.shown(id))!;
  expect([waits.canNudge, waits.delivering, waits.gaveUp]).toEqual([true, undefined, undefined]);

  b.due();
  b.sync([b.thread("t1")]);
  await b.until(() => b.post(id).pickup === "picked-up");
  expect(b.said()).toEqual(["Yes", "Yes"]);
  expect(b.post(id).nudgedAt).toBeTruthy();
  expect(await b.shown(id)).toBeUndefined();
  expect(b.db.listDeliveries()).toEqual([]);
  // The thread failing later is another matter
  b.sync([b.thread("t1", { runStatus: "failed", updatedAt: new Date(Date.now() + SEC).toISOString() })]);
  await Bun.sleep(GRACE * 3);
  expect(b.post(id).pickup).toBe("picked-up");
  expect(b.sent).toHaveLength(2);
});

test("T3 calling a run running isn't proof: it is still on its way, without an alarm", async () => {
  const b = start();
  b.sync([b.thread("t1")]);
  b.t3.next = { status: "running", ranMs: 80 };
  const id = await b.ask();
  await b.answer(id);
  await b.until(() => b.asks.length >= 2);
  expect(b.post(id).pickup).toBe("waiting");
  const early = (await b.shown(id))!;
  expect(early).toMatchObject({ delivering: true });
  expect([early.deliveryFailed, early.retryAt, early.gaveUp]).toEqual([undefined, undefined, undefined]);
  // The agent isn't handed it a second time while T3 has it
  expect(await b.mcp("bodo_read", { for: "claude", repo: "shop" })).toContain("no new answers");
  expect((await b.http("POST", `/api/posts/${id}/nudge`)).status).toBe(409);

  b.t3.runs.r1 = { status: "failed", ranMs: 160 };
  await b.until(() => b.sent.length === 2);
});

test("a slow run that is well is never sent twice", async () => {
  const b = start();
  b.sync([b.thread("t1", { runStatus: "running" })]);
  const id = await b.ask();
  // In line behind the turn it is on, then starting up, then under way
  for (const [i, state] of ([
    { status: "queued", ranMs: null }, { status: "starting", ranMs: null }, { status: "running", ranMs: 30 * SEC },
  ] as T3Run[]).entries()) {
    b.t3.runs.r1 = state;
    if (i === 0) await b.answer(id);
    await Bun.sleep(GRACE * 6);
    expect(b.sent).toHaveLength(1);
    expect(b.post(id).pickup).toBe("waiting");
    expect((await b.shown(id))!.deliveryFailed).toBeUndefined();
  }
  b.t3.runs.r1 = { status: "completed", ranMs: 50 * SEC };
  await b.until(() => b.post(id).pickup === "picked-up");
  expect(b.sent).toHaveLength(1);
});

test("one that fails every time is given up after a day, and says so", async () => {
  const b = start();
  b.sync([b.thread("t1")]);
  b.t3.next = REFUSED;
  const id = await b.ask();
  await b.answer(id);
  await b.until(() => b.sent.length >= 4);
  expect(b.db.getDelivery(id)!.fails).toBeGreaterThanOrEqual(3);

  // A day on
  const dayAgo = new Date(Date.now() - 24 * 60 * MIN - SEC).toISOString();
  b.db.db.query("UPDATE replies SET created_at = ?1").run(dayAgo);
  b.db.db.query("UPDATE posts SET resolved_at = ?1").run(dayAgo);
  await b.until(async () => (await b.shown(id))?.gaveUp);
  const tries = b.sent.length;
  await Bun.sleep(GRACE * 5);
  expect(b.sent).toHaveLength(tries);
  const over = (await b.shown(id))!;
  expect([over.gaveUp, over.deliveryFailed, over.canNudge, over.retryAt]).toEqual([true, true, true, undefined]);
  // Its agent still finds it when it looks
  expect(b.db.listAnsweredPosts("claude").map((p) => p.id)).toEqual([id]);

  // You can still send it yourself
  b.t3.next = WORKING;
  expect((await b.http("POST", `/api/posts/${id}/nudge`)).json).toEqual({ ok: true });
  await b.until(() => b.post(id).pickup === "picked-up");
  expect(await b.shown(id)).toBeUndefined();
});

test("an answered question that isn't picked up has a row of its own, and never waits on you again", async () => {
  const b = start({ deliveryGaps: NEVER });
  b.sync([b.thread("t1"), b.thread("t2")]);
  b.t3.next = REFUSED;
  const id = await b.ask();
  const later = await b.ask({ threadId: "t2", message: "Which icon?" });
  b.hub.deferToTodo(later);
  const waits = async () => {
    const { needsYou, todos, undelivered } = (await b.http<BoardState>("GET", "/api/state")).json;
    return { cards: [...needsYou, ...tasksFrom(todos, [])].map((c) => c.id), rows: undelivered.filter((p) => isUndelivered(p)).map((p) => p.id).sort() };
  };
  expect((await waits()).cards).toEqual([`post:${id}`, `post:${later}`]);
  await b.answer(id);
  await b.answer(later, "The blue one");
  await b.until(async () => (await b.shown(id))?.retryAt && (await b.shown(later))?.retryAt);
  // Between tries, while the thread shows as failed or busy, and once it is given up
  for (const runStatus of ["idle", "failed", "running"] as const) {
    b.sync([b.thread("t1", { runStatus }), b.thread("t2", { runStatus })]);
    expect(await waits()).toEqual({ cards: [], rows: [id, later].sort() });
  }
  b.db.db.query("UPDATE deliveries SET next_at = NULL, gave_up_at = ?1").run(new Date().toISOString());
  expect(await waits()).toEqual({ cards: [], rows: [id, later].sort() });
});

test("a task that asks whether it is still needed only says it wasn't sent while nothing is on its way", async () => {
  const b = start({ deliveryGaps: NEVER });
  b.sync([b.thread("t1")]);
  b.t3.runs.r1 = REFUSED;
  const id = await b.ask({ state: "todo", message: "Rotate the key" });
  await b.http("POST", `/api/posts/${id}/replies`, { message: "Still needed?", author: "you", source: "human", resolve: false }, { origin: b.base });
  const card = async () => tasksFrom((await b.http<BoardState>("GET", "/api/state")).json.todos, [])[0]!;
  await b.until(async () => (await card()).notSent);
  b.t3.next = { status: "queued", ranMs: null };
  b.due();
  b.sync([b.thread("t1")]);
  await b.until(async () => b.sent.length === 2 && !(await card()).notSent);
  // It is still open, since only you finish it
  expect((await card()).id).toBe(`post:${id}`);
});

test("a failure is seen though the thread is already on another run", async () => {
  const b = start({ deliveryGaps: NEVER });
  b.sync([b.thread("t1")]);
  b.t3.runs.r1 = REFUSED;
  const id = await b.ask();
  await b.answer(id);
  await b.until(() => b.sent.length === 1);
  // All the board ever sees of the thread
  b.sync([b.thread("t1", { runStatus: "running" })]);
  await b.until(async () => (await b.shown(id))?.deliveryFailed);
  // It waits for that run rather than being refused by it, and goes when it ends
  b.due();
  b.sync([b.thread("t1", { runStatus: "running" })]);
  await Bun.sleep(GRACE * 6);
  expect(b.sent).toHaveLength(1);
  b.sync([b.thread("t1", { runStatus: "completed" })]);
  await b.until(() => b.post(id).pickup === "picked-up");
  expect(b.sent).toHaveLength(2);
});

test("the end of a run is a reason to try before the time is up", async () => {
  const b = start({ deliveryGaps: NEVER });
  b.sync([b.thread("t1")]);
  b.t3.runs.r1 = REFUSED;
  const id = await b.ask();
  await b.answer(id);
  await b.until(async () => (await b.shown(id))?.retryAt);
  // Its own failure isn't one
  b.sync([b.thread("t1", { runStatus: "failed" })]);
  b.sync([b.thread("t1", { runStatus: "running" })]);
  await Bun.sleep(GRACE);
  expect(b.sent).toHaveLength(1);
  b.sync([b.thread("t1", { runStatus: "completed" })]);
  await b.until(() => b.sent.length === 2);
});

for (const [how, take] of [
  ["bodo_reply", (b: ReturnType<typeof start>, id: string) => b.mcp("bodo_reply", { post_id: id })],
  ["bodo_read", (b: ReturnType<typeof start>) => b.mcp("bodo_read", { for: "claude", repo: "shop" })],
  ["bodo_post", (b: ReturnType<typeof start>) =>
    b.mcp("bodo_post", { agent: "claude", host: "studio", repo: "shop", thread_id: "t1", state: "working", message: "On it" })],
  ["waiting", (b: ReturnType<typeof start>, id: string) => b.mcp("bodo_reply", { post_id: id, wait_seconds: 5 })],
] as const) {
  test(`an agent that gets the answer by ${how} between two tries isn't sent it again`, async () => {
    const b = start({ deliveryGaps: NEVER });
    b.sync([b.thread("t1")]);
    b.t3.next = REFUSED;
    const id = await b.ask();
    await b.answer(id);
    await b.until(async () => (await b.shown(id))?.retryAt);
    expect(await take(b, id)).toContain("Yes");
    expect(b.post(id).pickup).toBe("picked-up");
    expect(b.db.listDeliveries()).toEqual([]);
    b.sync([b.thread("t1", { runStatus: "completed" })]);
    await Bun.sleep(GRACE * 4);
    expect(b.sent).toHaveLength(1);
    expect(await b.shown(id)).toBeUndefined();
  });
}

test("an agent that reads it while T3 has it has it, whatever becomes of the run", async () => {
  const b = start();
  b.sync([b.thread("t1", { runStatus: "running" })]);
  b.t3.next = { status: "queued", ranMs: null };
  const id = await b.ask();
  await b.answer(id);
  await b.until(() => b.asks.length > 0);
  expect(await b.mcp("bodo_reply", { post_id: id })).toContain("Yes");
  b.t3.runs.r1 = REFUSED;
  await Bun.sleep(GRACE * 6);
  expect(b.sent).toHaveLength(1);
  expect(b.post(id).pickup).toBe("picked-up");
});

test("a question its agent closed isn't pursued, nor one taken out of T3's line", async () => {
  const b = start({ deliveryGaps: NEVER });
  b.sync([b.thread("t1"), b.thread("t2")]);
  b.t3.next = REFUSED;
  const closed = await b.ask({ state: "todo", message: "Rotate the key" });
  await b.answer(closed, "Which one?");
  await b.until(async () => (await b.shown(closed))?.retryAt);
  b.hub.resolvePost(closed, "claude");
  b.due();
  b.sync([b.thread("t1"), b.thread("t2")]);
  await Bun.sleep(GRACE * 3);
  expect(b.sent).toHaveLength(1);
  expect(b.db.listDeliveries()).toEqual([]);

  b.t3.next = { status: "cancelled", ranMs: null };
  const dropped = await b.ask({ threadId: "t2" });
  await b.answer(dropped);
  await b.until(async () => (await b.shown(dropped))?.gaveUp);
  await Bun.sleep(GRACE * 3);
  expect(b.sent).toHaveLength(2);
});

test("a board that restarts goes on where it was", async () => {
  const dbPath = path.join(tempDir(), "bodo.sqlite");
  const first = start({ dbPath, deliveryGaps: NEVER });
  first.sync([first.thread("t1"), first.thread("t2"), first.thread("t3")]);
  // One between two tries, one T3 has, and one that was tapped just before
  first.t3.runs.r1 = REFUSED;
  first.t3.runs.r2 = { status: "queued", ranMs: null };
  const refused = await first.ask();
  await first.answer(refused);
  await first.until(async () => (await first.shown(refused))?.retryAt);
  const queued = await first.ask({ threadId: "t2" });
  await first.answer(queued);
  await first.until(() => first.asks.some((a) => a.runId === "r2"));
  const tapped = await first.ask({ threadId: "t3" });
  await first.answer(tapped, "Tapped");
  const retryAt = (await first.shown(refused))!.retryAt;
  first.stop();
  expect(first.sent).toHaveLength(2);

  const second = start({ dbPath }, 3);
  second.t3.runs.r2 = { status: "queued", ranMs: null };
  // Its place in the ladder is kept, and what T3 has isn't sent or shown again
  expect(await second.shown(refused)).toMatchObject({ retryAt, deliveryFailed: true });
  expect((await second.shown(queued))!.delivering).toBe(true);
  expect(second.db.listAnsweredPosts("claude").map((p) => p.id)).not.toContain(queued);
  await second.until(() => second.post(tapped).pickup === "picked-up");
  expect(second.said()).toEqual(["Tapped"]);
  second.t3.runs.r2 = { status: "completed", ranMs: 9 * SEC };
  await second.until(() => second.post(queued).pickup === "picked-up");
  second.due();
  second.sync([second.thread("t1")]);
  await second.until(() => second.post(refused).pickup === "picked-up");
  expect(second.said()).toEqual(["Tapped", "Yes"]);
});

test("a send the board died in the middle of is made again", async () => {
  const dbPath = path.join(tempDir(), "bodo.sqlite");
  const first = start({ dbPath });
  first.sync([first.thread("t1")]);
  first.hub.runT3Action = async (req) => {
    first.sent.push(req);
    return new Promise(() => {});
  };
  const id = await first.ask();
  await first.answer(id);
  await first.until(() => first.sent.length === 1);
  first.stop();
  const second = start({ dbPath });
  await second.until(() => second.post(id).pickup === "picked-up");
  expect(second.said()).toEqual(["Yes"]);
});

test("a board from before this keeps its answers, and sends none of the old ones by itself", async () => {
  const dbPath = path.join(tempDir(), "bodo.sqlite");
  const before = start({ dbPath });
  const [old, had] = [await before.ask(), await before.ask()];
  before.db.createReply({ postId: old, message: "Yes", author: "you", source: "human" });
  before.db.createReply({ postId: had, message: "No", author: "you", source: "human" });
  before.db.markPickedUp([had]);
  before.stop();
  const raw = new Database(dbPath);
  raw.exec("DROP TABLE deliveries");
  raw.close();

  for (let i = 0; i < 2; i++) {
    const b = start({ dbPath });
    b.sync([b.thread("t1")]);
    await Bun.sleep(GRACE * 3);
    expect(b.sent).toHaveLength(0);
    expect(b.post(had).pickup).toBe("picked-up");
    expect(b.post(old).pickup).toBe("waiting");
    // It is still shown, and can be sent
    expect(await b.shown(old)).toMatchObject({ canNudge: true });
    if (i === 1) {
      expect((await b.http("POST", `/api/posts/${old}/nudge`)).json).toEqual({ ok: true });
      await b.until(() => b.post(old).pickup === "picked-up");
    }
    b.stop();
  }
});

test("answers for one thread go one at a time, and another thread isn't held up", async () => {
  const b = start({ deliveryGaps: NEVER });
  b.sync([b.thread("t1"), b.thread("t2")]);
  b.t3.runs.r1 = { status: "running", ranMs: 80 };
  const [one, two, three] = [await b.ask({ message: "One?" }), await b.ask({ message: "Two?" }), await b.ask({ message: "Three?" })];
  const elsewhere = await b.ask({ threadId: "t2" });
  await b.answer(one, "1");
  await b.until(() => b.sent.length === 1);
  await Promise.all([b.answer(two, "2"), b.answer(three, "3"), b.answer(elsewhere, "4")]);
  await b.until(() => b.post(elsewhere).pickup === "picked-up");
  await Bun.sleep(GRACE * 2);
  expect(b.said()).toEqual(["1", "4"]);
  // What that thread refuses once, it would refuse for the others too
  b.t3.runs.r1 = REFUSED;
  for (const id of [one, two, three]) await b.until(async () => (await b.shown(id))?.retryAt);
  await Bun.sleep(GRACE * 2);
  expect(b.sent).toHaveLength(2);

  // The next try is with one of them. The others go once that is taken
  b.t3.next = { status: "running", ranMs: 100 };
  b.due();
  b.sync([b.thread("t1"), b.thread("t2")]);
  await Bun.sleep(GRACE * 4);
  expect(b.sent).toHaveLength(3);
  b.t3.next = WORKING;
  b.t3.runs.r3 = WORKING;
  await b.until(() => [one, two, three].every((id) => b.post(id).pickup === "picked-up"));
  // Each got there once
  expect(b.said().slice(1).sort()).toEqual(["1", "2", "3", "4"]);
});

test("a second answer has a first try of its own, and takes one that was refused along", async () => {
  const b = start({ deliveryGaps: NEVER });
  b.sync([b.thread("t1")]);
  b.t3.runs.r1 = REFUSED;
  const id = await b.ask();
  await b.answer(id, "Yes");
  await b.until(async () => (await b.shown(id))?.retryAt);
  await b.answer(id, "Wait for Friday");
  await b.until(() => b.post(id).pickup === "picked-up");
  expect(b.said()).toEqual(["Yes", "Yes+Wait for Friday"]);
});

test("an answer that comes in late says what has been written since", async () => {
  const b = start({ deliveryGaps: NEVER });
  b.sync([b.thread("t1")]);
  b.t3.runs.r1 = { status: "queued", ranMs: null };
  const id = await b.ask();
  await b.answer(id, "Yes");
  await b.until(() => b.asks.length > 0);
  await b.answer(id, "No, wait");
  await b.until(() => b.sent.length === 2);
  expect(b.said()).toEqual(["Yes", "No, wait"]);
  await b.until(() => b.db.listUnhad(id).length === 1);
  b.t3.runs.r1 = REFUSED;
  await b.until(async () => (await b.shown(id))?.retryAt);
  b.due();
  b.sync([b.thread("t1")]);
  await b.until(() => b.post(id).pickup === "picked-up");
  expect(b.said()).toEqual(["Yes", "No, wait", "Yes"]);
  expect(b.sent[2]!.message).toContain("This came before “No, wait”, which is their last word.");
});

test("a machine with an older Bodo or T3 is taken at its word, unless its thread fails", async () => {
  for (const old of [{ knows: false }, { names: false }]) {
    const b = start({ deliveryGaps: NEVER });
    Object.assign(b.t3, old);
    const at = { host: "laptop" };
    b.sync([b.thread("t1", at)], "laptop");
    const id = await b.ask(at);
    await b.answer(id);
    await b.until(() => b.post(id).pickup === "picked-up");
    expect(b.sent).toHaveLength(1);
    expect(b.sent[0]).toMatchObject({ host: "laptop" });
    // One question is enough to know
    expect(b.asks.length).toBe("knows" in old ? 1 : 0);

    b.sync([b.thread("t1", { ...at, runStatus: "failed", updatedAt: new Date().toISOString() })], "laptop");
    expect(await b.shown(id)).toMatchObject({ deliveryFailed: true });
    expect(b.db.getDelivery(id)!.fails).toBe(1);
    // The same failure isn't held against the next try
    b.due();
    const failed = b.thread("t1", { ...at, runStatus: "failed" });
    b.sync([failed], "laptop");
    await b.until(() => b.post(id).pickup === "picked-up");
    b.sync([failed], "laptop");
    expect(b.post(id).pickup).toBe("picked-up");
    expect(b.sent).toHaveLength(2);
    // Another one is, and the gaps go on growing
    b.sync([b.thread("t1", { ...at, runStatus: "failed", updatedAt: new Date(Date.now() + SEC).toISOString() })], "laptop");
    expect(b.db.getDelivery(id)!.fails).toBe(2);
    b.stop();
  }
});

test("T3 that never writes the run down is taken at its word too", async () => {
  const b = start();
  b.sync([b.thread("t1")]);
  b.t3.next = null;
  const id = await b.ask();
  await b.answer(id);
  await b.until(() => b.asks.length >= 2);
  expect(b.post(id).pickup).toBe("waiting");
  await b.until(() => b.post(id).pickup === "picked-up");
  expect(b.sent).toHaveLength(1);
});

test("a machine that couldn't be reached is tried when it checks in", async () => {
  const b = start({ deliveryGaps: NEVER });
  const at = { host: "laptop" };
  b.sync([b.thread("t1", at)], "laptop");
  b.t3.ok = false;
  const id = await b.ask(at);
  await b.answer(id);
  await b.until(async () => (await b.shown(id))?.retryAt);
  for (let i = 0; i < 5; i++) {
    b.sync([b.thread("t1", at)], "laptop");
    await Bun.sleep(5);
  }
  // It is there, but keeps failing, so it waits its turn
  expect(b.sent).toHaveLength(3);
  // Until it has been away
  b.db.db.exec(`UPDATE t3_nodes SET synced_at = '2026-01-01T00:00:00Z'`);
  b.t3.ok = true;
  b.sync([b.thread("t1", at)], "laptop");
  await b.until(() => b.post(id).pickup === "picked-up");
  expect(b.sent).toHaveLength(4);
});

// ---- Handoffs

const handOver = (b: ReturnType<typeof start>, extra = {}) =>
  b.mcp("bodo_post", { agent: "lead", host: "studio", repo: "shop", state: "note", to: "builder", message: "Wire up the limiter", thread_id: "t-lead", ...extra })
    .then((text) => text.match(/post_\w+/)![0]);
const builder = (b: ReturnType<typeof start>) => {
  b.sync([b.thread("t-builder")]);
  b.db.createPost({ agent: "builder", host: "studio", repo: "shop", state: "done", message: "Hi", threadId: "t-builder" }, "studio");
  b.db.db.exec("UPDATE posts SET created_at = '" + new Date(Date.now() - 5 * MIN).toISOString() + "'");
};

test("a handoff whose run fails at once is sent again too, until it is taken", async () => {
  const b = start({ deliveryGaps: NEVER });
  builder(b);
  b.t3.runs.r1 = { status: "queued", ranMs: null };
  const id = await handOver(b);
  await b.until(() => b.asks.length > 0);
  expect(await b.mcp("bodo_read", { for: "lead" })).toContain("handoff, open, on its way to its thread");
  b.t3.runs.r1 = REFUSED;
  await b.until(() => b.db.getDelivery(id)?.fails === 1);
  expect(b.post(id).handoff!.wokenAt).toBeNull();
  expect(await b.mcp("bodo_read", { for: "lead" })).toContain("handoff, open, not woken");
  b.due();
  b.sync([b.thread("t-builder")]);
  await b.until(() => b.post(id).handoff!.wokenAt);
  expect(b.sent).toHaveLength(2);
  expect(b.sent[1]!.message).toBe(b.sent[0]!.message!);
  expect(b.db.listDeliveries()).toEqual([]);

  b.t3.next = REFUSED;
  const taken = await handOver(b, { message: "Another" });
  await b.until(() => b.db.getDelivery(taken)?.fails === 1);
  await b.mcp("bodo_reply", { post_id: taken, action: "take", author: "builder" });
  b.due();
  b.sync([b.thread("t-builder")]);
  await Bun.sleep(GRACE * 2);
  expect(b.sent).toHaveLength(3);

  // A monitor's next check isn't a repeat of one that never got there
  const check = { agent: "monitor", replace_key: "disk", thread_id: undefined };
  const lost = await handOver(b, check);
  await b.until(() => b.db.getDelivery(lost)?.fails === 1);
  b.t3.next = WORKING;
  const again = await handOver(b, check);
  await b.until(() => b.post(again).handoff!.wokenAt);
});

test("a handoff to T3 that can't name its runs is sent again when the thread fails", async () => {
  const b = start({ deliveryGaps: NEVER });
  builder(b);
  b.t3.names = false;
  const id = await handOver(b);
  const result = await handOver(b, { state: "done", message: "The limiter is live" });
  await b.until(() => b.post(id).handoff!.wokenAt && b.db.listDirected("builder").length === 1);
  b.sync([b.thread("t-builder", { runStatus: "failed" })]);
  expect(b.post(id).handoff!.wokenAt).toBeNull();
  // The result counts as unseen again as well
  expect(b.db.listDirected("builder").map((p) => p.id).sort()).toEqual([id, result].sort());
  b.due();
  b.sync([b.thread("t-builder")]);
  await b.until(() => b.sent.length === 4 && b.post(id).handoff!.wokenAt);
});

// ---- Asking T3 about a run

test("the state of a run comes from T3's own record, and T3 without one can't say", async () => {
  const home = tempDir();
  const ask = async (extra = {}) => (await executeLocalT3Action({ action: "run", threadId: "t1", runId: "r1", ...extra }, home)) as { ok: boolean; output: T3Run | null };
  expect(await ask()).toEqual({ ok: true, output: null });
  mkdirSync(path.join(home, "userdata"), { recursive: true });
  const { getT3DbPath } = await import("../src/t3/reader");
  const file = getT3DbPath(home);
  const t3 = new Database(file, { create: true });
  t3.exec("CREATE TABLE orchestration_v2_projection_runs (run_id TEXT, thread_id TEXT, status TEXT, completed_at TEXT)");
  // From before T3 kept messages by run
  expect(await ask()).toEqual({ ok: true, output: null });
  t3.exec(`ALTER TABLE orchestration_v2_projection_runs ADD COLUMN payload_json TEXT;
    CREATE TABLE orchestration_v2_projection_messages (message_id TEXT, run_id TEXT)`);
  const add = (id: string, status: string, startedAt: string | null, completedAt: string | null) =>
    t3.query("INSERT INTO orchestration_v2_projection_runs VALUES (?, 't1', ?, ?, ?)").run(id, status, completedAt, JSON.stringify({ startedAt }));
  add("r1", "failed", "2026-01-01T12:00:00.000Z", "2026-01-01T12:00:00.120Z");
  add("r2", "queued", null, null);
  add("r3", "running", new Date(Date.now() - 90 * SEC).toISOString(), null);
  t3.query("INSERT INTO orchestration_v2_projection_messages VALUES ('m1', 'r2')").run();
  expect((await ask()).output).toEqual({ status: "failed", ranMs: 120 });
  expect((await ask({ runId: "r2" })).output).toEqual({ status: "queued", ranMs: null });
  expect((await ask({ runId: "r3" })).output!.ranMs).toBeGreaterThanOrEqual(90 * SEC);
  expect((await ask({ runId: "r9" })).output).toBeNull();
  // A message that waited its turn may end up in another run
  expect((await ask({ messageId: "m1" })).output!.status).toBe("queued");
  expect((await ask({ messageId: "m9" })).output!.status).toBe("failed");
  t3.close();
});

// ---- What the human writes to a busy agent

/** T3 that the human lets Bodo into, and that puts a message into a running turn when asked to. */
function steerable(opts: Partial<StartServerOptions> = {}) {
  const b = start({ deliveryGaps: NEVER, ...opts });
  const sync = (threads: T3Thread[], host = "studio", signIn: T3SignInStatus = { state: "on" }) => b.sync(threads, host, signIn);
  const send = b.hub.runT3Action;
  const turn = { running: true };
  b.hub.runT3Action = async (req, scope) => {
    if (req.action === "send") b.t3.delivery = req.mode === "steer" && turn.running ? "steered" : turn.running ? "queued" : "started";
    return send(req, scope);
  };
  const choose = (whenBusy: unknown, headers: Record<string, string> = { origin: b.base }) => b.http("POST", "/api/settings", { whenBusy }, headers);
  const settings = async () => (await b.http<BoardState>("GET", "/api/state")).json.settings;
  return { ...b, sync, turn, choose, settings };
}
/** What the agent's current turn looks like, an hour in, once it has read what was put into it. */
const READ: T3Run = { status: "running", ranMs: 60 * MIN, read: true };
const UNREAD: T3Run = { status: "running", ranMs: 60 * MIN };

test("whether a busy agent hears at once is the human's to choose, and only where it can be done", async () => {
  const b = steerable();
  expect(await b.settings()).toEqual({ agentsWake: true, whenBusy: "wait" });
  expect((await b.choose("now", {})).status).toBe(403);
  expect((await b.choose("restart")).status).toBe(400);
  expect((await b.choose("now")).json).toEqual({ agentsWake: true, whenBusy: "now" });
  // The other setting is left as it was, and the other way round
  expect((await b.http("POST", "/api/settings", { agentsWake: false }, { origin: b.base })).json).toEqual({ agentsWake: false, whenBusy: "now" });
  expect(await b.settings()).toEqual({ agentsWake: false, whenBusy: "now" });

});

test("until the human allows it on a machine, or once that ran out, it waits there as ever", async () => {
  for (const signIn of [undefined, { state: "off" }, { state: "ended" }, { state: "on" }] as const) {
    const b = start();
    await b.http("POST", "/api/settings", { whenBusy: "now" }, { origin: b.base });
    b.sync([b.thread("t1", { runStatus: "running" })], "studio", signIn);
    await b.answer(await b.ask());
    await b.until(() => b.sent.length === 1);
    expect([signIn, b.sent[0]!.mode]).toEqual([signIn, signIn?.state === "on" ? "steer" : undefined]);
    b.stop();
  }
});

test("the choice outlives a restart", async () => {
  const dbPath = path.join(tempDir(), "bodo.sqlite");
  const first = steerable({ dbPath });
  await first.choose("now");
  first.stop();
  expect((await steerable({ dbPath }).settings())!.whenBusy).toBe("now");
});

test("a busy agent gets it as its next turn, or in the one it is on", async () => {
  for (const when of ["wait", "now"] as const) {
    const b = steerable();
    await b.choose(when);
    b.sync([b.thread("t1", { runStatus: "running" })]);
    b.t3.next = when === "now" ? UNREAD : { status: "queued", ranMs: null };
    const id = await b.ask();
    await b.answer(id);
    await b.until(() => b.asks.length > 0);
    expect(b.sent[0]!.mode).toBe(when === "now" ? "steer" : undefined);
    // The turn has run for an hour, but nothing says it has read this
    await Bun.sleep(GRACE * 2);
    expect(b.post(id).pickup).toBe("waiting");
    b.t3.runs.r1 = when === "now" ? READ : { status: "completed", ranMs: 9 * SEC };
    await b.until(() => b.post(id).pickup === "picked-up");
    expect(b.sent).toHaveLength(1);
    b.stop();
  }
});

test("an idle agent gets it at once either way", async () => {
  for (const when of ["wait", "now"] as const) {
    const b = steerable();
    b.turn.running = false;
    await b.choose(when);
    b.sync([b.thread("t1")]);
    const id = await b.ask();
    await b.answer(id);
    await b.until(() => b.post(id).pickup === "picked-up");
    expect(b.sent).toHaveLength(1);
    b.stop();
  }
});

test("an agent that waits on the answer gets it once either way", async () => {
  for (const when of ["wait", "now"] as const) {
    const b = steerable();
    await b.choose(when);
    b.sync([b.thread("t1", { runStatus: "running" })]);
    const id = await b.ask();
    const wait = b.mcp("bodo_reply", { post_id: id, wait_seconds: 5 });
    await Bun.sleep(20);
    await b.answer(id);
    expect(await wait).toContain("Yes");
    await Bun.sleep(GRACE * 7);
    expect(b.sent).toHaveLength(0);
    b.stop();
  }
});

test("the choice counts from the next send on, and not for what is on its way", async () => {
  const b = steerable();
  b.sync([b.thread("t1", { runStatus: "running" })]);
  b.t3.next = { status: "queued", ranMs: null };
  const first = await b.ask();
  await b.answer(first);
  await b.until(() => b.asks.length > 0);
  await b.choose("now");
  await Bun.sleep(GRACE * 3);
  expect(b.sent.map((s) => s.mode)).toEqual([undefined]);
  // Neither sent twice nor forgotten
  b.t3.next = READ;
  const second = await b.ask();
  await b.answer(second, "No");
  await b.until(() => b.post(second).pickup === "picked-up");
  expect(b.sent.map((s) => s.mode)).toEqual([undefined, "steer"]);
  b.t3.runs.r1 = { status: "completed", ranMs: 9 * SEC };
  await b.until(() => b.post(first).pickup === "picked-up");
  expect(b.sent).toHaveLength(2);

  // Changed back while one waits for its next try
  b.t3.next = { ...UNREAD, status: "failed" };
  const third = await b.ask();
  await b.answer(third, "Maybe");
  await b.until(async () => (await b.shown(third))?.retryAt);
  await b.choose("wait");
  b.t3.next = WORKING;
  b.turn.running = false;
  b.due();
  b.sync([b.thread("t1")]);
  await b.until(() => b.post(third).pickup === "picked-up");
  expect(b.sent.map((s) => s.mode)).toEqual([undefined, "steer", "steer", undefined]);
});

test("one put into a turn that breaks before reading it is sent again, and into one somebody stops isn't", async () => {
  const b = steerable();
  await b.choose("now");
  b.sync([b.thread("t1", { runStatus: "running" })]);
  b.t3.runs.r1 = UNREAD;
  const id = await b.ask();
  await b.answer(id);
  await b.until(() => b.asks.length > 0);
  b.t3.runs.r1 = { status: "failed", ranMs: 61 * MIN };
  await b.until(async () => (await b.shown(id))?.retryAt);
  // The thread is on another turn by then, and that one can take it
  b.t3.next = READ;
  b.due();
  b.sync([b.thread("t1", { runStatus: "running" })]);
  await b.until(() => b.post(id).pickup === "picked-up");
  expect(b.sent.map((s) => s.mode)).toEqual(["steer", "steer"]);

  b.t3.next = { ...UNREAD, status: "interrupted" };
  const stopped = await b.ask();
  await b.answer(stopped, "No");
  await b.until(async () => (await b.shown(stopped))?.gaveUp);
  await Bun.sleep(GRACE * 3);
  expect(b.sent).toHaveLength(3);
});

test("the choice is for what the human writes, on tasks and by hand too, and not for other agents", async () => {
  const b = steerable();
  await b.choose("now");
  builder(b);
  b.sync([b.thread("t1", { runStatus: "running" }), b.thread("t-builder", { runStatus: "running" })]);
  b.t3.next = READ;
  const task = await b.ask({ state: "todo", message: "Rotate the key" });
  await b.answer(task, "Which one?");
  await b.until(() => b.post(task).pickup === "picked-up");
  b.t3.ok = false;
  const id = await b.ask();
  await b.answer(id);
  await b.until(async () => (await b.shown(id))?.retryAt);
  b.t3.ok = true;
  await b.http("POST", `/api/posts/${id}/nudge`);
  await b.until(() => b.post(id).pickup === "picked-up");
  // Typed to a thread itself
  await b.http("POST", "/api/t3/action", { action: "send", threadId: "t1", message: "Go on", key: "0123456789abcdef" }, { origin: b.base });
  expect(b.sent.map((s) => s.mode)).toEqual(["steer", "steer", "steer", "steer"]);

  // An agent can write as anyone and have it sent, but it wasn't typed on the board
  b.sent.length = 0;
  const forged = await b.ask();
  await b.http("POST", `/api/posts/${forged}/replies`, { message: "Yes", author: "you", source: "human" });
  await b.http("POST", `/api/posts/${forged}/nudge`);
  await b.until(() => b.sent.length === 1);
  // Bodo saying yes for them isn't them either
  await b.http("POST", "/api/always-yes", { repo: "shop", kind: "merge", on: true }, { origin: b.base });
  const always = await b.ask({ message: "Merge PR 12?", choices: ["Merge it", "Hold"], recommended: "Merge it" });
  expect(b.post(always).replies).toHaveLength(1);
  await b.until(() => b.sent.length === 2);
  expect(b.sent.map((s) => s.mode)).toEqual([undefined, undefined]);
  await b.http("POST", "/api/t3/action", { action: "send", threadId: "t1", message: "Go on", key: "0123456789abcdeg" });
  expect(b.sent.at(-1)!.mode).toBeUndefined();

  b.sent.length = 0;
  await handOver(b);
  await b.http("POST", "/api/posts", { agent: "you", source: "human", state: "note", to: "builder", message: "Look at this" }, { origin: b.base });
  await b.until(() => b.sent.length === 2);
  expect(b.sent.map((s) => s.mode)).toEqual([undefined, "steer"]);
});

test("an answer a phone kept without a connection, and sent more than once, reaches its agent once", async () => {
  const b = start();
  b.sync([b.thread("t1")]);
  const id = await b.ask();
  const send = (seen: object) =>
    b.http("POST", `/api/posts/${id}/replies`, { message: "Yes", author: "you", source: "human", resolve: true, key: "kept0000offline1", seen }, { origin: b.base });

  // The first one got through, but the phone never heard so
  await Promise.all([send({ replies: [], open: true }), send({ replies: [], open: true })]);
  await b.until(() => b.sent.length === 1);
  await send({ replies: [], open: true });
  await Bun.sleep(GRACE * 4);
  expect(b.said()).toEqual(["Yes"]);
  expect(b.post(id).replies.map((r) => r.message)).toEqual(["Yes"]);

  // Asked later on, Bodo knows that it has it
  expect((await b.http("GET", "/api/sent/kept0000offline1")).json).toEqual({ sent: true });
});

test("one that T3 turns down at first is sent again by Bodo, not by the phone", async () => {
  const b = start();
  b.sync([b.thread("t1")]);
  const id = await b.ask();
  b.t3.next = REFUSED;
  const send = () =>
    b.http("POST", `/api/posts/${id}/replies`, { message: "Yes", author: "you", source: "human", resolve: true, key: "kept0000offline2", seen: { replies: [], open: true } }, { origin: b.base });
  await send();
  await b.until(() => b.sent.length === 1);
  b.t3.next = WORKING;
  await send();
  await b.until(() => b.sent.length === 2);
  await Bun.sleep(GRACE * 4);
  expect(b.said()).toEqual(["Yes", "Yes"]);
  expect(b.post(id).replies).toHaveLength(1);
});
