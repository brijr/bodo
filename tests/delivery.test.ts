import { png } from "./png";
import { expect, test } from "bun:test";
import { startBoardServer, type StartServerOptions } from "../src/server";
import { callerIp, PeerLookup } from "../src/server/peers";
import type { Post, RexDelivery, T3ActionRequest, T3Thread } from "../src/shared/types";

const GRACE = 40;

function start(opts: Partial<StartServerOptions> = {}) {
  const running = startBoardServer({
    port: 0, dbPath: ":memory:", hubHost: "studio", deliveryGraceMs: GRACE, ...opts,
  });
  const base = `http://127.0.0.1:${running.server.port}`;
  const http = async <T = any>(method: string, path: string, body?: unknown, headers = {}) =>
    (await (
      await fetch(`${base}${path}`, {
        method,
        headers: { "content-type": "application/json", ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    ).json()) as T;
  const mcp = async (name: string, args: Record<string, unknown>, headers = {}) =>
    (await http("POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, headers))
      .result.content[0].text as string;
  const thread = (id: string, extra: Partial<T3Thread> = {}): T3Thread => ({
    id, host: "studio", t3Url: null, projectId: "p", projectTitle: "shop", title: id, provider: "claude",
    branch: null, worktreePath: null, isSubagent: false, parentThreadId: null, runStatus: "idle",
    latestMessage: null, updatedAt: new Date().toISOString(), pullRequests: [], pendingRequests: [], ...extra,
  });
  const sync = (host: string, threads: T3Thread[], relayUrl: string | null = null) =>
    running.hub.syncT3Node({ host, t3Url: null, relayUrl, projects: [], workflowQuestions: [], threads });
  const sent: T3ActionRequest[] = [];
  const t3 = { ok: true, ms: 0 };
  running.hub.runT3Action = async (req) => {
    sent.push(req);
    await Bun.sleep(t3.ms);
    return t3.ok ? { ok: true } : { ok: false, error: "asleep" };
  };
  const ask = async (extra = {}) =>
    (await http<Post>("POST", "/api/posts", {
      agent: "claude", host: "studio", repo: "shop", state: "needs-you", message: "Ship it?", threadId: "t1", ...extra,
    })).id;
  const answer = async (id: string, message = "Yes", headers: Record<string, string> = { origin: base }) => {
    await Bun.sleep(2);
    return http("POST", `/api/posts/${id}/replies`, { message, author: "you", source: "human", resolve: true }, headers);
  };
  const post = (id: string) => running.db.getPost(id)!;
  return { ...running, base, http, mcp, thread, sync, sent, t3, ask, answer, post };
}

test("an answer goes to the thread that asked, unless its agent takes it first", async () => {
  const b = start();
  try {
    b.sync("studio", [b.thread("t1")]);
    let id = await b.ask();
    await b.answer(id);
    expect(b.sent).toHaveLength(0);
    await Bun.sleep(GRACE * 2);
    expect(b.sent).toHaveLength(1);
    expect(b.sent[0]).toMatchObject({ action: "send", host: "studio", threadId: "t1" });
    expect(b.sent[0]!.message).toStartWith(`[Bodo reply to post:${id}]`);
    expect(b.sent[0]!.message).toContain("Answer: Yes");
    expect(b.post(id).nudgedAt).toBeTruthy();

    // A second answer is sent too, and two in a row go together
    await b.answer(id, "Actually, no");
    await b.answer(id, "Wait for Friday");
    await Bun.sleep(GRACE * 2);
    expect(b.sent).toHaveLength(2);
    expect(b.sent[1]!.message).toContain("Answer: Actually, no\n\nAnswer: Wait for Friday");
    expect(b.sent[1]!.message).not.toContain("Answer: Yes");

    // Waiting on it
    id = await b.ask();
    const wait = b.mcp("bodo_reply", { post_id: id, wait_seconds: 5 });
    await Bun.sleep(20);
    await b.answer(id);
    expect(await wait).toContain("Yes");
    await Bun.sleep(GRACE * 7);
    expect(b.sent).toHaveLength(2);

    // Between two waits, it has longer to ask again
    id = await b.ask();
    await b.mcp("bodo_reply", { post_id: id, wait_seconds: 1 });
    await b.answer(id);
    await Bun.sleep(GRACE * 2);
    expect(await b.mcp("bodo_reply", { post_id: id, wait_seconds: 1 })).toContain("Yes");
    await Bun.sleep(GRACE * 5);
    expect(b.sent).toHaveLength(2);

    // Somebody else waiting isn't the asker having it
    id = await b.ask();
    const other = b.mcp("bodo_reply", { post_id: id, author: "codex", wait_seconds: 5 });
    await Bun.sleep(20);
    await b.answer(id);
    await other;
    await Bun.sleep(GRACE * 2);
    expect(b.sent).toHaveLength(3);
  } finally {
    b.stop();
  }
}, 10_000);

test("a wait whose caller hung up doesn't count as having the answer", async () => {
  const b = start();
  try {
    b.sync("studio", [b.thread("t1")]);
    const id = await b.ask();
    const gone = new AbortController();
    const wait = fetch(`${b.base}/api/posts/${id}?wait=5`, { signal: gone.signal }).catch(() => null);
    await Bun.sleep(30);
    gone.abort();
    await wait;
    await Bun.sleep(30);
    await b.answer(id);
    await Bun.sleep(GRACE * 2);
    expect(b.sent).toHaveLength(1);
  } finally {
    b.stop();
  }
});

test("only what the human typed on the board is sent to T3, and a failure leaves Nudge", async () => {
  const b = start();
  try {
    b.sync("studio", [b.thread("t1")]);
    const inStream = async (id: string) => (await b.http("GET", "/api/state")).stream.find((p: Post) => p.id === id) as Post;
    // An agent can claim to be anyone
    let id = await b.ask();
    await b.answer(id, "Yes", {});
    await b.http("POST", `/api/posts/${id}/replies`, { message: "Yes", author: "codex", resolve: true }, { origin: b.base });
    await Bun.sleep(GRACE * 2);
    // Nothing to send it to, and closing isn't an answer
    const noThread = await b.ask({ agent: "standalone", threadId: undefined });
    await b.answer(noThread);
    expect((await inStream(noThread)).canNudge).toBe(false);
    const closed = await b.ask();
    await b.http("POST", `/api/posts/${closed}/resolve`, {}, { origin: b.base });
    await Bun.sleep(GRACE * 2);
    expect(b.sent).toHaveLength(0);

    b.t3.ok = false;
    id = await b.ask();
    await b.answer(id);
    await Bun.sleep(GRACE * 2);
    expect(b.sent).toHaveLength(1);
    expect(await inStream(id)).toMatchObject({ canNudge: true, deliveryFailed: true, nudgedAt: null });
    b.t3.ok = true;
    expect(await b.http("POST", `/api/posts/${id}/nudge`)).toEqual({ ok: true });
    expect((await inStream(id)).deliveryFailed).toBeUndefined();

    // An answer that comes in while another is on its way is still sent
    b.t3.ms = GRACE * 2;
    id = await b.ask();
    await b.answer(id, "First");
    await Bun.sleep(GRACE * 1.5);
    await b.answer(id, "Second");
    await Bun.sleep(GRACE * 8);
    expect(b.sent.slice(2).map((s) => s.message!.match(/Answer: (.*)/)![1])).toEqual(["First", "Second"]);
    expect(b.post(id).nudgedAt).toBeTruthy();
  } finally {
    b.stop();
  }
});

test("posts name the machine, repo and thread they really come from", async () => {
  const peers = new PeerLookup(async () => new Map([
    ["100.64.0.1", { name: "studio", self: true }],
    ["100.64.0.2", { name: "mbp-16", self: false }],
    ["100.64.0.3", { name: "nas", self: false }],
  ]));
  const b = start({ peers });
  try {
    b.sync("studio", [b.thread("t1")]);
    b.sync("laptop", [b.thread("t2", { projectTitle: "docs" }), b.thread("thread:delegated:x")], "http://mbp-16.example.ts.net:3334");
    const from = async (ip: string | null, body = {}) => {
      const p = await b.http<Post>("POST", "/api/posts", { agent: "claude", state: "note", message: "hi", ...body }, ip ? { "x-forwarded-for": ip } : {});
      return [p.host, p.repo, p.threadId];
    };
    // Drifting names become the machine the request came from
    expect(await from("100.64.0.1", { host: "mac", repo: "brijr/gui" })).toEqual(["studio", "gui", null]);
    expect(await from("100.64.0.2", { host: "remote" })).toEqual(["laptop", null, null]);
    expect(await from("100.64.0.2")).toEqual(["laptop", null, null]);
    expect(await from("100.64.0.3")).toEqual(["nas", null, null]);
    // A client can't put itself elsewhere: the proxy adds the real caller last
    expect(await from("100.64.0.2, 100.64.0.1", { host: "mac" })).toEqual(["studio", null, null]);
    // A machine we know may be named by another one
    expect(await from("100.64.0.1", { host: "MBP-16.example.ts.net" })).toEqual(["laptop", null, null]);
    // Unknown callers are taken at their word
    expect(await from(null, { host: "mac" })).toEqual(["mac", null, null]);
    expect(await from("100.64.0.9", { host: "mac" })).toEqual(["mac", null, null]);
    expect(await from("203.0.113.5", { host: "mac" })).toEqual(["mac", null, null]);
    // The thread decides, and says which repo when the post doesn't
    expect(await from("100.64.0.1", { host: "mac", threadId: "t2" })).toEqual(["laptop", "docs", "t2"]);
    expect(await from("100.64.0.1", { threadId: "t2", repo: "api" })).toEqual(["laptop", "api", "t2"]);
    for (const written of ["[thread:t2]", "thread:t2", "t3-thread://v2/env/t2", "https://mbp.example/env/t2?x=1"]) {
      expect((await from(null, { threadId: written }))[2]).toBe("t2");
    }
    expect((await from(null, { threadId: "thread:delegated:x" }))[2]).toBe("thread:delegated:x");
    expect((await from(null, { threadId: "t3-thread://v2/env/thread%3Adelegated%3Ax" }))[2]).toBe("thread:delegated:x");
    for (const junk of ["$T3CODE_THREAD_ID", "--help"]) expect((await from(null, { threadId: junk }))[2]).toBeNull();
    // Your own note isn't work on the device you typed it on
    expect((await from("100.64.0.3", {})).at(0)).toBe("nas");
    const note = await b.http<Post>("POST", "/api/posts", { agent: "you", message: "hi" }, { origin: b.base, "x-forwarded-for": "100.64.0.3" });
    expect(note.host).toBe("studio");
    // MCP too
    const text = await b.mcp("bodo_post", { agent: "codex", host: "remote", repo: "brijr/shop", message: "hi" }, { "x-forwarded-for": "100.64.0.2" });
    expect(b.post(text.match(/post_\w+/)![0])).toMatchObject({ host: "laptop", repo: "shop" });
  } finally {
    b.stop();
  }
});

test("the caller's address is only believed from our own proxy", () => {
  const req = (xff?: string) => new Request("http://x/", { headers: xff ? { "x-forwarded-for": xff } : {} });
  expect(callerIp(req("100.64.0.2"), "127.0.0.1")).toBe("100.64.0.2");
  expect(callerIp(req("100.64.0.2"), "::ffff:127.0.0.1")).toBe("100.64.0.2");
  expect(callerIp(req("fd7a:115c:a1e0::1"), "::1")).toBe("fd7a:115c:a1e0::1");
  expect(callerIp(req("100.64.0.2"), "100.64.0.3")).toBe("100.64.0.3");
  expect(callerIp(req("100.64.0.2"), "192.0.2.1")).toBeNull();
  expect(callerIp(req("100.128.0.1"), "127.0.0.1")).toBeNull();
  expect(callerIp(req(), "127.0.0.1")).toBeNull();
});

test("peers are read once, and again for a newcomer only after a while", async () => {
  let reads = 0;
  const peers = new PeerLookup(async () => {
    reads++;
    if (reads === 1) throw new Error("no tailscale");
    return new Map([["100.64.0.1", { name: "studio", self: true }]]);
  }, 30);
  expect(await peers.find(null)).toBeNull();
  expect(await Promise.all([peers.find("100.64.0.1"), peers.find("100.64.0.1")])).toEqual([null, null]);
  expect(await peers.find("100.64.0.1")).toBeNull();
  expect(reads).toBe(1);
  await Bun.sleep(40);
  expect((await peers.find("100.64.0.1"))?.name).toBe("studio");
  await Bun.sleep(40);
  await peers.find("100.64.0.1");
  expect(reads).toBe(2);
});

test("rows end with their thread, or after hours of silence", async () => {
  const b = start();
  try {
    const rows = () => (b.db.db.query("SELECT agent FROM presence ORDER BY agent").all() as { agent: string }[]).map((r) => r.agent);
    const age = (agent: string, minutes: number) =>
      b.db.db.query("UPDATE presence SET updated_at = ?1 WHERE agent = ?2").run(new Date(Date.now() - minutes * 60_000).toISOString(), agent);
    const work = (agent: string, threadId?: string, state = "working") =>
      b.http("POST", "/api/posts", { agent, host: "studio", repo: "shop", state, message: "x", threadId });
    await work("short", "t1"); // ran and stopped between two syncs
    await work("fresh", "t2"); // just posted, T3 hasn't caught up
    await work("long", "t3"); // still running, quiet for hours
    await work("elsewhere", "t9"); // in a T3 nobody joined
    await work("old");
    await work("asking", "t1b", "needs-you");
    b.sync("studio", [b.thread("t3", { runStatus: "running" })]);
    for (const [a, m] of [["short", 5], ["long", 200], ["elsewhere", 90], ["old", 130], ["asking", 300]] as const) age(a, m);
    b.sync("studio", [b.thread("t1"), b.thread("t1b"), b.thread("t2"), b.thread("t3", { runStatus: "running" })]);
    expect(rows()).toEqual(["asking", "elsewhere", "fresh", "long"]);
    age("elsewhere", 121);
    b.sync("studio", [b.thread("t3")]);
    expect(rows()).toEqual(["asking", "fresh"]);
  } finally {
    b.stop();
  }
});

test("details travel with the post, and hints say what would have helped", async () => {
  const b = start();
  try {
    b.sync("studio", []);
    const ask = { agent: "shop-orchestrator", host: "studio", repo: "shop", state: "needs-you", message: "Ship it?", choices: ["Yes", "No"] };
    let text = await b.mcp("bodo_post", { ...ask, details: "Step 1\nStep 2" });
    expect(text).toContain("Hint: If you would pick one");
    expect(text).toContain("Hint: No `thread_id`");
    const id = text.match(/post_\w+/)![0];
    expect((await b.http("GET", "/api/state")).needsYou[0].details).toBe("Step 1\nStep 2");
    expect(await b.mcp("bodo_read", {})).toContain("[+details]");
    expect(await b.mcp("bodo_read", {})).not.toContain("Step 2");
    expect(await b.mcp("bodo_reply", { post_id: id })).toContain("Step 2");

    text = await b.mcp("bodo_post", { ...ask, recommended: "Yes", thread_id: "t1" });
    expect(text).not.toContain("Hint");
    expect(await b.mcp("bodo_post", { ...ask, recommended: "Yes", thread_id: "t1", message: "Long ".repeat(80) })).toContain("put the rest in `details`");
    for (const quiet of [{ state: "done" }, { state: "note" }, { state: "working", host: "ci" }]) {
      expect(await b.mcp("bodo_post", { agent: "shop-orchestrator", host: "studio", message: "x", ...quiet })).not.toContain("Hint");
    }
    // Over HTTP too, but not for you
    expect((await b.http("POST", "/api/posts", ask)).hints).toHaveLength(2);
    expect((await b.http("POST", "/api/posts", ask, { origin: b.base })).hints).toBeUndefined();
    const guide = await (await fetch(`${b.base}/llms.txt`)).text();
    expect(guide).toContain('"details"');
  } finally {
    b.stop();
  }
});

test("a done that waits on the human gets a warning, and a plain done does not", async () => {
  const b = start();
  try {
    const done = (message: string) =>
      b.http("POST", "/api/posts", { agent: "shop-orchestrator", host: "studio", repo: "shop", state: "done", message });
    expect((await done("PRs #155–#159 open, awaiting merge OK.")).hints[0]).toContain('"awaiting merge"');
    expect((await done("PR #446 is ready for review")).hints[0]).toContain("needs-you");
    expect((await done("Shipped. Roll out to the other pages?")).hints[0]).toContain("ends with a question");
    expect((await done("Fixed the retry backoff; tests pass.")).hints).toBeUndefined();
    expect(await b.mcp("bodo_post", { agent: "claude", state: "done", message: "Want me to merge it?" })).toContain(
      "Hint: This `done` reads like you are waiting on the human"
    );
  } finally {
    b.stop();
  }
});

test("a T3 thread that stopped on a question shows in Needs you until it is asked on the board", async () => {
  const b = start();
  try {
    const old = new Date(Date.now() - 7 * 3600_000).toISOString();
    b.sync("studio", [
      b.thread("asks", {
        runStatus: "completed",
        latestMessage: "The Button page has the new docs layout, with examples and every state for each variant and size. Preview is up. Roll it out to the other pages?",
      }),
      b.thread("finished", { runStatus: "completed", latestMessage: "Shipped, CI is green." }),
      b.thread("stale", { runStatus: "completed", latestMessage: "Merge it?", updatedAt: old }),
      b.thread("child", { runStatus: "completed", latestMessage: "Merge it?", parentThreadId: "asks" }),
      b.thread("stopped", { runStatus: "interrupted", latestMessage: "Should I keep going?" }),
    ]);
    const stops = () => b.hub.getState().needsYou.filter((i) => i.id.startsWith("t3stop:"));
    expect(stops().map((i) => i.kind === "t3-request" && i.threadId)).toEqual(["asks"]);
    expect(stops()[0]!.message).toBe("…Preview is up. Roll it out to the other pages?");

    await b.ask({ threadId: "asks", message: "Roll out the docs layout?" });
    expect(stops()).toHaveLength(0);
  } finally {
    b.stop();
  }
});

test("a question can take several answers", async () => {
  const b = start();
  try {
    const choices = ["Actions", "Forms", "Overlays"];
    const multi = await b.http<Post>("POST", "/api/posts", {
      agent: "claude", host: "studio", state: "needs-you", message: "Which pages?", choices, multiSelect: true,
    });
    expect(multi.multiSelect).toBe(true);
    expect(b.hub.getState().needsYou.find((i) => i.kind === "post" && i.postId === multi.id)).toMatchObject({ multiSelect: true });
    // Over MCP too, and never with fewer than two choices
    expect(await b.mcp("bodo_post", { agent: "claude", state: "needs-you", message: "Which?", choices, multi_select: true })).toContain("Posted");
    expect(b.db.listPosts({ limit: 1 })[0]!.multiSelect).toBe(true);
    const one = await b.http<Post>("POST", "/api/posts", {
      agent: "claude", state: "needs-you", message: "Ok?", choices: ["Yes"], multiSelect: true,
    });
    expect(one.multiSelect).toBe(false);
    expect((await b.http("POST", "/api/posts", { agent: "claude", message: "x", multiSelect: "yes" })).error).toContain("multiSelect");
  } finally {
    b.stop();
  }
});

test("agents attach uploaded screenshots to a post", async () => {
  const b = start();
  try {
    const up = async (body: BodyInit, headers: Record<string, string> = {}) =>
      (await fetch(`${b.base}/api/images`, { method: "POST", body, headers })).json() as Promise<any>;
    const shot = await up(png(1280, 800), { "content-type": "image/png" });
    expect(shot).toMatchObject({ width: 1280, height: 800 });
    expect(shot.id).toMatch(/^img_[a-f0-9]{20}$/);
    // The same picture twice is one image; a form upload works too
    const form = new FormData();
    form.set("file", new Blob([png(1280, 800)]), "shot.png");
    expect((await up(form)).id).toBe(shot.id);
    expect((await up("<svg/>")).error).toContain("PNG");

    const served = await fetch(`${b.base}/api/images/${shot.id}`);
    expect(served.headers.get("content-type")).toBe("image/png");
    expect(served.headers.get("x-content-type-options")).toBe("nosniff");

    const tall = await up(png(400, 900));
    const post = await b.http<Post>("POST", "/api/posts", {
      agent: "claude", host: "studio", state: "needs-you", message: "Look right?", images: [shot.id, tall.id],
    });
    expect(post.images).toEqual([{ id: shot.id, width: 1280, height: 800 }, { id: tall.id, width: 400, height: 900 }]);
    const item = b.hub.getState().needsYou.find((i) => i.kind === "post" && i.postId === post.id);
    expect(item).toMatchObject({ images: post.images });
    expect(b.db.listPosts({ limit: 1 })[0]!.images).toHaveLength(2);

    // An ID that was never uploaded says how to upload, over HTTP and MCP, and posts nothing
    const before = b.db.listPosts({ limit: 50 }).length;
    expect((await b.http("POST", "/api/posts", { agent: "claude", message: "x", images: ["img_nope"] })).error).toContain("/api/images");
    expect(await b.mcp("bodo_post", { agent: "claude", message: "x", images: ["shot.png"] })).toContain("/api/images");
    expect(b.db.listPosts({ limit: 50 }).length).toBe(before);
    expect(await b.mcp("bodo_post", { agent: "claude", message: "see", images: [shot.id] })).toContain("Posted");
  } finally {
    b.stop();
  }
});

test("a long-running agent finishes one task at a time by topic", async () => {
  const b = start();
  try {
    const at = { agent: "mos", host: "studio", repo: "os", branch: "main", threadId: "t9" };
    await b.http("POST", "/api/posts", { ...at, state: "working", topic: "call bar", message: "Call bar" });
    const look = await b.http<Post>("POST", "/api/posts", { ...at, state: "needs-you", topic: "call window", message: "This look?" });
    const bar = await b.http<Post>("POST", "/api/posts", { ...at, state: "needs-you", topic: "call bar", message: "Bar ok?" });
    await b.http("POST", "/api/posts", { ...at, state: "working", topic: "billing", message: "Billing" });
    // Done with one task closes only that task's question, and leaves the agent shown as working
    await b.http("POST", "/api/posts", { ...at, state: "done", topic: "call bar", message: "Call bar shipped" });
    expect(b.post(bar.id).resolvedAt).toBeTruthy();
    expect(b.post(look.id).resolvedAt).toBeNull();
    expect(b.db.listActivePresence().filter((a) => a.agent === "mos")).toHaveLength(1);
    // Done for the task it is on now ends its row
    await b.http("POST", "/api/posts", { ...at, state: "done", topic: "billing", message: "Billing done" });
    expect(b.db.listActivePresence().filter((a) => a.agent === "mos")).toHaveLength(0);
    expect(b.post(look.id).resolvedAt).toBeNull();
  } finally {
    b.stop();
  }
});

test("questions can expire or be replaced, but not be scheduled", async () => {
  const b = start();
  try {
    const base = { agent: "mos", host: "studio", repo: "os", state: "needs-you" };
    const link = await b.http<Post>("POST", "/api/posts", {
      ...base, message: "Sign in to AWS", actionUrl: "https://example.com/sso?x=1", expiresInMinutes: 10,
    });
    expect(link.actionUrl).toBe("https://example.com/sso?x=1");
    expect(b.hub.getState().needsYou.find((i) => i.kind === "post" && i.postId === link.id)).toMatchObject({ actionUrl: link.actionUrl });
    expect((await b.http("POST", "/api/posts", { ...base, message: "x", actionUrl: "javascript:alert(1)" })).error).toContain("http");

    // A new link replaces the old question, which says so
    const again = await b.http<Post>("POST", "/api/posts", { ...base, message: "New sign-in link", supersedes: link.id });
    expect(b.post(link.id)).toMatchObject({ resolvedBy: `replaced by ${again.id}` });
    expect(await b.mcp("bodo_reply", { post_id: link.id })).toContain(`replaced by ${again.id}`);
    expect((await b.http("POST", "/api/posts", { agent: "other", message: "x", supersedes: again.id })).error).toContain("your own");

    // Time runs out
    b.db.db.query("UPDATE posts SET expires_at = ?1 WHERE id = ?2").run(new Date(Date.now() - 1000).toISOString(), again.id);
    expect(b.db.tick()).toBe(true);
    expect(b.post(again.id).resolvedBy).toBe("expired");
    expect(await b.mcp("bodo_reply", { post_id: again.id })).toContain("expired");

    // A question is asked when it's needed, not held for later
    const soon = new Date(Date.now() + 3_600_000).toISOString();
    expect((await b.http("POST", "/api/posts", { ...base, message: "x", remindAt: soon })).error).toContain("when you need the answer");
    expect(await b.mcp("bodo_post", { ...base, message: "x", remind_at: soon })).toContain("when you need the answer");
    // One held before this change is on the list now
    const held = await b.http<Post>("POST", "/api/posts", { ...base, message: "Do the 7 call steps" });
    b.db.db.query("UPDATE posts SET remind_at = ?1 WHERE id = ?2").run(soon, held.id);
    expect(b.hub.getState().needsYou.some((i) => i.kind === "post" && i.postId === held.id)).toBe(true);

    // The agent closing its own question is told so
    const mine = await b.http<Post>("POST", "/api/posts", { ...base, message: "Still need this?" });
    await b.mcp("bodo_reply", { post_id: mine.id, action: "resolve", author: "mos" });
    expect(await b.mcp("bodo_reply", { post_id: mine.id })).toContain("You closed it");
  } finally {
    b.stop();
  }
});

test("agents are warned when they change the same PR or paths, whatever their branch", async () => {
  const b = start();
  try {
    await b.http("POST", "/api/posts", {
      agent: "builder", host: "studio", repo: "os", branch: "feat/a", state: "working", message: "Call UI", touches: ["PR #447", "src/call/"],
    });
    const warned = await b.mcp("bodo_post", {
      agent: "helper", host: "laptop", repo: "os", branch: "feat/b", state: "working", message: "Fixing", touches: ["#447"],
    });
    expect(warned).toContain("builder on studio is changing #447");
    const path = await b.http<any>("POST", "/api/posts", {
      agent: "helper2", host: "laptop", repo: "os", branch: "feat/c", state: "working", message: "x", touches: ["src/call/bar.tsx"],
    });
    expect(path.hints.join(" ")).toContain("src/call");
    const clear = await b.mcp("bodo_post", {
      agent: "helper3", host: "laptop", repo: "os", branch: "feat/d", state: "working", message: "x", touches: ["#12", "docs/**"],
    });
    expect(clear).not.toContain("changing");
  } finally {
    b.stop();
  }
});

test("a monitor's checks replace each other, and the human's answers can be listed", async () => {
  const b = start();
  try {
    const check = { agent: "mos-monitor", host: "studio", repo: "os", state: "note", replaceKey: "prod-check" };
    await b.http("POST", "/api/posts", { ...check, message: "Check 1 ok" });
    await b.http("POST", "/api/posts", { ...check, message: "Check 2 ok" });
    await b.mcp("bodo_post", { ...check, replaceKey: undefined, replace_key: "prod-check", message: "Check 3 ok" });
    expect(b.db.listPosts({ repo: "os" }).filter((p) => p.agent === "mos-monitor").map((p) => p.message)).toEqual(["Check 3 ok"]);

    const id = await b.ask({ agent: "mos", repo: "os", topic: "release" });
    await b.answer(id, "Fix the sentence and ship");
    const decisions = (await b.http<any>("GET", `/api/decisions?repo=os`)).decisions;
    expect(decisions).toHaveLength(1);
    expect(decisions[0]).toMatchObject({ agent: "mos", question: "Ship it?", answers: [{ message: "Fix the sentence and ship", source: "human" }] });
    const text = await b.mcp("bodo_read", { decisions: true, repo: "os" });
    expect(text).toContain("Fix the sentence and ship");
    expect(text).toContain("(human, 20");
    // The reply itself says it came from the human, and when
    expect(await b.mcp("bodo_reply", { post_id: id })).toMatch(/you \(human, 20\d\d-/);
  } finally {
    b.stop();
  }
});

test("an answer the agent already has isn't handed over again", async () => {
  const b = start();
  try {
    b.sync("studio", [b.thread("t1")]);
    const at = { agent: "claude", host: "studio", repo: "shop", thread_id: "t1" };
    // Delivered to its thread: its next post doesn't repeat it
    const id = await b.ask();
    await b.answer(id, "Ship it");
    await Bun.sleep(GRACE * 3);
    expect(b.sent).toHaveLength(1);
    expect(await b.mcp("bodo_post", { ...at, message: "Shipping" })).not.toContain("Answers to your earlier posts");

    // Not delivered: shown once, then not again
    b.t3.ok = false;
    const other = await b.ask();
    await b.answer(other, "Hold");
    expect(await b.mcp("bodo_post", { ...at, message: "Next" })).toContain("Hold");
    expect(await b.mcp("bodo_post", { ...at, message: "Again" })).not.toContain("Hold");
    expect(await b.mcp("bodo_read", { for: "claude" })).toContain("FOR claude: no new answers");

    // A question it closed itself isn't news to it
    const mine = await b.ask();
    await b.mcp("bodo_reply", { post_id: mine, action: "resolve", author: "claude" });
    expect(await b.mcp("bodo_read", { for: "claude" })).toContain("FOR claude: no new answers");
  } finally {
    b.stop();
  }
});

test("an answer being sent to T3 isn't handed over twice during the in-flight window", async () => {
  const b = start();
  try {
    b.sync("studio", [b.thread("t1")]);
    const at = { agent: "claude", host: "studio", repo: "shop", thread_id: "t1" };

    // Use a manual gate so the in-flight window is completely deterministic
    let releaseSend: (() => void) | null = null;
    let sendStarted: (() => void) | null = null;
    const waitForSendStart = () => new Promise<void>((r) => { sendStarted = r; });
    b.hub.runT3Action = async (req) => {
      b.sent.push(req);
      sendStarted?.();
      sendStarted = null;
      await new Promise<void>((r) => { releaseSend = r; });
      return b.t3.ok ? { ok: true } : { ok: false, error: "asleep" };
    };

    // 1. Concurrent bodo_read, GET /api/read, bodo_post, POST /api/posts, bodo_reply, and GET /api/posts/:id
    //    all skip the in-flight answer while it is being sent to T3
    let started = waitForSendStart();
    const id = await b.ask();
    await b.answer(id, "New fax number");
    await started;

    const mcpRead = await b.mcp("bodo_read", { for: "claude", repo: "shop" });
    expect(mcpRead).toContain("FOR claude: no new answers");
    expect(mcpRead).not.toContain("New fax number");
    expect(mcpRead).toContain("delivering answer to your T3 thread");

    const httpRead = await (await fetch(`${b.base}/api/read?for=claude&repo=shop`)).text();
    expect(httpRead).toContain("FOR claude: no new answers");
    expect(httpRead).not.toContain("New fax number");

    const mcpPost = await b.mcp("bodo_post", { ...at, state: "working", message: "Checking in" });
    expect(mcpPost).not.toContain("Answers to your earlier posts");
    expect(mcpPost).not.toContain("New fax number");

    const httpPost = await b.http<any>("POST", "/api/posts", {
      agent: "claude", host: "studio", repo: "shop", threadId: "t1", state: "working", message: "Still going",
    });
    expect(httpPost.answers).toBeUndefined();

    const mcpReply = await b.mcp("bodo_reply", { post_id: id });
    expect(mcpReply).not.toContain("New fax number");
    expect(mcpReply).toContain("being delivered to your T3 thread (t1)");

    const mcpReplyWait = await b.mcp("bodo_reply", { post_id: id, wait_seconds: 5 });
    expect(mcpReplyWait).not.toContain("New fax number");
    expect(mcpReplyWait).toContain("being delivered to your T3 thread (t1)");

    const httpPostGet = await b.http<Post>("GET", `/api/posts/${id}`);
    expect(httpPostGet.delivering).toBe(true);
    expect(httpPostGet.replies).toEqual([]);

    // Another agent and a browser still see the reply normally during the in-flight window
    expect(await b.mcp("bodo_reply", { post_id: id, author: "codex" })).toContain("New fax number");
    const browserGet = await b.http<Post>("GET", `/api/posts/${id}`, undefined, { "sec-fetch-site": "same-origin" });
    expect(browserGet.delivering).toBeUndefined();
    expect(browserGet.replies.map((r) => r.message)).toEqual(["New fax number"]);

    // Finish the T3 send: only 1 send happened, and post-delivery confirmation works cleanly
    releaseSend!();
    await Bun.sleep(20);
    expect(b.sent).toHaveLength(1);
    expect(b.sent[0]!.message).toContain("Answer: New fax number");
    expect(b.post(id).pickup).toBe("picked-up");
    expect(b.post(id).nudgedAt).toBeTruthy();

    const confirmed = await b.mcp("bodo_reply", { post_id: id });
    expect(confirmed).toContain("New fax number");
    expect(confirmed).toContain("This is resolved.");
    const confirmedHttp = await b.http<Post>("GET", `/api/posts/${id}`);
    expect(confirmedHttp.delivering).toBeUndefined();
    expect(confirmedHttp.replies.map((r) => r.message)).toEqual(["New fax number"]);
    expect(await b.mcp("bodo_read", { for: "claude", repo: "shop" })).toContain("FOR claude: no new answers");

    // 2. If the T3 send fails (even after an in-flight read/post), the claim is released so
    //    the answer goes back to waiting and can be picked up or retried
    b.t3.ok = false;
    started = waitForSendStart();
    const failId = await b.ask({ message: "Deploy now?" });
    await b.answer(failId, "Hold off");
    await started;

    // Agent posts & reads while the doomed send is in flight — neither claims/hides the answer permanently
    expect(await b.mcp("bodo_post", { ...at, state: "working", message: "Mid-send work" })).not.toContain("Hold off");
    expect(await b.mcp("bodo_reply", { post_id: failId })).not.toContain("Hold off");

    releaseSend!();
    await Bun.sleep(20);
    expect(b.post(failId).pickup).toBe("waiting");
    expect(b.post(failId).nudgedAt).toBeNull();

    // Subsequent bodo_read picks up the answer cleanly
    const recovered = await b.mcp("bodo_read", { for: "claude", repo: "shop" });
    expect(recovered).toContain("ANSWERS TO YOUR POSTS");
    expect(recovered).toContain("Hold off");
    expect(b.post(failId).pickup).toBe("picked-up");

    // If runT3Action throws, the claim is released too and bodo_post recovers the answer
    const origRun = b.hub.runT3Action;
    b.hub.runT3Action = async (req) => {
      b.sent.push(req);
      sendStarted?.();
      sendStarted = null;
      await new Promise<void>((r) => { releaseSend = r; });
      throw new Error("boom");
    };
    started = waitForSendStart();
    const throwId = await b.ask({ message: "Ship hotfix?" });
    await b.answer(throwId, "Yes, ASAP");
    await started;
    releaseSend!();
    await Bun.sleep(20);
    expect(b.post(throwId).pickup).toBe("waiting");
    const recoveredPost = await b.mcp("bodo_post", { ...at, state: "working", message: "After crash" });
    expect(recoveredPost).toContain("Yes, ASAP");
    expect(b.post(throwId).pickup).toBe("picked-up");
    b.hub.runT3Action = origRun;

    // And a failed send can also be retried via manual nudge
    started = waitForSendStart();
    const retryId = await b.ask({ message: "Retry me?" });
    await b.answer(retryId, "Go ahead");
    await started;
    releaseSend!();
    await Bun.sleep(20);
    expect(b.post(retryId).pickup).toBe("waiting");

    b.t3.ok = true;
    started = waitForSendStart();
    const nudgePromise = b.http("POST", `/api/posts/${retryId}/nudge`);
    await started;
    releaseSend!();
    expect(await nudgePromise).toEqual({ ok: true });
    expect(b.post(retryId).pickup).toBe("picked-up");
    expect(b.post(retryId).nudgedAt).toBeTruthy();

    // 3. A second human answer arriving during an in-flight send is still readable/delivered
    //    without repeating the first in-flight answer
    started = waitForSendStart();
    const multiId = await b.ask({ message: "Which region?" });
    await b.answer(multiId, "us-east");
    await started;

    // Second answer arrives while "us-east" is still in flight
    await b.answer(multiId, "actually eu-west");
    const midRead = await b.mcp("bodo_reply", { post_id: multiId });
    expect(midRead).toContain("actually eu-west");
    expect(midRead).not.toContain("us-east");
    expect(b.post(multiId).pickup).toBe("picked-up");

    // Finish the first send: the second answer was already picked up, so it is not sent again
    const sentBefore = b.sent.length;
    releaseSend!();
    await Bun.sleep(GRACE * 4);
    expect(b.sent).toHaveLength(sentBefore);
    expect(await b.mcp("bodo_reply", { post_id: multiId })).toContain("us-east");
    expect(await b.mcp("bodo_reply", { post_id: multiId })).toContain("actually eu-west");
  } finally {
    b.stop();
  }
});

test("safe thread_id inference from unique active presence or single unambiguous live T3 thread", async () => {
  const b = start();
  try {
    // 1. Step 1: inferred from a unique active presence row when omitted on needs-you
    b.sync("studio", [b.thread("t-pres", { runStatus: "idle" })]);
    await b.mcp("bodo_post", {
      agent: "claude",
      host: "studio",
      repo: "shop",
      branch: "feat/a",
      state: "working",
      thread_id: "t-pres",
      message: "Starting feature A",
    });

    const inferredMcp = await b.mcp("bodo_post", {
      agent: "claude",
      host: "studio",
      repo: "shop",
      state: "needs-you",
      message: "Approve feature A?",
      choices: ["Yes", "No"],
      recommended: "Yes",
    });
    const inferredMcpId = inferredMcp.match(/post_\w+/)![0];
    expect(b.post(inferredMcpId).threadId).toBe("t-pres");
    expect(inferredMcp).toContain(
      "Hint: Inferred `thread_id` (t-pres) from your running T3 thread. Pass $T3CODE_THREAD_ID directly next time so answers always reach you."
    );

    // HTTP also infers and reports `threadId` in hint
    const inferredHttp = await b.http<Post & { hints?: string[] }>("POST", "/api/posts", {
      agent: "claude",
      host: "studio",
      repo: "shop",
      state: "blocked",
      message: "Need token",
    });
    expect(inferredHttp.threadId).toBe("t-pres");
    expect(inferredHttp.hints).toContain(
      "Inferred `threadId` (t-pres) from your running T3 thread. Pass $T3CODE_THREAD_ID directly next time so answers always reach you."
    );

    // Two distinct active presence threads on the same host+repo -> ambiguous without branch, unambiguous with branch
    await b.mcp("bodo_post", {
      agent: "claude",
      host: "studio",
      repo: "shop",
      branch: "feat/b",
      state: "working",
      thread_id: "t-pres-2",
      message: "Starting feature B",
    });
    const ambiguousPres = await b.http<Post>("POST", "/api/posts", {
      agent: "claude",
      host: "studio",
      repo: "shop",
      state: "needs-you",
      message: "Which one?",
    });
    expect(ambiguousPres.threadId).toBeNull();

    const narrowedPres = await b.http<Post>("POST", "/api/posts", {
      agent: "claude",
      host: "studio",
      repo: "shop",
      branch: "feat/b",
      state: "needs-you",
      message: "Approve B?",
    });
    expect(narrowedPres.threadId).toBe("t-pres-2");

    // 2. Step 2: inferred from a single unambiguous live top-level T3 thread on an online node
    b.sync("studio", [
      b.thread("t-live-claude", {
        projectTitle: "bodo",
        provider: "claudeAgent",
        branch: "feat/x",
        runStatus: "running",
      }),
      b.thread("t-subagent", {
        projectTitle: "bodo",
        provider: "claudeAgent",
        branch: "feat/x",
        runStatus: "running",
        isSubagent: true,
      }),
      b.thread("t-idle", {
        projectTitle: "bodo",
        provider: "claudeAgent",
        branch: "feat/x",
        runStatus: "completed",
      }),
      b.thread("t-live-codex", {
        projectTitle: "bodo",
        provider: "codex",
        branch: "feat/y",
        runStatus: "running",
      }),
    ]);

    // Provider narrowing: claude-code matches only claudeAgent (ignoring subagent & completed)
    const byProvider = await b.mcp("bodo_post", {
      agent: "claude-code",
      host: "studio",
      repo: "brijr/bodo",
      state: "needs-you",
      message: "Ready to merge?",
      choices: ["Merge", "Hold"],
      recommended: "Merge",
    });
    const byProviderId = byProvider.match(/post_\w+/)![0];
    expect(b.post(byProviderId).threadId).toBe("t-live-claude");
    expect(byProvider).toContain("Inferred `thread_id` (t-live-claude)");

    // Custom agent name is NOT filtered by provider: 2 live threads on bodo -> ambiguous (null)
    const ambiguousTwoLive = await b.http<Post>("POST", "/api/posts", {
      agent: "mos-orchestrator",
      host: "studio",
      repo: "bodo",
      state: "needs-you",
      message: "Ambiguous across 2 live threads",
    });
    expect(ambiguousTwoLive.threadId).toBeNull();

    // Custom agent name narrowed by branch -> unambiguous single live thread
    const narrowedBranch = await b.http<Post>("POST", "/api/posts", {
      agent: "mos-orchestrator",
      host: "studio",
      repo: "bodo",
      branch: "feat/y",
      state: "needs-you",
      message: "Branch narrows to codex thread",
    });
    expect(narrowedBranch.threadId).toBe("t-live-codex");

    // Two live threads matching same provider + repo + no branch -> NEVER guess
    b.sync("studio", [
      b.thread("t-c1", { projectTitle: "gui", provider: "claudeAgent", branch: "main", runStatus: "running" }),
      b.thread("t-c2", { projectTitle: "gui", provider: "claudeAgent", branch: "main", runStatus: "waiting" }),
    ]);
    const twoSame = await b.http<Post>("POST", "/api/posts", {
      agent: "claude",
      host: "studio",
      repo: "gui",
      branch: "main",
      state: "needs-you",
      message: "Ambiguous pair",
    });
    expect(twoSame.threadId).toBeNull();

    // Offline node is not used for Step 2 inference
    b.sync("laptop", [
      b.thread("t-offline", { host: "laptop", projectTitle: "docs", provider: "codex", runStatus: "running" }),
    ]);
    b.db.db
      .query("UPDATE t3_nodes SET synced_at = ?1 WHERE host = ?2")
      .run(new Date(Date.now() - 120_000).toISOString(), "laptop");
    const offlinePost = await b.http<Post>("POST", "/api/posts", {
      agent: "codex",
      host: "laptop",
      repo: "docs",
      state: "needs-you",
      message: "Offline node should not infer",
    });
    expect(offlinePost.threadId).toBeNull();
  } finally {
    b.stop();
  }
});

test("bodo_read and /api/read return compact output by default and full output with full=true", async () => {
  const b = start();
  try {
    b.sync("studio", [
      b.thread("t-active", { projectTitle: "shop", runStatus: "running", title: "Live work" }),
      b.thread("t-recent", { projectTitle: "shop", runStatus: "completed", title: "Old finished thread" }),
    ]);

    // An answered question for claude (ANSWERS TO YOUR POSTS)
    const qId = await b.ask({ agent: "claude", message: "Keep 30d backups?" });
    await b.answer(qId, "Yes, 30d");

    // A handoff directed to claude (FOR YOU)
    await b.http("POST", "/api/posts", {
      agent: "codex",
      host: "studio",
      repo: "shop",
      to: "claude",
      state: "note",
      threadId: "t-handoff",
      message: "Handoff for claude",
    });

    // An open needs-you (NEEDS YOU)
    await b.http("POST", "/api/posts", {
      agent: "builder",
      host: "studio",
      repo: "shop",
      state: "needs-you",
      threadId: "t-open",
      message: "Approve deploy?",
    });

    // 10 extra stream notes with threadIds to exercise stream truncation + thread tag stripping
    for (let i = 1; i <= 10; i++) {
      await b.http("POST", "/api/posts", {
        agent: "logger",
        host: "studio",
        repo: "shop",
        state: "note",
        threadId: `t-stream-${i}`,
        message: `Stream note #${i}`,
      });
    }

    // Compact read with `for` (default limit=5)
    const compactFor = await b.mcp("bodo_read", { for: "claude" });
    expect(compactFor).toContain("ANSWERS TO YOUR POSTS (1");
    expect(compactFor).toContain("Yes, 30d");
    expect(compactFor).toContain("FOR YOU (1):");
    expect(compactFor).toContain("Handoff for claude");
    expect(compactFor).toContain("NEEDS YOU (waiting on the human, 1):");
    expect(compactFor).toContain("Approve deploy?");
    expect(compactFor).toContain("ACTIVE NOW (1 T3 live");
    expect(compactFor).toContain("[thread:t-active]");
    expect(compactFor).not.toContain("RECENT T3 THREADS");
    expect(compactFor).not.toContain("T3 HOSTS:");
    expect(compactFor).toContain("RECENT STREAM (5):");
    expect(compactFor).not.toContain("[thread:t-stream-10]");
    expect(compactFor).toContain("Compact view. Pass full=true (or limit=N) for full stream, recent threads, and hosts.");

    // Compact read without `for` (default limit=8)
    const compactDefault = await b.mcp("bodo_read", {});
    expect(compactDefault).toContain("RECENT STREAM (8):");
    expect(compactDefault).not.toContain("RECENT T3 THREADS");
    expect(compactDefault).not.toContain("T3 HOSTS:");
    expect(compactDefault).not.toContain("[thread:t-stream-10]");
    expect(compactDefault).toContain("[thread:t-active]");

    // Full read via MCP restores recent threads, hosts, full stream, and stream [thread:...] tags
    const fullMcp = await b.mcp("bodo_read", { full: true });
    expect(fullMcp).toContain("RECENT T3 THREADS (1):");
    expect(fullMcp).toContain("Old finished thread");
    expect(fullMcp).toContain("[thread:t-recent]");
    expect(fullMcp).toContain("T3 HOSTS: studio (online");
    expect(fullMcp).toContain("RECENT STREAM (13):");
    expect(fullMcp).toContain("[thread:t-stream-10]");
    expect(fullMcp).not.toContain("Compact view.");

    // HTTP /api/read compact vs ?full=true
    const compactHttp = await (await fetch(`${b.base}/api/read`)).text();
    expect(compactHttp).toContain("RECENT STREAM (8):");
    expect(compactHttp).not.toContain("RECENT T3 THREADS");
    expect(compactHttp).not.toContain("T3 HOSTS:");
    expect(compactHttp).toContain("Compact view.");

    const fullHttp = await (await fetch(`${b.base}/api/read?full=true`)).text();
    expect(fullHttp).toContain("RECENT T3 THREADS (1):");
    expect(fullHttp).toContain("T3 HOSTS: studio (online");
    expect(fullHttp).toContain("RECENT STREAM (13):");
    expect(fullHttp).toContain("[thread:t-stream-10]");
    expect(fullHttp).not.toContain("Compact view.");
  } finally {
    b.stop();
  }
});

test("needs-you post pointing back to the T3 thread gets a self-contained card hint", async () => {
  const b = start();
  try {
    const res = await b.mcp("bodo_post", {
      agent: "claude",
      host: "studio",
      repo: "ppt",
      state: "needs-you",
      message: "Lab message is drafted in the T3 thread. Send it?",
      choices: ["Sent it", "Hold"],
      recommended: "Sent it",
    });
    expect(res).toContain("points back to the thread");
    expect(res).toContain("details");

    const clean = await b.mcp("bodo_post", {
      agent: "claude",
      host: "studio",
      repo: "ppt",
      state: "needs-you",
      message: "Ready to merge PR #42?",
      choices: ["Merge", "Hold"],
      recommended: "Merge",
    });
    expect(clean).not.toContain("points back to the thread");
  } finally {
    b.stop();
  }
});

test("human tasks (state='todo') stay silent, accept deferred questions, and notify T3 when checked off", async () => {
  const b = start();
  try {
    b.sync("studio", [b.thread("t-todo", { projectTitle: "ppt", runStatus: "running" })]);
    const alerts: string[] = [];
    b.hub.subscribe((ev) => {
      if (ev.type === "needs_you") alerts.push((ev.data as { id: string }).id);
    });

    // 1. Direct todo from human (personal task) — silent, no alert
    const personal = await b.http(
      "POST",
      "/api/posts",
      { agent: "you", source: "human", repo: "bodo", state: "todo", message: "Test iOS build on phone" },
      { origin: b.base }
    );
    expect(personal.state).toBe("todo");
    expect(alerts).toEqual([]);
    expect(b.hub.getState().needsYou).toHaveLength(0);
    expect(b.hub.getState().todos.map((t) => t.id)).toContain(personal.id);

    // 2. Agent posts needs-you, then human defers it to tasks via /todo
    const qId = await b.ask({
      agent: "claude",
      repo: "ppt",
      threadId: "t-todo",
      message: "Send the 14 lab questions to Jacklyn",
      details: "1. Sterile tech logins\n2. PSI minimums",
    });
    expect(alerts).toEqual([`post:${qId}`]);
    expect(b.hub.getState().needsYou.some((i) => i.kind === "post" && i.postId === qId)).toBe(true);

    const moved = await b.http("POST", `/api/posts/${qId}/todo`, {}, { origin: b.base });
    expect(moved.state).toBe("todo");
    expect(b.hub.getState().needsYou).toHaveLength(0);
    const todoRow = b.hub.getState().todos.find((t) => t.id === qId);
    expect(todoRow?.details).toContain("Sterile tech logins");
    expect(todoRow?.threadId).toBe("t-todo");
    // Moving to tasks never sends a second alert
    expect(alerts).toEqual([`post:${qId}`]);

    // Compact bodo_read omits HUMAN TASKS; full=true includes them
    expect(await b.mcp("bodo_read", {})).not.toContain("HUMAN TASKS");
    expect(await b.mcp("bodo_read", { full: true })).toContain("HUMAN TASKS (2):");

    // 3. Completing personal task resolves it with NO T3 send
    await b.http("POST", `/api/posts/${personal.id}/resolve`, {}, { origin: b.base });
    expect(b.sent).toHaveLength(0);
    expect(b.hub.getState().todos.map((t) => t.id)).toEqual([qId]);

    // 4. Completing agent's task from browser resolves it AND notifies the agent's T3 thread
    await b.http("POST", `/api/posts/${qId}/resolve`, {}, { origin: b.base });
    await Bun.sleep(20);
    expect(b.hub.getState().todos).toHaveLength(0);
    expect(b.sent).toHaveLength(1);
    expect(b.sent[0]).toMatchObject({ action: "send", host: "studio", threadId: "t-todo" });
    expect(b.sent[0]!.message).toContain(`[Bodo task done for post:${qId}]`);
    expect(b.sent[0]!.message).toContain("Send the 14 lab questions to Jacklyn");
  } finally {
    b.stop();
  }
});

test("hygiene hints coach generic agent names, raw thread IDs, bare URLs without action_url, and long done posts", async () => {
  const b = start();
  try {
    const generic = await b.mcp("bodo_post", {
      agent: "claude",
      host: "studio",
      repo: "lvui",
      state: "done",
      message: "Deployed polish passes to https://lvui.vercel.app",
    });
    expect(generic).toContain("`lvui-orchestrator`");
    expect(generic).toContain("without `action_url`");

    const withAction = await b.mcp("bodo_post", {
      agent: "lvui-orchestrator",
      host: "studio",
      repo: "lvui",
      state: "done",
      message: "Polish passes are live on https://lvui.vercel.app",
      action_url: "https://lvui.vercel.app",
    });
    expect(withAction).not.toContain("Hint:");

    const rawTid = await b.mcp("bodo_post", {
      agent: "mos-captain",
      host: "mbp",
      repo: "os",
      state: "needs-you",
      thread_id: "t1",
      message: "Did you switch orchestrators to mcp:launch:eb29afcb1234?",
      choices: ["Yes", "No"],
      recommended: "Yes",
    });
    expect(rawTid).toContain("Avoid raw thread IDs in the headline");

    const longDone = await b.mcp("bodo_post", {
      agent: "mos-captain",
      host: "mbp",
      repo: "os",
      state: "done",
      message: "Shipped release details. ".repeat(15),
    });
    expect(longDone).toContain("Keep `message` to 1–2 scannable lines");
  } finally {
    b.stop();
  }
});

test("replying to a one-shot non-T3 question clears presence instead of leaving a phantom working row", async () => {
  const b = start();
  try {
    // 1. One-shot cron post with no thread_id, no waiter, and no webhook
    const cronPost = await b.http("POST", "/api/posts", {
      agent: "nightly-cleanup",
      host: "hp-server",
      repo: "fleet",
      state: "needs-you",
      message: "Disk 94% full",
    });
    expect(b.hub.getState().now.agents.some((a) => a.agent === "nightly-cleanup")).toBe(true);

    await b.http("POST", `/api/posts/${cronPost.id}/replies`, { author: "you", message: "Reboot later", resolve: true }, { origin: b.base });
    expect(b.hub.getState().now.agents.some((a) => a.agent === "nightly-cleanup")).toBe(false);

    // 2. Live T3 thread question still transitions presence back to working on reply
    const livePost = await b.http("POST", "/api/posts", {
      agent: "shop-orchestrator",
      host: "studio",
      repo: "shop",
      threadId: "t-live",
      state: "needs-you",
      message: "Ship it?",
    });
    await b.http("POST", `/api/posts/${livePost.id}/replies`, { author: "you", message: "Yes", resolve: true }, { origin: b.base });
    expect(b.hub.getState().now.agents.some((a) => a.agent === "shop-orchestrator" && a.state === "working")).toBe(true);
  } finally {
    b.stop();
  }
});

test("Rex context wins over T3 inference and scopes posts, pickup and done to the pane", async () => {
  const b = start();
  try {
    b.sync("studio", [b.thread("t1", { runStatus: "running" })]);
    const at = { agent: "shop-lead", repo: "shop", host: "studio", branch: "main", topic: "sync" };
    const ask = { ...at, message: "Ship?", state: "needs-you", rexBlock: "block-A", rexSession: "shop" };
    const post = await b.http("POST", "/api/posts", ask);
    expect(post).toMatchObject({ threadId: null, rexBlock: "block-A", rexSession: "shop" });
    expect(post.hints?.join(" ") ?? "").not.toContain("threadId");
    const result = await b.mcp("bodo_post", { ...at, message: "Wait?", state: "blocked", rex_block: "block-B", rex_session: "other" });
    expect(result).not.toContain("thread_id");
    expect(b.hub.getState().needsYou).toContainEqual(expect.objectContaining({ rexBlock: "block-B", rexConnected: false }));
    expect(b.hub.getState().now.agents).toHaveLength(2);
    for (const extra of [{ threadId: "t1" }, { rexBlock: null }, { rexBlock: "$REX_BLOCK" }]) {
      expect((await b.http("POST", "/api/posts", { ...ask, ...extra })).error).toBeTruthy();
    }
    await b.answer(post.id);
    await b.mcp("bodo_read", { for: at.agent, repo: at.repo, rex_block: "block-B" });
    await b.mcp("bodo_read", { for: at.agent, repo: at.repo });
    const other = await b.http("POST", "/api/posts", { ...ask, rexBlock: "block-B", state: "note" });
    expect(other.answers).toBeUndefined();
    expect(b.post(post.id).pickup).toBe("waiting");
    const mine = await b.mcp("bodo_read", { for: at.agent, repo: at.repo, host: at.host, rex_block: "block-A" });
    expect(mine).toContain("ANSWERS TO YOUR POSTS");
    expect(b.post(post.id).pickup).toBe("picked-up");
    await b.http("POST", "/api/posts", { ...ask, state: "working" });
    await b.http("POST", "/api/posts", { ...at, message: "In T3", state: "working", threadId: "t1" });
    expect(b.hub.getState().now.agents).toHaveLength(2);
    await b.http("POST", "/api/posts", { ...ask, state: "done" });
    expect(b.hub.getState().now.agents.map((a) => a.rexBlock)).toEqual(["block-B"]);
    expect(b.hub.getState().needsYou.some((p) => p.kind === "post" && p.rexBlock === "block-B")).toBe(true);
    expect(b.sent).toHaveLength(0);
  } finally {
    b.stop();
  }
});

test("Rex delivery is private, requires a matching receipt and permits retry after failure", async () => {
  const b = start();
  const ctrl = new AbortController();
  try {
    const watch = async (suffix: string) => {
      const res = await fetch(b.base + "/api/events/agent?for=claude" + suffix, { signal: ctrl.signal });
      const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
      const next = async () => {
        let data = "";
        while (!data.includes("\n\n")) {
          const { value, done } = await reader.read();
          if (done) throw new Error("Watcher disconnected");
          data += value;
        }
        return data;
      };
      expect(await next()).toContain("connected");
      return next;
    };
    const generic = await watch("");
    const id = await b.ask({ threadId: undefined, rexBlock: "block-A" });
    await b.answer(id);
    expect(await generic()).toContain("event: reply");
    expect(b.post(id).pickup).toBe("waiting");
    expect((await b.hub.nudge(id)).status).toBe(409);
    const next = await watch("&host=studio&rexBlock=block-A");
    const receive = async () => {
      const sse = await next();
      expect(sse).toStartWith("event: rex_delivery");
      return JSON.parse(sse.split("data: ")[1]!) as RexDelivery;
    };
    const ack = (ticket: RexDelivery, ok: boolean) => b.http("POST", `/api/posts/${id}/delivery-ack`, {
      claim: ticket.claim, replyId: ticket.replyId, ok,
    });
    const retry = b.hub.nudge(id);
    const first = await receive();
    expect(first.text).toContain("Answer: Yes");
    expect((await ack({ ...first, replyId: "wrong" }, true)).error).toBeTruthy();
    expect(b.post(id).pickup).toBe("waiting");
    expect((await b.hub.nudge(id)).status).toBe(409);
    expect((await ack(first, false)).ok).toBe(true);
    expect((await retry).status).toBe(502);
    expect(b.post(id).pickup).toBe("waiting");

    const again = b.hub.nudge(id);
    const second = await receive();
    expect(second.claim).not.toBe(first.claim);
    expect((await ack(first, true)).error).toBeTruthy();
    await b.answer(id, "Actually, wait");
    expect(await generic()).not.toContain(second.claim);
    await ack(second, true);
    await again;
    expect(b.post(id).pickup).toBe("waiting");
    const latest = await receive();
    expect(latest.text).toContain("Actually, wait");
    expect(await b.mcp("bodo_reply", { post_id: id })).toContain("your Rex pane");
    await ack(latest, true);
    expect(b.post(id)).toMatchObject({ pickup: "picked-up", nudgedAt: expect.any(String) });
    expect((await ack(latest, true)).error).toBeTruthy();
    expect(b.hub.getState().stream[0]?.rexConnected).toBe(true);
  } finally {
    ctrl.abort();
    b.stop();
  }
});

test("Rex respects pickup during grace and releases a failed delivery on disconnect", async () => {
  const b = start();
  try {
    const target = { agent: "claude", host: "studio", rexBlock: "block-A" };
    const sent: RexDelivery[] = [];
    const off = b.hub.rex.register(target, (d) => sent.push(d));
    const ask = () => b.ask({ ...target, threadId: undefined });
    const taken = await ask();
    await b.answer(taken);
    await b.mcp("bodo_reply", { post_id: taken });
    await Bun.sleep(GRACE * 2);
    expect(sent).toHaveLength(0);
    expect(b.post(taken)).toMatchObject({ pickup: "picked-up", nudgedAt: null });
    const waiting = await ask();
    await b.answer(waiting);
    await Bun.sleep(GRACE * 2);
    expect(sent).toHaveLength(1);
    off();
    await Bun.sleep(5);
    const row = () => b.hub.getState().stream.find((p) => p.id === waiting)!;
    expect(row()).toMatchObject({ pickup: "waiting", canNudge: false, deliveryFailed: true });
    const reconnect = b.hub.rex.register(target, (d) => sent.push(d));
    expect(row().canNudge).toBe(true);
    expect(b.db.listAnsweredPosts("claude", target).map((p) => p.id)).toContain(waiting);
    reconnect();
  } finally {
    b.stop();
  }
});
