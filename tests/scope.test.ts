import { describe, expect, test } from "bun:test";
import { startBoardServer } from "../src/server";
import { ticketFor } from "../src/shared/ticket";
import type { BoardState, Post } from "../src/shared/types";
import { png } from "./png";

function makeDualBoard() {
  const running = startBoardServer({
    port: 0,
    hostname: "127.0.0.1",
    dbPath: ":memory:",
    hubHost: "mac-studio",
    boardUrl: "https://bodo.taile0f16.ts.net",
    scopedListeners: [
      {
        name: "cag",
        port: 0,
        hostname: "127.0.0.1",
        url: "https://bodo-cag.tail5017c4.ts.net",
        hosts: ["mbp-16", "mac-mini", "mos-linux"],
        repos: ["os", "cag", "ampry", "vhl"],
      },
    ],
  });
  const primary = `http://127.0.0.1:${running.server.port}`;
  const cag = `http://127.0.0.1:${running.scoped[0]!.server.port}`;
  return { running, primary, cag };
}

async function mcpCall(
  base: string,
  name: string,
  args: Record<string, unknown>,
  id = 1
): Promise<{ isError?: boolean; text: string }> {
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    result: { isError?: boolean; content: Array<{ text: string }> };
  };
  return {
    isError: body.result.isError,
    text: body.result.content.map((c) => c.text).join("\n"),
  };
}

describe("scoped listener (bodo-cag) fail-closed isolation", () => {
  test("has no part in letting Bodo into T3, or in putting messages into running turns", async () => {
    const { running, primary, cag } = makeDualBoard();
    try {
      const post = (url: string, body: unknown, headers = {}) =>
        fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
      const node = { host: "mbp-16", t3Url: "https://mbp-16.example.ts.net", relayUrl: "http://mbp-16.example.ts.net:3334", signIn: { state: "on" } };
      const nodes = async (base: string) => ((await (await fetch(`${base}/api/state`)).json()) as BoardState).nodes;

      // The primary board shows it, and this one doesn't
      await post(`${primary}/api/nodes/sync`, node);
      expect((await nodes(primary))[0]!.signIn).toEqual({ state: "on" });
      expect((await nodes(cag))[0]).toMatchObject({ host: "mbp-16" });
      expect((await nodes(cag))[0]!.signIn).toBeUndefined();
      // A machine that joined here can't be allowed at all
      await post(`${cag}/api/nodes/sync`, node);
      expect((await nodes(primary))[0]!.signIn).toBeUndefined();

      const opened = { "sec-fetch-site": "none", "sec-fetch-mode": "navigate" };
      for (const path of ["/api/t3/signin?host=mbp-16", "/api/t3/signin/back?state=s&code=c"]) {
        expect((await fetch(`${cag}${path}`, { headers: opened, redirect: "manual" })).status).toBe(403);
      }
      const ticket = running.hub.signIns.ticket("mbp-16", { action: "send" });
      for (const [path, body] of [
        ["/api/t3/signin/remove", { host: "mbp-16" }],
        ["/api/t3/confirm", { ticket, is: ticketFor("mbp-16", { action: "send" }) }],
        ["/api/settings", { whenBusy: "now" }],
      ] as const) {
        expect([path, (await post(`${cag}${path}`, body, { origin: cag })).status]).toEqual([path, 403]);
      }
      expect((await post(`${cag}/api/t3/action`, { action: "send", host: "mbp-16", threadId: "t1", message: "Now", mode: "steer" })).status).toBe(400);
      expect(running.hub.whenBusy()).toBe("wait");
      // And it wasn't used up by asking here
      expect(running.hub.signIns.confirm(ticket, ticketFor("mbp-16", { action: "send" }))).toBe(true);
      expect(running.hub.signIns.confirm(ticket, ticketFor("mbp-16", { action: "send" }))).toBe(false);
    } finally {
      running.stop();
    }
  });

  test("isolates reads across /api/health, /api/state, /api/read, /api/decisions, /api/inbox, /llms.txt, and MCP", async () => {
    const { running, primary, cag } = makeDualBoard();
    try {
      // Seed personal data on primary board (including a personal MSA-1 post on repo "os"!)
      const personalShape = running.hub.createPost({
        agent: "shape-orchestrator",
        host: "mac-studio",
        repo: "shape",
        state: "needs-you",
        message: "SECRET_PERSONAL_SHAPE_QUESTION",
        choices: ["Ship", "Hold"],
        to: "shared-agent",
      });
      running.hub.createReply(
        { postId: personalShape.id, author: "you", source: "human", message: "SECRET_SHAPE_ANSWER" },
        false
      );
      const personalTodo = running.hub.createPost({
        agent: "msa-1",
        host: "mac-studio",
        repo: "fleet",
        state: "todo",
        message: "SECRET_PERSONAL_TODO",
      });
      const personalOnOsRepo = running.hub.createPost({
        agent: "msa-1",
        host: "mac-studio",
        repo: "os",
        state: "note",
        message: "SECRET_MAC_STUDIO_NOTE_ABOUT_OS",
      });
      const legacyPersonalOnMbp16 = running.hub.createPost({
        agent: "coin-bot",
        host: "mbp-16",
        repo: "coin",
        state: "working",
        message: "SECRET_LEGACY_COIN_ON_MBP16",
      });
      // Seed personal hook
      running.db.upsertAgentHook({
        agent: "grok-personal",
        url: "https://hooks.personal.example/secret",
        secret: "whsec_secret",
      });

      // Seed personal and CAG T3 nodes
      running.hub.syncT3Node({
        host: "mac-studio",
        t3Url: "https://mac-studio.taile0f16.ts.net",
        relayUrl: null,
        projects: [{ id: "proj-shape", title: "shape", workspaceRoot: "/Users/brijr/Projects/shape" }],
        threads: [
          {
            id: "thr-personal-1",
            host: "mac-studio",
            t3Url: "https://mac-studio.taile0f16.ts.net/t/1",
            projectId: "proj-shape",
            projectTitle: "shape",
            title: "SECRET_PERSONAL_T3_THREAD",
            provider: "claudeAgent",
            branch: "main",
            worktreePath: null,
            isSubagent: false,
            parentThreadId: null,
            runStatus: "running",
            latestMessage: "SECRET_T3_MSG",
            updatedAt: new Date().toISOString(),
            pullRequests: [],
            pendingRequests: [],
          },
        ],
        workflowQuestions: [],
      });

      running.hub.syncT3Node({
        host: "mbp-16",
        t3Url: "https://mbp-16.tail5017c4.ts.net",
        relayUrl: "http://mbp-16.tail5017c4.ts.net:3334",
        projects: [{ id: "proj-os", title: "os", workspaceRoot: "/Users/brijr/projects/os" }],
        threads: [
          {
            id: "thr-cag-1",
            host: "mbp-16",
            t3Url: "https://mbp-16.tail5017c4.ts.net/t/1",
            projectId: "proj-os",
            projectTitle: "os",
            title: "CAG_MOS_THREAD",
            provider: "codex",
            branch: "feat/fax",
            worktreePath: null,
            isSubagent: false,
            parentThreadId: null,
            runStatus: "running",
            latestMessage: "Working on fax button",
            updatedAt: new Date().toISOString(),
            pullRequests: [],
            pendingRequests: [],
          },
        ],
        workflowQuestions: [],
      });

      // Seed a legacy CAG post and a scoped CAG post
      const legacyCag = running.hub.createPost({
        agent: "mos-orchestrator",
        host: "mac-mini",
        repo: "os",
        state: "note",
        message: "VISIBLE_LEGACY_CAG_POST",
        to: "shared-agent",
      });
      const cagPostRes = await fetch(`${cag}/api/posts`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          agent: "mos-orchestrator",
          host: "mbp-16",
          repo: "os",
          state: "needs-you",
          message: "VISIBLE_SCOPED_CAG_QUESTION",
          choices: ["Approve", "Hold"],
        }),
      });
      expect(cagPostRes.status).toBe(201);
      const cagPost = (await cagPostRes.json()) as Post;
      expect(cagPost.scope).toBe("cag");

      // Bridger answers on his primary board (human authority)
      const answerRes = await fetch(`${primary}/api/posts/${cagPost.id}/replies`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://bodo.taile0f16.ts.net",
        },
        body: JSON.stringify({ author: "you", source: "human", message: "VISIBLE_CAG_HUMAN_ANSWER", resolve: true }),
      });
      expect(answerRes.status).toBe(201);

      // 1. /api/health hides mac-studio and advertises bodo-cag URL
      const health = (await (await fetch(`${cag}/api/health`)).json()) as Record<string, unknown>;
      expect(health).toEqual({
        ok: true,
        host: "cag",
        scope: "cag",
        mcpUrl: "https://bodo-cag.tail5017c4.ts.net/mcp",
      });

      // 2. /api/state contains ONLY CAG posts/nodes/threads and zero hooks or secrets
      const cagState = (await (await fetch(`${cag}/api/state`)).json()) as BoardState;
      const cagStateStr = JSON.stringify(cagState);
      expect(cagState.hubHost).toBe("cag");
      expect(cagState.boardUrl).toBe("https://bodo-cag.tail5017c4.ts.net");
      expect(cagState.hooks).toBeUndefined();
      expect(cagState.nodes.map((n) => n.host)).toEqual(["mbp-16"]);
      expect(cagState.now.t3Threads.map((t) => t.id)).toEqual(["thr-cag-1"]);
      expect(cagStateStr).toContain("VISIBLE_SCOPED_CAG_QUESTION");
      expect(cagStateStr).toContain("VISIBLE_LEGACY_CAG_POST");
      expect(cagStateStr).not.toContain("SECRET_");
      expect(cagStateStr).not.toContain("mac-studio");
      expect(cagStateStr).not.toContain("hooks.personal.example");
      expect(cagStateStr).not.toContain(personalShape.id);
      expect(cagStateStr).not.toContain(personalTodo.id);
      expect(cagStateStr).not.toContain(personalOnOsRepo.id);
      expect(cagStateStr).not.toContain(legacyPersonalOnMbp16.id);

      // Primary board STILL sees everything (one unified board for Bridger!)
      const primaryState = (await (await fetch(`${primary}/api/state`)).json()) as BoardState;
      const primaryStr = JSON.stringify(primaryState);
      expect(primaryStr).toContain("SECRET_PERSONAL_SHAPE_QUESTION");
      expect(primaryStr).toContain("VISIBLE_SCOPED_CAG_QUESTION");
      expect(primaryState.nodes.map((n) => n.host).sort()).toEqual(["mac-studio", "mbp-16"]);

      // 3. /api/read?full=true and /api/read?decisions=true and /api/decisions
      const readFull = await (await fetch(`${cag}/api/read?full=true&for=shared-agent`)).text();
      expect(readFull).toContain("https://bodo-cag.tail5017c4.ts.net");
      expect(readFull).toContain("VISIBLE_LEGACY_CAG_POST");
      expect(readFull).not.toContain("SECRET_");
      expect(readFull).not.toContain("mac-studio");

      const readDecisions = await (await fetch(`${cag}/api/read?decisions=true`)).text();
      expect(readDecisions).toContain("VISIBLE_CAG_HUMAN_ANSWER");
      expect(readDecisions).not.toContain("SECRET_SHAPE_ANSWER");

      const apiDecisions = (await (await fetch(`${cag}/api/decisions`)).json()) as {
        decisions: Array<{ postId: string }>;
      };
      expect(apiDecisions.decisions.map((d) => d.postId)).toEqual([cagPost.id]);

      // 4. /api/inbox?for=shared-agent only returns CAG handoffs
      const inboxRes = await fetch(`${cag}/api/inbox?for=shared-agent&format=json`);
      expect(inboxRes.status).toBe(200);
      const inbox = (await inboxRes.json()) as { handoffs: Post[] };
      expect(inbox.handoffs.map((p) => p.id)).toEqual([legacyCag.id]);

      // 5. /llms.txt uses bodo-cag URL and mentions scope
      const llms = await (await fetch(`${cag}/llms.txt`)).text();
      expect(llms).toContain("https://bodo-cag.tail5017c4.ts.net");
      expect(llms).not.toContain("bodo.taile0f16.ts.net");

      // 6. MCP bodo_read, bodo_read(decisions=true), resources/read, and bodo_t3(list_projects)
      const mcpRead = await mcpCall(cag, "bodo_read", { full: true, for: "mos-orchestrator" });
      expect(mcpRead.isError).toBeFalsy();
      expect(mcpRead.text).toContain("VISIBLE_CAG_HUMAN_ANSWER");
      expect(mcpRead.text).not.toContain("SECRET_");
      expect(mcpRead.text).not.toContain("mac-studio");

      const mcpResRead = await fetch(`${cag}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 99,
          method: "resources/read",
          params: { uri: "bodo://state" },
        }),
      });
      const mcpResText = JSON.stringify(await mcpResRead.json());
      expect(mcpResText).toContain("VISIBLE_SCOPED_CAG_QUESTION");
      expect(mcpResText).not.toContain("SECRET_");

      const mcpT3List = await mcpCall(cag, "bodo_t3", { action: "list_projects" });
      expect(mcpT3List.text).toContain("mbp-16");
      expect(mcpT3List.text).not.toContain("mac-studio");
      expect(mcpT3List.text).not.toContain("proj-shape");
    } finally {
      running.stop();
    }
  });

  test("enforces write validation, prevents cross-scope mutations, human-reply forgery, image leaks, and SSRF", async () => {
    const { running, primary, cag } = makeDualBoard();
    try {
      // Upload a personal image on primary and a CAG image on cag
      const personalImgRes = await fetch(`${primary}/api/images`, {
        method: "POST",
        body: png(100, 100),
      });
      const personalImg = (await personalImgRes.json()) as { id: string };

      const cagImgRes = await fetch(`${cag}/api/images`, {
        method: "POST",
        body: png(200, 200),
      });
      expect(cagImgRes.status).toBe(201);
      const cagImg = (await cagImgRes.json()) as { id: string; url: string };
      expect(cagImg.url).toBe(`https://bodo-cag.tail5017c4.ts.net/api/images/${cagImg.id}`);

      // Personal image returns 404 on cag; CAG image returns 200 on BOTH cag and primary
      expect((await fetch(`${cag}/api/images/${personalImg.id}`)).status).toBe(404);
      expect((await fetch(`${cag}/api/images/${cagImg.id}`)).status).toBe(200);
      expect((await fetch(`${primary}/api/images/${cagImg.id}`)).status).toBe(200);

      // CAG cannot attach a personal image to a post
      const attachPersonalImg = await fetch(`${cag}/api/posts`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          agent: "mos-agent",
          host: "mbp-16",
          repo: "os",
          message: "steal image",
          images: [personalImg.id],
        }),
      });
      expect(attachPersonalImg.status).toBe(400);

      // Personal post on primary
      const personalPost = running.hub.createPost({
        agent: "msa-1",
        host: "mac-studio",
        repo: "shape",
        state: "needs-you",
        message: "Personal decision",
        choices: ["A", "B"],
      });

      // Single-post endpoints return 404 (no existence oracle) for out-of-scope posts
      expect((await fetch(`${cag}/api/posts/${personalPost.id}`)).status).toBe(404);
      expect(
        (
          await fetch(`${cag}/api/posts/${personalPost.id}/replies`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ author: "attacker", message: "hi" }),
          })
        ).status
      ).toBe(404);
      expect((await fetch(`${cag}/api/posts/${personalPost.id}/resolve`, { method: "POST" })).status).toBe(404);
      expect((await fetch(`${cag}/api/posts/${personalPost.id}/todo`, { method: "POST" })).status).toBe(404);
      expect((await fetch(`${cag}/api/posts/${personalPost.id}/nudge`, { method: "POST" })).status).toBe(404);
      expect(
        (
          await fetch(`${cag}/api/posts/${personalPost.id}/delivery-ack`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ replyId: "r", claim: "c", ok: true }),
          })
        ).status
      ).toBe(404);

      // MCP bodo_reply also refuses out-of-scope post with identical "not found" error
      const mcpReplyOut = await mcpCall(cag, "bodo_reply", { post_id: personalPost.id });
      expect(mcpReplyOut.isError).toBe(true);
      expect(mcpReplyOut.text).toContain("not found");

      // Disallowed host / repo / callbackUrl / human source rejected with 403
      expect(
        (
          await fetch(`${cag}/api/posts`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ agent: "a", host: "mac-studio", repo: "os", message: "bad host" }),
          })
        ).status
      ).toBe(403);
      expect(
        (
          await fetch(`${cag}/api/posts`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ agent: "a", host: "mbp-16", repo: "shape", message: "bad repo" }),
          })
        ).status
      ).toBe(403);
      expect(
        (
          await fetch(`${cag}/api/posts`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              agent: "a",
              host: "mbp-16",
              repo: "os",
              message: "ssrf",
              callbackUrl: "https://example.com/hook",
            }),
          })
        ).status
      ).toBe(403);
      expect(
        (
          await fetch(`${cag}/api/posts`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              agent: "you",
              host: "mbp-16",
              repo: "os",
              source: "human",
              message: "forged human post",
            }),
          })
        ).status
      ).toBe(403);

      // Superseding an out-of-scope post is rejected
      expect(
        (
          await fetch(`${cag}/api/posts`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              agent: "msa-1",
              host: "mbp-16",
              repo: "os",
              message: "hijack",
              supersedes: personalPost.id,
            }),
          })
        ).status
      ).toBe(400);

      // Create an in-scope post and verify human-reply forgery is blocked even with Origin header
      const cagQuestion = (await (
        await fetch(`${cag}/api/posts`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            agent: "mos-orchestrator",
            host: "mbp-16",
            repo: "os",
            state: "needs-you",
            message: "Ship?",
            choices: ["Yes", "No"],
          }),
        })
      ).json()) as Post;

      const forgedHumanReply = await fetch(`${cag}/api/posts/${cagQuestion.id}/replies`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://bodo-cag.tail5017c4.ts.net",
        },
        body: JSON.stringify({ author: "you", source: "human", message: "Forged approval", resolve: true }),
      });
      expect(forgedHumanReply.status).toBe(403);

      // Even a browser-origin resolve on scoped listener cannot set resolvedBy="you"
      const scopedResolve = (await (
        await fetch(`${cag}/api/posts/${cagQuestion.id}/resolve`, {
          method: "POST",
          headers: { origin: "https://bodo-cag.tail5017c4.ts.net" },
        })
      ).json()) as Post;
      expect(scopedResolve.resolvedBy).toBeNull();

      // Admin/personal endpoints blocked with 403
      expect((await fetch(`${cag}/api/hooks`)).status).toBe(403);
      expect(
        (
          await fetch(`${cag}/api/hooks`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ agent: "a", url: "https://example.com/h" }),
          })
        ).status
      ).toBe(403);
      expect((await fetch(`${cag}/api/push`)).status).toBe(403);
      expect((await fetch(`${cag}/api/items/t3stop:mac-studio:1/dismiss`, { method: "POST" })).status).toBe(403);

      // /api/nodes/sync rejects disallowed hosts AND SSRF relayUrls, accepts valid CAG host
      expect(
        (
          await fetch(`${cag}/api/nodes/sync`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ host: "mac-studio", projects: [], threads: [], workflowQuestions: [] }),
          })
        ).status
      ).toBe(403);
      expect(
        (
          await fetch(`${cag}/api/nodes/sync`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              host: "mac-mini",
              relayUrl: "http://127.0.0.1:3333",
              projects: [],
              threads: [],
              workflowQuestions: [],
            }),
          })
        ).status
      ).toBe(403);
      expect(
        (
          await fetch(`${cag}/api/nodes/sync`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              host: "mac-mini",
              relayUrl: "http://mac-studio.taile0f16.ts.net:3334",
              projects: [],
              threads: [],
              workflowQuestions: [],
            }),
          })
        ).status
      ).toBe(403);
      expect(
        (
          await fetch(`${cag}/api/nodes/sync`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              host: "mac-mini",
              relayUrl: "http://mac-mini.tail5017c4.ts.net:3334",
              projects: [],
              threads: [],
              workflowQuestions: [],
            }),
          })
        ).status
      ).toBe(200);

      // /api/t3/action and MCP bodo_t3 reject omitted host (never defaults to mac-studio!) and personal host
      expect(
        (
          await fetch(`${cag}/api/t3/action`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ action: "show", threadId: "t1" }),
          })
        ).status
      ).toBe(403);
      expect(
        (
          await fetch(`${cag}/api/t3/action`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ action: "show", host: "mac-studio", threadId: "t1" }),
          })
        ).status
      ).toBe(403);
      const mcpT3Blocked = await mcpCall(cag, "bodo_t3", { action: "show", thread_id: "t1" });
      expect(mcpT3Blocked.isError).toBe(true);
      expect(mcpT3Blocked.text).toContain("explicit `host`");
    } finally {
      running.stop();
    }
  });

  test("the human's words on a task can't be written, sent or repeated from a scoped listener", async () => {
    const { running, primary, cag } = makeDualBoard();
    try {
      const { id } = running.hub.createPost({ agent: "worker", host: "mbp-16", repo: "os", state: "todo", message: "Pick a colour" });
      const send = (base: string, path: string, body: unknown = {}) =>
        fetch(`${base}${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", origin: base },
          body: JSON.stringify(body),
        });
      const reply = { message: "Blue", author: "you", resolve: true };
      const key = "k3y0000000000000000001";
      expect((await send(cag, `/api/posts/${id}/replies`, { ...reply, source: "human" })).status).toBe(403);
      expect((await send(cag, `/api/posts/${id}/replies`, { ...reply, source: "human", key })).status).toBe(400);
      // Whoever it says it is, an agent can only add to a task
      expect((await send(cag, `/api/posts/${id}/replies`, reply)).status).toBeLessThan(300);
      expect(running.db.getPost(id)).toMatchObject({ resolvedAt: null, pickup: null });

      expect((await send(primary, `/api/posts/${id}/replies`, { ...reply, resolve: false, source: "human", key })).status).toBeLessThan(300);
      expect(running.db.getPost(id)).toMatchObject({ resolvedAt: null, pickup: "waiting" });
      expect((await send(cag, `/api/posts/${id}/nudge`)).status).toBe(403);

      // What is still on its way shows on both, as far as each can see the post
      const other = running.hub.createPost({ agent: "worker", host: "mac-studio", repo: "shop", state: "todo", message: "Pick a font" });
      await send(primary, `/api/posts/${other.id}/replies`, { ...reply, resolve: false, source: "human" });
      const undelivered = async (base: string) =>
        ((await (await fetch(`${base}/api/state`)).json()) as BoardState).undelivered.map((p) => p.id);
      expect(await undelivered(primary)).toEqual([other.id, id]);
      expect(await undelivered(cag)).toEqual([id]);

      // Nor can it say what was seen, or find out what was sent
      const seen = { replies: [], open: true };
      expect((await send(cag, `/api/posts/${id}/replies`, { ...reply, source: "http", seen })).status).toBe(400);
      expect((await fetch(`${cag}/api/sent/${key}`)).status).toBe(404);
      expect(await (await fetch(`${primary}/api/sent/${key}`)).json()).toEqual({ sent: true });
      running.hub.syncT3Node({
        host: "mbp-16", t3Url: null, relayUrl: null, projects: [], threads: [],
        workflowQuestions: [{ runId: "w1", waitName: "plan", workflowName: "Launch", prompt: "Which?", choices: [], createdAt: "2026-01-02T12:00:00Z" }],
      });
      const cards = async (base: string) =>
        ((await (await fetch(`${base}/api/state`)).json()) as BoardState).needsYou.map((i) => "seen" in i);
      expect([await cards(primary), await cards(cag)]).toEqual([[true], [false]]);
    } finally {
      running.stop();
    }
  });

  test("filters SSE /api/events and /api/events/agent to CAG scope only", async () => {
    const { running, cag } = makeDualBoard();
    const ac1 = new AbortController();
    const ac2 = new AbortController();
    try {
      const evRes = await fetch(`${cag}/api/events`, { signal: ac1.signal });
      expect(evRes.status).toBe(200);
      const agentRes = await fetch(`${cag}/api/events/agent?for=shared-agent`, { signal: ac2.signal });
      expect(agentRes.status).toBe(200);

      const readUntil = async (
        stream: ReadableStream<Uint8Array>,
        needle: string,
        timeoutMs = 2000
      ): Promise<string> => {
        const reader = stream.getReader();
        const decoder = new TextDecoder();
        let buf = "";
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const chunk = await Promise.race([
            reader.read(),
            Bun.sleep(50).then(() => null),
          ]);
          if (chunk === null) continue;
          if (chunk.done) break;
          buf += decoder.decode(chunk.value, { stream: true });
          if (buf.includes(needle)) break;
        }
        reader.releaseLock();
        return buf;
      };

      const evPromise = readUntil(evRes.body!, "CAG_LIVE_EVENT");
      const agentPromise = readUntil(agentRes.body!, "CAG_HANDOFF_EVENT");

      // Emit a personal post + handoff first (must NOT appear on CAG streams)
      running.hub.createPost({
        agent: "msa-1",
        host: "mac-studio",
        repo: "shape",
        to: "shared-agent",
        state: "note",
        message: "SECRET_PERSONAL_SSE_LEAK",
      });
      // Then emit a CAG post + handoff (MUST appear on CAG streams)
      running.hub.createPost({
        agent: "mos-orchestrator",
        host: "mbp-16",
        repo: "os",
        to: "shared-agent",
        state: "note",
        scope: "cag",
        message: "CAG_LIVE_EVENT CAG_HANDOFF_EVENT",
      });

      const [evText, agentText] = await Promise.all([evPromise, agentPromise]);
      expect(evText).toContain("CAG_LIVE_EVENT");
      expect(evText).not.toContain("SECRET_PERSONAL_SSE_LEAK");
      expect(agentText).toContain("CAG_HANDOFF_EVENT");
      expect(agentText).not.toContain("SECRET_PERSONAL_SSE_LEAK");
    } finally {
      ac1.abort();
      ac2.abort();
      running.stop();
    }
  });

  test("prevents cross-scope replaceKey/done/threadId hijacking and allows minimal bodo_ask without host/repo", async () => {
    const { running, cag } = makeDualBoard();
    try {
      // Personal monitor post + personal open question + personal T3 thread
      const personalMon = running.hub.createPost({
        agent: "ops-agent",
        host: "mac-studio",
        repo: "shape",
        state: "working",
        replaceKey: "heartbeat",
        message: "PERSONAL_MONITOR_POST",
      });
      const personalAsk = running.hub.createPost({
        agent: "ops-agent",
        host: "mac-studio",
        repo: "shape",
        state: "needs-you",
        message: "PERSONAL_ASK_POST",
        choices: ["A", "B"],
      });
      running.hub.syncT3Node({
        host: "mac-studio",
        t3Url: "https://mac-studio.taile0f16.ts.net",
        relayUrl: null,
        projects: [{ id: "p1", title: "shape", workspaceRoot: "/tmp/shape" }],
        threads: [
          {
            id: "thr-mac-studio-secret",
            host: "mac-studio",
            t3Url: null,
            projectId: "p1",
            projectTitle: "shape",
            title: "Secret thread",
            provider: "codex",
            branch: "main",
            worktreePath: null,
            isSubagent: false,
            parentThreadId: null,
            runStatus: "running",
            latestMessage: null,
            updatedAt: new Date().toISOString(),
            pullRequests: [],
            pendingRequests: [],
          },
        ],
        workflowQuestions: [],
      });

      // CAG agent with same name + same replaceKey cannot delete personal monitor post
      const cagMon = await fetch(`${cag}/api/posts`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          agent: "ops-agent",
          host: "mbp-16",
          repo: "os",
          state: "working",
          replaceKey: "heartbeat",
          message: "CAG_MONITOR_POST",
        }),
      });
      expect(cagMon.status).toBe(201);
      expect(running.db.getPost(personalMon.id)).not.toBeNull();

      // CAG agent posting `done` cannot resolve personal question or clear mac-studio presence
      const cagDone = await fetch(`${cag}/api/posts`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          agent: "ops-agent",
          host: "mbp-16",
          repo: "os",
          state: "done",
          message: "Finished CAG task",
        }),
      });
      expect(cagDone.status).toBe(201);
      expect(running.db.getPost(personalAsk.id)?.resolvedAt).toBeNull();
      expect(running.db.listActivePresence(60).some((p) => p.postId === personalAsk.id)).toBe(true);

      // CAG agent cannot bind a post to a mac-studio threadId
      const hijackThread = await fetch(`${cag}/api/posts`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          agent: "ops-agent",
          host: "mbp-16",
          repo: "os",
          threadId: "thr-mac-studio-secret",
          message: "hijack thread",
        }),
      });
      expect(hijackThread.status).toBe(403);

      // Minimal MCP bodo_ask omitting host and repo works cleanly and stamps scope="cag"
      const minimalAsk = await mcpCall(cag, "bodo_ask", {
        question: "Deploy CAG preview?",
        choices: ["Deploy", "Hold"],
      });
      expect(minimalAsk.isError).toBeFalsy();
      expect(minimalAsk.text).toContain("https://bodo-cag.tail5017c4.ts.net");
      const cagState = (await (await fetch(`${cag}/api/state`)).json()) as BoardState;
      const created = cagState.stream.find((p) => p.message === "Deploy CAG preview?");
      expect(created?.scope).toBe("cag");
      expect(created?.host).toBe("cag");
    } finally {
      running.stop();
    }
  });
});
