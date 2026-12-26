import { afterEach, expect, jest, test } from "bun:test";
import { updateChecker } from "../src/web/updates";

const real = { fetch: globalThis.fetch, navigator: Object.getOwnPropertyDescriptor(globalThis, "navigator") };
afterEach(() => {
  jest.useRealTimers();
  globalThis.fetch = real.fetch;
  if (real.navigator) Object.defineProperty(globalThis, "navigator", real.navigator);
});

/** A browser whose service worker has `saved`, and a server that has `released`. */
function browser(has: { saved?: string | null; released?: string }) {
  const seen = { asked: 0, fetched: 0 };
  const controller = {
    postMessage: (_: unknown, [port]: MessagePort[]) => {
      seen.asked++;
      port!.postMessage({ version: has.saved ?? null });
    },
  };
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { serviceWorker: { controller: "saved" in has ? controller : null } },
  });
  globalThis.fetch = (async () => {
    seen.fetched++;
    return Response.json({ version: has.released });
  }) as unknown as typeof fetch;
  return seen;
}
const settle = () => Bun.sleep(20);

test("a new release is offered once it is saved on this device, and once only", async () => {
  const has = { saved: "one", released: "two" };
  const seen = browser(has);
  const ready: string[] = [];
  const check = updateChecker("one", (v) => ready.push(v));
  check();
  await settle();
  // It is out, but not here yet: reloading would open the old one
  expect(ready).toEqual([]);
  expect(seen.fetched).toBe(0);

  has.saved = "two";
  const next = updateChecker("one", (v) => ready.push(v));
  next();
  await settle();
  next();
  await settle();
  expect(ready).toEqual(["two"]);
});

test("without a service worker the server is asked", async () => {
  const seen = browser({ released: "two" });
  const ready: string[] = [];
  updateChecker("one", (v) => ready.push(v))();
  await settle();
  expect(ready).toEqual(["two"]);
  expect(seen).toEqual({ asked: 0, fetched: 1 });
  // The demo is never out of date
  updateChecker("dev", (v) => ready.push(v))();
  await settle();
  expect(ready).toEqual(["two"]);
});

test("a check that comes too soon after the last one waits its turn", async () => {
  const seen = browser({ saved: "one" });
  const check = updateChecker("one", () => {});
  check();
  await settle();
  jest.useFakeTimers();
  check();
  check();
  expect(seen.asked).toBe(1);
  jest.advanceTimersByTime(10_001);
  expect(seen.asked).toBe(2);
});
