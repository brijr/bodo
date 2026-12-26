import { expect, test } from "bun:test";
import { NEW_STACK, fit, putDown, show, turn, under, type Stack } from "../src/web/stack";

/** From the first card to the last, the top one in brackets. */
const seen = (stack: Stack, ids: string[]) => [...stack.passed, `[${stack.top}]`, ...under(stack, ids)].join(" ");

test("the first card is on top, and the rest come up in the order they wait", () => {
  const ids = ["q1", "q2", "t1"];
  const stack = fit(NEW_STACK, ids);
  expect(seen(stack, ids)).toBe("[q1] q2 t1");
  // Nothing changed, so there is nothing to keep
  expect(fit(stack, ids)).toBe(stack);
  expect(fit(NEW_STACK, [])).toBe(NEW_STACK);
});

test("moving on and back changes nothing but the place, and it stops at both ends", () => {
  const ids = ["q1", "q2", "t1"];
  const first = fit(NEW_STACK, ids);
  expect(turn(first, ids, -1)).toBe(first);
  const second = turn(first, ids, 1);
  expect(seen(second, ids)).toBe("q1 [q2] t1");
  const last = turn(second, ids, 1);
  expect(seen(last, ids)).toBe("q1 q2 [t1]");
  expect(turn(last, ids, 1)).toBe(last);
  expect(seen(turn(turn(last, ids, -1), ids, -1), ids)).toBe("[q1] q2 t1");
  expect(turn(NEW_STACK, [], 1)).toBe(NEW_STACK);
});

test("a new question joins behind the top card, and goes before the tasks", () => {
  let stack = fit(NEW_STACK, ["q1", "q2", "t1"]);
  stack = fit(stack, ["q1", "q2", "q3", "t1"]);
  expect(seen(stack, ["q1", "q2", "q3", "t1"])).toBe("[q1] q2 q3 t1");
  // Even one that has waited longer than what you are reading
  stack = fit(stack, ["q0", "q1", "q2", "q3", "t1"]);
  expect(seen(stack, ["q0", "q1", "q2", "q3", "t1"])).toBe("[q1] q0 q2 q3 t1");
});

test("a task stays on top when a question comes, which is then the next one", () => {
  let stack = fit(NEW_STACK, ["t1", "t2"]);
  const ids = ["q1", "t1", "t2"];
  stack = fit(stack, ids);
  expect(seen(stack, ids)).toBe("[t1] q1 t2");
  expect(seen(turn(stack, ids, 1), ids)).toBe("t1 [q1] t2");
  // Also further on, past some questions
  const on = turn(turn(fit(NEW_STACK, ["q1", "t1", "t2"]), ["q1", "t1", "t2"], 1), ["q1", "t1", "t2"], 1);
  expect(seen(fit(on, ["q1", "q2", "t1", "t2"]), ["q1", "q2", "t1", "t2"])).toBe("q1 t1 [t2] q2");
});

test("answering brings up the next card, wherever you are in the stack", () => {
  const ids = ["q1", "q2", "q3", "t1"];
  let stack = fit(NEW_STACK, ids);
  stack = fit(stack, ["q2", "q3", "t1"]);
  expect(seen(stack, ["q2", "q3", "t1"])).toBe("[q2] q3 t1");
  stack = fit(turn(stack, ["q2", "q3", "t1"], 1), ["q2", "t1"]);
  expect(seen(stack, ["q2", "t1"])).toBe("q2 [t1]");
  // After the last one it starts again with what you moved past, the oldest first
  expect(seen(fit(stack, ["q2"]), ["q2"])).toBe("[q2]");
  const last = [1, 1, 1].reduce((s) => turn(s, ids, 1), fit(NEW_STACK, ids));
  expect(seen(fit(last, ["q1", "q2", "q3"]), ["q1", "q2", "q3"])).toBe("[q1] q2 q3");
  expect(fit(fit(NEW_STACK, ["q1"]), [])).toEqual(NEW_STACK);
});

test("one answered somewhere else goes without changing what is on top", () => {
  const ids = ["q1", "q2", "q3"];
  const second = turn(fit(NEW_STACK, ids), ids, 1);
  expect(seen(fit(second, ["q1", "q2"]), ["q1", "q2"])).toBe("q1 [q2]");
  expect(seen(fit(second, ["q2", "q3"]), ["q2", "q3"])).toBe("[q2] q3");
  // Unless it was the top one
  expect(seen(fit(second, ["q1", "q3"]), ["q1", "q3"])).toBe("q1 [q3]");
});

test("undo puts the answered card back on top, and what had come up right under it", () => {
  const ids = ["q1", "q2", "q3"];
  let stack = turn(fit(NEW_STACK, ids), ids, 1);
  stack = fit(stack, ["q1", "q3"]);
  expect(seen(stack, ["q1", "q3"])).toBe("q1 [q3]");
  expect(seen(fit(show(stack, "q2"), ids), ids)).toBe("q1 [q2] q3");
  // One that couldn't be sent comes back without taking the top
  expect(seen(fit(stack, ids), ids)).toBe("q1 [q3] q2");
});

test("a card opened from a link comes to the top, from under it or from the ones moved past", () => {
  const ids = ["q1", "q2", "q3", "t1"];
  const first = fit(NEW_STACK, ids);
  expect(seen(fit(show(first, "q3"), ids), ids)).toBe("[q3] q1 q2 t1");
  const third = turn(turn(first, ids, 1), ids, 1);
  expect(seen(fit(show(third, "q1"), ids), ids)).toBe("q2 [q1] q3 t1");
  expect(seen(fit(show(third, "q3"), ids), ids)).toBe("q1 q2 [q3] t1");
  // Gone by now, or in another project
  expect(fit(show(third, "x"), ids)).toEqual(third);
  expect(seen(fit(show(NEW_STACK, "q2"), ids), ids)).toBe("[q2] q1 q3 t1");
});

test("a question left for later goes down to its place among the tasks", () => {
  // It keeps its id, and is listed with the tasks from then on
  const ids = ["q1", "q2", "t1"];
  const later = ["q2", "t1", "q1"];
  const stack = fit(putDown(fit(NEW_STACK, ids), ids), later);
  expect(seen(stack, later)).toBe("[q2] t1 q1");
  // Nothing else to bring up
  const only = fit(NEW_STACK, ["q1"]);
  expect(putDown(only, ["q1"])).toBe(only);
  // At the end, it starts again
  const last = turn(turn(fit(NEW_STACK, ids), ids, 1), ids, 1);
  expect(seen(fit(putDown(last, ids), ids), ids)).toBe("[q1] q2 t1");
});

test("each project has a stack of its own", () => {
  const all = ["a1", "b1", "a2", "b2"];
  const every = turn(fit(NEW_STACK, all), all, 1);
  const b = fit(NEW_STACK, ["b1", "b2"]);
  expect(seen(b, ["b1", "b2"])).toBe("[b1] b2");
  // Answered there, so it is gone here too, and the rest is where you left it
  expect(seen(fit(every, ["a1", "a2", "b2"]), ["a1", "a2", "b2"])).toBe("a1 [a2] b2");
});
