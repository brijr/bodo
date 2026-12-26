import { expect, test } from "bun:test";
import { goesBack, keepsHistory } from "../src/web/back";
import { hasSwitch, haptic } from "../src/web/haptics";
import { askApp, inApp, tellApp } from "../src/web/native";

const phone = { width: 402, height: 874 };
const sideways = { width: 874, height: 402 };
const tablet = { width: 820, height: 1180 };
const desktop = { width: 1512, height: 982 };

test("only the Home Screen app on an iPhone goes without history", () => {
  expect(keepsHistory({ standalone: true }, phone)).toBe(false);
  expect(keepsHistory({ standalone: true }, sideways)).toBe(false);
  // Safari itself, where the back button has to work
  expect(keepsHistory({ standalone: false }, phone)).toBe(true);
  // Everything that isn't iOS has no such thing
  expect(keepsHistory({}, phone)).toBe(true);
  expect(keepsHistory({}, desktop)).toBe(true);
  expect(keepsHistory({ standalone: true }, tablet)).toBe(true);
});

test("a page let go of leaves when it was heading out, not only by how far it got", () => {
  // Held still: past the middle or not
  expect(goesBack(220, 0, 402)).toBe(true);
  expect(goesBack(180, 0, 402)).toBe(false);
  // A flick decides it either way
  expect(goesBack(40, 0.9, 402)).toBe(true);
  expect(goesBack(350, -0.9, 402)).toBe(false);
  // Slower than a flick, it counts where it would have ended
  expect(goesBack(180, 0.3, 402)).toBe(true);
  expect(goesBack(220, -0.3, 402)).toBe(false);
});

test("in the iPhone app the page leaves the swipe to itself and the taps to the app", async () => {
  expect(inApp()).toBe(false);
  tellApp("badge", { count: 1 });

  const told: object[] = [];
  const page = globalThis as { webkit?: unknown };
  page.webkit = {
    messageHandlers: {
      bodo: {
        async postMessage(message: { name: string }) {
          told.push(message);
          if (message.name === "alerts") throw "Notifications are off for Bodo.";
          return { answers: [] };
        },
      },
    },
  };
  try {
    expect(keepsHistory({ standalone: false }, phone)).toBe(false);
    expect(hasSwitch()).toBe(false);
    haptic("medium");
    expect(told).toEqual([{ name: "tap", kind: "medium" }]);
    expect(await askApp<object>("take")).toEqual({ answers: [] });
    expect(askApp("alerts", { on: true })).rejects.toThrow("Notifications are off for Bodo.");
  } finally {
    delete page.webkit;
  }
});
