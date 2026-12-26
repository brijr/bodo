import { join } from "path";

type Listener = (event: never) => void;

/** Runs `sw.js` as a browser would, against whatever stands in for the browser's own parts. */
export async function startWorker(globals: Record<string, unknown>) {
  const listeners = new Map<string, Listener>();
  const self = {
    location: new URL("https://bodo.test/sw.js"),
    addEventListener: (type: string, fn: Listener) => listeners.set(type, fn),
    skipWaiting: async () => {},
    ...(globals.self as object),
  };
  const source = await Bun.file(join(import.meta.dir, "../src/web/sw.js")).text();
  const scope = { ...globals, self };
  new Function(...Object.keys(scope), source)(...Object.values(scope));

  /** Sends an event, and gives back what it answered with once everything it waits for is done. */
  return async (type: string, event: Record<string, unknown> = {}) => {
    const waits: unknown[] = [];
    let response: unknown;
    listeners.get(type)?.({
      ...event,
      waitUntil: (p: unknown) => waits.push(p),
      respondWith: (r: unknown) => (response = r),
    } as never);
    const answer = await response;
    return { answer, done: () => Promise.all(waits) };
  };
}
