/** The iPhone app around this page, when it is in there. The other side is ios/App/Bridge.swift. */
interface AppHandler {
  postMessage(message: object): Promise<unknown>;
}

const handler = () =>
  (globalThis as { webkit?: { messageHandlers?: { bodo?: AppHandler } } }).webkit?.messageHandlers?.bodo;

export const inApp = (): boolean => handler() !== undefined;

/** The app has something for the page, which asks for it with `take`. */
export const APP_EVENT = "bodo:app";

export async function askApp<T = void>(name: string, detail: object = {}): Promise<T> {
  try {
    return (await handler()!.postMessage({ name, ...detail })) as T;
  } catch (err) {
    // It says why in words, not with an Error
    throw err instanceof Error ? err : new Error(String(err));
  }
}

/** For what needs no answer. Does nothing in a browser. */
export function tellApp(name: string, detail?: object): void {
  if (inApp()) askApp(name, detail).catch(() => {});
}
