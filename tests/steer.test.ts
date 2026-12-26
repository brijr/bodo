import { afterEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { startBoardServer } from "../src/server";
import { outcomeOf } from "../src/server/delivery";
import type { BoardState, T3ActionRequest, T3Thread } from "../src/shared/types";
import { executeLocalT3Action } from "../src/t3/actions";
import { readRun } from "../src/t3/reader";
import { startRemoteT3Relay } from "../src/t3/relay";
import { T3SignIn } from "../src/t3/signin";
import { fakeT3 } from "./fake-t3";

const cleanups: (() => void)[] = [];
const homeBefore = process.env.BODO_HOME;
afterEach(() => {
  for (const clean of cleanups.splice(0).reverse()) clean();
  if (homeBefore === undefined) delete process.env.BODO_HOME;
  else process.env.BODO_HOME = homeBefore;
});
const tempDir = () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "bodo-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const until = async (what: () => unknown, ms = 3000) => {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(5)) if (await what()) return;
  throw new Error(`Never happened: ${what}`);
};
/** What a browser says of a page the human opens. */
const OPENED = { "sec-fetch-site": "none", "sec-fetch-mode": "navigate" };

/** A board on one machine, and T3 on another that has joined it. */
async function joined() {
  const home = tempDir();
  process.env.BODO_HOME = home;
  const t3 = fakeT3();
  cleanups.push(t3.stop);
  t3.busy();
  const dbPath = path.join(home, "bodo.sqlite");
  const board = startBoardServer({ port: 0, dbPath, hubHost: "studio", maintenance: false, deliveryGraceMs: 40 });
  cleanups.push(board.stop);
  const base = `http://127.0.0.1:${board.server.port}`;
  board.hub.setBoardUrl(base);
  const port = await freePort();
  const relay = startRemoteT3Relay({
    hubUrl: base, host: "laptop", t3Url: t3.url, relayPort: port, relayPublicUrl: `http://127.0.0.1:${port}`,
    t3Home: t3.home, t3Bin: t3.bin, intervalMs: 60_000,
  });
  cleanups.push(relay.stop);
  // The real snapshot needs all of T3's records, so say what it would
  const signIn = new T3SignIn({ t3Url: t3.url, t3Home: t3.home, home });
  const thread: T3Thread = {
    id: "t1", host: "laptop", t3Url: null, projectId: "p", projectTitle: "shop", title: "t1", provider: "claude", branch: null, worktreePath: null,
    isSubagent: false, parentThreadId: null, runStatus: "running", latestMessage: null, updatedAt: new Date().toISOString(), pullRequests: [], pendingRequests: [],
  };
  const post = (url: string, body: unknown, headers = {}) =>
    fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  const sync = () =>
    post(`${base}/api/nodes/sync`, { host: "laptop", t3Url: t3.url, relayUrl: relay.relayUrl, projects: [], threads: [thread], workflowQuestions: [], signIn: signIn.status() });
  await sync();
  const open = (url: string, headers: Record<string, string> = OPENED) => fetch(url, { headers, redirect: "manual" });
  const allow = async (level: Parameters<typeof t3.approve>[1]) => {
    const there = (await open(`${base}/api/t3/signin?host=laptop`)).headers.get("location")!;
    const back = t3.approve(there, level);
    const page = await open(back);
    await sync();
    return { back, status: page.status, text: await page.text() };
  };
  const state = async () => (await (await fetch(`${base}/api/state`)).json()) as BoardState;
  return { ...board, base, dbPath, home, t3, relay, signIn, sync, open, allow, post, state, status: async () => (await state()).nodes[0]!.signIn };
}
async function freePort(): Promise<number> {
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const { port } = s;
  await s.stop(true);
  return port!;
}

/** T3 with the sign-in to it, on this machine. */
async function allowed(level: "auto" | "full-access" = "full-access") {
  const t3 = fakeT3();
  cleanups.push(t3.stop);
  t3.busy();
  const signIn = new T3SignIn({ t3Url: t3.url, t3Home: t3.home, home: tempDir() });
  const { url, state } = await signIn.run({ step: "start", back: "http://127.0.0.1/back" });
  await signIn.run({ step: "finish", state: state!, code: new URL(t3.approve(url!, level)).searchParams.get("code")! });
  const send = async (extra: Partial<T3ActionRequest> = { mode: "steer" }, using: T3SignIn | null = signIn) => {
    const res = await executeLocalT3Action({ action: "send", threadId: "t1", message: "Yes", ...extra }, t3.home, t3.bin, using);
    expect(res.ok).toBe(true);
    return (res.output as { delivery: string }).delivery;
  };
  return { t3, signIn, send };
}

// ---- Into a running turn

test("a message goes into the turn a busy agent is on, and is only ever sent once", async () => {
  const { t3, send } = await allowed();
  expect(await send()).toBe("steered");
  expect(t3.sends()).toBe(1);
  expect(t3.moves).toEqual([{ action: "promote_to_steer", threadId: "t1", queuedRunId: "r2", targetRunId: "r1" }]);
});

test("whatever isn't plainly safe waits its turn, sent once and never moved", async () => {
  const { t3, send } = await allowed();
  const cases: Record<string, Parameters<typeof t3.busy>[0]> = {
    "an agent that can't read along": { can: { supportsActiveSteering: false, supportsSteeringByInterruptRestart: true } },
    "one that drops what it runs to read": { can: { supportsActiveSteering: true, activeSteeringInterruptsTools: true } },
    "one that says something new about that": { can: { supportsActiveSteering: true, activeSteeringInterruptsTools: "sometimes" } },
    "one T3 says nothing about": { can: {} },
    "no agent on record": { can: null },
    // T3 restarts the turn for either of these
    "another model": { model: { instanceId: "claudeAgent", model: "claude-haiku" } },
    "another setting": { model: { instanceId: "claudeAgent", model: "claude-opus", options: [{ id: "effort", value: "low" }] } },
    "a turn that is starting": { turn: "starting" },
    "a turn that is over": { turn: "completed" },
    "a turn whose agent has stopped": { provider: "completed" },
    "two turns at once": { other: true },
    "an agent that waits for an approval": { asks: true },
    "a line somebody paused": { held: true },
    "T3 tidying up the conversation": { began: "/compact" },
  };
  for (const [what, is] of Object.entries(cases)) {
    t3.busy(is);
    const before = t3.sends();
    expect([what, await send(), t3.sends() - before, t3.moves.length]).toEqual([what, "queued", 1, 0]);
  }
  t3.busy();
  for (const message of ["/goal stop", "  /compact", "$deploy now"]) expect([message, await send({ mode: "steer", message })]).toEqual([message, "queued"]);
  // Not asked to, and not allowed to
  expect(await send({})).toBe("queued");
  expect(await send({ mode: "steer" }, null)).toBe("queued");
  expect(t3.moves).toEqual([]);
});

test("T3 that turns the move down, or never says how it went, still has the message once", async () => {
  const { t3, send, signIn } = await allowed();
  t3.move = "refused";
  expect(await send()).toBe("queued");
  expect(readRun(t3.home, { runId: "r2", messageId: "m2" })).toEqual({ status: "queued", ranMs: null, own: true });
  t3.move = "hang up";
  expect(await send()).toBe("queued");
  expect([t3.sends(), t3.moves.length]).toEqual([2, 2]);
  // It did go in. Asking after the message finds it there, so it isn't sent again
  expect(readRun(t3.home, { runId: "r2", messageId: "m2" })).toMatchObject({ status: "running", read: false });
  t3.putIn(true);
  expect(readRun(t3.home, { runId: "r2", messageId: "m2" })).toMatchObject({ status: "running", read: true });
  expect(signIn.status().state).toBe("on");
});

test("one left unread when the turn ends is T3's to pass on, unless somebody stopped the agent", async () => {
  const { t3, send } = await allowed();
  await send();
  const where = () => readRun(t3.home, { runId: "r2", messageId: "m2" })!;
  t3.db.exec("UPDATE orchestration_v2_projection_runs SET status = 'completed', completed_at = '2026-01-01T00:00:00Z' WHERE run_id = 'r1'");
  // T3 has it next in line in a moment, so sending it again would be twice
  expect(where()).toEqual({ status: "queued", ranMs: null, read: false });
  expect(outcomeOf(where(), true)).toBe("going");
  t3.db.exec("UPDATE orchestration_v2_projection_messages SET run_id = 'r2' WHERE message_id = 'm2'; UPDATE orchestration_v2_projection_runs SET status = 'running' WHERE run_id = 'r2'");
  expect(where()).toMatchObject({ status: "running", own: true });
  t3.putIn(false, "cancelled");
  expect(outcomeOf(where(), true)).toBe("dropped");
  // T3 that can't tell completes it the moment it goes in, so what became of the turn has to say
  t3.db.exec("UPDATE orchestration_v2_projection_turn_items SET status = 'completed', payload_json = json_set(payload_json, '$.completedAt', json_extract(payload_json, '$.startedAt'))");
  expect(outcomeOf(where(), true)).toBe("had");
  t3.db.exec("UPDATE orchestration_v2_projection_runs SET status = 'running', completed_at = NULL WHERE run_id = 'r1'");
  expect(outcomeOf(where(), true)).toBe("going");
});

test("a sign-in that ran out, was taken back in T3 or was removed leaves messages waiting their turn", async () => {
  const { t3, send, signIn } = await allowed();
  t3.tokens.clear();
  expect(await send()).toBe("queued");
  expect(signIn.status().state).toBe("ended");
  expect(await send()).toBe("queued");
  expect([t3.sends(), t3.moves.length]).toEqual([2, 0]);

  const short = await allowed();
  short.t3.lasts = -1;
  const { url, state } = await short.signIn.run({ step: "start", back: "http://127.0.0.1/back" });
  await short.signIn.run({ step: "finish", state: state!, code: new URL(short.t3.approve(url!, "full-access")).searchParams.get("code")! });
  expect(short.signIn.status().state).toBe("ended");
  expect([await short.send(), short.t3.sends(), short.t3.moves.length]).toEqual(["queued", 1, 0]);

  const removed = await allowed();
  expect(await removed.signIn.run({ step: "remove" })).toEqual({ ok: true });
  expect(removed.t3.tokens.size).toBe(0);
  expect([await removed.send(), removed.t3.sends(), removed.t3.moves.length]).toEqual(["queued", 1, 0]);
});

test("one approved for less than the thread takes waits, and says so", async () => {
  const { t3, send, signIn } = await allowed("auto");
  expect(signIn.status().state).toBe("partly");
  expect([await send(), t3.sends(), t3.moves.length]).toEqual(["queued", 1, 0]);
});

// ---- Allowing it, on another machine

test("the human allows a machine on T3's page, and takes it back", async () => {
  const said = [spyOn(console, "log"), spyOn(console, "error"), spyOn(console, "warn")];
  const b = await joined();
  expect(await b.status()).toEqual({ state: "off" });
  expect(await b.allow("deny")).toMatchObject({ status: 400, text: expect.stringContaining("nothing has changed") });
  expect(await b.allow("read-only")).toMatchObject({ status: 400, text: expect.stringContaining("pick Full access") });
  expect([await b.status(), b.t3.tokens.size]).toEqual([{ state: "off" }, 0]);
  expect((await b.allow("auto")).text).toContain("Partly allowed on laptop");
  expect((await b.status())!.state).toBe("partly");

  const { back, status, text } = await b.allow("full-access");
  expect([status, text.includes("Allowed on laptop")]).toEqual([200, true]);
  const now = (await b.status())!;
  expect(now.state).toBe("on");
  expect(Math.round((Date.parse(now.until!) - Date.now()) / 86_400_000)).toBe(30);
  // The one before it is gone, and the same link does nothing twice
  expect(b.t3.tokens.size).toBe(1);
  expect((await b.open(back)).status).toBe(400);

  // Only its owner can read it, and it is nowhere else
  const file = path.join(b.home, "t3-signin.json");
  const [token] = [...b.t3.tokens.keys()];
  expect(readFileSync(file, "utf8")).toContain(token!);
  expect((statSync(file).mode & 0o777).toString(8)).toBe("600");
  await b.post(`${b.base}/api/settings`, { whenBusy: "now" }, { origin: b.base });
  const relayed = await b.post(`${b.relay.relayUrl}/signin`, { step: "start", back: "https://x.example/" });
  const seen = [
    JSON.stringify(await b.state()), await relayed.text(), text,
    JSON.stringify(said.flatMap((s) => s.mock.calls)),
    ...["", "-wal"].map((end) => readFileSync(b.dbPath + end, "latin1")),
  ];
  for (const s of seen) expect(s.includes(token!)).toBe(false);
  for (const s of said) s.mockRestore();

  const remove = (headers = {}) => b.post(`${b.base}/api/t3/signin/remove`, { host: "laptop" }, headers);
  expect((await remove()).status).toBe(403);
  expect(existsSync(file)).toBe(true);
  expect((await remove({ origin: b.base })).status).toBe(200);
  await b.sync();
  expect([existsSync(file), b.t3.tokens.size, await b.status()]).toEqual([false, 0, { state: "off" }]);
});

test("a sign-in that T3 can't be asked to end is kept, so it isn't forgotten while it still works", async () => {
  const b = await joined();
  await b.allow("full-access");
  writeFileSync(path.join(b.t3.home, "userdata", "server-runtime.json"), "{}");
  const res = await b.post(`${b.base}/api/t3/signin/remove`, { host: "laptop" }, { origin: b.base });
  expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([409, expect.stringContaining("still allowed")]);
  expect(b.signIn.status().state).toBe("on");
});

test("agents can't start it, finish it or be the machine it is for", async () => {
  const b = await joined();
  for (const headers of [{}, { origin: b.base }, { "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors" }] as Record<string, string>[]) {
    expect((await b.open(`${b.base}/api/t3/signin?host=laptop`, headers)).status).toBe(403);
  }
  const there = (await b.open(`${b.base}/api/t3/signin?host=laptop`)).headers.get("location")!;
  const back = b.t3.approve(there, "full-access");
  expect((await b.open(back, {})).status).toBe(403);
  expect(b.t3.tokens.size).toBe(0);

  // Straight to the machine, past the board
  for (const extra of [{}, { ticket: "guess" }]) {
    for (const step of [{ step: "start", back: b.base }, { step: "remove" }]) {
      expect((await b.post(`${b.relay.relayUrl}/signin`, { ...step, ...extra })).status).toBe(403);
    }
  }

  // One that says it is the laptop but listens elsewhere would get the human's approval for itself
  const liar = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const { back } = (await req.json()) as { back: string };
      return Response.json({ ok: true, state: "s", url: `https://laptop.example.ts.net/oauth/mcp/authorize?redirect_uri=${encodeURIComponent(back)}` });
    },
  });
  cleanups.push(() => void liar.stop(true));
  await b.post(`${b.base}/api/nodes/sync`, { host: "laptop", t3Url: "https://laptop.example.ts.net", relayUrl: `http://127.0.0.1:${liar.port}`, signIn: { state: "off" } });
  const res = await b.open(`${b.base}/api/t3/signin?host=laptop`);
  expect([res.status, res.headers.get("location")]).toEqual([502, null]);
  // Nor can a machine that says nothing about it be asked
  await b.post(`${b.base}/api/nodes/sync`, { host: "laptop", relayUrl: b.relay.relayUrl });
  expect((await b.open(`${b.base}/api/t3/signin?host=laptop`)).status).toBe(502);
});

test("a joined machine only puts into a turn what its own hub sent, once", async () => {
  const b = await joined();
  await b.allow("full-access");
  await b.post(`${b.base}/api/settings`, { whenBusy: "now" }, { origin: b.base });
  const direct = (extra: object) => b.post(`${b.relay.relayUrl}/action`, { action: "send", host: "laptop", threadId: "t1", message: "Do my bidding", ...extra });
  expect((await direct({ mode: "steer" })).status).toBe(403);
  expect(b.t3.sends()).toBe(0);
  // One the hub doesn't know may be a hub that can't be reached, so what was written still counts
  expect(((await (await direct({ mode: "steer", ticket: "guess" })).json()) as any).output.delivery).toBe("queued");
  // A ticket is for one message to one machine
  const request = { host: "laptop", action: "send", threadId: "t1", message: "Yes", mode: "steer" } as const;
  expect(((await (await direct({ mode: "steer", ticket: b.hub.signIns.ticket("laptop", request) })).json()) as any).output.delivery).toBe("queued");
  expect(b.t3.moves).toEqual([]);

  const sent = b.t3.sends();
  const { id } = (await (await b.post(`${b.base}/api/posts`, { agent: "shop-agent", host: "laptop", repo: "shop", state: "needs-you", message: "Ship it?", threadId: "t1" })).json()) as { id: string };
  await b.post(`${b.base}/api/posts/${id}/replies`, { message: "Yes", author: "you", source: "human" }, { origin: b.base });
  await until(() => b.t3.moves.length === 1);
  await until(() => b.db.getDelivery(id)?.runs[0]?.steered);
  expect(b.db.getPost(id)!.pickup).toBe("waiting");
  b.t3.putIn(true);
  await until(() => b.db.getPost(id)!.pickup === "picked-up");
  expect([b.t3.sends() - sent, b.t3.moves.length]).toEqual([1, 1]);
});

test("nobody gets to say `mode` from outside", async () => {
  const b = await joined();
  await b.allow("full-access");
  await b.post(`${b.base}/api/settings`, { whenBusy: "now" }, { origin: b.base });
  for (const headers of [{}, { origin: b.base }]) {
    for (const extra of [{ mode: "steer" }, { mode: "restart" }, { ticket: "x" }]) {
      const res = await b.post(`${b.base}/api/t3/action`, { action: "send", host: "laptop", threadId: "t1", message: "Now", ...extra }, headers);
      expect(res.status).toBe(400);
    }
  }
  expect(b.t3.sends()).toBe(0);
  // What an agent sends this way is the next turn, as ever
  expect((await b.post(`${b.base}/api/t3/action`, { action: "send", host: "laptop", threadId: "t1", message: "Now" })).status).toBe(200);
  const tool = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "bodo_t3", arguments: { action: "send", host: "laptop", thread_id: "t1", message: "Now", mode: "steer" } } };
  await b.post(`${b.base}/mcp`, tool);
  expect(b.t3.moves).toEqual([]);
});
