import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { startBoardServer } from "../src/server";
import { BoardDb } from "../src/server/db";
import { threadUrl } from "../src/t3/reader";
import type { BoardState, Post, T3ActionRequest, T3Thread } from "../src/shared/types";

function start() {
  const running = startBoardServer({ port: 0, dbPath: ":memory:", hubHost: "studio" });
  const base = `http://127.0.0.1:${running.server.port}`;
  const http = async <T = any>(method: string, path: string, body?: unknown, headers = {}) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { "content-type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const raw = await res.text();
    return { status: res.status, raw, json: (raw.startsWith("{") ? JSON.parse(raw) : null) as T };
  };
  const mcp = async (name: string, args: Record<string, unknown>) =>
    (
      await http("POST", "/mcp", {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      })
    ).json.result.content[0].text as string;
  const ask = async (extra = {}) =>
    (
      await http<Post>("POST", "/api/posts", {
        agent: "claude",
        host: "mbp",
        repo: "shop",
        state: "needs-you",
        message: "Ship it?",
        choices: ["Yes", "No"],
        ...extra,
      })
    ).json.id;
  const answer = async (id: string, message = "Yes") => {
    // Nobody answers within the same millisecond
    await Bun.sleep(2);
    return http("POST", `/api/posts/${id}/replies`, { message, author: "you", source: "human", resolve: true });
  };
  const pickup = (id: string) => running.db.getPost(id)!.pickup;
  return { ...running, http, mcp, ask, answer, pickup };
}

test("an answer is picked up when its agent receives it, and not before", async () => {
  const b = start();
  try {
    // Waiting for the reply
    let id = await b.ask();
    expect(b.pickup(id)).toBeNull();
    await b.http("GET", `/api/posts/${id}`);
    expect(b.pickup(id)).toBeNull();
    await b.answer(id);
    expect(b.pickup(id)).toBe("waiting");
    // You looking at it, or another agent, isn't the asker
    await b.http("GET", `/api/posts/${id}`, undefined, { "sec-fetch-site": "none" });
    await b.mcp("bodo_reply", { post_id: id, author: "codex" });
    await b.http("GET", "/api/read?for=codex&repo=shop");
    await b.http("GET", "/api/read?for=claude");
    expect(b.pickup(id)).toBe("waiting");
    await b.http("GET", `/api/posts/${id}?wait=1`);
    expect(b.pickup(id)).toBe("picked-up");

    // A second answer is news again
    await b.answer(id, "Actually, no");
    expect(b.pickup(id)).toBe("waiting");
    expect(await b.mcp("bodo_reply", { post_id: id })).toContain("Actually, no");
    expect(b.pickup(id)).toBe("picked-up");

    // Blocked on a wait when the answer comes in
    id = await b.ask();
    const wait = b.mcp("bodo_reply", { post_id: id, wait_seconds: 5 });
    await Bun.sleep(50);
    await b.answer(id);
    expect(await wait).toContain("Yes");
    expect(b.pickup(id)).toBe("picked-up");

    // Reading the board for its repo
    id = await b.ask();
    await b.answer(id);
    await b.mcp("bodo_read", { for: "claude", repo: "shop" });
    expect(b.pickup(id)).toBe("picked-up");

    // Posting again
    id = await b.ask();
    await b.answer(id);
    expect(await b.mcp("bodo_post", { agent: "claude", host: "mbp", repo: "shop", message: "On it", state: "working" })).toContain("Answers to your earlier posts");
    expect(b.pickup(id)).toBe("picked-up");

    // Posting over HTTP hands the answer over too
    id = await b.ask();
    await b.answer(id);
    const posted = await b.http("POST", "/api/posts", { agent: "claude", host: "mbp", repo: "shop", state: "done", message: "Shipped" });
    expect(posted.json.answers).toEqual([
      { postId: id, question: "Ship it?", replies: [{ author: "you", message: "Yes" }] },
    ]);
    expect(b.pickup(id)).toBe("picked-up");
    const again = await b.http("POST", "/api/posts", { agent: "claude", host: "mbp", repo: "shop", message: "Note" });
    expect(again.json.answers).toBeUndefined();

    // Closing without answering, or another agent answering, has nothing to pick up
    id = await b.ask();
    await b.http("POST", `/api/posts/${id}/resolve`);
    expect(b.pickup(id)).toBeNull();
    id = await b.ask();
    await b.http("POST", `/api/posts/${id}/replies`, { message: "Yes", author: "codex", resolve: true });
    expect(b.pickup(id)).toBeNull();
  } finally {
    b.stop();
  }
});

test("another session with the same name doesn't pick up an answer", async () => {
  const b = start();
  try {
    const id = await b.ask({ threadId: "t1", branch: "a" });
    await b.http("POST", "/api/posts", { agent: "claude", host: "pc", repo: "shop", branch: "b", state: "working", message: "Elsewhere" });
    await b.answer(id);
    // Same name and repo, so this read could be either
    await b.mcp("bodo_read", { for: "claude", repo: "shop" });
    expect(b.pickup(id)).toBe("waiting");
    await b.mcp("bodo_post", { agent: "claude", host: "pc", repo: "shop", message: "Elsewhere still", state: "working" });
    await b.mcp("bodo_post", { agent: "claude", host: "mbp", repo: "shop", thread_id: "t2", message: "Other thread", state: "working" });
    expect(b.pickup(id)).toBe("waiting");
    await b.mcp("bodo_reply", { post_id: id, author: "Claude" });
    expect(b.pickup(id)).toBe("picked-up");
  } finally {
    b.stop();
  }
});

test("a nudge sends the answer to the thread that asked, once; questions link to their thread", async () => {
  const b = start();
  try {
    const thread = (id: string): T3Thread => ({
      id, host: "studio", t3Url: `https://t3.example/env/${id}`, projectId: "p", projectTitle: "shop", title: id,
      provider: "claude", branch: null, worktreePath: null, isSubagent: false, parentThreadId: null,
      runStatus: "idle", latestMessage: null, updatedAt: new Date().toISOString(), pullRequests: [], pendingRequests: [],
    });
    const node = { t3Url: null, projects: [], workflowQuestions: [] };
    b.hub.syncT3Node({ ...node, host: "studio", relayUrl: null, threads: [thread("t1")] });
    b.hub.syncT3Node({ ...node, host: "reader", relayUrl: null, threads: [] });
    const sent: T3ActionRequest[] = [];
    let ok = false;
    b.hub.runT3Action = async (req) => {
      sent.push(req);
      await Bun.sleep(20);
      return ok ? { ok } : { ok, error: "T3 is asleep" };
    };
    const state = async () => (await b.http<BoardState>("GET", "/api/state")).json;
    const inStream = async (id: string) => (await state()).stream.find((p) => p.id === id)!;

    const id = await b.ask({ threadId: "t1" });
    const gone = await b.ask({ threadId: "t9" });
    const items = (await state()).needsYou;
    const item = (post: string) => items.find((i) => i.id === `post:${post}`)!;
    expect(item(id).t3Url).toBe("https://t3.example/env/t1");
    expect(item(gone).t3Url).toBeNull();

    const nudge = (post: string) => b.http("POST", `/api/posts/${post}/nudge`);
    expect((await nudge("post_nope")).status).toBe(404);
    expect((await nudge(id)).status).toBe(409);
    expect((await inStream(id)).canNudge).toBeUndefined();

    await b.answer(id);
    await b.answer(gone);
    expect((await inStream(id)).canNudge).toBe(true);
    expect((await inStream(gone)).canNudge).toBe(false);
    expect((await nudge(gone)).status).toBe(409);
    expect(sent).toHaveLength(0);

    // A thread T3 no longer lists is tried on the asker's machine, unless that can't be reached
    for (const [host, can] of [["studio", true], ["reader", false]] as const) {
      const settled = await b.ask({ host, threadId: `settled-${host}` });
      await b.answer(settled);
      expect((await inStream(settled)).canNudge).toBe(can);
    }

    const failed = await nudge(id);
    expect(failed.status).toBe(502);
    expect(failed.json.error).toBe("T3 is asleep");
    expect(b.db.getPost(id)!.nudgedAt).toBeNull();

    ok = true;
    const [first, second] = await Promise.all([nudge(id), nudge(id)]);
    expect([first.status, second.status].sort()).toEqual([200, 409]);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({ action: "send", host: "studio", threadId: "t1" });
    expect(sent[1]!.message).toContain("Ship it?");
    expect(sent[1]!.message).toContain("Answer: Yes");
    expect((await nudge(id)).status).toBe(409);
    expect((await inStream(id)).nudgedAt).toBeTruthy();
    expect((await inStream(id)).canNudge).toBeUndefined();
    // Its thread has the answer, so the agent isn't shown it again
    expect(b.pickup(id)).toBe("picked-up");
  } finally {
    b.stop();
  }
});

test("answers from before pickups were recorded stay unknown", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "bodo-"));
  const file = path.join(dir, "bodo.sqlite");
  try {
    const first = new BoardDb(file);
    const ask = () => first.createPost({ agent: "claude", state: "needs-you", message: "Ship it?" }, "mbp").id;
    const old = ask();
    const open = ask();
    first.createReply({ postId: old, message: "Yes", author: "you", source: "human" });
    first.close();
    const raw = new Database(file);
    raw.exec("ALTER TABLE posts DROP COLUMN picked_up_at; ALTER TABLE posts DROP COLUMN nudged_at; ALTER TABLE posts DROP COLUMN delivery_claim;");
    raw.close();

    for (let i = 0; i < 2; i++) {
      const db = new BoardDb(file);
      expect(db.getPost(old)!.pickup).toBeNull();
      if (i === 0) db.createReply({ postId: open, message: "Yes", author: "you", source: "human" });
      expect(db.getPost(open)!.pickup).toBe("waiting");
      db.close();
    }

    // A stale in-flight delivery claim left by a crashed process is cleared on hub startup
    const db2 = new BoardDb(file);
    const reply = db2.getPost(open)!.replies[0]!;
    expect(db2.claimDelivery(open, reply.id)).toBeTruthy();
    expect(db2.listAnsweredPosts("claude").map((p) => p.id)).not.toContain(open);
    db2.close();

    const restarted = startBoardServer({ port: 0, dbPath: file, hubHost: "studio" });
    try {
      expect(restarted.db.listAnsweredPosts("claude").map((p) => p.id)).toContain(open);
    } finally {
      restarted.stop();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("after an update, only the answer that was still on its way is owed, and nothing written on tasks", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "bodo-"));
  const file = path.join(dir, "bodo.sqlite");
  try {
    const before = new BoardDb(file);
    const post = (state: "todo" | "needs-you") => before.createPost({ agent: "claude", state, message: "Ship it?" }, "mbp").id;
    const say = (postId: string, message: string) => before.createReply({ postId, message, author: "you", source: "human" });
    const [task, doneTask, waiting, had] = [post("todo"), post("todo"), post("needs-you"), post("needs-you")] as const;
    for (const id of [task, doneTask, waiting, had]) say(id, "First");
    before.resolvePost(doneTask, "you");
    say(waiting, "Second");
    before.markPickedUp([had]);
    before.close();
    const raw = new Database(file);
    // As the last version left it: whether an agent had an answer was kept for the whole post
    raw.exec(`ALTER TABLE replies DROP COLUMN had_at; UPDATE posts SET picked_up_at = NULL WHERE state = 'todo';`);
    raw.close();

    for (let i = 0; i < 2; i++) {
      const db = new BoardDb(file);
      const pickups = () => [task, doneTask, waiting, had].map((id) => db.getPost(id)!.pickup);
      expect(pickups()).toEqual([null, null, "waiting", "picked-up"]);
      expect(db.listUnhad(waiting).map((r) => r.message)).toEqual(["Second"]);
      if (i === 1) {
        db.createReply({ postId: task, message: "New", author: "you", source: "human" });
        expect(pickups()[0]).toBe("waiting");
        expect(db.listUnhad(task).map((r) => r.message)).toEqual(["New"]);
      }
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("thread links open the thread when T3 says which environment it is", () => {
  const home = mkdtempSync(path.join(os.tmpdir(), "t3-"));
  try {
    expect(threadUrl(null, "a", home)).toBeNull();
    expect(threadUrl("https://t3.example", "a", home)).toBe("https://t3.example");
    mkdirSync(path.join(home, "userdata"));
    writeFileSync(path.join(home, "userdata", "environment-id"), "env-1\n");
    expect(threadUrl("https://t3.example/", "mcp:launch:a", home)).toBe("https://t3.example/env-1/mcp%3Alaunch%3Aa");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
