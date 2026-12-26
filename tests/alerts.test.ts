import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { startBoardServer } from "../src/server";
import { BoardDb } from "../src/server/db";
import { BoardHub } from "../src/server/hub";
import type { NeedsYouItem, T3PendingRequest, T3Thread, T3WorkflowQuestion } from "../src/shared/types";
import { getT3DbPath, isDirectHumanMessage, T3LocalReader } from "../src/t3/reader";

function makeThread(id: string, extra: Partial<T3Thread> = {}): T3Thread {
  return {
    id,
    host: "studio",
    t3Url: null,
    projectId: "p",
    projectTitle: "shop",
    title: id,
    provider: "claudeAgent",
    branch: null,
    worktreePath: null,
    isSubagent: false,
    parentThreadId: null,
    runStatus: "idle",
    latestMessage: null,
    updatedAt: new Date().toISOString(),
    pullRequests: [],
    pendingRequests: [],
    ...extra,
  };
}

function makeApproval(id: string, threadId: string, summary = `Run ${id}`): T3PendingRequest {
  return {
    id,
    threadId,
    kind: "approval",
    summary,
    createdAt: new Date().toISOString(),
  };
}

function syncThreads(
  hub: BoardHub,
  threads: T3Thread[],
  workflowQuestions: T3WorkflowQuestion[] = []
): void {
  hub.syncT3Node({
    host: "studio",
    t3Url: null,
    relayUrl: null,
    projects: [],
    threads,
    workflowQuestions,
  });
}

describe("approval burst coalescing", () => {
  test("6 sequential approvals on one thread raise only 1 alert while all pending approvals stay in state.needsYou", () => {
    const running = startBoardServer({
      port: 0,
      dbPath: ":memory:",
      hubHost: "studio",
      approvalCooldownMs: 60_000,
    });
    try {
      const alerts: NeedsYouItem[] = [];
      running.hub.subscribe((e) => {
        if (e.type === "needs_you") alerts.push(e.data as NeedsYouItem);
      });

      // 6 sequential approvals on thread t9
      for (let i = 1; i <= 6; i++) {
        const req = makeApproval(`req${i}`, "t9", `Run command ${i}`);
        syncThreads(running.hub, [
          makeThread("t9", { runStatus: "running", pendingRequests: [req] }),
        ]);
        // Pending approval is visible on the board UI
        const visible = running.hub
          .getState()
          .needsYou.filter((item) => item.kind === "t3-request" && item.threadId === "t9");
        expect(visible.map((v) => v.id)).toEqual([`t3req:studio:req${i}`]);
        syncThreads(running.hub, [makeThread("t9", { runStatus: "running" })]);
      }

      // Simultaneous approvals on the same thread also all remain visible in state.needsYou
      const batch = [makeApproval("req7", "t9"), makeApproval("req8", "t9")];
      syncThreads(running.hub, [
        makeThread("t9", { runStatus: "running", pendingRequests: batch }),
      ]);
      const visibleIds = running.hub
        .getState()
        .needsYou.filter((item) => item.kind === "t3-request" && item.threadId === "t9")
        .map((i) => i.id)
        .sort();
      expect(visibleIds).toEqual(["t3req:studio:req7", "t3req:studio:req8"]);

      // Only the first approval alerted
      expect(alerts.map((a) => a.id)).toEqual(["t3req:studio:req1"]);
    } finally {
      running.stop();
    }
  });

  test("approvals on different threads alert independently, cooldown expiry re-alerts, and posts/questions are never throttled", async () => {
    const running = startBoardServer({
      port: 0,
      dbPath: ":memory:",
      hubHost: "studio",
      approvalCooldownMs: 60,
    });
    try {
      const alerts: NeedsYouItem[] = [];
      running.hub.subscribe((e) => {
        if (e.type === "needs_you") alerts.push(e.data as NeedsYouItem);
      });

      // Thread A and Thread B each alert once
      syncThreads(running.hub, [
        makeThread("tA", { runStatus: "running", pendingRequests: [makeApproval("a1", "tA")] }),
        makeThread("tB", { runStatus: "running", pendingRequests: [makeApproval("b1", "tB")] }),
      ]);
      expect(alerts.map((a) => a.id).sort()).toEqual(["t3req:studio:a1", "t3req:studio:b1"]);

      // Second approval on tA within cooldown is suppressed
      syncThreads(running.hub, [
        makeThread("tA", { runStatus: "running", pendingRequests: [makeApproval("a2", "tA")] }),
      ]);
      expect(alerts).toHaveLength(2);

      // A board `needs-you` post on tA alerts immediately even during tA's approval cooldown
      const post = running.hub.createPost({
        agent: "claude",
        host: "studio",
        repo: "shop",
        threadId: "tA",
        state: "needs-you",
        message: "Ship this change?",
      });
      expect(alerts.at(-1)!.id).toBe(`post:${post.id}`);

      // A workflow question (`kind === "t3-question"`) also alerts immediately during cooldown
      syncThreads(
        running.hub,
        [makeThread("tA", { runStatus: "running", pendingRequests: [makeApproval("a2", "tA")] })],
        [
          {
            runId: "wf1",
            waitName: "confirm",
            workflowName: "release",
            prompt: "Proceed with release?",
            choices: ["Yes", "No"],
            createdAt: new Date().toISOString(),
          },
        ]
      );
      expect(alerts.at(-1)!.id).toBe("t3q:studio:wf1:confirm");

      // Wait for cooldown to expire
      await Bun.sleep(90);

      // A lingering approval (`a2`) already seen does NOT re-alert after cooldown
      syncThreads(running.hub, [
        makeThread("tA", { runStatus: "running", pendingRequests: [makeApproval("a2", "tA")] }),
      ]);
      expect(alerts).toHaveLength(4);

      // A NEW approval (`a3`) on tA AFTER cooldown expires DOES alert again
      syncThreads(running.hub, [
        makeThread("tA", { runStatus: "running", pendingRequests: [makeApproval("a3", "tA")] }),
      ]);
      expect(alerts).toHaveLength(5);
      expect(alerts.at(-1)!.id).toBe("t3req:studio:a3");
    } finally {
      running.stop();
    }
  });

  test("approval cooldown survives hub restart via SQLite persistence", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "bodo-alert-restart-"));
    const dbPath = path.join(dir, "bodo.sqlite");
    try {
      const db1 = new BoardDb(dbPath);
      const hub1 = new BoardHub(db1, {
        hubHost: "studio",
        boardUrl: "http://127.0.0.1:3333",
        approvalCooldownMs: 60_000,
      });
      const alerts1: string[] = [];
      hub1.subscribe((e) => {
        if (e.type === "needs_you") alerts1.push((e.data as NeedsYouItem).id);
      });
      syncThreads(hub1, [
        makeThread("t1", { runStatus: "running", pendingRequests: [makeApproval("r1", "t1")] }),
      ]);
      expect(alerts1).toEqual(["t3req:studio:r1"]);
      hub1.stop();
      db1.close();

      // Restart with the same SQLite DB: second approval inside cooldown must stay suppressed
      const db2 = new BoardDb(dbPath);
      const hub2 = new BoardHub(db2, {
        hubHost: "studio",
        boardUrl: "http://127.0.0.1:3333",
        approvalCooldownMs: 60_000,
      });
      const alerts2: string[] = [];
      hub2.subscribe((e) => {
        if (e.type === "needs_you") alerts2.push((e.data as NeedsYouItem).id);
      });
      syncThreads(hub2, [
        makeThread("t1", { runStatus: "running", pendingRequests: [makeApproval("r2", "t1")] }),
      ]);
      expect(alerts2).toEqual([]);
      expect(hub2.getState().needsYou.map((i) => i.id)).toEqual(["t3req:studio:r2"]);
      hub2.stop();
      db2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("stop alert noise reduction", () => {
  test("holds interactive stops for the grace window, surfaces forgotten ones, and respects dismiss", () => {
    const running = startBoardServer({
      port: 0,
      dbPath: ":memory:",
      hubHost: "studio",
      humanActiveWindowMinutes: 3,
    });
    try {
      const alerts: NeedsYouItem[] = [];
      running.hub.subscribe((e) => {
        if (e.type === "needs_you") alerts.push(e.data as NeedsYouItem);
      });

      const now = Date.now();
      const iso = (offsetMs: number) => new Date(now + offsetMs).toISOString();

      syncThreads(running.hub, [
        // Active human chat: stopped 1m ago (inside 3m grace window) -> suppressed
        makeThread("active-chat", {
          runStatus: "completed",
          latestMessage: "Done — want me to set up the Slack bot too?",
          latestMessageId: "msg-chat-1",
          latestMessageAt: iso(-60_000),
          lastHumanMessageAt: iso(-3 * 60_000),
          updatedAt: iso(-60_000),
        }),
        // Interactive turn the human walked away from: stopped 5m ago (>3m grace) -> surfaces!
        makeThread("forgotten-chat", {
          runStatus: "completed",
          latestMessage: "Which TB tier feels right to you ($29, $35, $39)?",
          latestMessageId: "msg-forgotten-1",
          latestMessageAt: iso(-5 * 60_000),
          lastHumanMessageAt: iso(-7 * 60_000),
          updatedAt: iso(-5 * 60_000),
        }),
        // Long unattended turn: human kicked it off 40m before it stopped -> alerts immediately
        makeThread("long-autonomous", {
          runStatus: "completed",
          latestMessage: "Migration dry run passed. Ready for your review?",
          latestMessageId: "msg-auto-1",
          latestMessageAt: iso(-30_000),
          lastHumanMessageAt: iso(-40 * 60_000),
          updatedAt: iso(-30_000),
        }),
        // Autonomous MCP/scheduled thread with no direct human messages -> alerts immediately
        makeThread("scheduled-watcher", {
          runStatus: "completed",
          latestMessage: "Found 3 items that need your decision. Should I apply them?",
          latestMessageId: "msg-watch-1",
          latestMessageAt: iso(-20_000),
          lastHumanMessageAt: null,
          updatedAt: iso(-20_000),
        }),
        // Older relay payload without new optional fields -> backwards-compatible, alerts
        makeThread("legacy-relay", {
          runStatus: "completed",
          latestMessage: "PR #97 ready — ok to merge?",
          updatedAt: iso(-10_000),
        }),
      ]);

      const stopIds = running.hub
        .getState()
        .needsYou.filter((i) => i.id.startsWith("t3stop:"))
        .map((i) => (i.kind === "t3-request" ? i.threadId : null))
        .sort();
      expect(stopIds).toEqual([
        "forgotten-chat",
        "legacy-relay",
        "long-autonomous",
        "scheduled-watcher",
      ]);
      expect(alerts.map((a) => (a.kind === "t3-request" ? a.threadId : null)).sort()).toEqual([
        "forgotten-chat",
        "legacy-relay",
        "long-autonomous",
        "scheduled-watcher",
      ]);

      // Dismissing a t3stop card removes it cleanly from Needs you
      const forgottenCard = running.hub
        .getState()
        .needsYou.find((i) => i.kind === "t3-request" && i.threadId === "forgotten-chat")!;
      running.hub.dismissItem(forgottenCard.id);
      expect(
        running.hub
          .getState()
          .needsYou.some((i) => i.kind === "t3-request" && i.threadId === "forgotten-chat")
      ).toBe(false);
    } finally {
      running.stop();
    }
  });

  test("answering a Bodo question for a stopped thread does not immediately trigger a spurious t3stop alert", () => {
    const running = startBoardServer({
      port: 0,
      dbPath: ":memory:",
      hubHost: "studio",
    });
    try {
      const alerts: string[] = [];
      running.hub.subscribe((e) => {
        if (e.type === "needs_you") alerts.push((e.data as NeedsYouItem).id);
      });

      const stopAt = new Date(Date.now() - 5_000).toISOString();
      const post = running.hub.createPost({
        agent: "claude",
        host: "studio",
        repo: "shop",
        threadId: "orch",
        state: "needs-you",
        message: "Merge PR #447?",
      });
      syncThreads(running.hub, [
        makeThread("orch", {
          runStatus: "completed",
          latestMessage: "PR #447 is green — ok to merge?",
          latestMessageId: "msg-orch-1",
          latestMessageAt: stopAt,
          updatedAt: stopAt,
        }),
      ]);
      expect(alerts).toEqual([`post:${post.id}`]);

      // Human answers on Bodo before the delivery nudge wakes T3: no t3stop should fire
      running.hub.createReply({ postId: post.id, message: "Yes, merge", source: "human" });
      expect(alerts).toEqual([`post:${post.id}`]);
      expect(running.hub.getState().needsYou.filter((i) => i.id.startsWith("t3stop:"))).toHaveLength(0);

      // A later, new stop after the reply without posting to Bodo DOES fire
      const laterStop = new Date(Date.now() + 5_000).toISOString();
      syncThreads(running.hub, [
        makeThread("orch", {
          runStatus: "completed",
          latestMessage: "PR #448 is ready — should I merge it too?",
          latestMessageId: "msg-orch-2",
          latestMessageAt: laterStop,
          updatedAt: laterStop,
        }),
      ]);
      expect(alerts).toHaveLength(2);
      expect(alerts[1]).toStartWith("t3stop:studio:orch:");
    } finally {
      running.stop();
    }
  });

  test("duplicate stop alerts with updatedAt shifting by 10 ms only fire once", () => {
    const running = startBoardServer({
      port: 0,
      dbPath: ":memory:",
      hubHost: "studio",
    });
    try {
      const alerts: string[] = [];
      running.hub.subscribe((e) => {
        if (e.type === "needs_you") alerts.push((e.data as NeedsYouItem).id);
      });

      const base = Date.now() - 2_000;
      const t1 = new Date(base).toISOString();
      const t1Plus10ms = new Date(base + 10).toISOString();

      // 1. Primary path: latestMessageId
      syncThreads(running.hub, [
        makeThread("gui-msg", {
          runStatus: "completed",
          latestMessage: "Plan ready — want me to implement it?",
          latestMessageId: "msg-754",
          lastRunOrdinal: 754,
          updatedAt: t1,
        }),
      ]);
      syncThreads(running.hub, [
        makeThread("gui-msg", {
          runStatus: "completed",
          latestMessage: "Plan ready — want me to implement it?",
          latestMessageId: "msg-754",
          lastRunOrdinal: 754,
          updatedAt: t1Plus10ms,
        }),
      ]);
      expect(alerts).toEqual(["t3stop:studio:gui-msg:msg-754"]);

      // A new turn with a new message ID DOES alert
      syncThreads(running.hub, [
        makeThread("gui-msg", {
          runStatus: "completed",
          latestMessage: "Plan ready — want me to implement it?",
          latestMessageId: "msg-755",
          lastRunOrdinal: 755,
          updatedAt: new Date(base + 5_000).toISOString(),
        }),
      ]);
      expect(alerts).toEqual(["t3stop:studio:gui-msg:msg-754", "t3stop:studio:gui-msg:msg-755"]);

      // 2. Fallback path: lastRunOrdinal when latestMessageId is absent
      syncThreads(running.hub, [
        makeThread("gui-run", {
          runStatus: "completed",
          latestMessage: "Ready to ship?",
          lastRunOrdinal: 42,
          updatedAt: t1,
        }),
      ]);
      syncThreads(running.hub, [
        makeThread("gui-run", {
          runStatus: "completed",
          latestMessage: "Ready to ship?",
          lastRunOrdinal: 42,
          updatedAt: t1Plus10ms,
        }),
      ]);
      expect(alerts.filter((id) => id.includes("gui-run"))).toEqual(["t3stop:studio:gui-run:run:42"]);

      // 3. Legacy relay fallback: neither latestMessageId nor lastRunOrdinal, even across minute boundary
      syncThreads(running.hub, [
        makeThread("gui-legacy", {
          runStatus: "completed",
          latestMessage: "Should I deploy?",
          updatedAt: t1,
        }),
      ]);
      syncThreads(running.hub, [
        makeThread("gui-legacy", {
          runStatus: "completed",
          latestMessage: "Should I deploy?",
          updatedAt: t1Plus10ms,
        }),
      ]);
      expect(alerts.filter((id) => id.includes("gui-legacy"))).toHaveLength(1);
    } finally {
      running.stop();
    }
  });
});

describe("T3LocalReader direct-human detection and stable stop fields", () => {
  test("distinguishes direct human chat from Bodo replies, agent relays, and automated triggers", () => {
    expect(isDirectHumanMessage({ createdBy: "user", creationSource: "web", text: "yes" })).toBe(true);
    expect(
      isDirectHumanMessage({ createdBy: "user", creationSource: "mobile", text: "plan it out" })
    ).toBe(true);
    expect(
      isDirectHumanMessage({
        createdBy: "user",
        creationSource: "web",
        text: "[User attached one or more files without additional text.]",
      })
    ).toBe(true);
    expect(
      isDirectHumanMessage({
        createdBy: "agent",
        creationSource: "mcp",
        text: "[Bodo reply to post:post_123] The human answered your question on Bodo.",
      })
    ).toBe(false);
    expect(
      isDirectHumanMessage({
        createdBy: "agent",
        creationSource: "mcp",
        senderThreadId: "parent-thread",
        text: "Act as the implementation sub-agent",
      })
    ).toBe(false);
    expect(
      isDirectHumanMessage({
        createdBy: "agent",
        creationSource: "server",
        hasNotification: 1,
        text: "Update on pull request #447",
      })
    ).toBe(false);
    expect(
      isDirectHumanMessage({
        createdBy: "agent",
        creationSource: "server",
        hasDelegated: 1,
        text: "Delegated task completed",
      })
    ).toBe(false);
    expect(
      isDirectHumanMessage({
        createdBy: "agent",
        creationSource: "mcp",
        hasScheduled: 1,
        text: "Daily check of crash reports",
      })
    ).toBe(false);
    // Legacy rows without createdBy/creationSource fall back to prefix checks
    expect(isDirectHumanMessage({ text: "[Bodo reply to post:post_1] Answer" })).toBe(false);
    expect(isDirectHumanMessage({ text: "[T3 Code: the agent in T3 thread x] hi" })).toBe(false);
    expect(isDirectHumanMessage({ text: "can i add you to slack?" })).toBe(true);
  });

  test("reads latestMessageId, latestMessageAt, lastRunOrdinal, and lastHumanMessageAt from T3 SQLite", async () => {
    const t3Home = mkdtempSync(path.join(os.tmpdir(), "bodo-t3-alerts-"));
    mkdirSync(path.join(t3Home, "userdata"));
    const db = new Database(getT3DbPath(t3Home), { create: true });
    db.exec(`
      CREATE TABLE projection_projects (project_id, title, workspace_root, updated_at, deleted_at, archived_at);
      CREATE TABLE orchestration_v2_projection_runs (thread_id, status, requested_at, ordinal);
      CREATE TABLE orchestration_v2_projection_runtime_requests (runtime_request_id, thread_id, kind, status, created_at, payload_json);
      CREATE TABLE orchestration_v2_projection_threads (thread_id, project_id, title, default_provider, updated_at, deleted_at, archived_at, payload_json);
      CREATE TABLE orchestration_v2_projection_messages (message_id, thread_id, role, created_at, updated_at, payload_json);
      CREATE TABLE projection_thread_pull_requests (thread_id, repository, number, url);
      INSERT INTO projection_projects VALUES ('p', 'bodo', '/bodo', '2026-12-02T10:00:00Z', NULL, NULL);
    `);

    // Thread 1: human chatted directly, then a Bodo reply arrived; assistant stopped
    db.query(
      "INSERT INTO orchestration_v2_projection_threads VALUES ('t-human', 'p', 'MSA-1', 'antigravity', '2026-12-02T10:05:00.000Z', NULL, NULL, '{}')"
    ).run();
    db.query(
      "INSERT INTO orchestration_v2_projection_runs VALUES ('t-human', 'completed', '2026-12-02T10:01:00.000Z', 12)"
    ).run();
    db.query(
      "INSERT INTO orchestration_v2_projection_messages VALUES ('u1', 't-human', 'user', '2026-12-02T10:00:00.000Z', '2026-12-02T10:00:00.000Z', ?)"
    ).run(JSON.stringify({ createdBy: "user", creationSource: "web", text: "can i add you to slack?" }));
    db.query(
      "INSERT INTO orchestration_v2_projection_messages VALUES ('u2', 't-human', 'user', '2026-12-02T10:02:00.000Z', '2026-12-02T10:02:00.000Z', ?)"
    ).run(JSON.stringify({ createdBy: "agent", creationSource: "mcp", text: "[Bodo reply to post:post_1] ok" }));
    db.query(
      "INSERT INTO orchestration_v2_projection_messages VALUES ('a1', 't-human', 'assistant', '2026-12-02T10:02:10.000Z', '2026-12-02T10:02:15.000Z', ?)"
    ).run(JSON.stringify({ text: "Want me to wire that up?" }));

    // Thread 2: purely automated thread (only scheduled + PR watch messages)
    db.query(
      "INSERT INTO orchestration_v2_projection_threads VALUES ('t-auto', 'p', 'Watcher', 'claudeAgent', '2026-12-02T10:04:00.000Z', NULL, NULL, '{}')"
    ).run();
    db.query(
      "INSERT INTO orchestration_v2_projection_runs VALUES ('t-auto', 'completed', '2026-12-02T10:03:00.000Z', 7)"
    ).run();
    db.query(
      "INSERT INTO orchestration_v2_projection_messages VALUES ('u3', 't-auto', 'user', '2026-12-02T10:03:00.000Z', '2026-12-02T10:03:00.000Z', ?)"
    ).run(JSON.stringify({ createdBy: "agent", creationSource: "mcp", scheduledTaskId: "sched-1", text: "Run daily check" }));
    db.query(
      "INSERT INTO orchestration_v2_projection_messages VALUES ('a2', 't-auto', 'assistant', '2026-12-02T10:03:50.000Z', '2026-12-02T10:03:55.000Z', ?)"
    ).run(JSON.stringify({ text: "Found an anomaly — should I roll back?" }));
    db.close();

    const reader = new T3LocalReader({ host: "studio", t3Url: null, t3Home });
    try {
      const snap = await reader.readSnapshot();
      const human = snap!.threads.find((t) => t.id === "t-human")!;
      const auto = snap!.threads.find((t) => t.id === "t-auto")!;

      expect(human.latestMessageId).toBe("a1");
      expect(human.latestMessageAt).toBe("2026-12-02T10:02:15.000Z");
      expect(human.lastRunOrdinal).toBe(12);
      expect(human.lastHumanMessageAt).toBe("2026-12-02T10:00:00.000Z");

      expect(auto.latestMessageId).toBe("a2");
      expect(auto.latestMessageAt).toBe("2026-12-02T10:03:55.000Z");
      expect(auto.lastRunOrdinal).toBe(7);
      expect(auto.lastHumanMessageAt).toBeNull();
      expect(auto.latestMessageFull).toBe("Found an anomaly — should I roll back?");
    } finally {
      reader.close();
      rmSync(t3Home, { recursive: true, force: true });
    }
  });

  test("stopped thread Needs You card puts the short question up front and tucks long context into details", () => {
    const db = new BoardDb(":memory:");
    const hub = new BoardHub(db, { hubHost: "studio", boardUrl: "http://127.0.0.1:3333" });
    try {
      const context = [
        "Yep — **Fable hit 100% on both `mbp-16` accounts** overnight, which is why [🎻 mos orchestrator](t3-thread://v2/env-1/t-mos) stalled.",
        "",
        "- Swap `mos-orchestrator` onto Sonnet",
        "- Swap `shape-orchestrator` onto Codex",
        "- Keep all other active threads running as-is until the next renewal window",
      ].join("\n");
      const ask = "Want me to make those swaps now?";
      const full = `${context}\n\n${ask}`;
      const now = new Date().toISOString();
      hub.syncT3Node({
        host: "studio",
        t3Url: null,
        relayUrl: null,
        projects: [],
        workflowQuestions: [],
        threads: [
          makeThread("t-full", {
            runStatus: "completed",
            latestMessage: "Yep — Fable hit 100% … Want me to make those swaps now?",
            latestMessageFull: full,
            latestMessageId: "m-full",
            latestMessageAt: now,
            updatedAt: now,
          }),
        ],
      });
      const item = hub.getState().needsYou.find((i) => i.kind === "t3-request" && i.threadId === "t-full");
      expect(item?.kind).toBe("t3-request");
      expect(item?.message).toBe(ask);
      expect(item?.kind === "t3-request" ? item.details : null).toBe(context);
    } finally {
      hub.stop();
      db.close();
    }
  });

  test("a stopped thread that asks nothing in its closing words makes no card and no alert", () => {
    const running = startBoardServer({ port: 0, dbPath: ":memory:", hubHost: "studio" });
    try {
      const alerts: string[] = [];
      running.hub.subscribe((e) => {
        if (e.type === "needs_you") alerts.push((e.data as NeedsYouItem).id);
      });
      const report = [
        "The importer is on the new queue, and both nightly runs went through without help.",
        "The exporter change is ready for review by the other team, and nothing here depends on it.",
        "I also cleaned up the old labels, so the settings page no longer says it is waiting for approval.",
        "The dashboard shows the last ten runs, with how long each one took and what it picked up.",
      ].join("\n");
      const stopped = (id: string, end: string) =>
        makeThread(id, {
          runStatus: "completed",
          latestMessage: end,
          latestMessageFull: `${report}\n\n${end}`,
          latestMessageId: `m-${id}`,
          latestMessageAt: new Date().toISOString(),
        });
      syncThreads(running.hub, [
        stopped("reports", "Everything is live and the site is healthy."),
        stopped("asks", "Want me to turn the old importer off?"),
      ]);

      expect(running.hub.getState().needsYou.map((i) => i.kind === "t3-request" && i.threadId)).toEqual(["asks"]);
      expect(alerts).toEqual(["t3stop:studio:asks:m-asks"]);
    } finally {
      running.stop();
    }
  });

  test("t3stop does not create choiceless cards for negated phrases or messages referencing Bodo", () => {
    const db = new BoardDb(":memory:");
    const hub = new BoardHub(db, { hubHost: "studio", boardUrl: "http://127.0.0.1:3333" });
    try {
      const now = new Date().toISOString();
      hub.syncT3Node({
        host: "studio",
        t3Url: null,
        relayUrl: null,
        projects: [],
        workflowQuestions: [],
        threads: [
          makeThread("t-neg", {
            runStatus: "completed",
            latestMessage: "Nothing needs your input on Bodo right now.",
            latestMessageFull: "Nothing needs your input on Bodo right now.",
            latestMessageId: "m-neg",
            latestMessageAt: now,
            updatedAt: now,
          }),
          makeThread("t-bodo-ref", {
            runStatus: "completed",
            latestMessage: "Nothing else is affected. Draft PR #106 is still waiting on your answer on Bodo.",
            latestMessageFull: "Nothing else is affected. Draft PR #106 is still waiting on your answer on Bodo.",
            latestMessageId: "m-bodo-ref",
            latestMessageAt: now,
            updatedAt: now,
          }),
          makeThread("t-real-stop", {
            runStatus: "completed",
            latestMessage: "PR #446 is green. Want me to merge it?",
            latestMessageFull: "PR #446 is green. Want me to merge it?",
            latestMessageId: "m-real-stop",
            latestMessageAt: now,
            updatedAt: now,
          }),
        ],
      });
      const ids = hub
        .getState()
        .needsYou.filter((i) => i.kind === "t3-request")
        .map((i) => i.threadId);
      expect(ids).not.toContain("t-neg");
      expect(ids).not.toContain("t-bodo-ref");
      expect(ids).toContain("t-real-stop");
    } finally {
      hub.stop();
      db.close();
    }
  });

  test("forked user threads and >90m unanswered stops inside the 6h window still surface in Needs you", () => {
    const db = new BoardDb(":memory:");
    const hub = new BoardHub(db, {
      hubHost: "studio",
      boardUrl: "http://127.0.0.1:3333",
      t3ActiveWindowMinutes: 90,
    });
    try {
      const now = Date.now();
      const twoHoursAgo = new Date(now - 2 * 3600_000).toISOString();
      const sevenHoursAgo = new Date(now - 7 * 3600_000).toISOString();
      hub.syncT3Node({
        host: "mbp-16",
        t3Url: null,
        relayUrl: null,
        projects: [],
        workflowQuestions: [],
        threads: [
          makeThread("fork-2h", {
            host: "mbp-16",
            isSubagent: false,
            parentThreadId: "mos-orch",
            runStatus: "completed",
            latestMessage: "Want me to apply #1, #3, and #5?",
            latestMessageFull: "Want me to apply #1, #3, and #5?",
            latestMessageId: "m-fork-2h",
            latestMessageAt: twoHoursAgo,
            updatedAt: twoHoursAgo,
          }),
          makeThread("subagent-2h", {
            host: "mbp-16",
            isSubagent: true,
            parentThreadId: "mos-orch",
            runStatus: "completed",
            latestMessage: "Should I merge?",
            latestMessageFull: "Should I merge?",
            latestMessageId: "m-sub-2h",
            latestMessageAt: twoHoursAgo,
            updatedAt: twoHoursAgo,
          }),
          makeThread("fork-7h-expired", {
            host: "mbp-16",
            isSubagent: false,
            parentThreadId: "mos-orch",
            runStatus: "completed",
            latestMessage: "Want me to merge?",
            latestMessageFull: "Want me to merge?",
            latestMessageId: "m-fork-7h",
            latestMessageAt: sevenHoursAgo,
            updatedAt: sevenHoursAgo,
          }),
        ],
      });
      const state = hub.getState();
      const stopThreadIds = state.needsYou
        .filter((i) => i.id.startsWith("t3stop:"))
        .map((i) => (i.kind === "t3-request" ? i.threadId : null));
      expect(stopThreadIds).toEqual(["fork-2h"]);
      // Still kept out of now.t3Threads because it's older than the 90m recent window
      expect(state.now.t3Threads.map((t) => t.id)).toEqual([]);
    } finally {
      hub.stop();
      db.close();
    }
  });

  test("a T3 run failing right after a Bodo delivery reopens the answer for retry and next agent read", () => {
    const db = new BoardDb(":memory:");
    const hub = new BoardHub(db, { hubHost: "studio", boardUrl: "http://127.0.0.1:3333" });
    try {
      const post = hub.createPost({
        agent: "rxa-orchestrator",
        host: "studio",
        repo: "lvui",
        state: "needs-you",
        threadId: "t-rxa",
        message: "Keep #106 as a draft?",
        choices: ["Mark ready", "Keep draft"],
      });
      const replied = hub.createReply(
        { postId: post.id, author: "you", source: "human", message: "Mark ready", resolve: true },
        false
      )!;
      const replyId = replied.post.replies[0]!.id;
      db.markNudged(post.id, [replyId]);

      // Immediately after markNudged, pickup is picked-up and nudgedAt is set
      expect(db.getPost(post.id)?.pickup).toBe("picked-up");
      expect(db.listAnsweredPosts("rxa-orchestrator")).toHaveLength(0);

      // T3 reports the triggered run failed 1 second later
      const failedAt = new Date(Date.now() + 1000).toISOString();
      hub.syncT3Node({
        host: "studio",
        t3Url: null,
        relayUrl: null,
        projects: [],
        workflowQuestions: [],
        threads: [makeThread("t-rxa", { runStatus: "failed", updatedAt: failedAt })],
      });

      // Answer is reopened: surfaced in stream with deliveryFailed + canNudge, and unpicked for agent
      const streamPost = hub.getState().stream.find((p) => p.id === post.id)!;
      expect(streamPost.pickup).toBe("waiting");
      expect(streamPost.nudgedAt).toBeNull();
      expect(streamPost.deliveryFailed).toBe(true);
      expect(streamPost.canNudge).toBe(true);
      expect(db.listAnsweredPosts("rxa-orchestrator").map((p) => p.id)).toContain(post.id);

      // If retried and nudged again, a stale sync carrying the old failedAt must NOT re-clear the new nudge
      db.markNudged(post.id, [replyId]);
      hub.syncT3Node({
        host: "studio",
        t3Url: null,
        relayUrl: null,
        projects: [],
        workflowQuestions: [],
        threads: [makeThread("t-rxa", { runStatus: "failed", updatedAt: failedAt })],
      });
      expect(db.getPost(post.id)?.nudgedAt).not.toBeNull();
      expect(db.getPost(post.id)?.pickup).toBe("picked-up");
    } finally {
      hub.stop();
      db.close();
    }
  });
});
