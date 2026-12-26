// Keeps the last whole release of the app, so it opens at once and without the network, and Web Push.
// Never touches /mcp, the live stream or anything of /api/* but pictures and icons.
const CACHE = "bodo-shell-v3";
/** What never changes under its address, and how many of each to keep. Apart, so pictures don't push out icons. */
const KEPT = {
  "/api/images/": { name: "bodo-pictures-v1", most: 60 },
  "/api/icons/": { name: "bodo-icons-v1", most: 100 },
};
// Files are kept by their hash. This one says which make up the release, and is only written once all are here
const CURRENT = "/_saved/current";
const saved = (hash) => `/_saved/${hash}`;
/** Belong to one release, so they are only ever asked for by its version. */
const VERSIONED = new Set(["/main.js", "/styles.css"]);
const PAGE_WAIT_MS = 8_000;
const CHECK_WAIT_MS = 10_000;
const FILE_WAIT_MS = 60_000;

self.addEventListener("install", (event) => {
  event.waitUntil(
    refresh()
      .catch(() => {})
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE && !Object.values(KEPT).some(({ name }) => name === k)).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

async function currentRelease(cache) {
  const res = await cache.match(CURRENT);
  return res ? res.json() : null;
}

/** A file of the saved release, or of the one before it for a page that was still loading. */
async function fromSaved(path, version) {
  try {
    const cache = await caches.open(CACHE);
    const current = await currentRelease(cache);
    const release = [current, current?.previous].find((r) => r && (!version || r.version === version));
    const hash = release?.files[path];
    return (hash && (await cache.match(saved(hash)))) || null;
  } catch {
    return null;
  }
}

async function sha256(data) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function download(path, version, hash) {
  const url = `${path}?v=${version}`;
  // The browser may have it already, unless what it has is wrong
  for (const cache of ["default", "reload"]) {
    const res = await fetch(url, { cache, signal: AbortSignal.timeout(FILE_WAIT_MS) });
    if (!res.ok) throw new Error(`${url}: ${res.status}`);
    const body = await res.arrayBuffer();
    if ((await sha256(body)) !== hash) continue;
    return new Response(body, { headers: { "content-type": res.headers.get("content-type") ?? "" } });
  }
  throw new Error(`${url} is from another release`);
}

/** Saves the release Bodo has now, if it isn't here yet. The old one stays in use until all of it is. */
async function update() {
  const res = await fetch("/version.json", { cache: "no-store", signal: AbortSignal.timeout(CHECK_WAIT_MS) });
  if (!res.ok) throw new Error(`version.json: ${res.status}`);
  const { version, files } = await res.json();
  // The demo changes as you type, so nothing of it is worth keeping
  if (!version || !files) return void (await caches.delete(CACHE));

  const cache = await caches.open(CACHE);
  const current = await currentRelease(cache);
  await Promise.all(
    Object.entries(files).map(async ([path, hash]) => {
      if (await cache.match(saved(hash))) return;
      await cache.put(saved(hash), await download(path, version, hash));
    })
  );
  if (current?.version === version) return;
  const previous = current && { version: current.version, files: current.files };
  await cache.put(CURRENT, new Response(JSON.stringify({ version, files, previous })));

  const used = new Set([files, previous?.files ?? {}].flatMap((f) => Object.values(f).map(saved)));
  for (const { url } of await cache.keys()) {
    const { pathname } = new URL(url);
    if (pathname !== CURRENT && !used.has(pathname)) await cache.delete(pathname);
  }
}

let updating = null;
/** One at a time, however many ask. */
function refresh() {
  updating ??= update().finally(() => (updating = null));
  return updating;
}

/** Shown when there is nothing saved and Bodo doesn't answer. Opens the app by itself once it does. */
const unreachable = () =>
  new Response(
    `<!doctype html>
<html lang="en">
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
<meta name="color-scheme" content="light dark" />
<title>Bodo</title>
<script>
  try { document.documentElement.style.colorScheme = localStorage.getItem("bodo:theme") || ""; } catch {}
</script>
<style>
  body { margin: 0; padding: calc(env(safe-area-inset-top) + 72px) 20px 0; font: 15px/1.45 -apple-system, system-ui, sans-serif; background: Canvas; color: CanvasText; }
  h1 { margin: 0 0 4px; font-size: 20px; line-height: 28px; }
  p { margin: 0 0 16px; max-width: 40ch; opacity: .65; }
  button { min-height: 44px; padding: 0 18px; border: 0; border-radius: 12px; background: CanvasText; color: Canvas; font: inherit; font-weight: 500; }
</style>
<h1>Can’t reach Bodo</h1>
<p>Check that the computer it runs on is awake and that this device is on your tailnet. It opens by itself when it can.</p>
<button onclick="location.reload()">Try again</button>
<script>
  setInterval(() => fetch("/version.json", { cache: "no-store" }).then((r) => r.ok && location.reload(), () => {}), 5000);
</script>
</html>`,
    { status: 503, headers: { "content-type": "text/html; charset=utf-8" } }
  );

/** The saved page at once, with a look for a newer one behind it. */
async function openApp(event, url) {
  const newer = refresh().catch(() => {});
  event.waitUntil(newer);
  const page = await fromSaved("/index.html");
  if (page) return page;
  try {
    const signal = AbortSignal.timeout(PAGE_WAIT_MS);
    const res = await fetch(url.pathname, { cache: "no-cache", signal });
    if (res.status >= 500) return unreachable();
    // All of it, or it could stop halfway
    const headers = { "content-type": res.headers.get("content-type") ?? "" };
    return new Response(await res.blob(), { status: res.status, headers });
  } catch {
    return unreachable();
  }
}

async function keep({ name, most }, url, res) {
  const cache = await caches.open(name);
  await cache.put(url, res);
  // In the order they came
  const all = await cache.keys();
  await Promise.all(all.slice(0, -most).map((old) => cache.delete(old.url)));
}

/** iOS drops its own copy when the app is quit, which left holes in the saved board. */
async function fromKept(event, store) {
  const { url } = event.request;
  const kept = await caches
    .open(store.name)
    .then((cache) => cache.match(url))
    .catch(() => null);
  if (kept) return kept;
  const res = await fetch(event.request);
  if (res.status === 200) event.waitUntil(keep(store, url, res.clone()).catch(() => {}));
  return res;
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method !== "GET" || url.origin !== self.location.origin) return;
  if (url.pathname === "/" || url.pathname === "/index.html") {
    if (req.mode === "navigate") event.respondWith(openApp(event, url));
    return;
  }
  const store = Object.keys(KEPT).find((path) => url.pathname.startsWith(path));
  if (store) return void event.respondWith(fromKept(event, KEPT[store]));
  const version = url.searchParams.get("v");
  if (VERSIONED.has(url.pathname) ? !version : !/^\/[\w-]+\.(?:png|svg|ico|json)$/.test(url.pathname)) return;
  if (url.pathname === "/version.json") return;
  event.respondWith(fromSaved(url.pathname, version).then((file) => file ?? fetch(req)));
});

// The page asks which release is saved, and hears once anything newer is here too
self.addEventListener("message", (event) => {
  if (event.data?.type !== "check-release") return;
  event.waitUntil(
    refresh()
      .catch(() => {})
      .then(async () => currentRelease(await caches.open(CACHE)))
      .then(
        (release) => event.ports[0]?.postMessage({ version: release?.version ?? null }),
        () => event.ports[0]?.postMessage({ version: null })
      )
  );
});

/** The number on the app's icon, which only an alert can change while Bodo is closed. */
async function setBadge(count) {
  if (!Number.isInteger(count) || count < 0) return;
  try {
    await (count > 0 ? navigator.setAppBadge?.(count) : navigator.clearAppBadge?.());
  } catch {}
}

self.addEventListener("push", (event) => {
  let message = {};
  try {
    message = event.data.json();
  } catch {}
  event.waitUntil(
    Promise.all([
      self.registration.showNotification(message.title || "Bodo", {
        body: message.body || "",
        tag: message.item || "bodo",
        icon: "/icon-192.png",
        data: { item: message.item || null },
      }),
      setBadge(message.count),
    ])
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const { item } = event.notification.data || {};
  event.waitUntil(
    (async () => {
      const [open] = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      if (!open) return self.clients.openWindow(item ? `/?item=${encodeURIComponent(item)}` : "/");
      if (item) open.postMessage({ type: "open-item", item });
      return open.focus();
    })()
  );
});
