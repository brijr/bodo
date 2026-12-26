import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { stampRelease } from "../scripts/build-web";
import { onePage, WebFiles } from "../src/server/web";
import { startWorker } from "./service-worker";

const ICONS = ["favicon.svg", "favicon.ico", "icon.svg", "icon-192.png", "icon-512.png", "icon-maskable-512.png", "apple-touch-icon.png"];

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "bodo-web-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Writes a small release the way the build does. `stamp: false` stops before its list of files. */
async function build(name: string, stamp = true): Promise<string> {
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "index.html"), `<html><script src="/main.js?v=BODO_BUILD_ID"></script>${name}</html>`);
  await writeFile(path.join(dir, "main.js"), `const build = "BODO_BUILD_ID"; // ${name} ${"x".repeat(2000)}`);
  await writeFile(path.join(dir, "styles.css"), `/* ${name} */`);
  await writeFile(path.join(dir, "manifest.json"), "{}");
  await writeFile(path.join(dir, "sw.js"), "// worker");
  for (const icon of ICONS) await writeFile(path.join(dir, icon), icon);
  return stamp ? stampRelease(dir) : "";
}

const get = (web: WebFiles, url: string, headers: Record<string, string> = {}) =>
  web.respond(new Request(`https://bodo.test${url}`, { headers }), new URL(url, "https://bodo.test"));

describe("a release is served whole", () => {
  test("the page names its scripts by version, and the version follows the contents", async () => {
    const first = await build("one");
    const web = new WebFiles(dir);
    const page = get(web, "/")!;
    expect(await page.text()).toContain(`/main.js?v=${first}`);
    expect(page.headers.get("cache-control")).toBe("no-cache");
    expect(page.headers.get("link")).toContain("llms.txt");

    const script = get(web, `/main.js?v=${first}`)!;
    expect(await script.text()).toContain(`const build = "${first}"`);
    expect(script.headers.get("cache-control")).toContain("immutable");
    expect(await build("one")).toBe(first);
    expect(await build("two")).not.toBe(first);
  });

  test("scripts are compressed when the browser takes it, and not sent again when unchanged", async () => {
    await build("one");
    const web = new WebFiles(dir);
    const plain = await get(web, "/main.js")!.text();
    const br = get(web, "/main.js", { "accept-encoding": "gzip, deflate, br" })!;
    expect(br.headers.get("content-encoding")).toBe("br");
    expect(br.headers.get("vary")).toBe("accept-encoding");
    const gzip = get(web, "/main.js", { "accept-encoding": "gzip, br;q=0" })!;
    expect(gzip.headers.get("content-encoding")).toBe("gzip");
    const zipped = new Uint8Array(await gzip.arrayBuffer());
    expect(zipped.length).toBeLessThan(plain.length / 5);
    expect(Buffer.from(Bun.gunzipSync(zipped)).toString()).toBe(plain);
    expect(get(web, "/icon-192.png", { "accept-encoding": "br" })!.headers.get("content-encoding")).toBeNull();

    const etag = br.headers.get("etag")!;
    expect(get(web, "/main.js", { "accept-encoding": "br", "if-none-match": etag })!.status).toBe(304);
    expect(get(web, "/main.js", { "accept-encoding": "gzip", "if-none-match": etag })!.status).toBe(200);
  });

  test("a build in progress is never served half done", async () => {
    const first = await build("one");
    const web = new WebFiles(dir);
    expect(await get(web, "/")!.text()).toContain("one");

    // The new files are there, their list isn't yet
    await build("two", false);
    expect(await get(web, "/")!.text()).toContain("one");
    expect(await get(web, "/version.json")!.json()).toMatchObject({ version: first });

    const second = await stampRelease(dir);
    expect(await get(web, "/")!.text()).toContain(`/main.js?v=${second}`);
    // A page that was loading gets the rest of what it started with
    expect(await get(web, `/main.js?v=${first}`)!.text()).toContain("// one");
    const third = await build("three");
    expect(get(web, `/main.js?v=${first}`)!.status).toBe(404);
    expect(get(web, `/main.js?v=${second}`)!.status).toBe(200);
    expect(get(web, `/main.js?v=${third}`)!.status).toBe(200);
  });

  test("files that don't belong together are not served at all", async () => {
    await build("one");
    await build("two", false);
    const web = new WebFiles(dir);
    const res = get(web, "/")!;
    expect(res.status).toBe(503);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  test("the demo and older builds are read from disk, and other paths are not found", async () => {
    await build("one", false);
    await writeFile(path.join(dir, "version.json"), JSON.stringify({ version: "dev" }));
    await writeFile(`${dir}-secret.json`, "{}");
    const web = new WebFiles(dir);
    try {
      expect(get(web, "/main.js?v=whatever")!.status).toBe(200);
      await writeFile(path.join(dir, "main.js"), "edited");
      expect(await get(web, "/main.js")!.text()).toBe("edited");
      expect(get(web, "/nope")).toBeNull();
      expect(get(web, "/nope.js")).toBeNull();
      expect(get(web, `/..%2f${path.basename(dir)}-secret.json`)).toBeNull();
    } finally {
      rmSync(`${dir}-secret.json`);
    }
  });
});

test("the iPhone app gets everything in one page, and only again when it has changed", async () => {
  const page = async (name: string) => {
    await build(name, false);
    const link = `<link rel="stylesheet" href="/styles.css?v=BODO_BUILD_ID" />`;
    const script = `<script type="module" src="/main.js?v=BODO_BUILD_ID" onerror="x()"></script>`;
    await writeFile(path.join(dir, "index.html"), `<html>${link}<body>${script}</body></html>`);
    return stampRelease(dir);
  };
  const first = await page("one");
  const web = new WebFiles(dir);
  const res = get(web, "/app.html")!;
  const html = await res.text();
  expect(html).toContain(`const build = "${first}"`);
  expect(html).toContain("<style>/* one */</style>");
  expect(html).not.toContain("src=");
  const again = (tag: string) => get(web, "/app.html", { "if-none-match": tag })!.status;
  expect(again(res.headers.get("etag")!)).toBe(304);
  await page("two");
  expect(again(res.headers.get("etag")!)).toBe(200);

  // Nothing inside ends it early, and `$&` in a script stays that
  const tricky = onePage(
    `<link rel="stylesheet" href="/styles.css" /><script type="module" src="/main.js"></script>`,
    "a::after{content:'</style>'}",
    "x('</script><!--<script>', '$&')"
  )!;
  expect(tricky.match(/<\/style>/g)).toHaveLength(1);
  expect(tricky.match(/<\/script>/g)).toHaveLength(1);
  expect(tricky).not.toContain("<!--");
  expect(tricky).toContain("'$&'");
  expect(onePage("<html></html>", "", "")).toBeNull();
});

// ------------------------------------------------------------- on the phone

/** Cache Storage, enough of it for the worker. */
function cacheStorage() {
  const all = new Map<string, Map<string, Response>>();
  const key = (k: string) => new URL(k, "https://bodo.test").href;
  return {
    all,
    async open(name: string) {
      const entries = all.get(name) ?? new Map<string, Response>();
      all.set(name, entries);
      return {
        match: async (k: string) => entries.get(key(k))?.clone(),
        put: async (k: string, res: Response) => void entries.set(key(k), res),
        keys: async () => [...entries.keys()].map((url) => ({ url })),
        delete: async (k: string) => entries.delete(key(k)),
      };
    },
    keys: async () => [...all.keys()],
    delete: async (name: string) => all.delete(name),
  };
}

/** A phone with Bodo on it, and a line to a server that can be cut, left ringing or tampered with. */
async function phone(caches = cacheStorage()) {
  const web = new WebFiles(dir);
  const line = {
    state: "ok" as "ok" | "off" | "silent",
    asked: [] as string[],
    tamper: (_path: string, res: Response) => res,
  };
  const fetch = async (input: string | { url: string }, init: { signal?: AbortSignal } = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url, "https://bodo.test");
    line.asked.push(url.pathname + url.search);
    if (line.state === "off") throw new TypeError("Load failed");
    if (line.state === "silent") {
      return new Promise<Response>((_, reject) =>
        init.signal?.addEventListener("abort", () => reject(new Error("timed out")))
      );
    }
    if (url.pathname.startsWith("/api/images/gone")) return new Response("", { status: 404 });
    if (/^\/api\/(images|icons)\//.test(url.pathname)) return new Response(url.pathname);
    return line.tamper(url.pathname, web.respond(new Request(url), url) ?? new Response("", { status: 404 }));
  };
  // Waits are cut short, so a silent server costs the test nothing
  const AbortSignal = { timeout: () => globalThis.AbortSignal.timeout(20) };
  const send = await startWorker({ caches, fetch, AbortSignal, self: { clients: { claim: async () => {} } } });
  const ask = async (url: string, mode = "no-cors") => {
    const { answer, done } = await send("fetch", {
      request: { method: "GET", url: new URL(url, "https://bodo.test").href, mode },
    });
    return { res: answer as Response | undefined, done };
  };
  return {
    line,
    caches,
    install: async () => (await send("install")).done(),
    activate: async () => (await send("activate")).done(),
    /** Opens the app. `text` is what it shows first, before any look for a newer release is finished. */
    async open(url = "/") {
      const { res, done } = await ask(url, "navigate");
      return { status: res!.status, text: await res!.text(), settled: done };
    },
    async load(url: string) {
      const { res, done } = await ask(url);
      await done();
      return res;
    },
    /** What the page hears when it asks which release is saved. */
    async saved(): Promise<string | null> {
      let heard: string | null = null;
      const port = { postMessage: (m: { version: string | null }) => (heard = m.version) };
      await (await send("message", { data: { type: "check-release" }, ports: [port] })).done();
      return heard;
    },
  };
}

describe("the app on a phone", () => {
  test("opens from what is saved, whatever the server does", async () => {
    const version = await build("one");
    const p = await phone();
    await p.install();
    for (const state of ["ok", "off", "silent"] as const) {
      p.line.state = state;
      const page = await p.open("/?item=post%3A1");
      expect(page.text).toContain("one");
      expect(await (await p.load(`/main.js?v=${version}`))!.text()).toContain(version);
      expect(await (await p.load(`/styles.css?v=${version}`))!.text()).toContain("one");
      expect((await p.load("/icon-192.png"))!.status).toBe(200);
      await page.settled();
    }
  });

  test("a new release is saved behind the page, and opens whole the next time", async () => {
    const first = await build("one");
    const p = await phone();
    await p.install();
    const second = await build("two");

    const page = await p.open();
    expect(page.text).toContain("one");
    await page.settled();
    expect(await p.saved()).toBe(second);
    // The page that is open still gets its own script, not the new one
    expect(await (await p.load(`/main.js?v=${first}`))!.text()).toContain("// one");

    p.line.state = "off";
    expect((await p.open()).text).toContain(`/main.js?v=${second}`);
    expect(await (await p.load(`/main.js?v=${second}`))!.text()).toContain("// two");
  });

  test("a page left open hears of a release that came since", async () => {
    const first = await build("one");
    const p = await phone();
    await p.install();
    expect(await p.saved()).toBe(first);
    const second = await build("two");
    expect(await p.saved()).toBe(second);
  });

  test("a release that doesn't arrive whole changes nothing", async () => {
    const first = await build("one");
    const p = await phone();
    await p.install();
    const second = await build("two");

    p.line.tamper = (path, res) => (path === "/main.js" ? new Response("half of", { headers: res.headers }) : res);
    expect(await p.saved()).toBe(first);
    p.line.tamper = (path, res) => (path === "/main.js" ? new Response("", { status: 502 }) : res);
    expect(await p.saved()).toBe(first);
    p.line.state = "off";
    expect((await p.open()).text).toContain("one");
    expect(await (await p.load(`/main.js?v=${first}`))!.text()).toContain("// one");

    // Only what is missing is fetched again
    p.line.state = "ok";
    p.line.tamper = (_, res) => res;
    p.line.asked = [];
    expect(await p.saved()).toBe(second);
    expect(p.line.asked.filter((a) => a.startsWith("/icon"))).toEqual([]);
  });

  test("keeps this release and the one before, and nothing older", async () => {
    const p = await phone();
    const versions: string[] = [];
    for (const name of ["one", "two", "three"]) {
      versions.push(await build(name));
      await p.saved();
    }
    p.line.state = "off";
    expect(await (await p.load(`/main.js?v=${versions[2]}`))!.text()).toContain("// three");
    expect(await (await p.load(`/main.js?v=${versions[1]}`))!.text()).toContain("// two");
    await expect(p.load(`/main.js?v=${versions[0]}`)).rejects.toThrow();
    // One list, what the releases share once, and three files of each
    const kept = [...p.caches.all.get("bodo-shell-v3")!.keys()];
    expect(kept).toHaveLength(1 + ICONS.length + 1 + 2 * 3);
  });

  test("with nothing saved it says so instead of showing nothing", async () => {
    await build("one");
    const p = await phone();
    for (const state of ["off", "silent"] as const) {
      p.line.state = state;
      const page = await p.open();
      expect(page.status).toBe(503);
      expect(page.text).toContain("Can’t reach Bodo");
      expect(page.text).toContain("Try again");
      await page.settled();
    }
    // What a proxy says while Bodo restarts
    p.line.state = "ok";
    p.line.tamper = () => new Response("Bad Gateway", { status: 502 });
    expect((await p.open()).text).toContain("Can’t reach Bodo");
    p.line.tamper = (_, res) => res;
    expect((await p.open()).text).toContain("one");
  });

  test("takes over from the worker before it, and keeps nothing of the demo", async () => {
    await build("one");
    const caches = cacheStorage();
    await (await caches.open("bodo-shell-v2")).put("/", new Response("old"));
    const p = await phone(caches);
    await p.install();
    await p.activate();
    expect([...caches.all.keys()]).toEqual(["bodo-shell-v3"]);

    await writeFile(path.join(dir, "version.json"), JSON.stringify({ version: "dev" }));
    expect(await p.saved()).toBeNull();
    await writeFile(path.join(dir, "index.html"), "edited");
    expect((await p.open()).text).toBe("edited");
  });

  test("pictures and icons seen before are there without the server, and only the latest pictures are kept", async () => {
    await build("one");
    const p = await phone();
    await p.install();
    await p.load("/api/icons/server.svg");
    for (let i = 0; i < 70; i++) expect((await p.load(`/api/images/img_${i}`))!.status).toBe(200);
    expect((await p.load("/api/images/gone"))!.status).toBe(404);
    expect(p.caches.all.get("bodo-pictures-v1")!.size).toBe(60);
    await p.activate();

    p.line.state = "off";
    p.line.asked.length = 0;
    expect(await (await p.load("/api/images/img_69"))!.text()).toBe("/api/images/img_69");
    expect((await p.load("/api/icons/server.svg"))!.status).toBe(200);
    expect(p.line.asked).toEqual([]);
    for (const url of ["/api/images/img_0", "/api/images/gone"]) await expect(p.load(url)).rejects.toThrow();
  });

  test("leaves the board's own requests alone", async () => {
    await build("one");
    const p = await phone();
    await p.install();
    for (const url of ["/api/state", "/api/events", "/mcp", "/version.json", "/sw.js", "/llms.txt", "/main.js"]) {
      expect(await p.load(url)).toBeUndefined();
    }
    expect((await p.load("https://example.com/icon-192.png"))).toBeUndefined();
  });
});
