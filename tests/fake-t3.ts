import { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const MODEL = { instanceId: "claudeAgent", model: "claude-opus" };
const CAN = { supportsActiveSteering: true, activeSteeringInterruptsTools: false, supportsSteeringByInterruptRestart: true };
type Level = "read-only" | "auto" | "full-access";

/**
 * T3 as far as Bodo talks to it: its records, its sign-in, the tool that moves a message, and its
 * command, which puts `r2` in line behind `r1`. The shapes are those of 0.1.18-nightly.20261226.
 */
export function fakeT3() {
  const home = mkdtempSync(path.join(os.tmpdir(), "bodo-t3-"));
  mkdirSync(path.join(home, "userdata"));
  const db = new Database(path.join(home, "userdata", "statev2.sqlite"));
  db.exec("PRAGMA synchronous = OFF; PRAGMA journal_mode = MEMORY;");
  const table = (name: string, columns: string) => db.exec(`CREATE TABLE orchestration_v2_projection_${name} (${columns}, payload_json TEXT)`);
  table("runs", "run_id TEXT, thread_id TEXT, status TEXT, provider_thread_id TEXT, completed_at TEXT");
  table("messages", "message_id TEXT, thread_id TEXT, run_id TEXT");
  table("provider_threads", "provider_thread_id TEXT, provider_session_id TEXT");
  table("provider_sessions", "provider_session_id TEXT");
  table("provider_turns", "run_attempt_id TEXT, status TEXT");
  table("runtime_requests", "thread_id TEXT, status TEXT");
  table("turn_items", "run_id TEXT, type TEXT, status TEXT, ordinal INTEGER");

  /** An agent at work on `r1`, and the message that has come in since. Each thing can be told otherwise. */
  const busy = db.transaction((is: { model?: object; can?: object | null; began?: string; turn?: string; provider?: string; asks?: boolean; held?: boolean; other?: boolean } = {}) => {
    for (const name of ["runs", "messages", "provider_threads", "provider_sessions", "provider_turns", "runtime_requests", "turn_items"]) {
      db.exec(`DELETE FROM orchestration_v2_projection_${name}`);
    }
    const run = (id: string, status: string, payload: object) =>
      db.query("INSERT INTO orchestration_v2_projection_runs VALUES (?, 't1', ?, 'pt1', NULL, ?)").run(id, status, JSON.stringify(payload));
    const now = new Date().toISOString();
    run("r1", is.turn ?? "running", { modelSelection: MODEL, activeAttemptId: "a1", userMessageId: "m1", startedAt: now });
    run("r2", "queued", { modelSelection: is.model ?? { ...MODEL }, userMessageId: "m2", startedAt: null });
    if (is.held) run("r3", "queued", { modelSelection: MODEL, queueHeld: true });
    if (is.other) run("r4", "starting", { modelSelection: MODEL });
    const message = db.query("INSERT INTO orchestration_v2_projection_messages VALUES (?, 't1', ?, ?)");
    message.run("m1", "r1", JSON.stringify({ text: is.began ?? "Fix the shop" }));
    message.run("m2", "r2", JSON.stringify({ text: "Yes" }));
    db.exec("INSERT INTO orchestration_v2_projection_provider_threads VALUES ('pt1', 's1', '{}')");
    if (is.can !== null) {
      db.query("INSERT INTO orchestration_v2_projection_provider_sessions VALUES ('s1', ?)").run(JSON.stringify({ capabilities: { turns: is.can ?? CAN } }));
    }
    db.query("INSERT INTO orchestration_v2_projection_provider_turns VALUES ('a1', ?, '{}')").run(is.provider ?? "running");
    if (is.asks) db.exec("INSERT INTO orchestration_v2_projection_runtime_requests VALUES ('t1', 'pending', '{}')");
  });
  /** The message is in `r1` now, and its agent has or hasn't got to it. */
  const putIn = (read: boolean, status = read ? "completed" : "pending") => {
    const at = Date.now();
    const item = {
      messageId: "m2", inputIntent: "promoted_queued_to_steer",
      startedAt: new Date(at).toISOString(), completedAt: read ? new Date(at + 400).toISOString() : null,
    };
    db.exec("UPDATE orchestration_v2_projection_runs SET status = 'cancelled' WHERE run_id = 'r2'; UPDATE orchestration_v2_projection_messages SET run_id = 'r1' WHERE message_id = 'm2'; DELETE FROM orchestration_v2_projection_turn_items");
    db.query("INSERT INTO orchestration_v2_projection_turn_items VALUES ('r1', 'user_message', ?, 1, ?)").run(status, JSON.stringify(item));
  };

  const codes = new Map<string, { level: Level; challenge: string; back: string; resource: string }>();
  const tokens = new Map<string, Level>();
  const t3 = {
    /** What the tool was asked for, and how it does: `hang up` does it and never says so. */
    moves: [] as Record<string, unknown>[],
    move: "ok" as "ok" | "refused" | "hang up",
    lasts: 30 * 24 * 60 * 60,
    tokens,
  };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      const issuer = `http://${req.headers.get("host")}`;
      if (url.pathname === "/.well-known/oauth-authorization-server") return Response.json({ issuer });
      if (url.pathname === "/oauth/mcp/register") return Response.json({ client_id: "client" }, { status: 201 });
      if (url.pathname === "/oauth/mcp/revoke") {
        tokens.delete(new URLSearchParams(await req.text()).get("token") ?? "");
        return Response.json({});
      }
      if (url.pathname === "/oauth/mcp/token") {
        const form = new URLSearchParams(await req.text());
        const code = codes.get(form.get("code") ?? "");
        codes.delete(form.get("code") ?? "");
        const challenge = createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url");
        if (!code || code.challenge !== challenge || code.back !== form.get("redirect_uri") || code.resource !== form.get("resource") || code.resource !== `${issuer}/mcp`) {
          return Response.json({ error: "invalid_grant" }, { status: 400 });
        }
        const token = `tok_${randomBytes(24).toString("hex")}`;
        tokens.set(token, code.level);
        return Response.json({
          access_token: token, token_type: "Bearer", expires_in: t3.lasts,
          scope: code.level === "read-only" ? "orchestration:read" : "orchestration:read orchestration:operate",
        });
      }
      if (url.pathname !== "/mcp") return new Response("", { status: 404 });
      const level = tokens.get(req.headers.get("authorization")?.replace("Bearer ", "") ?? "");
      if (!level) return Response.json({ error: "invalid_mcp_credential" }, { status: 401 });
      if (req.method !== "POST") return new Response(null, { status: 204 });
      const { id, method, params } = (await req.json()) as { id?: number; method: string; params: any };
      if (method === "initialize") return Response.json({ id, result: {} }, { headers: { "mcp-session-id": "s" } });
      if (!req.headers.has("mcp-session-id")) return Response.json({ id, error: {} }, { status: 400 });
      if (id === undefined) return new Response(null, { status: 202 });
      const answer = (value: unknown, isError = false) => Response.json({ id, result: { isError, content: [{ type: "text", text: JSON.stringify(value) }] } });
      if (params.name === "orchestrator_capabilities") return answer({ runtimeMode: level });
      if (level !== "full-access") return answer({ code: "runtime_mode_escalation_denied" }, true);
      t3.moves.push(params.arguments);
      if (t3.move === "refused") return answer({ code: "orchestration_error" }, true);
      putIn(false);
      return t3.move === "ok" ? answer({ sequence: 1 }) : new Response("gone", { status: 502 });
    },
  });
  writeFileSync(path.join(home, "userdata", "server-runtime.json"), JSON.stringify({ port: server.port }));

  const bin = path.join(home, "t3");
  const args = path.join(home, "args");
  writeFileSync(args, "");
  writeFileSync(bin, `#!/bin/sh\necho "$*" >> "${args}"\nprintf '{"threadId":"t1","runId":"r2","messageId":"m2","status":"queued","delivery":"queued"}'\n`);
  chmodSync(bin, 0o755);

  return Object.assign(t3, {
    home, bin, db, busy, putIn,
    url: `http://127.0.0.1:${server.port}`,
    /** How often the command was used to send something. */
    sends: () => readFileSync(args, "utf8").split("\n").filter((l) => l.startsWith("thread send")).length,
    /** The human on T3's page: where it sends them back to. */
    approve(page: string, level: Level | "deny"): string {
      const q = new URL(page).searchParams;
      const back = new URL(q.get("redirect_uri")!);
      back.searchParams.set("state", q.get("state")!);
      if (level === "deny") back.searchParams.set("error", "access_denied");
      else {
        const code = randomBytes(8).toString("hex");
        codes.set(code, { level, challenge: q.get("code_challenge")!, back: q.get("redirect_uri")!, resource: q.get("resource")! });
        back.searchParams.set("code", code);
      }
      return back.href;
    },
    stop() {
      server.stop(true);
      db.close();
      rmSync(home, { recursive: true, force: true });
    },
  });
}
