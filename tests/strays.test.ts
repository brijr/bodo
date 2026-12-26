import { expect, test } from "bun:test";
import { createKeyGuard, createTapGuard } from "../src/web/strays";

test("the second tap of a double tap does nothing, and the next one does", () => {
  const taps = createTapGuard();
  expect(taps.isSecond(1000)).toBe(false);
  taps.acted();
  expect(taps.isSecond(1230)).toBe(true);
  // Counted from the one that did something, so tapping on doesn't keep the card out of reach
  expect(taps.isSecond(1340)).toBe(true);
  expect(taps.isSecond(1400)).toBe(false);
  taps.acted();
  expect(taps.isSecond(1800)).toBe(false);
});

test("two quick taps that send nothing off both count", () => {
  const taps = createTapGuard();
  expect(taps.isSecond(1000)).toBe(false);
  expect(taps.isSecond(1100)).toBe(false);
  // Something done with a key doesn't hold up a tap
  taps.acted();
  expect(taps.isSecond(5000)).toBe(false);
});

const box = (gone: "" | "removed" | "fading" = "") => ({
  isConnected: gone !== "removed",
  closest: ((what: string) => (gone === "fading" && what === "[inert]" ? {} : null)) as HTMLElement["closest"],
});

function keys() {
  let at = 10_000;
  const guard = createKeyGuard(() => at);
  return { guard, wait: (ms: number) => void (at += ms) };
}

test("a second Enter after a typed answer doesn't send what is picked on the next card", () => {
  const { guard, wait } = keys();
  guard.typed(box(), "s");
  guard.typed(box(), "Enter");
  wait(90);
  expect(guard.bounces()).toBe(true);
  wait(300);
  expect(guard.bounces()).toBe(false);
  // Nor does a second press of any other answer
  wait(100);
  expect(guard.bounces()).toBe(true);
});

test("what you type on after the question went is not for the board", () => {
  for (const gone of ["removed", "fading"] as const) {
    const { guard, wait } = keys();
    const reply = box();
    guard.typed(reply, "h");
    wait(100);
    expect(guard.isStray()).toBe(false);
    Object.assign(reply, box(gone));
    // For as long as you go on
    for (let i = 0; i < 30; i++) {
      expect(guard.isStray()).toBe(true);
      wait(100);
    }
    wait(1500);
    expect(guard.isStray()).toBe(false);
  }
});

test("a key works at once after a typed answer that you sent yourself", () => {
  const sent = [(g: ReturnType<typeof createKeyGuard>, b: ReturnType<typeof box>) => g.typed(b, "Enter"), (g: ReturnType<typeof createKeyGuard>) => g.tapped()];
  for (const send of sent) {
    const { guard, wait } = keys();
    const reply = box();
    guard.typed(reply, "s");
    send(guard, reply);
    Object.assign(reply, box("removed"));
    wait(400);
    expect(guard.isStray()).toBe(false);
    expect(guard.bounces()).toBe(false);
  }
});
