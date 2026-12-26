/** The web app's files. A release is served whole from memory, so a page never gets another release's scripts. */
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};
const COMPRESSES = new Set([".html", ".js", ".css", ".json", ".svg"]);
/** How soon to look again at files that don't belong together, which a build in progress leaves for a second. */
const RECHECK_MS = 500;

interface WebFile {
  name: string;
  body: Uint8Array<ArrayBuffer>;
  hash: string;
  packed: Partial<Record<Encoding, Uint8Array<ArrayBuffer>>>;
}

interface Release {
  version: string;
  files: Map<string, WebFile>;
}

type Encoding = "br" | "gzip";

const pack: Record<Encoding, (body: Uint8Array) => Uint8Array> = {
  // One step below the slowest: 6% larger, 30 times faster
  br: (body) => brotliCompressSync(body, { params: { [constants.BROTLI_PARAM_QUALITY]: 9 } }),
  gzip: (body) => gzipSync(body, { level: 9 }),
};

function accepted(req: Request): Encoding | null {
  const offers = (req.headers.get("accept-encoding") ?? "")
    .toLowerCase()
    .split(",")
    .filter((o) => !/;\s*q=0(\.0*)?\s*$/.test(o))
    .map((o) => o.split(";")[0]!.trim());
  return offers.includes("br") ? "br" : offers.includes("gzip") ? "gzip" : null;
}

const webFile = (name: string, body: Uint8Array<ArrayBuffer>): WebFile => ({
  name,
  body,
  hash: new Bun.CryptoHasher("sha256").update(body).digest("hex"),
  packed: {},
});

/** The page with everything it needs inside, or null when it isn't what it used to be. */
export function onePage(index: string, css: string, js: string): string | null {
  const style = /<link rel="stylesheet" href="\/styles\.css[^>]*>/;
  const script = /<script type="module" src="\/main\.js[^>]*><\/script>/;
  if (!style.test(index) || !script.test(index)) return null;
  // Neither may look like the end of its own tag
  return index
    .replace(style, () => `<style>${css.replace(/<\/(?=style)/gi, "<\\/")}</style>`)
    .replace(script, () => `<script type="module">${js.replace(/<(?=\/script|!--)/gi, "\\x3C")}</script>`);
}

/** What the iPhone app keeps to open at once and without the network. It has no service worker to do that. */
const APP_PAGE = "/app.html";

export class WebFiles {
  private current: Release | null = null;
  /** Kept for pages that were halfway through loading when a new one came. */
  private previous: Release | null = null;
  private read = "";
  private recheckAt = 0;
  private broken = false;

  constructor(private dir: string) {}

  /** Answers a request for a file of the app, or null when there is none by that name. */
  respond(req: Request, url: URL): Response | null {
    this.refresh();
    const name = url.pathname === "/" ? "/index.html" : path.posix.normalize(url.pathname);
    const type = MIME[path.extname(name)];
    if (!this.current) {
      if (this.broken) return unavailable("Bodo is being updated. Try again in a moment.\n");
      if (!existsSync(path.join(this.dir, "index.html"))) {
        return unavailable("Web UI not built yet. Run `bun run build:web`.\n");
      }
    }
    if (!type) return null;
    if (name === APP_PAGE) return this.sendAppPage(req);

    // Everything a page asks for says which release it belongs to
    const version = this.current && url.searchParams.get("v");
    const release = version
      ? [this.current, this.previous].find((r) => r?.version === version)
      : this.current;
    if (version && !release) {
      return new Response("That version of Bodo is gone. Reload the page.\n", {
        status: 404,
        headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
      });
    }
    const file = release?.files.get(name);
    if (file) return this.send(req, file, type, Boolean(version));

    const onDisk = path.join(this.dir, name);
    if (!onDisk.startsWith(this.dir + path.sep) || !existsSync(onDisk)) return null;
    return new Response(Bun.file(onDisk), { headers: headersFor(name, type) });
  }

  private sendAppPage(req: Request): Response | null {
    const { files } = this.current ?? {};
    let page = files?.get(APP_PAGE);
    if (!page) {
      const text = (name: string) =>
        files ? Buffer.from(files.get(name)!.body).toString() : readFileSync(path.join(this.dir, name), "utf8");
      const html = onePage(text("/index.html"), text("/styles.css"), text("/main.js"));
      if (html === null) return null;
      page = webFile(APP_PAGE, new TextEncoder().encode(html));
      files?.set(APP_PAGE, page);
    }
    return this.send(req, page, MIME[".html"]!, false);
  }

  private send(req: Request, file: WebFile, type: string, versioned: boolean): Response {
    const encoding = COMPRESSES.has(path.extname(file.name)) ? accepted(req) : null;
    const tag = `"${file.hash.slice(0, 16)}${encoding ? `-${encoding}` : ""}"`;
    const headers = {
      ...headersFor(file.name, type),
      ...(versioned && { "cache-control": "public, max-age=31536000, immutable" }),
      ...(COMPRESSES.has(path.extname(file.name)) && { vary: "accept-encoding" }),
      etag: tag,
    };
    if (req.headers.get("if-none-match")?.includes(tag)) return new Response(null, { status: 304, headers });
    if (!encoding) return new Response(file.body, { headers });
    const packed = (file.packed[encoding] ??= new Uint8Array(pack[encoding](file.body)));
    return new Response(packed, { headers: { ...headers, "content-encoding": encoding } });
  }

  /** Takes in a new release once all of it is there. The build writes its list of files last. */
  private refresh(): void {
    const listPath = path.join(this.dir, "version.json");
    const stat = statSync(listPath, { throwIfNoEntry: false });
    const stamp = stat ? `${stat.mtimeMs} ${stat.size} ${stat.ino}` : "";
    if (!stat || stamp === this.read || Date.now() < this.recheckAt) return;
    try {
      const list = new Uint8Array(readFileSync(listPath));
      const { version, files } = JSON.parse(Buffer.from(list).toString()) as {
        version: string;
        files?: Record<string, string>;
      };
      // The demo and older builds have no list, and are read from disk as they are
      const next: Release | null = files ? { version, files: new Map([["/version.json", webFile("/version.json", list)]]) } : null;
      for (const [name, hash] of Object.entries(files ?? {})) {
        const file = webFile(name, new Uint8Array(readFileSync(path.join(this.dir, name))));
        if (file.hash !== hash) throw new Error(`${name} is from another build`);
        next!.files.set(name, file);
      }
      if (next?.version !== this.current?.version) this.previous = this.current;
      this.current = next;
      this.read = stamp;
      this.broken = false;
    } catch (err) {
      if (!this.broken) console.error(`Web UI: ${err instanceof Error ? err.message : err}`);
      this.broken = true;
      this.recheckAt = Date.now() + RECHECK_MS;
    }
  }
}

const headersFor = (name: string, type: string): Record<string, string> => ({
  "content-type": type,
  // Always asked for again, or a new release looks old for minutes
  "cache-control": "no-cache",
  ...(name.endsWith(".html") && { link: '</llms.txt>; rel="alternate"; type="text/plain"' }),
});

const unavailable = (text: string) =>
  new Response(text, {
    status: 503,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "retry-after": "5" },
  });
