import { ALWAYS_AUTHOR, ALWAYS_KINDS } from "../shared/always";
import { validRexBlock } from "../shared/rex";
import { POST_KINDS } from "../shared/kinds";
import { MAX_SEARCH } from "../shared/search";
import type {
  AgentEvent,
  CreatePostInput,
  CreateReplyInput,
  HookEvent,
  NeedsYouItem,
  Post,
  PostAnswer,
  PostSource,
  Reply,
  SeenCard,
  SeenPost,
  T3ActionRequest,
  T3NodeSyncPayload,
} from "../shared/types";
import { normalizeHookEvents } from "./db";
import { taskStatus, type BoardHub } from "./hub";
import { lucideSvg } from "./icons";
import { MAX_IMAGE_BYTES, sniffImage } from "./images";
import { formatAnswers, formatDecisions, formatStateSummary, pickedUpByPost, pickedUpByRead, postHints, sawResultsByRead } from "./mcp";
import type { Peer } from "./peers";
import { waitingNow } from "./push";
import type { ScopeContext } from "./scope";
import { BACK_PATH, signInPage } from "./signins";
import {
  authorInput,
  browserReplyInput,
  hookInput,
  isSeenCard,
  isSeenPost,
  postInput,
  replyInput,
  validate,
} from "./validate";
import { validateWebhookUrl } from "./webhook";

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function badRequest(error: string): Response {
  return json({ error }, 400);
}

/** Browsers send one of these with every write, and agents' tools don't. */
function writtenInBrowser(req: Request): boolean {
  return req.headers.has("origin") || fromBrowser(req);
}

/** What the board calls one thing you sent, so sending it again after a lost connection changes nothing. */
const SEND_KEY = /^[a-z0-9]{16,40}$/;

/** Opening an API URL in a browser isn't an agent reading its answer. */
function fromBrowser(req: Request): boolean {
  return req.headers.has("sec-fetch-site");
}

function shortClient(ua: string | null): string {
  if (!ua) return "";
  if (/curl\//i.test(ua)) return "curl";
  if (/bun\//i.test(ua)) return "bun";
  if (/iphone|ipod/i.test(ua)) return /crios/i.test(ua) ? "iOS Chrome" : "iOS Safari";
  if (/ipad/i.test(ua)) return "iPadOS Safari";
  if (/android/i.test(ua)) return "Android";
  if (/edg\//i.test(ua)) return "Edge";
  if (/firefox\//i.test(ua)) return "Firefox";
  if (/chrome\//i.test(ua)) return "Chrome";
  if (/safari\//i.test(ua)) return "Safari";
  return ua.split(/\s+/)[0]?.slice(0, 24) || "";
}

async function describeCaller(req: Request, peer: () => Promise<Peer | null>): Promise<string> {
  const p = await peer().catch(() => null);
  const host = p?.name || (writtenInBrowser(req) ? "local" : "");
  const client = shortClient(req.headers.get("user-agent"));
  return [host, client].filter(Boolean).join(" · ");
}

/** The name an agent gives itself. "you" is the human, and only the board itself can say that. */
function agentName(raw: unknown): string | null {
  const name = typeof raw === "string" ? raw.replace(/\s+/g, " ").trim().slice(0, 80) : "";
  return name && name.toLowerCase() !== "you" ? name : null;
}

async function readJson<T>(req: Request): Promise<T | null> {
  try {
    return (await req.json()) as T;
  } catch {
    return null;
  }
}

export async function handleApiRequest(
  req: Request,
  url: URL,
  hub: BoardHub,
  peer: () => Promise<Peer | null>,
  scope?: ScopeContext
): Promise<Response | null> {
  const { pathname } = url;
  const effectiveBoardUrl = scope ? scope.boardUrl : hub.boardUrl;
  const effectiveMcpUrl = scope ? scope.mcpUrl : hub.mcpUrl;

  if (pathname === "/api/health" && req.method === "GET") {
    return json({
      ok: true,
      host: scope ? scope.policy.name : hub.hubHost,
      ...(scope ? { scope: scope.policy.name } : {}),
      mcpUrl: effectiveMcpUrl,
    });
  }

  if (pathname === "/api/images" && req.method === "POST") {
    const declared = Number(req.headers.get("content-length") ?? 0);
    if (declared > MAX_IMAGE_BYTES + 64 * 1024) return json({ error: "Images can be up to 10 MB." }, 413);
    let bytes: Uint8Array;
    if (req.headers.get("content-type")?.startsWith("multipart/form-data")) {
      // curl -F file=@shot.png
      const form = await req.formData().catch(() => null);
      const file = form ? [...form.values()].find((v) => typeof v !== "string") : undefined;
      if (!file || typeof file === "string") {
        return badRequest("Send the image as the request body, or as a file field in a form.");
      }
      bytes = new Uint8Array(await (file as Blob).arrayBuffer());
    } else {
      bytes = new Uint8Array(await req.arrayBuffer());
    }
    if (bytes.length > MAX_IMAGE_BYTES) return json({ error: "Images can be up to 10 MB." }, 413);
    const info = sniffImage(bytes);
    if (!info) return badRequest("That isn't a PNG, JPEG, GIF or WebP image.");
    const image = hub.db.saveImage(bytes, info, scope?.policy.name);
    return json({ ...image, url: `${effectiveBoardUrl}/api/images/${image.id}` }, 201);
  }

  const imageMatch = pathname.match(/^\/api\/images\/(img_[a-f0-9]{20})$/);
  if (imageMatch && req.method === "GET") {
    const imageId = imageMatch[1]!;
    if (scope && !hub.db.isImageInScope(imageId, scope.policy)) {
      return json({ error: "No such image." }, 404);
    }
    const image = hub.db.getImage(imageId);
    if (!image) return json({ error: "No such image." }, 404);
    return new Response(image.data as Uint8Array<ArrayBuffer>, {
      headers: {
        "content-type": image.mime,
        // The ID is the picture's hash, so it never changes
        "cache-control": "public, max-age=31536000, immutable",
        "x-content-type-options": "nosniff",
        "content-security-policy": "default-src 'none'",
      },
    });
  }

  const iconMatch = pathname.match(/^\/api\/icons\/([a-z0-9-]{1,64})\.svg$/);
  if (iconMatch && req.method === "GET") {
    const svg = await lucideSvg(iconMatch[1]!);
    if (!svg) return new Response("No such icon", { status: 404 });
    return new Response(svg, {
      headers: { "content-type": "image/svg+xml", "cache-control": "public, max-age=604800, immutable" },
    });
  }

  if (pathname === "/api/state" && req.method === "GET") {
    const repo = url.searchParams.get("repo") || undefined;
    const host = url.searchParams.get("host") || undefined;
    const since = url.searchParams.get("since") || undefined;
    const limitParam = url.searchParams.get("limit");
    const limit = limitParam ? Number(limitParam) : undefined;
    return json(hub.getState({ repo, host, limit, since }, scope));
  }

  // The state has only the newest posts; this goes through all of them, a page at a time
  if ((pathname === "/api/posts" || pathname === "/api/search") && req.method === "GET") {
    const q = (name: string) => url.searchParams.get(name)?.trim() || undefined;
    const query = q("q");
    if (!query && pathname === "/api/search") return badRequest("Query param `q` is required, e.g. /api/search?q=webhook+retry");
    if (query && query.length > MAX_SEARCH) return badRequest(`\`q\` can be up to ${MAX_SEARCH} characters.`);
    const cursor = q("cursor");
    if (cursor && !/^[^,]+,[^,]+$/.test(cursor)) return badRequest("`cursor` must be the `next` of an earlier page.");
    const kind = POST_KINDS.find((k) => k === q("kind"));
    if (q("kind") && !kind) return badRequest(`\`kind\` must be one of: ${POST_KINDS.join(", ")}.`);
    return json(hub.posts({ q: query, repo: q("repo"), kind, limit: Number(q("limit")) || undefined, cursor }, scope));
  }

  // The same plain-text summary MCP agents get from bodo_read
  if (pathname === "/api/read" && req.method === "GET") {
    const q = (name: string) => url.searchParams.get(name)?.trim() || undefined;
    const opts = {
      repo: q("repo"),
      host: q("rexBlock") ? hub.rexHost(q("host"), await peer(), scope) : q("host"),
      rexBlock: q("rexBlock"),
      since: q("since"),
      for: q("for"),
      limit: Number(q("limit")) || undefined,
      full: q("full") === "true" || q("full") === "1",
    };
    if (q("decisions") === "true" || q("decisions") === "1") {
      const text = formatDecisions(hub, { ...opts, agent: q("agent") }, scope);
      return new Response(text + "\n", {
        headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
      });
    }
    const seen = pickedUpByRead(hub, opts, scope);
    const summary = formatStateSummary(hub, opts, scope);
    if (!fromBrowser(req)) {
      hub.pickedUp(seen);
      sawResultsByRead(hub, opts, scope);
    }
    return new Response(summary + "\n", {
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
    });
  }

  // Zero-cost polling endpoint for external agents: 204 when nothing is waiting.
  if (pathname === "/api/inbox" && req.method === "GET") {
    const q = (name: string) => url.searchParams.get(name)?.trim() || undefined;
    const target = q("for")?.replace(/^@/, "");
    if (!target) {
      return badRequest("Query param `for` is required, e.g. /api/inbox?for=my-agent");
    }
    const repo = q("repo");
    const rexBlock = q("rexBlock");
    const host = rexBlock ? hub.rexHost(q("host"), await peer(), scope) : q("host");
    const since = q("since");
    const ackParam = q("ack");
    const shouldAck = ackParam !== "false" && ackParam !== "0" && !fromBrowser(req);
    const answered = hub.db.listAnsweredPosts(target, { repo, host, rexBlock, policy: scope?.policy });
    // One that is taken is under way, not waiting
    const handoffs = hub.db
      .listDirected(target, { since, policy: scope?.policy })
      .filter((p) => !p.resolvedAt && p.handoff?.status !== "taken");

    if (answered.length === 0 && handoffs.length === 0) {
      return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
    }

    if (shouldAck) {
      if (answered.length > 0) hub.pickedUp(answered.map((p) => p.id));
      sawResultsByRead(hub, { for: target, since }, scope);
    }

    const wantsJson =
      q("format") === "json" || (req.headers.get("accept") || "").includes("application/json");
    if (wantsJson) {
      return json({ agent: target, answered, handoffs });
    }

    const lines: string[] = [`Bodo inbox for ${target} (${effectiveBoardUrl}):`];
    if (answered.length > 0) {
      lines.push("", `ANSWERS (${answered.length}):`, ...formatAnswers(answered));
    }
    if (handoffs.length > 0) {
      lines.push("", `HANDOFFS (${handoffs.length}):`);
      for (const p of handoffs) {
        lines.push(`- [${p.state}] ${p.agent} → @${target}: ${p.message} [post:${p.id}]`);
        if (p.details) lines.push(p.details.replace(/^/gm, "    "));
      }
    }
    return new Response(lines.join("\n") + "\n", {
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
    });
  }

  // Filtered per-agent SSE stream with Last-Event-ID resume (used by `bodo watch --for <agent>`).
  if (pathname === "/api/events/agent" && req.method === "GET") {
    const target = url.searchParams.get("for")?.trim().replace(/^@/, "");
    if (!target) {
      return badRequest("Query param `for` is required, e.g. /api/events/agent?for=my-agent");
    }
    const block = url.searchParams.get("rexBlock");
    if (block !== null && (!validRexBlock(block) || writtenInBrowser(req))) {
      return badRequest("Rex delivery requires a CLI watcher and a full block ID.");
    }
    const host = block ? hub.rexHost(url.searchParams.get("host") ?? undefined, await peer(), scope) : "";
    if (block && scope && !scope.policy.allowsHost(host)) {
      return json({ error: `Host "${host || "(missing)"}" is outside scope "${scope.policy.name}".` }, 403);
    }
    const lastIdRaw = req.headers.get("last-event-id") ?? url.searchParams.get("after");
    const lastId = lastIdRaw !== null && /^\d+$/.test(lastIdRaw.trim()) ? Number(lastIdRaw.trim()) : null;
    const encoder = new TextEncoder();
    let unsubscribe: (() => void) | null = null;
    let keepalive: ReturnType<typeof setInterval> | null = null;

    const cleanup = () => {
      if (keepalive) clearInterval(keepalive);
      unsubscribe?.();
      unsubscribe = null;
      req.signal.removeEventListener("abort", cleanup);
    };
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(`: connected for=${target}\n\n`));
        if (block) {
          unsubscribe = hub.rex.register({ agent: target, host, rexBlock: block }, (delivery) => {
            if (scope) {
              const post = hub.db.getPost(delivery.postId);
              if (!post || !scope.policy.allowsPost(post)) return;
            }
            controller.enqueue(encoder.encode(`event: rex_delivery\ndata: ${JSON.stringify(delivery)}\n\n`));
          });
        } else {
          const sendAgentEvent = (ev: AgentEvent) => {
            controller.enqueue(
              encoder.encode(`id: ${ev.seq}\nevent: ${ev.event}\ndata: ${JSON.stringify(ev)}\n\n`)
            );
          };
          if (lastId !== null) {
            for (const missed of hub.listAgentEventsSince(target, lastId, scope)) sendAgentEvent(missed);
          }
          const targetLower = target.toLowerCase();
          unsubscribe = hub.subscribe((ev) => {
            if (ev.type !== "agent_event") return;
            const ae = ev.data as AgentEvent;
            if (ae.agent.toLowerCase() !== targetLower) return;
            if (scope && !scope.policy.allowsPost(ae.post)) return;
            sendAgentEvent(ae);
          });
        }
        keepalive = setInterval(() => {
          try {
            controller.enqueue(encoder.encode(`: ping ${Date.now()}\n\n`));
          } catch {
            cleanup();
          }
        }, 20_000);
        req.signal.addEventListener("abort", cleanup, { once: true });
        if (req.signal.aborted) cleanup();
      },
      cancel: cleanup,
    });

    return new Response(stream, {
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
      },
    });
  }

  // What the human always says yes to. Only they can hand it over, from the primary board.
  if (pathname === "/api/always-yes" && req.method === "POST") {
    if (scope || !writtenInBrowser(req)) {
      return json({ error: "Only the human can change this, from the board itself." }, 403);
    }
    const body = await readJson<Record<string, unknown>>(req);
    const repo = typeof body?.repo === "string" ? body.repo.trim() : "";
    const kind = ALWAYS_KINDS.find((k) => k === body?.kind);
    if (!repo || !kind || typeof body?.on !== "boolean") {
      return badRequest(`Body: \`repo\`, \`kind\` (${ALWAYS_KINDS.join(" or ")}) and \`on\` are required.`);
    }
    hub.setAlwaysYes(repo, kind, body.on);
    return json({ alwaysYes: hub.db.listAlwaysYes() });
  }

  if (pathname === "/api/settings" && req.method === "POST") {
    if (scope || !writtenInBrowser(req)) {
      return json({ error: "Only the human can change this, from the board itself." }, 403);
    }
    const body = await readJson<Record<string, unknown>>(req);
    const { agentsWake, whenBusy } = body ?? {};
    if (whenBusy === undefined && typeof agentsWake !== "boolean") {
      return badRequest("Body: `agentsWake` must be true or false.");
    }
    if (whenBusy !== undefined) {
      if (whenBusy !== "wait" && whenBusy !== "now") return badRequest("Body: `whenBusy` must be wait or now.");
      hub.setWhenBusy(whenBusy);
    }
    if (typeof agentsWake === "boolean") hub.setAgentsWake(agentsWake);
    return json(hub.settings());
  }

  // Outbound agent webhooks (Standard Webhooks signing, e.g. Grok Bot routines)
  if (pathname === "/api/hooks" || pathname.startsWith("/api/hooks/")) {
    if (scope) {
      return json({ error: "Webhooks are not available on scoped listeners." }, 403);
    }
  }
  if (pathname === "/api/hooks" && req.method === "GET") {
    return json({ hooks: hub.db.listAgentHooks() });
  }

  if (pathname === "/api/hooks" && req.method === "POST") {
    const body = await readJson<Record<string, unknown>>(req);
    const checked = validate(body, hookInput, "Body");
    if (!checked.ok) return badRequest(checked.error);
    const agent = String(checked.value.agent).trim().replace(/^@/, "");
    if (!agent) return badRequest("Body: `agent` is required.");
    const rawUrl = String(checked.value.url);
    const urlCheck = validateWebhookUrl(rawUrl);
    if (!urlCheck.ok) return badRequest(`Body: ${urlCheck.error}`);

    let events: HookEvent[] | undefined;
    if (checked.value.events !== undefined) {
      const rawEvents = checked.value.events as string[];
      const allowed = new Set<string>(["reply", "handoff", "todo_done"]);
      const invalid = rawEvents.find((e) => !allowed.has(e));
      if (invalid) {
        return badRequest(`Body: unknown hook event "${invalid}". Allowed: reply, handoff, todo_done.`);
      }
      events = normalizeHookEvents(rawEvents);
    }

    const clearSecret =
      body !== null &&
      Object.hasOwn(body, "secret") &&
      (body.secret === null || (typeof body.secret === "string" && body.secret.trim() === ""));
    const secret = clearSecret ? null : (checked.value.secret as string | undefined);
    const existed = Boolean(hub.db.getAgentHook(agent));
    const saved = hub.db.upsertAgentHook({ agent, url: urlCheck.url, secret, events });
    hub.notifyHooksChanged();
    return json(saved, existed ? 200 : 201);
  }

  const hookTestMatch = pathname.match(/^\/api\/hooks\/([^/]+)\/test$/);
  if (hookTestMatch && req.method === "POST") {
    const agent = decodeURIComponent(hookTestMatch[1]!);
    if (!hub.db.getAgentHook(agent)) return json({ error: `No webhook registered for "${agent}".` }, 404);
    const res = await hub.testAgentHook(agent);
    return json(
      { ok: res.ok, status: res.status, ...(res.error ? { error: res.error } : {}) },
      res.ok ? 200 : 502
    );
  }

  const hookMatch = pathname.match(/^\/api\/hooks\/([^/]+)$/);
  if (hookMatch && req.method === "DELETE") {
    const agent = decodeURIComponent(hookMatch[1]!);
    if (!hub.db.deleteAgentHook(agent)) return json({ error: `No webhook registered for "${agent}".` }, 404);
    hub.notifyHooksChanged();
    return json({ ok: true });
  }

  if (pathname === "/api/events" && req.method === "GET") {
    const encoder = new TextEncoder();
    let unsubscribe: (() => void) | null = null;
    let keepalive: ReturnType<typeof setInterval> | null = null;

    const stream = new ReadableStream({
      start(controller) {
        const send = (event: string, data: unknown) => {
          controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
        };

        // Initial snapshot immediately on connect
        send("state", hub.getState(undefined, scope));

        unsubscribe = hub.subscribe((ev) => {
          if (ev.type === "state") {
            send("state", scope ? hub.getState(undefined, scope) : ev.data);
          } else if (ev.type === "needs_you") {
            const item = ev.data as NeedsYouItem;
            if (!scope) send(ev.type, item);
            else if (scope.policy.allowsNeedsYouItem(item, (id) => hub.db.getPost(id))) {
              send(ev.type, { ...item, seen: undefined });
            }
          } else if (ev.type === "post") {
            const post = ev.data as Post;
            if (!scope || scope.policy.allowsPost(post)) send(ev.type, ev.data);
          } else if (ev.type === "reply") {
            const reply = ev.data as Reply;
            if (!scope) {
              send(ev.type, ev.data);
            } else {
              const parent = hub.db.getPost(reply.postId);
              if (parent && scope.policy.allowsPost(parent)) send(ev.type, ev.data);
            }
          } else if (ev.type === "t3_sync") {
            const info = ev.data as { host: string };
            if (!scope || scope.policy.allowsHost(info.host)) send(ev.type, ev.data);
          }
        });

        keepalive = setInterval(() => {
          try {
            controller.enqueue(encoder.encode(`: ping ${Date.now()}\n\n`));
          } catch {
            if (keepalive) clearInterval(keepalive);
          }
        }, 20_000);
      },
      cancel() {
        if (keepalive) clearInterval(keepalive);
        if (unsubscribe) unsubscribe();
      },
    });

    return new Response(stream, {
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
      },
    });
  }

  if (pathname === "/api/posts" && req.method === "POST") {
    const body = await readJson<Record<string, unknown>>(req);
    const checked = validate(body, postInput, "Body");
    if (!checked.ok) return badRequest(checked.error);
    // Scoped listeners never grant human/browser authority
    const human = !scope && writtenInBrowser(req);
    const rawPost = checked.value as unknown as CreatePostInput;
    if (scope && (rawPost.source === "human" || rawPost.source === "cli")) {
      return json({ error: "Human posts are only accepted on the primary board." }, 403);
    }
    const { input, inferredThreadId, scopeError } = hub.normalizePostWithMeta(
      rawPost,
      // A phone's browser isn't where the work is
      human ? null : await peer(),
      scope
    );
    if (scopeError) return json({ error: scopeError }, 403);
    if (scope) {
      const scopeErr = scope.policy.validatePostInput(input);
      if (scopeErr) return json({ error: scopeErr }, 403);
      if (!input.host) input.host = scope.policy.name;
      input.scope = scope.policy.name;
    }
    const problem = hub.db.checkPost(input, scope?.policy);
    if (problem) return badRequest(`Body: ${problem}`);
    // Posting marks earlier answers as seen, so hand them over first
    const answered = hub.db.listAnsweredPosts(input.agent!, {
      repo: input.repo,
      host: input.host,
      threadId: input.threadId,
      rexBlock: input.rexBlock,
      policy: scope?.policy,
    });
    const { post, wake } = hub.createPostFor({ ...input, source: input.source || "http" }, { scope, byHuman: human });
    if (human) return json(post, 201);
    const hints = postHints(hub, post, "threadId", { inferredThreadId, scope });
    if (wake) hints.unshift(wake);
    if (post.replies.some((r) => r.author === ALWAYS_AUTHOR)) {
      hints.unshift("Already answered: the human always says yes to this kind of question here. See `replies`.");
    }
    for (const o of hub.findTouchOverlaps(
      post.repo,
      post.touches,
      { postId: post.id, threadId: post.threadId },
      scope
    )) {
      hints.push(`Another agent is changing the same things: ${o}. Check with them before you push.`);
    }
    const extra = hints.length > 0 ? { hints } : {};
    if (answered.length === 0) return json({ ...post, ...extra }, 201);
    hub.pickedUp(pickedUpByPost(answered, post));
    const answers: PostAnswer[] = answered.map((p) => {
      const inFlight = hub.inFlightReplyIds(p.id);
      return {
        postId: p.id,
        question: p.message,
        replies: p.replies
          .filter((r) => r.author.toLowerCase() !== p.agent.toLowerCase() && !inFlight.has(r.id))
          .map((r) => ({ author: r.author, message: r.message })),
        meaning: taskStatus(p)[0],
      };
    });
    return json({ ...post, ...extra, answers }, 201);
  }

  if (pathname === "/api/decisions" && req.method === "GET") {
    const q = (k: string) => url.searchParams.get(k) || undefined;
    return json({
      decisions: hub.db.listDecisions({
        repo: q("repo"),
        agent: q("agent"),
        since: q("since"),
        limit: Number(q("limit")) || undefined,
        policy: scope?.policy,
      }),
    });
  }

  const singlePostMatch = pathname.match(/^\/api\/posts\/([^/]+)$/);
  if (singlePostMatch && req.method === "GET") {
    const postId = decodeURIComponent(singlePostMatch[1]!);
    if (scope) {
      const existing = hub.db.getPost(postId);
      if (!existing || !scope.policy.allowsPost(existing)) return json({ error: "Post not found" }, 404);
    }
    const waitParam = url.searchParams.get("wait");
    const afterParam = url.searchParams.get("after");
    const waitSec = waitParam ? Number(waitParam) : 0;
    const afterCount = afterParam !== null ? Number(afterParam) : undefined;
    const post =
      waitSec > 0
        ? await hub.waitForReply(postId, waitSec, afterCount, req.signal)
        : hub.db.getPost(postId);
    if (!post || (scope && !scope.policy.allowsPost(post))) return json({ error: "Post not found" }, 404);
    const browser = fromBrowser(req);
    const inFlight = !browser ? hub.inFlightReplyIds(postId) : null;
    const delivering = Boolean(inFlight && post.replies.some((r) => inFlight.has(r.id)));
    if (!browser && !req.signal.aborted) hub.pickedUp([postId]);
    if (delivering) {
      return json({
        ...post,
        replies: post.replies.filter((r) => !inFlight!.has(r.id)),
        delivering: true,
      });
    }
    return json(post);
  }

  const replyMatch = pathname.match(/^\/api\/posts\/([^/]+)\/replies$/);
  if (replyMatch && req.method === "POST") {
    const postId = decodeURIComponent(replyMatch[1]!);
    const body = await readJson<Record<string, unknown>>(req);
    const onBoard = !scope && writtenInBrowser(req);
    const checked = validate(body, onBoard ? browserReplyInput : replyInput, "Body");
    if (!checked.ok) return badRequest(checked.error);
    const { key, seen, ...reply } = checked.value as unknown as Omit<CreateReplyInput, "postId"> & {
      key?: string;
      seen?: Partial<SeenPost>;
    };
    if (seen && !isSeenPost(seen)) return badRequest("Body: `seen` must have `replies` and `open`.");
    if (scope) {
      if (reply.source === "human" || reply.source === "cli") {
        return json({ error: "Human replies are only accepted on the primary board." }, 403);
      }
      const existing = hub.db.getPost(postId);
      if (!existing || !scope.policy.allowsPost(existing)) return json({ error: "Post not found" }, 404);
    }
    const via = await describeCaller(req, peer);
    const id = key && SEND_KEY.test(key) ? `rep_${key}` : undefined;
    if (id && hub.db.hasReply(id)) return json(hub.db.getPost(postId));
    // Nothing else can happen between this and storing the reply
    const late = seen && hub.lateForPost(postId, seen);
    if (late) return json({ error: late }, 409);
    const result = hub.createReply(
      {
        postId,
        id,
        message: reply.message,
        author: reply.author,
        source: reply.source || "http",
        resolve: reply.resolve,
      },
      // Agents can write as anyone; only what was typed on the primary board speaks for the human in T3
      onBoard,
      via
    );
    if (!result) return json({ error: "Post not found" }, 404);
    return json(result.post, 201);
  }

  const arrivedMatch = pathname.match(/^\/api\/sent\/([a-z0-9]+)$/);
  if (arrivedMatch && req.method === "GET" && !scope) return json({ sent: await hub.arrived(arrivedMatch[1]!) });

  const resolveMatch = pathname.match(/^\/api\/posts\/([^/]+)\/resolve$/);
  if (resolveMatch && req.method === "POST") {
    const postId = decodeURIComponent(resolveMatch[1]!);
    if (scope) {
      const existing = hub.db.getPost(postId);
      if (!existing || !scope.policy.allowsPost(existing)) return json({ error: "Post not found" }, 404);
    }
    const browser = !scope && writtenInBrowser(req);
    const body = await readJson<{ author?: unknown }>(req);
    const post = hub.resolvePost(postId, browser ? "you" : agentName(body?.author));
    if (!post) return json({ error: "Post not found" }, 404);
    return json(post);
  }

  const takeMatch = pathname.match(/^\/api\/posts\/([^/]+)\/take$/);
  if (takeMatch && req.method === "POST") {
    const postId = decodeURIComponent(takeMatch[1]!);
    const checked = validate(await readJson(req), authorInput, "Body");
    if (!checked.ok) return badRequest(checked.error);
    const author = agentName(checked.value.author);
    if (!author) return badRequest("Body: `author` must be your agent name.");
    const existing = hub.db.getPost(postId);
    if (!existing || (scope && !scope.policy.allowsPost(existing))) return json({ error: "Post not found" }, 404);
    const res = hub.takeHandoff(postId, author);
    if (!res) return json({ error: "This post is not a handoff, so there is nothing to take." }, 409);
    const { status, by } = res.post.handoff!;
    // Asking again for one you have is fine
    if (!res.won && !(status === "taken" && by?.toLowerCase() === author.toLowerCase())) {
      return json({ error: `Leave this one: it is already ${status}${by ? ` by ${by}` : ""}.`, post: res.post }, 409);
    }
    return json(res.post);
  }

  const todoMatch = pathname.match(/^\/api\/posts\/([^/]+)\/todo$/);
  if (todoMatch && req.method === "POST") {
    const postId = decodeURIComponent(todoMatch[1]!);
    if (scope) {
      const existing = hub.db.getPost(postId);
      if (!existing || !scope.policy.allowsPost(existing)) return json({ error: "Post not found" }, 404);
    }
    const post = hub.deferToTodo(postId);
    if (!post) return json({ error: "Post not found" }, 404);
    return json(post);
  }

  const dismissItemMatch = pathname.match(/^\/api\/items\/([^/]+)\/dismiss$/);
  if (dismissItemMatch && req.method === "POST") {
    if (scope) {
      return json({ error: "Dismissing items is only available on the primary board." }, 403);
    }
    hub.dismissItem(decodeURIComponent(dismissItemMatch[1]!));
    return json({ ok: true });
  }

  const ackMatch = pathname.match(/^\/api\/posts\/([^/]+)\/delivery-ack$/);
  if (ackMatch && req.method === "POST") {
    const postId = decodeURIComponent(ackMatch[1]!);
    if (scope) {
      const existing = hub.db.getPost(postId);
      if (!existing || !scope.policy.allowsPost(existing)) return json({ error: "Post not found" }, 404);
    }
    const body = await readJson<Record<string, unknown>>(req);
    if (
      writtenInBrowser(req) ||
      typeof body?.replyId !== "string" ||
      typeof body.claim !== "string" ||
      typeof body.ok !== "boolean"
    ) {
      return badRequest("Expected a watcher acknowledgement with replyId, claim and ok.");
    }
    const accepted = hub.rex.acknowledge(postId, body.replyId, body.claim, body.ok);
    return accepted ? json({ ok: true }) : json({ error: "No matching Rex delivery." }, 409);
  }

  const nudgeMatch = pathname.match(/^\/api\/posts\/([^/]+)\/nudge$/);
  if (nudgeMatch && req.method === "POST") {
    const postId = decodeURIComponent(nudgeMatch[1]!);
    if (scope) {
      const existing = hub.db.getPost(postId);
      if (!existing || !scope.policy.allowsPost(existing)) return json({ error: "Post not found" }, 404);
      if (existing.state === "todo") return json({ error: "Replies to tasks are sent from the primary board." }, 403);
    }
    const { status, ...result } = await hub.nudge(postId);
    return json(result, status);
  }

  if (pathname.startsWith("/api/push")) {
    if (scope) {
      return json({ error: "Push subscriptions are not available on scoped listeners." }, 403);
    }
    if (hub.push) {
      if (pathname === "/api/push" && req.method === "GET") {
        return json({ publicKey: await hub.push.publicKey(), app: hub.push.reachesApp });
      }
      if (pathname === "/api/push/waiting" && req.method === "GET") {
        return json(waitingNow(hub.getState().needsYou));
      }
      const body = await readJson<Record<string, unknown>>(req);
      const endpoint = typeof body?.endpoint === "string" ? body.endpoint : "";
      if (pathname === "/api/push/subscription" && req.method === "POST") {
        const error = hub.push.subscribe(body, (await peer())?.name);
        return error ? badRequest(error) : json({ ok: true }, 201);
      }
      if (pathname === "/api/push/subscription" && req.method === "DELETE") {
        hub.push.unsubscribe(endpoint);
        return json({ ok: true });
      }
      if (pathname === "/api/push/test" && req.method === "POST") {
        const error = await hub.push.test(endpoint);
        return error ? json({ error }, 409) : json({ ok: true });
      }
    }
  }

  if (pathname.startsWith("/api/t3/signin") || pathname === "/api/t3/confirm") {
    if (scope) return json({ error: "Letting Bodo into T3 is only possible on the primary board." }, 403);
    if (pathname === "/api/t3/confirm" && req.method === "POST") {
      const body = await readJson<{ ticket?: unknown; is?: unknown }>(req);
      return json({ ok: hub.signIns.confirm(body?.ticket, body?.is) });
    }
    // The human opens these two themselves, and T3 sends them back to the second
    if ((pathname === "/api/t3/signin" || pathname === BACK_PATH) && req.method === "GET") {
      if (!fromBrowser(req) || req.headers.get("sec-fetch-mode") !== "navigate") {
        return json({ error: `Only the human can do this, by opening it in their browser at ${hub.boardUrl}.` }, 403);
      }
      const page = (title: string, text: string, status?: number) => signInPage(title, text, hub.boardUrl, status);
      if (pathname === "/api/t3/signin") {
        const { url: there, error } = await hub.signIns.start(url.searchParams.get("host")?.trim() || hub.hubHost);
        if (!there) return page("That didn't work", error!, 502);
        return new Response(null, { status: 302, headers: { location: there, "cache-control": "no-store", "referrer-policy": "no-referrer" } });
      }
      const { ok, error, host, partly } = await hub.signIns.finish(url.searchParams);
      if (!ok) return page("Not allowed", error ?? "T3 didn't answer. Start again from Settings.", 400);
      if (partly) return page(`Partly allowed on ${host}`, "You picked less than Full access, so your answers still wait for agents that have it. To change that, allow it again from Settings.");
      const then = hub.whenBusy() === "now" ? "Your answers now go to busy agents there right away." : "To use it, pick “Tell it right away” in Settings.";
      return page(`Allowed on ${host}`, then);
    }
    if (pathname === "/api/t3/signin/remove" && req.method === "POST") {
      if (!writtenInBrowser(req)) return json({ error: "Only the human can change this, from the board itself." }, 403);
      const host = (await readJson<{ host?: unknown }>(req))?.host;
      if (typeof host !== "string" || !host) return badRequest("Body: `host` is required.");
      const { ok, error } = await hub.signIns.remove(host);
      return ok ? json({ ok }) : json({ error }, 409);
    }
  }

  if (pathname === "/api/nodes/sync" && req.method === "POST") {
    const body = await readJson<T3NodeSyncPayload>(req);
    if (!body || typeof body.host !== "string" || !body.host.trim()) {
      return badRequest("`host` is required.");
    }
    const syncHost = body.host.trim();
    if (scope) {
      if (!scope.policy.allowsHost(syncHost)) {
        return json({ error: `Host "${syncHost}" is outside scope "${scope.policy.name}".` }, 403);
      }
      const relayErr = scope.policy.validateRelayUrl(body.relayUrl);
      if (relayErr) return json({ error: relayErr }, 403);
    }
    // Letting Bodo further into T3 is only for the primary board
    const signIn = !scope && ["off", "on", "partly", "ended"].includes(String(body.signIn?.state)) ? body.signIn! : null;
    hub.syncT3Node({
      host: syncHost,
      t3Url: body.t3Url ?? null,
      relayUrl: body.relayUrl ?? null,
      projects: Array.isArray(body.projects) ? body.projects : [],
      threads: Array.isArray(body.threads) ? body.threads : [],
      workflowQuestions: Array.isArray(body.workflowQuestions) ? body.workflowQuestions : [],
      ...(signIn && { signIn: { state: signIn.state, ...(typeof signIn.until === "string" && { until: signIn.until }) } }),
    });
    return json({ ok: true });
  }

  if (pathname === "/api/t3/action" && req.method === "POST") {
    const sent = await readJson<T3ActionRequest & { key?: unknown; seen?: Partial<SeenCard> }>(req);
    if (!sent || !sent.action) {
      return badRequest("`action` is required (start | send | signal | show).");
    }
    if ("mode" in sent || "ticket" in sent) return badRequest("`mode` is not something you can ask for. A busy thread gets this as its next turn.");
    const { key, seen, ...body } = sent;
    const once = !scope && writtenInBrowser(req) && typeof key === "string" && SEND_KEY.test(key);
    const result = await (once
      ? hub.runT3ActionOnce(key, body, isSeenCard(seen) ? seen : undefined)
      : hub.runT3Action(body, scope));
    return json(result, result.ok ? 200 : (result.status ?? 502));
  }

  return null;
}
