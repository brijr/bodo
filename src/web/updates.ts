/** Finds out when a newer release is on this device, ready to open. */

const CHECK_EVERY_MS = 10_000;
const WORKER_WAIT_MS = 45_000;
/** A page this young that nobody has touched can still be swapped without taking anything away. */
const JUST_OPENED_MS = 4_000;
const SWAPPED = "bodo:swapped-to";

/** Which release the service worker has saved, once it has looked for a newer one. Null when it can't say. */
function savedRelease(worker: ServiceWorker): Promise<string | null> {
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    const timer = setTimeout(() => resolve(null), WORKER_WAIT_MS);
    port1.onmessage = (ev) => {
      clearTimeout(timer);
      resolve((ev.data as { version: string | null }).version);
    };
    worker.postMessage({ type: "check-release" }, [port2]);
  });
}

async function releasedVersion(): Promise<string | null> {
  const res = await fetch("/version.json", { cache: "no-store", signal: AbortSignal.timeout(10_000) });
  return res.ok ? (((await res.json()) as { version?: string }).version ?? null) : null;
}

/** Calls `onReady` once when a release other than `build` can be opened by reloading. Returns a check to run at will. */
export function updateChecker(build: string, onReady: (version: string) => void): () => void {
  let lastCheckedAt = 0;
  let checking = false;
  let told = false;
  let later: ReturnType<typeof setTimeout> | undefined;
  const check = async () => {
    if (build === "dev" || told) return;
    const wait = checking ? CHECK_EVERY_MS : lastCheckedAt + CHECK_EVERY_MS - Date.now();
    clearTimeout(later);
    if (wait > 0) {
      // Bodo may have come back with a new release since the last look
      later = setTimeout(check, wait);
      return;
    }
    lastCheckedAt = Date.now();
    checking = true;
    try {
      const worker = "serviceWorker" in navigator ? navigator.serviceWorker.controller : null;
      const version = (worker && (await savedRelease(worker))) ?? (await releasedVersion());
      if (!version || version === build || told) return;
      told = true;
      onReady(version);
    } catch {
      // Offline or unreachable
    } finally {
      checking = false;
    }
  };
  return check;
}

/** Opens a new release without asking, if the app was only just opened. Once per release. */
export function swapIfJustOpened(version: string): boolean {
  const touched = navigator.userActivation?.hasBeenActive ?? true;
  if (touched || window.scrollY > 0 || performance.now() > JUST_OPENED_MS) return false;
  try {
    if (sessionStorage.getItem(SWAPPED) === version) return false;
    sessionStorage.setItem(SWAPPED, version);
  } catch {
    return false;
  }
  location.reload();
  return true;
}
