import { expect, test } from "bun:test";
import { startBoardServer } from "../src/server";
import { formatStateSummary } from "../src/server/mcp";
import type { NeedsYouItem } from "../src/shared/types";
import { oldestFirst } from "../src/web/utils";

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

test("questions are listed oldest first, whatever kind they are, and a new one goes to the end", () => {
  const { hub, stop } = startBoardServer({ port: 0, dbPath: ":memory:", hubHost: "studio" });
  try {
    const ask = (message: string, minutes?: number) => {
      const post = hub.createPost({ agent: "shop-agent", host: "studio", repo: "shop", state: "needs-you", message });
      if (minutes !== undefined) hub.db.db.query("UPDATE posts SET created_at = ? WHERE id = ?").run(ago(minutes), post.id);
      return post;
    };
    ask("Ten minutes ago?", 10);
    ask("An hour ago?", 60);
    hub.syncT3Node({
      host: "studio",
      t3Url: null,
      relayUrl: null,
      projects: [],
      threads: [],
      workflowQuestions: [
        {
          runId: "run-1",
          workflowName: "Nightly",
          waitName: "go",
          prompt: "Half an hour ago?",
          choices: ["Go"],
          createdAt: ago(30),
        },
      ],
    });
    const listed = () => hub.getState().needsYou.map((i) => i.message);
    expect(listed()).toEqual(["An hour ago?", "Half an hour ago?", "Ten minutes ago?"]);

    const alerted: string[] = [];
    hub.subscribe((e) => {
      if (e.type === "needs_you") alerted.push((e.data as NeedsYouItem).message);
    });
    // Both in the same moment
    ask("First of two?");
    ask("Second of two?");
    expect(listed().slice(3)).toEqual(["First of two?", "Second of two?"]);
    expect(alerted).toEqual(["First of two?", "Second of two?"]);

    // Agents read them in the same order, and are told which it is
    const text = formatStateSummary(hub);
    expect(text).toContain("NEEDS YOU (waiting on the human, 5, oldest first):");
    const at = listed().map((message) => text.indexOf(`: ${message}`));
    expect(at.every((n) => n > 0)).toBe(true);
    expect(at).toEqual(at.toSorted((a, b) => a - b));
  } finally {
    stop();
  }
});

test("a card keeps its place while it is on the list, and one that comes back goes where it belongs", () => {
  const item = (id: string, createdAt: string) => ({ id, createdAt });
  const ids = (items: Array<{ id: string }>) => items.map((i) => i.id);
  const [a, b, c] = [item("a", "2026-01-01T10:00:00.000Z"), item("b", "2026-01-01T11:00:00.000Z"), item("c", "2026-01-01T12:00:00.000Z")];

  // Whatever order they are given in, such as from a board saved on this device
  const first = oldestFirst([c, a, b]);
  expect(ids(first.sorted)).toEqual(["a", "b", "c"]);

  // T3 stamped a waiting thread again
  const restamped = oldestFirst([{ ...a, createdAt: "2026-01-01T13:00:00.000Z" }, b, c], first.at);
  expect(ids(restamped.sorted)).toEqual(["a", "b", "c"]);

  // Answered, then back: its own place
  const without = oldestFirst([a, c], restamped.at);
  expect(ids(oldestFirst([a, c, b], without.at).sorted)).toEqual(["a", "b", "c"]);

  // The same thread waiting on something new is a new question
  const gone = oldestFirst([b, c], first.at);
  expect(ids(oldestFirst([{ ...a, createdAt: "2026-01-01T14:00:00.000Z" }, b, c], gone.at).sorted)).toEqual(["b", "c", "a"]);

  // One that was held back for a while still goes in by its own time
  expect(ids(oldestFirst([a, c, item("late", "2026-01-01T10:30:00.000Z")], first.at).sorted)).toEqual(["a", "late", "c"]);
});

test("however many are open, the ones that have waited longest are there", () => {
  const { hub, stop } = startBoardServer({ port: 0, dbPath: ":memory:", hubHost: "studio" });
  try {
    const add = (state: "needs-you" | "todo", n: number) => {
      for (let i = 0; i < n; i++) hub.db.createPost({ agent: "shop-agent", repo: "shop", state, message: `${state} ${i}` }, "studio");
    };
    add("needs-you", 60);
    add("todo", 110);
    const { needsYou, todos } = hub.getState();
    expect(needsYou).toHaveLength(60);
    expect(needsYou[0]!.message).toBe("needs-you 0");
    expect(todos).toHaveLength(110);
    expect(todos.at(-1)!.message).toBe("todo 0");
  } finally {
    stop();
  }
});
