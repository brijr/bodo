import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { startBoardServer, type RunningBoardServer } from "../src/server";
import { answerTarget, newSendKey, Unreachable } from "../src/web/api";
import { createOutbox, type Outgoing } from "../src/web/drafts";
import { createAnswerQueue, type Outcome } from "../src/web/queue";
import type { BoardState, Post } from "../src/shared/types";

const HOUR = 3_600_000;
const spies: Array<{ mockRestore: () => void }> = [];
let running: RunningBoardServer;
let base: string;
/** `deaf` lets everything through to Bodo and loses what it says back. */
let line: "ok" | "off" | "deaf" | "silent";
let asked: string[];
let clock: number;

const realFetch = globalThis.fetch;
const bodo = (method: string, path: string, body?: unknown) =>
  realFetch(`${base}${path}`, {
    method,
    headers: { "content-type": "application/json", origin: base },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

beforeEach(() => {
  running = startBoardServer({ port: 0, dbPath: ":memory:", hubHost: "studio" });
  base = `http://127.0.0.1:${running.server.port}`;
  [line, asked, clock] = ["ok", [], 0];
  const [soon, now] = [globalThis.setTimeout, Date.now];
  spies.push(
    // The pauses between tries, which these tests have no use for
    spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms?: number) =>
      soon(run, ms === 1000 || ms === 3000 ? 0 : ms)) as typeof setTimeout),
    spyOn(Date, "now").mockImplementation(() => now() + clock),
    spyOn(globalThis, "fetch").mockImplementation((async (path: string, init: RequestInit = {}) => {
      asked.push(path);
      if (line === "off") throw new TypeError("Load failed");
      if (line === "silent") {
        return new Promise((_, reject) => init.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
      }
      const res = await realFetch(`${base}${path}`, {
        method: init.method,
        body: init.body,
        headers: { ...(init.headers as Record<string, string>), origin: base },
      });
      if (line === "deaf") throw new TypeError("Load failed");
      return res;
    }) as unknown as typeof fetch)
  );
});
afterEach(() => {
  spies.splice(0).forEach((s) => s.mockRestore());
  running.stop();
});

const ask = async (message = "Ship it?") =>
  (await (
    await bodo("POST", "/api/posts", { agent: "claude", host: "mbp", repo: "shop", state: "needs-you", message, choices: ["Yes", "No"] })
  ).json()) as Post;
/** What you have said on it, as Bodo has it. */
const said = async (postId: string) => {
  const post = (await (await bodo("GET", `/api/posts/${postId}`)).json()) as Post;
  return post.replies.filter((r) => r.source === "human").map((r) => r.message);
};

/** This device's storage, which outlives the page. */
function device() {
  const kept = new Map<string, string>();
  const storage = { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v) };
  /** One launch of the app, or one tab. */
  const page = () => {
    const outbox = createOutbox(storage);
    const seen = { outcomes: [] as Array<[string, Outcome]>, sent: [] as string[][], waiting: [] as string[] };
    const queue = createAnswerQueue({
      outbox,
      onChange: () => (seen.waiting = queue.waiting().map((o) => o.text)),
      onOutcome: (answer, outcome) => seen.outcomes.push([answer.text, outcome]),
      onSent: (answers) => seen.sent.push(answers.map((a) => a.text)),
    });
    /** Taps an answer on the card for `post` as the board showed it then. */
    const tap = async (post: Post, text: string, draftKey?: string) => {
      const state = (await (await bodo("GET", "/api/state")).json()) as BoardState;
      const item = state.needsYou.find((i) => i.id === `post:${post.id}`)!;
      const answer: Outgoing = {
        key: newSendKey(), id: item.id, text, about: "shop: Ship it?", to: answerTarget(item), draftKey, at: Date.now(),
      };
      queue.replace(item.id);
      outbox.add(answer);
      return { key: answer.key, outcome: await queue.deliver(answer) };
    };
    return { queue, outbox, seen, tap };
  };
  return { page };
}

test("an answer tapped without a connection waits, and goes out once when there is one", async () => {
  const post = await ask();
  const { queue, seen, tap, outbox } = device().page();
  line = "off";
  expect((await tap(post, "Yes")).outcome).toBe("waiting");
  expect(seen.waiting).toEqual(["Yes"]);
  await queue.flush();
  expect(seen.waiting).toEqual(["Yes"]);
  expect(await said(post.id)).toEqual([]);

  line = "ok";
  // Everything that notices the connection says so at once
  queue.reconnected();
  queue.reconnected();
  await queue.flush();
  expect(await said(post.id)).toEqual(["Yes"]);
  expect(seen).toEqual({ waiting: [], sent: [["Yes"]], outcomes: [["Yes", "sent"]] });
  expect(outbox.all()).toEqual([]);
});

test("one that arrived without word of it is not answered twice", async () => {
  const post = await ask();
  const { queue, seen, tap } = device().page();
  line = "deaf";
  expect((await tap(post, "Yes")).outcome).toBe("waiting");
  expect(await said(post.id)).toEqual(["Yes"]);
  line = "ok";
  await queue.flush();
  expect(await said(post.id)).toEqual(["Yes"]);
  expect(seen.outcomes).toEqual([["Yes", "sent"]]);
});

test("the next launch sends what the last one couldn't, oldest first", async () => {
  const [first, second] = [await ask("First?"), await ask("Second?")];
  const phone = device();
  line = "off";
  const before = phone.page();
  await before.tap(first, "Yes");
  clock += 3 * HOUR;
  await before.tap(second, "No");

  const after = phone.page();
  expect(after.queue.waiting().map((o) => o.text)).toEqual(["Yes", "No"]);
  asked = [];
  await after.queue.flush();
  // The first one didn't get through, so the second wasn't tried
  expect(asked.some((path) => path.includes(second.id))).toBe(false);
  line = "ok";
  await after.queue.flush();
  expect(after.seen.sent).toEqual([["Yes", "No"]]);
  expect(await said(first.id)).toEqual(["Yes"]);
  expect(await said(second.id)).toEqual(["No"]);
});

test("a question that closed meanwhile, or that you answered elsewhere, is left alone and you hear why", async () => {
  const [closed, answered] = [await ask("Closed?"), await ask("Answered?")];
  const { queue, seen, tap, outbox } = device().page();
  line = "off";
  await tap(closed, "Yes");
  await tap(answered, "Yes");
  await bodo("POST", `/api/posts/${closed.id}/resolve`, {});
  await bodo("POST", `/api/posts/${answered.id}/replies`, { author: "you", source: "human", message: "No", resolve: true });

  line = "ok";
  await queue.flush();
  expect(seen.outcomes).toEqual([
    ["Yes", { refused: "This question is already closed." }],
    ["Yes", { refused: "You already answered “No”." }],
  ]);
  expect(await said(closed.id)).toEqual([]);
  expect(await said(answered.id)).toEqual(["No"]);
  // Not tried again
  expect(outbox.all()).toEqual([]);
  expect(seen).toMatchObject({ waiting: [], sent: [] });
});

test("one taken back while it waits is never sent", async () => {
  const post = await ask();
  const phone = device();
  const { queue, seen, tap, outbox } = phone.page();
  line = "off";
  const { key } = await tap(post, "Yes");
  expect(queue.undo(key)?.text).toBe("Yes");
  expect(seen.waiting).toEqual([]);
  expect(queue.undo(key)).toBeNull();

  line = "ok";
  // Also not by a page opened later
  await phone.page().queue.flush();
  await queue.flush();
  expect(await said(post.id)).toEqual([]);
  expect(seen.outcomes).toEqual([]);
  expect(outbox.all()).toEqual([]);
});

test("one taken back after it had arrived says so, and the answer you give instead doesn't replace it", async () => {
  const post = await ask();
  const { queue, seen, tap, outbox } = device().page();
  line = "deaf";
  const { key } = await tap(post, "Yes");
  line = "off";
  queue.undo(key);
  await queue.flush();
  // The board you still see has no answer on it
  const to = answerTarget({ kind: "post", postId: post.id, replies: [] } as never);
  const instead: Outgoing = { key: newSendKey(), id: `post:${post.id}`, text: "No", about: "", to, at: Date.now() };
  outbox.add(instead);
  line = "ok";
  expect(await queue.deliver(instead)).toEqual({ refused: "You already answered “Yes”." });
  await queue.flush();
  expect(seen.outcomes).toContainEqual(["Yes", "arrived"]);
  expect(await said(post.id)).toEqual(["Yes"]);
});

test("a second answer on the same card takes the place of one that waits", async () => {
  const post = await ask();
  const { queue, seen, tap } = device().page();
  line = "off";
  await tap(post, "Yes");
  await tap(post, "No");
  expect(seen.waiting).toEqual(["No"]);
  line = "ok";
  await queue.flush();
  expect(await said(post.id)).toEqual(["No"]);
});

test("after 12 hours it is only looked up", async () => {
  const [lost, arrived] = [await ask("Lost?"), await ask("Arrived?")];
  const { queue, seen, tap } = device().page();
  line = "deaf";
  await tap(arrived, "Yes");
  line = "off";
  await tap(lost, "Yes");
  clock += 13 * HOUR;
  line = "ok";
  await queue.flush();
  expect(seen.outcomes).toEqual([
    ["Yes", "sent"],
    ["Yes", { refused: "That was over 12 hours ago, so it didn’t go out by itself." }],
  ]);
  expect(await said(lost.id)).toEqual([]);
});

test("two tabs send it once between them, and one can take back what the other shows", async () => {
  const [post, other] = [await ask(), await ask("Other?")];
  const phone = device();
  const [here, there] = [phone.page(), phone.page()];
  line = "off";
  await here.tap(post, "Yes");
  const { key } = await here.tap(other, "Yes");
  there.queue.undo(key);
  line = "ok";
  await Promise.all([here.queue.flush(), there.queue.flush()]);
  expect(await said(post.id)).toEqual(["Yes"]);
  expect(await said(other.id)).toEqual([]);
  expect(here.outbox.all()).toEqual([]);
});

test("a try left hanging on a dead connection starts over when there is a new one", async () => {
  const post = await ask();
  const { queue, outbox, seen, tap } = device().page();
  line = "silent";
  const tapped = tap(post, "Yes");
  while (outbox.all().length === 0 || asked.length === 0) await Bun.sleep(1);
  // Said so on the board by now
  outbox.update(outbox.all()[0]!.key, { waiting: true });
  line = "ok";
  queue.reconnected();
  expect((await tapped).outcome).toBe("waiting");
  await queue.flush();
  expect(seen.sent).toEqual([["Yes"]]);
  expect(await said(post.id)).toEqual(["Yes"]);
});

test("one that takes a while says that it waits, and one that doesn't says nothing", async () => {
  const outbox = createOutbox(null);
  const changes: string[][] = [];
  let finish!: (err?: Error) => void;
  const queue = createAnswerQueue({
    outbox,
    onChange: () => changes.push(queue.waiting().map((o) => o.text)),
    onOutcome: () => {},
    onSent: () => {},
    send: () => new Promise<void>((ok, fail) => (finish = (err) => (err ? fail(err) : ok()))),
  });
  const to = answerTarget({ kind: "post", postId: "p1", replies: [] } as never);
  const go = (text: string) => {
    const answer: Outgoing = { key: newSendKey(), id: "post:p1", text, about: "", to, at: Date.now() };
    outbox.add(answer);
    return queue.deliver(answer, 20);
  };
  const quick = go("quick");
  finish();
  expect(await quick).toBe("sent");
  expect(changes.flat()).toEqual([]);

  const slow = go("slow");
  await Bun.sleep(40);
  expect(changes.at(-1)).toEqual(["slow"]);
  finish(new Unreachable("Could not reach Bodo."));
  expect(await slow).toBe("waiting");
});
