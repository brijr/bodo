import { expect, test } from "bun:test";
import { alwaysKind, mustAsk } from "../src/shared/always";
import { startBoardServer } from "../src/server";
import type { BoardState, Post, T3ActionRequest } from "../src/shared/types";

const GRACE = 40;

function start() {
  const running = startBoardServer({ port: 0, dbPath: ":memory:", hubHost: "studio", deliveryGraceMs: GRACE });
  const base = `http://127.0.0.1:${running.server.port}`;
  const call = (method: string, path: string, body?: unknown, headers = {}) =>
    fetch(`${base}${path}`, {
      method,
      headers: { "content-type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const sent: T3ActionRequest[] = [];
  running.hub.runT3Action = async (req) => (sent.push(req), { ok: true });
  running.hub.syncT3Node({
    host: "studio", t3Url: null, relayUrl: null, projects: [], workflowQuestions: [],
    threads: [{
      id: "t1", host: "studio", t3Url: null, projectId: "p", projectTitle: "shop", title: "t1", provider: "claude",
      branch: null, worktreePath: null, isSubagent: false, parentThreadId: null, runStatus: "running",
      latestMessage: null, updatedAt: new Date().toISOString(), pullRequests: [], pendingRequests: [],
    }],
  });
  const alerts: string[] = [];
  running.hub.subscribe((ev) => {
    if (ev.type === "needs_you") alerts.push((ev.data as { message: string }).message);
  });
  const set = (on: boolean, extra = {}, headers: Record<string, string> = { origin: base }) =>
    call("POST", "/api/always-yes", { repo: "shop", kind: "merge", on, ...extra }, headers);
  const question = {
    agent: "shop-orchestrator", host: "studio", repo: "Shop", state: "needs-you", threadId: "t1",
    message: "Cart totals are fixed. Merge #12?", choices: ["Merge", "Hold"], recommended: "Merge",
  };
  const ask = async (extra = {}) => (await (await call("POST", "/api/posts", { ...question, ...extra })).json()) as Post;
  const mcp = async (name: string, args: Record<string, unknown>) =>
    ((await (await call("POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })).json()) as any)
      .result.content[0].text as string;
  const state = async () => (await (await call("GET", "/api/state")).json()) as BoardState;
  return { ...running, sent, alerts, set, ask, mcp, state, question };
}

test("only a plain merge or push is a kind to hand over", () => {
  for (const a of ["Merge", "merge it", "Merge both", "Merge all three", "Merge to main.", "Merge PR"]) expect(alwaysKind(a)).toBe("merge");
  for (const a of ["Push", "Push to main", "Commit and push"]) expect(alwaysKind(a)).toBe("push");
  for (const a of ["Merge and deploy", "Ship it", "Force push", "Push to prod", "Merge anyway", "Yes", "", null]) expect(alwaysKind(a)).toBeNull();
});

test("money, clients, messages, going live, risk and anything to look at are always asked", () => {
  const post = { message: "Merge #12?", details: null, topic: null, choices: ["Merge", "Hold"], images: [], actionUrl: null };
  expect(mustAsk(post)).toBeNull();
  expect(mustAsk({ ...post, actionUrl: "https://github.com/a/b/pull/12" })).toBeNull();
  for (const extra of [
    { details: "Adds a $20 monthly plan." },
    { details: "The client is waiting." },
    { details: "Then I will email the team." },
    { details: "Merging also deploys the site." },
    { message: "Merge #12 and release it?" },
    { message: "Two tests fail. Merge #12?" },
    { choices: ["Merge", "Delete the branch"] },
    { images: ["img_1"] },
    { actionUrl: "https://preview.example.com" },
    { actionUrl: "https://github.com.evil.example/a/b/pull/12" },
  ]) expect(mustAsk({ ...post, ...extra })).toBeTruthy();
});

test("nothing is answered until the human hands it over, and turning it off asks again", async () => {
  const b = start();
  try {
    expect((await b.ask()).resolvedAt).toBeNull();
    expect((await b.state()).needsYou[0]).toMatchObject({ alwaysKind: "merge" });
    expect(b.alerts).toHaveLength(1);

    expect((await b.set(true)).status).toBe(200);
    // Handing it over doesn't reach back to questions already on the board
    expect((await b.state()).needsYou).toHaveLength(1);

    const post = await b.ask();
    expect(post.resolvedBy).toBe("always yes");
    expect(post.replies).toMatchObject([{ message: "Merge", author: "always yes", source: "human" }]);
    expect(b.alerts).toHaveLength(1);
    expect((await b.state()).needsYou).toHaveLength(1);
    // It read nothing yet, so its thread is told, and told how it was answered
    await Bun.sleep(GRACE * 3);
    expect(b.sent).toHaveLength(1);
    expect(b.sent[0]!.message).toContain("always says yes");

    await b.set(false, { repo: "SHOP" });
    expect((await b.state()).alwaysYes).toEqual([]);
    expect((await b.ask()).resolvedAt).toBeNull();
  } finally {
    b.stop();
  }
});

test("over MCP the agent has its answer at once, and isn't told twice", async () => {
  const b = start();
  try {
    await b.set(true);
    const { message, state: _, threadId, ...rest } = b.question;
    const text = await b.mcp("bodo_ask", { ...rest, question: message, thread_id: threadId });
    expect(text).toContain('Already answered: "Merge"');
    expect(text).not.toContain("alerted");
    await Bun.sleep(GRACE * 3);
    expect(b.sent).toHaveLength(0);
  } finally {
    b.stop();
  }
});

test("another project, kind, a blocker, several picks, or a question for an agent is still asked", async () => {
  const b = start();
  try {
    await b.set(true);
    for (const extra of [
      { repo: "docs" },
      { choices: ["Push", "Hold"], recommended: "Push" },
      { recommended: undefined },
      { state: "blocked" },
      { multiSelect: true },
      { to: "codex" },
      { details: "Merging deploys to production." },
    ]) expect((await b.ask(extra)).resolvedAt).toBeNull();
    const items = (await b.state()).needsYou as Array<{ askedAnyway?: string }>;
    expect(items.filter((i) => i.askedAnyway)).toHaveLength(1);
  } finally {
    b.stop();
  }
});

test("an agent can't hand itself a yes, and a scoped board never gives one", async () => {
  const b = start();
  try {
    expect((await b.set(true, {}, {})).status).toBe(403);
    expect((await b.set(true, { kind: "deploy" })).status).toBe(400);
    expect((await b.state()).alwaysYes).toEqual([]);
    await b.set(true);
    const scoped = b.hub.createPost({ ...b.question, state: "needs-you", source: "mcp", scope: "work" });
    expect(scoped.resolvedAt).toBeNull();
  } finally {
    b.stop();
  }
});
