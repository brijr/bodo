import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import type { NeedsYouItem, Post, Reply } from "../src/shared/types";
import { answerTarget, postTarget, sendAnswer, type AnswerTarget } from "../src/web/api";

const HOUR = 3_600_000;
const KEY = "k3y0000000000000000001";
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
  await sendAnswer(to, "Yes", { key: KEY, at: Date.now() });
  expect(asked.map((a) => a.body)).toEqual(
    Array(2).fill({ message: "Yes", author: "you", source: "human", resolve: true, key: KEY, seen: to.seen })
  );
});

test("after an hour it is only looked up, also when the page slept through that hour", async () => {
  for (const sent of [false, true]) {
    asked = [];
    later = 0;
    answers = [null, { sent }];
    const sending = sendAnswer(to, "Yes", { key: KEY, at: Date.now() });
    // The phone is locked right after the first try
    later = 5 * HOUR;
    if (sent) await sending;
    else await expect(sending).rejects.toThrow("over an hour ago");
    expect(asked.map((a) => a.path)).toEqual(["/api/posts/p1/replies", `/api/sent/${KEY}`]);
  }
}, 10_000);

test("an answer Bodo turned down is not tried again, and the reason is passed on", async () => {
  answers = [{ status: 409, error: "You already answered “No, keep it”." }];
  await expect(sendAnswer(to, "Yes", { key: KEY, at: Date.now() })).rejects.toThrow("You already answered “No, keep it”.");
  answers = [{ status: 409, ok: false, error: "This question is no longer waiting for an answer." }];
  const thread: AnswerTarget = { kind: "t3-request", host: "studio", threadId: "t1", seen: { card: "c", replies: [] } };
  await expect(sendAnswer(thread, "Yes", { key: KEY, at: Date.now() })).rejects.toThrow("no longer waiting");
  expect(asked).toHaveLength(2);
  expect(asked[1]!.body).toEqual({ host: "studio", action: "send", threadId: "t1", message: "Yes", key: KEY, seen: thread.seen });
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
