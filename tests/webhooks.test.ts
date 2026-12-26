import { createHmac } from "node:crypto";
import { expect, test } from "bun:test";
import { startBoardServer } from "../src/server";
import { signStandardWebhook, validateWebhookUrl } from "../src/server/webhook";
import type { AgentHookSummary, BoardState, Post } from "../src/shared/types";

const GRACE = 40;

interface ReceivedWebhook {
  headers: Record<string, string>;
  rawBody: string;
  body: Record<string, any>;
}

function startReceiver(opts: { fail?: boolean } = {}) {
  const received: ReceivedWebhook[] = [];
  let shouldFail = opts.fail ?? false;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const rawBody = await req.text();
      const headers: Record<string, string> = {};
      req.headers.forEach((v, k) => {
        headers[k.toLowerCase()] = v;
      });
      received.push({
        headers,
        rawBody,
        body: rawBody ? JSON.parse(rawBody) : {},
      });
      if (shouldFail) return new Response("upstream error", { status: 500 });
      return new Response("ok", { status: 200 });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}/webhook`,
    received,
    setFail(v: boolean) {
      shouldFail = v;
    },
    stop() {
      server.stop(true);
    },
  };
}

function startHub() {
  const running = startBoardServer({
    port: 0,
    dbPath: ":memory:",
    hubHost: "studio",
    deliveryGraceMs: GRACE,
  });
  const base = `http://127.0.0.1:${running.server.port}`;
  const req = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
    fetch(`${base}${path}`, {
      method,
      headers: { "content-type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  return { ...running, base, req };
}

test("Standard Webhooks HMAC-SHA256 signing matches whsec_ spec", () => {
  const rawKey = Buffer.from("super-secret-signing-key-32bytes", "utf8");
  const secret = `whsec_${rawKey.toString("base64")}`;
  const body = JSON.stringify({ event: "reply", hello: "world" });
  const headers = signStandardWebhook(secret, body, {
    id: "msg_test123",
    timestamp: 1700000000,
  });

  const expected = createHmac("sha256", rawKey)
    .update(`msg_test123.1700000000.${body}`)
    .digest("base64");

  expect(headers["webhook-id"]).toBe("msg_test123");
  expect(headers["webhook-timestamp"]).toBe("1700000000");
  expect(headers["webhook-signature"]).toBe(`v1,${expected}`);

  // Raw (non-whsec_) secrets still sign cleanly with UTF-8 key bytes
  const rawHeaders = signStandardWebhook("plain-secret", body, {
    id: "msg_raw",
    timestamp: 1700000001,
  });
  const expectedRaw = createHmac("sha256", Buffer.from("plain-secret", "utf8"))
    .update(`msg_raw.1700000001.${body}`)
    .digest("base64");
  expect(rawHeaders["webhook-signature"]).toBe(`v1,${expectedRaw}`);
});

test("validateWebhookUrl allows HTTPS and loopback/tailnet HTTP, blocks unsafe targets", () => {
  expect(validateWebhookUrl("https://api.grok.com/webhooks/routine-123").ok).toBe(true);
  expect(validateWebhookUrl("http://127.0.0.1:8787/hook").ok).toBe(true);
  expect(validateWebhookUrl("http://localhost:3000/hook").ok).toBe(true);
  expect(validateWebhookUrl("http://100.67.38.82:8080/hook").ok).toBe(true);
  expect(validateWebhookUrl("http://grokbot.taile0f16.ts.net/hook").ok).toBe(true);

  expect(validateWebhookUrl("http://example.com/hook").ok).toBe(false);
  expect(validateWebhookUrl("http://169.254.169.254/latest/meta-data").ok).toBe(false);
  expect(validateWebhookUrl("https://169.254.169.254/").ok).toBe(false);
  expect(validateWebhookUrl("ftp://example.com/file").ok).toBe(false);
  expect(validateWebhookUrl("not-a-url").ok).toBe(false);
});

test("hooks CRUD, secret redaction, secret preservation, and signed test ping", async () => {
  const hub = startHub();
  const receiver = startReceiver();
  const secret = `whsec_${Buffer.from("grok-bot-key").toString("base64")}`;
  try {
    // Reject invalid URL
    const bad = await hub.req("POST", "/api/hooks", {
      agent: "studio-manager",
      url: "http://example.com/insecure",
    });
    expect(bad.status).toBe(400);

    // Create hook with secret
    const createdRes = await hub.req("POST", "/api/hooks", {
      agent: "@studio-manager",
      url: receiver.url,
      secret,
    });
    expect(createdRes.status).toBe(201);
    const created = (await createdRes.json()) as AgentHookSummary & { secret?: string };
    expect(created.agent).toBe("studio-manager");
    expect(created.hasSecret).toBe(true);
    expect(created.secret).toBeUndefined();
    expect(created.events).toEqual(["reply", "handoff", "todo_done"]);

    // Secret never leaked in /api/hooks or /api/state
    const listRes = await hub.req("GET", "/api/hooks");
    const listBody = (await listRes.json()) as { hooks: Array<AgentHookSummary & { secret?: string }> };
    expect(listBody.hooks).toHaveLength(1);
    expect(listBody.hooks[0]!.secret).toBeUndefined();

    const state = (await (await hub.req("GET", "/api/state")).json()) as BoardState;
    expect(state.hooks).toHaveLength(1);
    expect((state.hooks![0] as unknown as Record<string, unknown>).secret).toBeUndefined();

    // Update URL while omitting secret -> secret is preserved
    const updatedRes = await hub.req("POST", "/api/hooks", {
      agent: "studio-manager",
      url: `${receiver.url}?v=2`,
    });
    expect(updatedRes.status).toBe(200);
    const updated = (await updatedRes.json()) as AgentHookSummary;
    expect(updated.hasSecret).toBe(true);

    // Test ping delivers a validly signed Standard Webhooks request
    const testRes = await hub.req("POST", "/api/hooks/studio-manager/test");
    expect(testRes.status).toBe(200);
    expect(receiver.received).toHaveLength(1);
    const hit = receiver.received[0]!;
    expect(hit.body.event).toBe("test");
    expect(hit.body.agent).toBe("studio-manager");
    expect(hit.headers["webhook-id"]).toMatch(/^msg_/);
    expect(hit.headers["webhook-signature"]).toMatch(/^v1,/);

    const expectedSig = createHmac("sha256", Buffer.from("grok-bot-key"))
      .update(`${hit.headers["webhook-id"]}.${hit.headers["webhook-timestamp"]}.${hit.rawBody}`)
      .digest("base64");
    expect(hit.headers["webhook-signature"]).toBe(`v1,${expectedSig}`);

    // Explicitly clearing secret sets hasSecret to false
    const clearedRes = await hub.req("POST", "/api/hooks", {
      agent: "studio-manager",
      url: receiver.url,
      secret: "",
    });
    expect(clearedRes.status).toBe(200);
    expect(((await clearedRes.json()) as AgentHookSummary).hasSecret).toBe(false);

    // Delete hook
    expect((await hub.req("DELETE", "/api/hooks/studio-manager")).status).toBe(200);
    expect((await hub.req("DELETE", "/api/hooks/studio-manager")).status).toBe(404);
  } finally {
    receiver.stop();
    hub.stop();
  }
});

test("reply, handoff, and todo_done wake registered webhook; failures retry via nudge", async () => {
  const hub = startHub();
  const receiver = startReceiver();
  try {
    await hub.req("POST", "/api/hooks", {
      agent: "studio-manager",
      url: receiver.url,
      secret: `whsec_${Buffer.from("sm-secret").toString("base64")}`,
    });

    // 1. Reply delivery to registered agent hook
    const askPost = (await (
      await hub.req("POST", "/api/posts", {
        agent: "studio-manager",
        host: "grokbot",
        state: "needs-you",
        message: "Approve Q4 studio budget?",
        choices: ["Approve", "Hold"],
      })
    ).json()) as Post;

    await hub.req(
      "POST",
      `/api/posts/${askPost.id}/replies`,
      { message: "Approve", author: "you", source: "human", resolve: true },
      { origin: hub.base }
    );
    await Bun.sleep(GRACE * 2.5);

    const replyHits = receiver.received.filter((r) => r.body.event === "reply");
    expect(replyHits).toHaveLength(1);
    expect(replyHits[0]!.body.post.id).toBe(askPost.id);
    expect(replyHits[0]!.body.reply.message).toBe("Approve");
    expect(replyHits[0]!.body.text).toContain("Answer: Approve");
    expect(hub.db.getPost(askPost.id)!.nudgedAt).toBeTruthy();

    // 2. Failed delivery sets deliveryFailed & canNudge, then nudge succeeds once healthy
    receiver.setFail(true);
    const askPost2 = (await (
      await hub.req("POST", "/api/posts", {
        agent: "studio-manager",
        host: "grokbot",
        state: "needs-you",
        message: "Send invoice #42?",
      })
    ).json()) as Post;

    await hub.req(
      "POST",
      `/api/posts/${askPost2.id}/replies`,
      { message: "Yes send it", author: "you", source: "human", resolve: true },
      { origin: hub.base }
    );
    await Bun.sleep(GRACE * 2.5);

    const failedState = (await (await hub.req("GET", "/api/state")).json()) as BoardState;
    const failedPost = failedState.stream.find((p) => p.id === askPost2.id)!;
    expect(failedPost.deliveryFailed).toBe(true);
    expect(failedPost.canNudge).toBe(true);
    expect(failedState.hooks![0]!.lastError).toBeTruthy();

    receiver.setFail(false);
    const nudgeRes = await hub.req("POST", `/api/posts/${askPost2.id}/nudge`, {});
    expect(nudgeRes.status).toBe(200);
    const recoveredState = (await (await hub.req("GET", "/api/state")).json()) as BoardState;
    const recoveredPost = recoveredState.stream.find((p) => p.id === askPost2.id)!;
    expect(recoveredPost.deliveryFailed).toBeUndefined();
    expect(recoveredPost.nudgedAt).toBeTruthy();

    // 3. Handoff (`to: "studio-manager"`) wakes webhook immediately
    const handoffPost = (await (
      await hub.req(
        "POST",
        "/api/posts",
        {
          agent: "you",
          source: "human",
          state: "note",
          to: "studio-manager",
          message: "Prep Monday calendar summary",
        },
        { origin: hub.base }
      )
    ).json()) as Post;
    await Bun.sleep(40);
    const handoffHits = receiver.received.filter((r) => r.body.event === "handoff");
    expect(handoffHits).toHaveLength(1);
    expect(handoffHits[0]!.body.post.id).toBe(handoffPost.id);
    expect(handoffHits[0]!.body.text).toContain("Prep Monday calendar summary");

    // 4. "Done" on a task wakes the agent with todo_done
    const todoPost = (await (
      await hub.req("POST", "/api/posts", {
        agent: "studio-manager",
        host: "grokbot",
        state: "todo",
        message: "Sign vendor W9",
      })
    ).json()) as Post;
    await hub.req("POST", `/api/posts/${todoPost.id}/replies`, { message: "Done", author: "you", source: "human", resolve: true }, { origin: hub.base });
    await Bun.sleep(GRACE * 2.5);
    const todoHits = receiver.received.filter((r) => r.body.event === "todo_done");
    expect(todoHits).toHaveLength(1);
    expect(todoHits[0]!.body.post.id).toBe(todoPost.id);
    expect(todoHits[0]!.body.text).toContain("They did it");
  } finally {
    receiver.stop();
    hub.stop();
  }
});

test("per-post callbackUrl delivers replies without a global hook and never leaks callbackSecret", async () => {
  const hub = startHub();
  const receiver = startReceiver();
  try {
    const postRes = await hub.req("POST", "/api/posts", {
      agent: "one-off-bot",
      host: "cloud",
      state: "needs-you",
      message: "Deploy preview?",
      callbackUrl: receiver.url,
      callbackSecret: "whsec_c2VjcmV0",
    });
    expect(postRes.status).toBe(201);
    const created = (await postRes.json()) as Record<string, unknown>;
    expect(created.callbackSecret).toBeUndefined();
    expect(created.callback_secret).toBeUndefined();

    await hub.req(
      "POST",
      `/api/posts/${created.id}/replies`,
      { message: "Go for it", author: "you", source: "human", resolve: true },
      { origin: hub.base }
    );
    await Bun.sleep(GRACE * 2.5);
    expect(receiver.received).toHaveLength(1);
    expect(receiver.received[0]!.body.event).toBe("reply");
    expect(receiver.received[0]!.headers["webhook-signature"]).toMatch(/^v1,/);
  } finally {
    receiver.stop();
    hub.stop();
  }
});

test("GET /api/events/agent streams filtered events and resumes via Last-Event-ID", async () => {
  const hub = startHub();
  try {
    const controller = new AbortController();
    const res = await fetch(`${hub.base}/api/events/agent?for=studio-manager`, {
      signal: controller.signal,
    });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();

    const readChunk = async () => {
      const { value } = await reader.read();
      return value ? decoder.decode(value) : "";
    };

    // Initial connected comment
    expect(await readChunk()).toContain("connected for=studio-manager");

    // Unrelated handoff to another agent should NOT arrive
    await hub.req("POST", "/api/posts", {
      agent: "you",
      state: "note",
      to: "codex",
      message: "Ignore me",
    });

    // Handoff to studio-manager SHOULD arrive
    const h1 = (await (
      await hub.req("POST", "/api/posts", {
        agent: "you",
        state: "note",
        to: "studio-manager",
        message: "First task",
      })
    ).json()) as Post;

    const chunk1 = await readChunk();
    expect(chunk1).toContain("event: handoff");
    expect(chunk1).toContain(h1.id);
    const idMatch = chunk1.match(/^id:\s*(\d+)/m);
    expect(idMatch).toBeTruthy();
    const lastId = idMatch![1]!;

    // Disconnect SSE client
    controller.abort();

    // Emit a second event while disconnected
    const h2 = (await (
      await hub.req("POST", "/api/posts", {
        agent: "you",
        state: "note",
        to: "studio-manager",
        message: "Missed while offline",
      })
    ).json()) as Post;

    // Reconnect with Last-Event-ID -> immediately replays h2
    const controller2 = new AbortController();
    const res2 = await fetch(`${hub.base}/api/events/agent?for=studio-manager`, {
      headers: { "last-event-id": lastId },
      signal: controller2.signal,
    });
    const reader2 = res2.body!.getReader();
    let collected = "";
    for (let i = 0; i < 3 && !collected.includes(h2.id); i++) {
      const { value } = await reader2.read();
      if (value) collected += decoder.decode(value);
    }
    expect(collected).toContain(h2.id);
    expect(collected).toContain("Missed while offline");
    expect(collected).not.toContain(h1.id);
    controller2.abort();
  } finally {
    hub.stop();
  }
});

test("GET /api/inbox returns 204 when empty, 200 with answers/handoffs, and marks picked up", async () => {
  const hub = startHub();
  try {
    // Missing `for` -> 400
    expect((await fetch(`${hub.base}/api/inbox`)).status).toBe(400);

    // Nothing waiting -> 204 No Content
    const empty = await fetch(`${hub.base}/api/inbox?for=studio-manager`);
    expect(empty.status).toBe(204);

    // Post question and reply to it
    const ask = (await (
      await hub.req("POST", "/api/posts", {
        agent: "studio-manager",
        host: "grokbot",
        state: "needs-you",
        message: "Book flight for Tuesday?",
      })
    ).json()) as Post;

    await hub.req(
      "POST",
      `/api/posts/${ask.id}/replies`,
      { message: "Yes, afternoon", author: "you", source: "human", resolve: true },
      { origin: hub.base }
    );

    // Peek without ack -> returns 200 JSON, does not mark picked up
    const peek = await fetch(`${hub.base}/api/inbox?for=studio-manager&format=json&ack=false`);
    expect(peek.status).toBe(200);
    const peekJson = (await peek.json()) as { answered: Post[]; handoffs: Post[] };
    expect(peekJson.answered).toHaveLength(1);
    expect(peekJson.answered[0]!.id).toBe(ask.id);

    // Real poll -> returns plain text and marks picked up
    const poll = await fetch(`${hub.base}/api/inbox?for=studio-manager`);
    expect(poll.status).toBe(200);
    const text = await poll.text();
    expect(text).toContain("Yes, afternoon");
    expect(text).toContain(ask.id);

    // Subsequent poll -> 204 No Content
    expect((await fetch(`${hub.base}/api/inbox?for=studio-manager`)).status).toBe(204);

    // Unresolved handoff -> returns 200 until resolved
    const handoff = (await (
      await hub.req("POST", "/api/posts", {
        agent: "claude",
        state: "note",
        to: "studio-manager",
        message: "Review updated copy",
      })
    ).json()) as Post;
    const withHandoff = await fetch(`${hub.base}/api/inbox?for=studio-manager`);
    expect(withHandoff.status).toBe(200);
    expect(await withHandoff.text()).toContain("Review updated copy");

    await hub.req("POST", `/api/posts/${handoff.id}/resolve`, {});
    expect((await fetch(`${hub.base}/api/inbox?for=studio-manager`)).status).toBe(204);
  } finally {
    hub.stop();
  }
});
