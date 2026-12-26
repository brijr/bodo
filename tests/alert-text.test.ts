import { expect, test } from "bun:test";
import { alertText } from "../src/shared/alert";
import type { NeedsYouItem } from "../src/shared/types";

const post = (over: Partial<Extract<NeedsYouItem, { kind: "post" }>> = {}) =>
  alertText({
    kind: "post",
    repo: "shop",
    actor: "claude",
    state: "needs-you",
    title: "Release",
    message: "Ship it?",
    choices: [],
    ...over,
  } as NeedsYouItem);

const thread = (requestKind: string, message: string, showQuestion = true) =>
  alertText(
    {
      kind: "t3-request",
      repo: "shop",
      actor: "T3/claude",
      state: "needs-you",
      title: "Fix the checkout race",
      requestKind,
      message,
    } as NeedsYouItem,
    showQuestion
  );

test("a notification says who asks, what, and the answers", () => {
  expect(post({ choices: ["Ship it", "Hold"] })).toEqual({ title: "shop: claude", body: "Ship it?\nShip it / Hold" });
  expect(post({ state: "blocked" }).title).toBe("shop: claude is blocked");
  expect(post({ repo: null }).title).toBe("claude");
  expect(post({ repo: "claude" }).title).toBe("claude");
  expect(thread("waiting", "Should I merge?")).toEqual({
    title: "shop: Fix the checkout race",
    body: "Should I merge?",
  });
  const workflow = { kind: "t3-question", repo: null, actor: "T3 workflow · Nightly", title: "Nightly" };
  expect(alertText({ ...workflow, message: "Go on?", choices: ["Yes", "No"] } as NeedsYouItem)).toEqual({
    title: "Nightly",
    body: "Go on?\nYes / No",
  });
});

test("Markdown is read out, not shown", () => {
  const message = [
    "## Release",
    "",
    "**Ship** the `checkout` fix to [staging](https://example.com/a_b)",
    "*now*, with snake_case_names and 2 * 3 * 4?",
    "",
    "- Tests pass",
    "- [ ] Prod is ~~touched~~ quiet",
    "> Quoted",
    "",
    "```sh",
    "curl https://example.com/secret",
    "```",
    "| a | b |",
    "|---|---|",
    "![Attached](att:1)",
  ].join("\n");
  expect(post({ message, choices: ["**Ship** it", "`Hold`"] }).body).toBe(
    "Release. Ship the checkout fix to staging now, with snake_case_names and 2 * 3 * 4? Tests pass. " +
      "Prod is touched quiet Quoted\nShip it / Hold"
  );
  expect(post({ message: "```\nonly code\n```" }).body).toBe("Has a question for you.");
  // Characters that reorder or hide text don't get to a lock screen
  expect(post({ message: "Pay \u202e100\u202c\u0007 now?" }).body).toBe("Pay 100 now?");
});

test("long words are cut between words, and answers only show whole", () => {
  const long = "Should the new checkout go out to everyone today ".repeat(20);
  const alone = post({ message: long }).body;
  expect(alone.length).toBeLessThanOrEqual(240);
  expect(alone).toMatch(/ (?:Should|the|new|checkout|go|out|to|everyone|today)…$/);

  const [question, answers] = post({ message: long, choices: ["Ship it", "Hold"] }).body.split("\n");
  expect(question!.length).toBeLessThanOrEqual(150);
  expect(question).toMatch(/\w…$/);
  expect(answers).toBe("Ship it / Hold");
  expect(post({ message: "Which?", choices: ["a".repeat(50), "b".repeat(50)] }).body).toBe("Which?");

  // No spaces to cut at, and never half of an emoji
  expect(post({ message: "漢".repeat(500) }).body).toBe(`${"漢".repeat(239)}…`);
  const family = "👨‍👩‍👧‍👦";
  expect(post({ message: family.repeat(60) }).body.replaceAll(family, "")).toBe("…");
});

test("an approval says what kind of thing it is, never the command", () => {
  const secret = "curl -H 'Authorization: Bearer abc' https://example.com";
  for (const [kind, body] of [
    ["command", "Asks to run a command. Open Bodo to review it."],
    ["exec_command_approval", "Asks to run a command. Open Bodo to review it."],
    ["file_read_approval", "Asks to read files. Open Bodo to review it."],
    ["file-change", "Asks to change files. Open Bodo to review it."],
    ["something-new", "Asks for your approval. Open Bodo to review it."],
    ["user_input", "Has a question for you. Open Bodo to answer it."],
  ]) {
    expect(thread(kind!, secret)).toEqual({ title: "shop: Fix the checkout race", body: body! });
  }
});

test("with the question switched off it only says where", () => {
  const item = { kind: "post", repo: "shop", actor: "claude", title: "Release", message: "A secret plan" };
  const off = (over: object) => alertText({ ...item, ...over } as NeedsYouItem, false);
  expect(off({ state: "needs-you" })).toEqual({ title: "Bodo · Needs you", body: "shop · Release" });
  expect(off({ state: "blocked", title: "shop" })).toEqual({ title: "Bodo · Blocked", body: "shop · claude" });
  expect(thread("command", "rm -rf /", false)).toEqual({
    title: "Bodo · Approval",
    body: "shop · Fix the checkout race",
  });
});

test("the longest notification fits in one push", () => {
  // A push service takes 4096 bytes, encryption included
  const { title, body } = post({
    repo: "漢".repeat(300),
    message: "漢".repeat(5000),
    choices: ["漢".repeat(44), "漢".repeat(43)],
  });
  const bytes = Buffer.byteLength(JSON.stringify({ title, body, item: `post:${"x".repeat(200)}`, count: 999 }));
  expect(bytes).toBeLessThan(3000);
});
