import { afterEach, expect, test } from "bun:test";
import { startBoardServer } from "../src/server";
import { DONE, lastWord, STILL_NEEDED, YOU_DO_IT } from "../src/shared/tasks";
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
  expect(b.sent[0]!.message).toContain("still open on their board");

  await b.mcp("bodo_reply", { post_id: id, message: "Order 1042", author: "claude" });
  expect(b.hub.getState().todos[0]!.replies.at(-1)!.message).toBe("Order 1042");

  await b.reply(id, "1 Main Street", { resolve: true });
  expect(b.hub.getState().todos).toHaveLength(0);
  await Bun.sleep(GRACE * 3);
  // One message with the words in it
  expect(b.sent).toHaveLength(2);
  expect(b.sent[1]!.message).toContain("Reply: 1 Main Street");
  expect(b.sent[1]!.message).toContain("The task is closed with this.");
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

test("a hook that only hears about finished tasks is told when you did one, and not when you hand it back", async () => {
  const b = start();
  const got: any[] = [];
  const receiver = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: async (req) => (got.push(await req.json()), new Response("ok")) });
  stops.push(() => void receiver.stop(true));
  await b.send("/api/hooks", { agent: "worker", url: `http://127.0.0.1:${receiver.port}/`, events: ["todo_done"] });
  const task = () => b.make({ agent: "worker", threadId: null });
  await b.reply(task(), "Which one?");
  // Both close the task, but nobody has done it
  for (const text of [YOU_DO_IT, "Not needed any more"]) await b.reply(task(), text, { resolve: true });
  await Bun.sleep(GRACE * 3);
  expect(got).toHaveLength(0);
  await b.reply(task(), DONE, { resolve: true });
  await Bun.sleep(GRACE * 3);
  expect(got.map((g) => g.event)).toEqual(["todo_done"]);
  // One that hears every reply gets "You do it" as that
  await b.send("/api/hooks", { agent: "worker", url: `http://127.0.0.1:${receiver.port}/`, events: ["todo_done", "reply"] });
  await b.reply(task(), YOU_DO_IT, { resolve: true });
  await Bun.sleep(GRACE * 3);
  expect(got.map((g) => g.event)).toEqual(["todo_done", "reply"]);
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

test("an agent is told what each answer on its task means", async () => {
  const b = start();
  const closed = async (message: string, extra: Partial<Post> = {}) => {
    const id = b.make(extra);
    await b.reply(id, message, { resolve: true });
    await Bun.sleep(GRACE * 3);
    expect(b.post(id).resolvedAt).toBeTruthy();
    expect(b.hub.getState().todos).toHaveLength(0);
    return b.sent.at(-1)!.message!;
  };
  expect(await closed("Done")).toMatch(/Reply: Done[^]*They did it, so this is finished\./);
  expect(await closed("You do it")).toMatch(/Reply: You do it[^]*do it yourself\. That is their OK for what it says and nothing more/);
  expect(await closed("Use the blue one")).toMatch(/Reply: Use the blue one[^]*closed with this/);
  // One of the choices the agent gave says enough
  const picked = await closed("Friday", { choices: ["Friday", "Monday"] });
  expect(picked).toContain("Answer: Friday");
  expect(picked).not.toContain("closed with this");

  // The same when it reads it instead, or posts something else
  const id = b.make({ agent: "standalone", threadId: null });
  await b.reply(id, "You do it", { resolve: true });
  const res = await b.send("/api/posts", { agent: "standalone", host: "studio", repo: "shop", message: "Moving on" }, {});
  expect(((await res.json()) as any).answers).toMatchObject([{ postId: id, replies: [{ message: "You do it" }], meaning: expect.stringContaining("do it yourself") }]);
  expect(await b.mcp("bodo_reply", { post_id: id, author: "standalone" })).toContain("do it yourself");
  const later = b.make({ agent: "standalone", threadId: null });
  await b.reply(later, "Done", { resolve: true });
  expect(await b.mcp("bodo_read", { for: "standalone", repo: "shop" })).toContain("They did it");
});

test("asking whether a task is still needed wakes its agent, which closes it or writes back", async () => {
  const b = start();
  const [stale, current] = [b.make(), b.make({ state: "needs-you", message: "Which plan?" })];
  await b.send(`/api/posts/${current}/todo`);
  for (const id of [stale, current]) {
    await b.reply(id, "Still needed?");
    await Bun.sleep(GRACE * 3);
    const told = b.sent.at(-1)!.message!;
    expect(told).toContain("wrote back on");
    expect(told).toContain("whether this is still needed");
    expect(told).toContain(`bodo_reply(post_id="${id}", action="resolve"`);
    expect(b.post(id).resolvedAt).toBeNull();
    expect(lastWord(b.post(id))?.message).toBe(STILL_NEEDED);
  }
  expect(b.sent).toHaveLength(2);

  await b.mcp("bodo_reply", { post_id: stale, action: "resolve", author: "claude" });
  expect(b.post(stale)).toMatchObject({ resolvedBy: "claude" });
  await b.mcp("bodo_reply", { post_id: current, message: "Yes, the trial ends on Friday", author: "claude" });
  expect(b.hub.getState().todos.map((p) => p.id)).toEqual([current]);
  // It has answered, so it can be asked again
  expect(lastWord(b.post(current))).toBeNull();
});

test("an agent can call off its own task as it writes back, and nobody else's", async () => {
  const b = start();
  const [mine, theirs] = [b.make(), b.make()];
  await b.mcp("bodo_reply", { post_id: mine, message: "Found it myself", author: "claude", resolve: true });
  expect(b.post(mine)).toMatchObject({ resolvedBy: "claude", resolvedAt: expect.any(String) });
  await b.mcp("bodo_reply", { post_id: theirs, message: "Looks done to me", author: "codex", resolve: true });
  expect(b.post(theirs).resolvedAt).toBeNull();
});

test("an agent hears that its task was dismissed when it checks in", async () => {
  const b = start();
  const id = b.make({ agent: "standalone", threadId: null });
  await Bun.sleep(2);
  await b.send(`/api/posts/${id}/resolve`);
  const read = await b.mcp("bodo_read", { for: "standalone", repo: "shop" });
  expect(read).toContain("The human closed it without replying.");
  expect(b.sent).toHaveLength(0);
});

test("saving a question for later that was answered meanwhile leaves it answered", async () => {
  const b = start();
  const id = b.make({ state: "needs-you", message: "Which plan?" });
  await b.reply(id, "Large", { resolve: true });
  const before = b.post(id);
  expect((await b.send(`/api/posts/${id}/todo`)).status).toBe(200);
  expect(b.post(id)).toEqual(before);
  expect(b.hub.getState().todos).toHaveLength(0);
});

test("an agent is reminded of its own open tasks, briefly, and only when it has any", async () => {
  const b = start();
  const read = (agent: string) => b.mcp("bodo_read", { for: agent, repo: "shop" });
  const post = (agent: string) => b.mcp("bodo_post", { agent, host: "studio", repo: "shop", message: "The cart is quicker" });
  const http = async (agent: string) =>
    (await (await b.send("/api/posts", { agent, host: "studio", repo: "shop", message: "The cart is quicker" }, {})).json()) as { hints?: string[] };
  expect(await read("shop-lead")).not.toContain("OPEN TASKS");
  expect(await post("shop-lead")).not.toContain("still has");

  const first = b.make({ agent: "shop-lead", message: "Sign the form" });
  expect(await post("shop-lead")).toContain(`The human still has this task from you: "Sign the form" [post:${first}]`);
  for (let i = 2; i <= 7; i++) (b.make({ agent: "shop-lead", message: `Errand ${i}` }), await Bun.sleep(2));
  b.make({ agent: "docs-lead", message: "Somebody else's" });
  await b.reply(first, "Still needed?");

  const own = (await read("shop-lead")).split("YOUR OPEN TASKS")[1]!.split("\n\n")[0]!;
  expect(own).toContain("(7)");
  expect(own).toContain("Close any that is no longer needed");
  expect(own.split("\n").filter((l) => l.startsWith("- "))).toHaveLength(6);
  expect(own).toMatch(/- .*Sign the form.*They asked if this is still needed\.\n- .*Errand 2/);
  expect(own).toContain("- and 2 newer");
  expect(own).not.toContain("Somebody else's");

  const { hints } = await http("shop-lead");
  expect(hints!.join(" ")).toContain("The human still has 7 tasks from you");
  expect(hints!.join(" ")).toContain("and more. Close any that is no longer needed with POST /api/posts/ID/resolve");

  // Nobody knows whose a task is when many post under the same name
  b.make({ agent: "claude" });
  expect(await read("claude")).not.toContain("OPEN TASKS");
});
