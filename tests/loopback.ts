// Some sandboxes deny even ephemeral loopback listeners. Keep running the same
// request handlers, bodies, streams and abort signals in-process in that case.
const serve = Bun.serve;
try {
  serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() }).stop(true);
} catch (error) {
  if (!["EACCES", "EPERM", "EADDRINUSE"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
  console.warn("Loopback unavailable. Using in-process HTTP for tests.");
  const handlers = new Map<string, (req: Request) => Response | Promise<Response>>();
  let port = 40000;
  type Options = {
    hostname: string;
    port: number;
    fetch: (req: Request, server: { requestIP(): { address: string } }) => Response | Promise<Response>;
  };
  Bun.serve = ((opts: Options) => {
    if (opts.hostname !== "127.0.0.1" || opts.port !== 0) throw error;
    const origin = `http://127.0.0.1:${++port}`;
    const server = {
      port,
      requestIP: () => ({ address: "127.0.0.1" }),
      stop: () => handlers.delete(origin),
    };
    handlers.set(origin, (req) => opts.fetch(req, server));
    return server;
  }) as unknown as typeof Bun.serve;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    const handler = handlers.get(url.origin);
    if (!handler) throw new Error(`No test server at ${url.origin}`);
    if (!req.headers.has("host")) req.headers.set("host", url.host);
    req.signal.throwIfAborted();
    return handler(req);
  }) as typeof fetch;
}
