import { expect, test } from "bun:test";
import { startBoardServer } from "../src/server";
import type { NeedsYouItem, Post } from "../src/shared/types";
import { tasksFrom } from "../src/web/cards";

test("what can wait is one list, the oldest first: tasks, questions put off, and one put off a moment ago", () => {
  const { hub, stop } = startBoardServer({ port: 0, dbPath: ":memory:", hubHost: "studio" });
  try {
    const make = (minutes: number, extra: Partial<Post>) => {
      const { id } = hub.createPost({ agent: "shop-lead", host: "studio", repo: "shop", ...extra } as never);
      hub.db.db.query("UPDATE posts SET created_at = ? WHERE id = ?").run(new Date(Date.now() - minutes * 60_000).toISOString(), id);
      return id;
    };
    const ask = { state: "needs-you" as const, choices: ["Small", "Large"], recommended: "Large" };
    const task = make(5, { state: "todo", message: "Sign the form", details: "Page two" });
    const saved = make(20, { ...ask, message: "Which plan?" });
    const question = make(10, { ...ask, message: "Which size?" });
    hub.deferToTodo(saved);

    const read = () => hub.getState();
    const cards = tasksFrom(read().todos, []);
    expect(cards.map((c) => c.postId)).toEqual([saved, task]);
    expect(cards[0]).toMatchObject({ state: "todo", kind: "post", actor: "shop-lead", title: "shop", choices: ["Small", "Large"], recommended: "Large" });
    expect(cards[1]).toMatchObject({ message: "Sign the form", details: "Page two", choices: [] });

    // It keeps its id and its place from the tap until the board has moved it, so its card moves and nothing else
    const putOff = read().needsYou.filter((i): i is Extract<NeedsYouItem, { kind: "post" }> => i.kind === "post");
    const atOnce = tasksFrom(read().todos, putOff);
    expect(atOnce.map((c) => c.postId)).toEqual([saved, question, task]);
    hub.deferToTodo(question);
    expect(tasksFrom(read().todos, []).map((c) => c.id)).toEqual(atOnce.map((c) => c.id));
    expect(tasksFrom(read().todos, putOff).map((c) => c.id)).toEqual(atOnce.map((c) => c.id));
    expect(putOff[0]!.id).toBe(atOnce[1]!.id);
  } finally {
    stop();
  }
});
