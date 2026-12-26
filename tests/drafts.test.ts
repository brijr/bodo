import { expect, test } from "bun:test";
import { createDraftStore, createOutbox, isStale, OUTBOX_KEY, putBack, type Outgoing } from "../src/web/drafts";
import type { StorageLike } from "../src/web/stateCache";

function device(full = false) {
  const saved = new Map<string, string>();
  const storage: StorageLike = {
    getItem: (key) => saved.get(key) ?? null,
    setItem: (key, value) => {
      if (full) throw new Error("QuotaExceededError");
      saved.set(key, value);
    },
  };
  return { saved, storage };
}

const sent = (key: string, extra: Partial<Outgoing> = {}): Outgoing => ({
  key, id: "post:p1", text: "Tomorrow", about: "shop: Ship it?", to: { kind: "post", postId: "p1", resolve: true, seen: { replies: [], open: true } },
  draftKey: "post:p1", at: Date.parse("2026-01-02T12:00:00Z"), ...extra,
});

test("a half-typed answer outlives the page, wherever it is read from", () => {
  const { storage } = device();
  const drafts = createDraftStore("d", storage);
  let changes = 0;
  const stop = drafts.subscribe(() => changes++);
  drafts.set("post:p1", "Tomor");
  drafts.set("post:p1", "Tomorrow");
  drafts.set("post:p2", "");
  stop();
  expect(changes).toBe(3);
  expect(createDraftStore("d", storage).read()).toEqual({ "post:p1": "Tomorrow" });
  drafts.set("post:p1", "");
  expect(createDraftStore("d", storage).read()).toEqual({});
  // The oldest go first
  for (let i = 0; i < 60; i++) drafts.set(`post:${i}`, "x");
  expect(Object.keys(drafts.read())).toHaveLength(40);
  expect(drafts.read()["post:59"]).toBe("x");
});

test("drafts and the outbox work without storage, and with nonsense in it", () => {
  for (const storage of [null, device(true).storage]) {
    const drafts = createDraftStore("d", storage);
    drafts.set("a", "x");
    expect(drafts.read()).toEqual({ a: "x" });
    const outbox = createOutbox(storage);
    outbox.add(sent("k1"));
    expect(outbox.all().map((o) => o.key)).toEqual(["k1"]);
    expect(outbox.remove("k1")).toBe(true);
    expect(outbox.all()).toEqual([]);
  }
  for (const junk of ["{", "null", "3", '[null,{"key":1}]', '{"a":1}']) {
    const { storage, saved } = device();
    saved.set("d", junk);
    saved.set(OUTBOX_KEY, junk);
    expect(createDraftStore("d", storage).read()).toEqual({});
    expect(createOutbox(storage).all()).toEqual([]);
  }
});

test("what is on its way is kept until it has arrived, and taken out once", () => {
  const { storage } = device();
  const [here, otherTab] = [createOutbox(storage), createOutbox(storage)];
  here.add(sent("k1"));
  otherTab.add(sent("k2"));
  expect(createOutbox(storage).all().map((o) => o.key)).toEqual(["k1", "k2"]);
  expect(createOutbox(storage).all()[0]).toEqual(sent("k1"));
  // Undone here, so the other tab doesn't send it
  expect(here.remove("k1")).toBe(true);
  expect(otherTab.remove("k1")).toBe(false);
  expect(otherTab.all().map((o) => o.key)).toEqual(["k2"]);
});

test("only what was sent recently goes out by itself", () => {
  const { at } = sent("k");
  expect(isStale(at, at + 10 * 60_000)).toBe(false);
  expect(isStale(at, at + 2 * 60 * 60_000)).toBe(true);
  // The clock was turned back
  expect(isStale(at, at - 2 * 60 * 60_000)).toBe(true);
});

test("words that come back keep what you typed since", () => {
  expect(putBack("Tomorrow")).toBe("Tomorrow");
  expect(putBack("Tomorrow", "  ")).toBe("Tomorrow");
  expect(putBack("Tomorrow", "at noon")).toBe("Tomorrow\nat noon");
  expect(putBack("Tomorrow", "Tomorrow ")).toBe("Tomorrow");
});
