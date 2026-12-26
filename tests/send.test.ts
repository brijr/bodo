import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { createElement, type ReactElement } from "react";
import { renderToString } from "react-dom/server";
import { toast } from "@ui-sdk/react/toast";
import type { NeedsYouItem, Post, Reply } from "../src/shared/types";
import { answerTarget, newSendKey, postTarget, sendAnswer, type AnswerTarget } from "../src/web/api";
import { ANSWER_DRAFTS, createOutbox, draftStore } from "../src/web/drafts";
import { useUndoableActions } from "../src/web/hooks";

const HOUR = 3_600_000;
const to: AnswerTarget = { kind: "post", postId: "p1", resolve: true, seen: { replies: [], open: true } };

/** Answers each request in turn; `null` is a dropped connection. */
let answers: Array<object | null> = [];
let asked: Array<{ path: string; body?: any }> = [];
let later = 0;
const spies: Array<{ mockRestore: () => void }> = [];
beforeEach(() => {
  [answers, asked, later] = [[], [], 0];
  const now = Date.now;
  spies.push(
    spyOn(Date, "now").mockImplementation(() => now() + later),
    spyOn(globalThis, "fetch").mockImplementation((async (path: string, init?: RequestInit) => {
      asked.push({ path, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
      const answer = answers.shift();
      if (!answer) throw new TypeError("Failed to fetch");
      const { status = 200, ...body } = answer as { status?: number };
      return Response.json(body, { status });
    }) as unknown as typeof fetch)
  );
});
afterEach(() => spies.splice(0).forEach((s) => s.mockRestore()));

test("an answer goes out again under the same key when the connection drops", async () => {
  answers = [null, {}];
  const key = newSendKey();
  await sendAnswer(to, "Yes", key);
  expect(asked.map((a) => a.body)).toEqual(
    Array(2).fill({ message: "Yes", author: "you", source: "human", resolve: true, key, seen: to.seen })
  );
});

test("after an hour it is only looked up, also when the page slept through that hour", async () => {
  for (const sent of [false, true]) {
    asked = [];
    later = 0;
    answers = [null, { sent }];
    const key = newSendKey();
    const sending = sendAnswer(to, "Yes", key);
    // The phone is locked right after the first try
    later = 5 * HOUR;
    if (sent) await sending;
    else await expect(sending).rejects.toThrow("over an hour ago");
    expect(asked.map((a) => a.path)).toEqual(["/api/posts/p1/replies", `/api/sent/${key}`]);
  }
}, 10_000);

test("an answer that arrived is never called not sent, though every word back got lost", async () => {
  const soon = setTimeout;
  spies.push(spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void) => soon(run, 0)) as typeof setTimeout));
  const key = newSendKey();
  answers = [null, null, null, { sent: true }];
  await sendAnswer(to, "Yes", key);
  expect(asked.map((a) => a.path)).toEqual([...Array(3).fill("/api/posts/p1/replies"), `/api/sent/${key}`]);
  // It didn't arrive, or there is still nobody to ask
  for (const last of [{ sent: false }, null]) {
    answers = [null, null, null, last];
    await expect(sendAnswer(to, "Yes", newSendKey())).rejects.toThrow("Could not reach Bodo.");
  }
});

test("the same words sent again are a new answer, also after one that may or may not have arrived", async () => {
  // Every wait is over at once, so the time to undo is too
  const soon = setTimeout;
  spies.push(spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void) => soon(run, 0)) as typeof setTimeout));
  let actions!: ReturnType<typeof useUndoableActions>;
  renderToString(createElement(() => ((actions = useUndoableActions(() => {})), null)));
  const yes = async () => {
    asked = [];
    actions.send({ id: "t3stop:t1", label: "Sent", about: "", to, text: "yes", draftKey: "t1" });
    await Bun.sleep(50);
    return new Set(asked.flatMap((a) => a.body?.key ?? []));
  };
  // Nothing is heard back from the first one, however often it is tried
  const first = await yes();
  expect(asked.filter((a) => a.body)).toHaveLength(3);
  expect(first.size).toBe(1);
  answers = [{}];
  const second = await yes();
  expect(asked).toHaveLength(1);
  expect([...second]).not.toEqual([...first]);
});

test("words Bodo turned down stay in the message until you copy or close it", async () => {
  const soon = setTimeout;
  spies.push(spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void) => soon(run, 0)) as typeof setTimeout));
  const errors = spyOn(toast, "error").mockImplementation(() => "");
  let copied = "";
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (text: string) => void (copied = text) } });
  spies.push(errors, { mockRestore: () => Reflect.deleteProperty(navigator, "clipboard") });
  let actions!: ReturnType<typeof useUndoableActions>;
  renderToString(createElement(() => ((actions = useUndoableActions(() => {})), null)));
  const send = async (...given: typeof answers) => {
    answers = given;
    actions.send({ id: "post:p1", label: "Sent", about: "shop: Ship it?", to, text: "Only after\nthe backup", draftKey: "post:p1" });
    await Bun.sleep(50);
    return errors.mock.lastCall![1]!;
  };
  const refused = await send({ status: 409, error: "This question is already closed." });
  const said = renderToString(refused.description as ReactElement);
  expect(said).toContain("This question is already closed.");
  expect(said).toContain("Only after\nthe backup");
  expect(refused.duration).toBe(Infinity);
  await refused.action!.onAction!(undefined, {} as never);
  expect(copied).toBe("Only after\nthe backup");
});

test("without a connection an answer is not called unsent: it is kept, words and all, until it can go or is taken back", async () => {
  const kept = new Map<string, string>();
  const storage = { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value) };
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage });
  const soon = setTimeout;
  spies.push(spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void) => soon(run, 0)) as typeof setTimeout));
  const errors = spyOn(toast, "error").mockImplementation(() => "");
  spies.push(errors, { mockRestore: () => Reflect.deleteProperty(globalThis, "localStorage") });
  let actions!: ReturnType<typeof useUndoableActions>;
  renderToString(createElement(() => ((actions = useUndoableActions(() => {})), null)));
  const words = "Only after\nthe backup";
  actions.send({ id: "post:p1", label: "Sent", about: "shop: Ship it?", to, text: words, draftKey: "post:p1" });
  await Bun.sleep(50);

  expect(errors).not.toHaveBeenCalled();
  const [left] = createOutbox(storage).all();
  expect(left).toMatchObject({ id: "post:p1", text: words, about: "shop: Ship it?", to, waiting: true });
  // They are in one place at a time
  expect(draftStore(ANSWER_DRAFTS).read()["post:p1"]).toBeUndefined();

  answers = [{ sent: false }];
  actions.undoWaiting(left!.key);
  await Bun.sleep(50);
  expect(draftStore(ANSWER_DRAFTS).read()["post:p1"]).toBe(words);
  expect(createOutbox(storage).all()).toEqual([]);
  expect(asked.at(-1)!.path).toBe(`/api/sent/${left!.key}`);
  draftStore(ANSWER_DRAFTS).set("post:p1", "");
});

test("a tapped answer is kept too, so a page that closes early leaves it for the next one", async () => {
  const kept = new Map<string, string>();
  const storage = { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value) };
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage });
  const errors = spyOn(toast, "error").mockImplementation(() => "");
  // The time to undo is over when `sendNow` says so
  let sendNow = () => {};
  const timeout = spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void) => void (sendNow = run)) as unknown as typeof setTimeout);
  spies.push(errors, timeout, { mockRestore: () => Reflect.deleteProperty(globalThis, "localStorage") });
  let actions!: ReturnType<typeof useUndoableActions>;
  renderToString(createElement(() => ((actions = useUndoableActions(() => {})), null)));
  const nextPage = () => createOutbox(storage).all();
  const tap = () => actions.send({ id: "post:p1", label: "Answered “Yes”", about: "shop: Ship it?", to, text: "Yes" });

  tap();
  const [left] = nextPage();
  expect(left).toMatchObject({ id: "post:p1", text: "Yes", to });
  actions.undo();
  expect(nextPage()).toEqual([]);

  tap();
  const { key } = nextPage()[0]!;
  answers = [{}];
  sendNow();
  await Bun.sleep(5);
  // The next page would send it under the same key, which Bodo keeps once
  expect(asked.map((a) => a.body.key)).toEqual([key]);
  expect(nextPage()).toEqual([]);

  // Nothing was typed, so there are no words to give back
  tap();
  answers = [{ status: 409, error: "This question is already closed." }];
  sendNow();
  await Bun.sleep(5);
  expect(errors.mock.lastCall![1]!.action).toBeUndefined();
  expect(nextPage()).toEqual([]);
  expect(kept.has(ANSWER_DRAFTS)).toBe(false);
});

test("an answer Bodo turned down is not tried again, and the reason is passed on", async () => {
  const key = newSendKey();
  answers = [{ status: 409, error: "You already answered “No, keep it”." }];
  await expect(sendAnswer(to, "Yes", key)).rejects.toThrow("You already answered “No, keep it”.");
  answers = [{ status: 409, ok: false, error: "This question is no longer waiting for an answer." }];
  const thread: AnswerTarget = { kind: "t3-request", host: "studio", threadId: "t1", seen: { card: "c", replies: [] } };
  await expect(sendAnswer(thread, "Yes", key)).rejects.toThrow("no longer waiting");
  expect(asked).toHaveLength(2);
  expect(asked[1]!.body).toEqual({ host: "studio", action: "send", threadId: "t1", message: "Yes", key, seen: thread.seen });
});

test("an answer says what you had in front of you", () => {
  const reply = (id: string, source: Reply["source"]) => ({ id, source }) as Reply;
  const replies = [reply("rep_a", "human"), reply("rep_b", "mcp")];
  expect(answerTarget({ kind: "post", postId: "p1", replies } as NeedsYouItem)).toEqual({
    kind: "post", postId: "p1", resolve: true, seen: { replies: ["rep_a"], open: true },
  });
  // A reply before this one that can still be undone was in front of you too
  const closed = { id: "p1", replies, resolvedAt: "2026-01-02T12:00:00Z" } as Post;
  expect(postTarget(closed, false, ["k1"])).toMatchObject({ resolve: false, seen: { replies: ["rep_a", "rep_k1"], open: false } });
  const seen = { card: "t3stop:studio:t1:m1", replies: [] };
  expect(answerTarget({ kind: "t3-request", host: "studio", threadId: "t1", seen } as unknown as NeedsYouItem)).toMatchObject({ seen });
});
