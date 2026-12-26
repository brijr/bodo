import { afterEach, expect, test } from "bun:test";
import { startBoardServer } from "../src/server";
import type { Post, T3ActionRequest } from "../src/shared/types";
import { isUndelivered } from "../src/web/fold";

const GRACE = 30;
const KEY = "k3y0000000000000000001";
const stops: Array<() => void> = [];
afterEach(() => stops.splice(0).forEach((stop) => stop()));

function start() {
  const { hub, db, server, stop } = startBoardServer({ port: 0, dbPath: ":memory:", hubHost: "studio", deliveryGraceMs: GRACE });
  stops.push(stop);
  const base = `http://127.0.0.1:${server.port}`;
  const send = (path: string, body: unknown = {}, headers: Record<string, string> = { origin: base }) =>
    fetch(`${base}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  hub.syncT3Node({
    host: "studio", t3Url: null, relayUrl: null, projects: [], workflowQuestions: [],
    threads: [{
      id: "t1", host: "studio", t3Url: null, projectId: "p", projectTitle: "shop", title: "t1", provider: "claude",
      branch: null, worktreePath: null, isSubagent: false, parentThreadId: null, runStatus: "idle",
      latestMessage: null, updatedAt: new Date().toISOString(), pullRequests: [], pendingRequests: [],
    }],
  });
  const sent: T3ActionRequest[] = [];
  const t3 = { ok: true };
  hub.runT3Action = async (req) => {
    sent.push(req);
    return t3.ok ? { ok: true } : { ok: false, error: "asleep" };
  };
  const make = (extra: Partial<Post> = {}) =>
    hub.createPost({ agent: "claude", host: "studio", repo: "shop", state: "todo", message: "Send the shipping address", threadId: "t1", ...extra } as never).id;
  const reply = async (id: string, message: string, extra: Record<string, unknown> = {}) => {
    await Bun.sleep(2);
    return send(`/api/posts/${id}/replies`, { message, author: "you", source: "human", resolve: false, ...extra });
  };
  const mcp = async (name: string, args: Record<string, unknown>) => {
    const res = await send("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, {});
    return ((await res.json()) as any).result.content[0].text as string;
  };
  return { hub, db, base, send, sent, t3, make, reply, mcp, post: (id: string) => db.getPost(id)! };
}

test("writing on a task reaches its agent and leaves the task open, until a reply finishes it", async () => {
  const b = start();
  const id = b.make();
  await b.reply(id, "Which order is this for?");
  expect(b.post(id)).toMatchObject({ resolvedAt: null, pickup: "waiting" });
  expect(b.hub.getState().todos.map((t) => t.id)).toEqual([id]);
  await Bun.sleep(GRACE * 3);
  expect(b.sent).toHaveLength(1);
  expect(b.sent[0]).toMatchObject({ action: "send", threadId: "t1" });
  expect(b.sent[0]!.message).toStartWith(`[Bodo reply to post:${id}] The human wrote back on the task you left them on Bodo.`);
  expect(b.sent[0]!.message).toContain("Reply: Which order is this for?");
  expect(b.sent[0]!.message).toContain("still open on their list");

  // The agent writes back, and can't close what is the human's to finish
  await b.mcp("bodo_reply", { post_id: id, message: "Order 1042", author: "claude", resolve: true });
  expect(b.hub.getState().todos[0]!.replies.at(-1)!.message).toBe("Order 1042");

  await b.reply(id, "1 Main Street", { resolve: true });
  expect(b.hub.getState().todos).toHaveLength(0);
  await Bun.sleep(GRACE * 3);
  // One message with the words in it, and none that it was checked off
  expect(b.sent).toHaveLength(2);
  expect(b.sent[1]!.message).toContain("Reply: 1 Main Street");
  expect(b.sent[1]!.message).toContain("They finished the task with this.");
  expect(b.sent[1]!.message).not.toContain("Which order");
});

test("a reply on a task is handed over when its agent checks in", async () => {
  const b = start();
  const id = b.make({ agent: "standalone", threadId: null });
  expect(b.hub.getState().todos[0]!.unreachable).toBe(true);
  await b.reply(id, "It is in the shared folder");
  const read = await b.mcp("bodo_read", { for: "standalone", repo: "shop" });
  expect(read).toContain("Your task for the human");
  expect(read).toContain("It is in the shared folder");
  expect(b.post(id).pickup).toBe("picked-up");
  // Once is enough, until there is something more
  expect(await b.mcp("bodo_read", { for: "standalone", repo: "shop" })).toContain("no new answers");
  await b.reply(id, "Moved it to the archive");
  expect(await b.mcp("bodo_read", { for: "standalone", repo: "shop" })).toMatch(/Your task for the human[^]*Moved it to the archive/);
  expect(b.sent).toHaveLength(0);
  // Your own list has nobody to tell
  const own = b.make({ agent: "you", threadId: null });
  await b.reply(own, "A note to self");
  expect(b.post(own).pickup).toBeNull();
});

test("answering a question saved for later finishes the task, and its agent gets the answer", async () => {
  const b = start();
  const ask = (extra = {}) => b.make({ state: "needs-you", message: "Which plan?", ...extra });
  for (const id of [ask({ choices: ["Small", "Large"] }), ask()]) {
    b.sent.length = 0;
    await b.send(`/api/posts/${id}/todo`);
    expect(b.hub.getState().todos[0]).toMatchObject({ id, deferred: true });
    await b.reply(id, "Large", { resolve: true });
    expect(b.hub.getState().todos).toHaveLength(0);
    await Bun.sleep(GRACE * 3);
    expect(b.sent).toHaveLength(1);
    expect(b.sent[0]!.message).toContain("The human answered your question on Bodo.");
    expect(b.sent[0]!.message).toContain("Answer: Large");
    expect(await b.mcp("bodo_read", { decisions: true })).toContain("Large");
  }
  // From an agent that never says whether a reply finishes anything
  const id = ask();
  await b.send(`/api/posts/${id}/todo`);
  await b.reply(id, "Small", { resolve: undefined });
  expect(b.post(id).resolvedAt).toBeTruthy();
  const plain = b.make();
  await b.reply(plain, "Soon", { resolve: undefined });
  expect(b.post(plain).resolvedAt).toBeNull();
});

test("a reply on a task that couldn't be delivered can be sent again", async () => {
  const b = start();
  b.t3.ok = false;
  const id = b.make();
  await b.reply(id, "Use the blue one");
  await Bun.sleep(GRACE * 3);
  expect(b.hub.getState().todos[0]).toMatchObject({ pickup: "waiting", canNudge: true, deliveryFailed: true });
  b.t3.ok = true;
  expect((await b.send(`/api/posts/${id}/nudge`)).status).toBe(200);
  expect(b.sent.at(-1)!.message).toContain("Use the blue one");
  expect(b.hub.getState().todos[0]!.deliveryFailed).toBeUndefined();
});

test("a hook that only hears about finished tasks gets the reply that finished one", async () => {
  const b = start();
  const got: any[] = [];
  const receiver = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: async (req) => (got.push(await req.json()), new Response("ok")) });
  stops.push(() => void receiver.stop(true));
  await b.send("/api/hooks", { agent: "worker", url: `http://127.0.0.1:${receiver.port}/`, events: ["todo_done"] });
  const id = b.make({ agent: "worker", threadId: null });
  await b.reply(id, "Which one?");
  await Bun.sleep(GRACE * 3);
  expect(got).toHaveLength(0);
  await b.reply(id, "Never mind, done", { resolve: true });
  await Bun.sleep(GRACE * 3);
  expect(got).toHaveLength(1);
  expect(got[0].event).toBe("todo_done");
  expect(got[0].text).toContain("Never mind, done");
});

test("the same answer sent twice is kept once", async () => {
  const b = start();
  const id = b.make({ state: "needs-you", message: "Ship it?" });
  const [first, again] = await Promise.all([b.reply(id, "Yes", { resolve: true, key: KEY }), b.reply(id, "Yes", { resolve: true, key: KEY })]);
  expect([first.status, again.status].every((s) => s < 300)).toBe(true);
  // Long after it was delivered, from a phone that never heard back
  await Bun.sleep(GRACE * 3);
  await b.reply(id, "Yes", { resolve: true, key: KEY });
  await Bun.sleep(GRACE * 3);
  expect(b.post(id).replies).toHaveLength(1);
  expect(b.sent).toHaveLength(1);
  // The same words on purpose are another answer
  await b.reply(id, "Yes", { resolve: true, key: `${KEY}2` });
  expect(b.post(id).replies).toHaveLength(2);
  // Only the board names what it sends
  expect((await b.send(`/api/posts/${id}/replies`, { message: "Yes", author: "codex", key: `${KEY}3` }, {})).status).toBe(400);
});

test("the same tap sent to T3 twice happens once, and one that failed can be tried again", async () => {
  const b = start();
  const act = (key?: string, headers?: Record<string, string>) =>
    b.send("/api/t3/action", { host: "studio", action: "send", threadId: "t1", message: "Euros", key }, headers);
  expect((await Promise.all([act(KEY), act(KEY)])).map((r) => r.status)).toEqual([200, 200]);
  expect(b.sent).toHaveLength(1);
  expect(b.sent[0]).not.toHaveProperty("key");
  b.t3.ok = false;
  expect((await act(`${KEY}2`)).ok).toBe(false);
  b.t3.ok = true;
  expect((await act(`${KEY}2`)).ok).toBe(true);
  expect(b.sent).toHaveLength(3);
});

const wrote = (req: T3ActionRequest) => [...req.message!.matchAll(/^(?:Reply|Answer): (.*)$/gm)].map((m) => m[1]);

test("everything you wrote that its agent hasn't had goes along, in order", async () => {
  const b = start();
  b.t3.ok = false;
  const id = b.make();
  await b.reply(id, "Leave production alone");
  await Bun.sleep(GRACE * 3);
  b.t3.ok = true;
  await b.reply(id, "Use the blue one");
  await Bun.sleep(GRACE * 3);
  expect(b.sent.map(wrote)).toEqual([["Leave production alone"], ["Leave production alone", "Use the blue one"]]);
  expect(b.post(id).pickup).toBe("picked-up");
  // Only what is new after that
  await b.reply(id, "And ship it on Friday");
  await Bun.sleep(GRACE * 3);
  expect(wrote(b.sent.at(-1)!)).toEqual(["And ship it on Friday"]);
});

test("Send again sends all of it, on a task and on a question with several answers", async () => {
  const b = start();
  for (const extra of [{}, { state: "needs-you" as const, message: "Which one?" }]) {
    b.t3.ok = false;
    const id = b.make(extra);
    const resolve = "state" in extra;
    await b.reply(id, "The blue one", { resolve });
    await Bun.sleep(GRACE * 3);
    await b.reply(id, "In a small", { resolve });
    await Bun.sleep(GRACE * 3);
    b.t3.ok = true;
    expect((await b.send(`/api/posts/${id}/nudge`)).status).toBe(200);
    expect(wrote(b.sent.at(-1)!)).toEqual(["The blue one", "In a small"]);
    expect(b.post(id).pickup).toBe("picked-up");
    expect((await b.send(`/api/posts/${id}/nudge`)).status).toBe(409);
  }
});

test("what was written while nothing could reach the agent goes with the next reply", async () => {
  const b = start();
  const id = b.make({ threadId: "t9", host: "laptop" });
  await b.reply(id, "Leave production alone");
  await Bun.sleep(GRACE * 2);
  expect(b.sent).toHaveLength(0);
  b.hub.syncT3Node({ host: "laptop", t3Url: null, relayUrl: "http://laptop:1", projects: [], workflowQuestions: [], threads: [] });
  await b.reply(id, "Use the blue one");
  await Bun.sleep(GRACE * 3);
  expect(b.sent.map(wrote)).toEqual([["Leave production alone", "Use the blue one"]]);
});

test("reading a post counts for what it showed, not for what was still being sent", async () => {
  const b = start();
  let finish = (_: { ok: boolean }) => {};
  b.hub.runT3Action = (req) => {
    b.sent.push(req);
    return new Promise((done) => (finish = done));
  };
  const id = b.make();
  await b.reply(id, "Leave production alone");
  await Bun.sleep(GRACE * 2);
  expect(b.sent).toHaveLength(1);
  await b.reply(id, "Use the blue one");
  // The agent checks in while the first is on its way, and is only shown the second
  const read = await b.mcp("bodo_reply", { post_id: id });
  expect(read).toContain("Use the blue one");
  expect(read).not.toContain("Leave production alone");
  finish({ ok: false });
  await Bun.sleep(GRACE * 3);
  expect(b.post(id).pickup).toBe("waiting");
  expect(b.sent.map(wrote)).toEqual([["Leave production alone"], ["Leave production alone"]]);
  finish({ ok: true });
  await Bun.sleep(GRACE);
  expect(b.post(id).pickup).toBe("picked-up");
});

test("an agent that checks in after many replies is shown each one it hasn't had", async () => {
  const b = start();
  const id = b.make({ agent: "standalone", threadId: null });
  for (let i = 1; i <= 5; i++) await b.reply(id, `Point ${i}`);
  const read = await b.mcp("bodo_read", { for: "standalone", repo: "shop" });
  for (let i = 1; i <= 5; i++) expect(read.split("RECENT")[0]).toContain(`Point ${i}`);
  await b.reply(id, "Point 6");
  const again = (await b.mcp("bodo_read", { for: "standalone", repo: "shop" })).split("RECENT")[0]!;
  expect(again).toContain("Point 6");
  expect(again).not.toContain("Point 1");
});

test("what an agent read on an open question isn't sent again once it closes or is saved for later", async () => {
  const b = start();
  for (const next of ["resolve", "todo"]) {
    const id = b.make({ state: "needs-you", message: "Which plan?" });
    await b.reply(id, "Give me a day", { resolve: false });
    expect(await b.mcp("bodo_reply", { post_id: id })).toContain("Give me a day");
    await b.send(`/api/posts/${id}/${next}`);
    expect(b.post(id).pickup).toBe("picked-up");
    await b.reply(id, "The small one", { resolve: true });
    await Bun.sleep(GRACE * 3);
    expect(wrote(b.sent.at(-1)!)).toEqual(["The small one"]);
  }
});

test("what couldn't be delivered reaches the board however old the post is, for a day", async () => {
  const b = start();
  b.t3.ok = false;
  const [task, question] = [b.make(), b.make({ state: "needs-you", message: "Which one?" })];
  for (let i = 0; i < 61; i++) b.make({ state: "done", message: `Finished ${i}`, agent: `w${i}`, threadId: null });
  for (const id of [task, question]) await b.reply(id, "The blue one", { resolve: true });
  await Bun.sleep(GRACE * 3);
  const lists = () => {
    const { undelivered, stream, todos } = b.hub.getState();
    return { undelivered: undelivered.map((p) => p.id), elsewhere: [...stream, ...todos].filter((p) => [task, question].includes(p.id)).length };
  };
  expect(lists()).toEqual({ undelivered: [question, task], elsewhere: 0 });
  expect(b.hub.getState().undelivered.every((p) => p.deliveryFailed && p.canNudge && isUndelivered(p))).toBe(true);
  expect(b.hub.getState({ repo: "docs" }).undelivered).toEqual([]);

  // The same day the browser counts, from what was written last
  const longAgo = new Date(Date.now() - 25 * 3_600_000).toISOString();
  b.db.db.query("UPDATE posts SET resolved_at = ?1 WHERE id = ?2").run(longAgo, question);
  b.db.db.query("UPDATE posts SET resolved_at = ?1 WHERE id = ?2").run(longAgo, task);
  expect(lists().undelivered).toEqual([task]);

  b.t3.ok = true;
  await b.send(`/api/posts/${task}/nudge`);
  expect(lists().undelivered).toEqual([]);
});
