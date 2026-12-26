import { Database } from "bun:sqlite";
import { getT3DbPath } from "./reader";
import type { T3SignIn } from "./signin";

interface RunRow {
  run_id: string;
  status: string;
  provider_thread_id: string | null;
  payload_json: string;
}
interface RunPayload {
  modelSelection?: unknown;
  activeAttemptId?: string | null;
  userMessageId?: string;
  queueHeld?: boolean;
}

const parse = <T>(json: string | undefined | null) => (json ? (JSON.parse(json) as T) : null);

/**
 * The turn that a message waiting in `queued` can go into without stopping anything, or null when it
 * has to wait. T3 restarts a turn whose agent can't read along, or that runs on another model than
 * the message was meant for. A run's model and its agent's abilities don't change once written down,
 * so what holds here still holds when T3 gets to it. A turn that ends in between is no harm: T3
 * then refuses, and the message is next in line as it was.
 */
export function turnFor(t3Home: string, threadId: string, queued: string): string | null {
  let db: Database | null = null;
  try {
    db = new Database(getT3DbPath(t3Home), { readonly: true });
    db.exec("PRAGMA busy_timeout = 1000;");
    db.exec("PRAGMA query_only = ON;");
    const runs = db
      .query(
        `SELECT run_id, status, provider_thread_id, payload_json FROM orchestration_v2_projection_runs
         WHERE thread_id = ? AND status IN ('queued', 'preparing', 'starting', 'running', 'waiting')`
      )
      .all(threadId) as RunRow[];
    const [turn, ...others] = runs.filter((r) => r.status !== "queued");
    const waiting = runs.filter((r) => r.status === "queued").map((r) => ({ id: r.run_id, ...parse<RunPayload>(r.payload_json) }));
    const mine = waiting.find((r) => r.id === queued);
    if (!mine || !turn || others.length > 0 || turn.status !== "running") return null;
    // Somebody paused the line
    if (waiting.some((r) => r.queueHeld)) return null;

    const { modelSelection, activeAttemptId, userMessageId } = parse<RunPayload>(turn.payload_json)!;
    if (!modelSelection || !Bun.deepEquals(modelSelection, mine.modelSelection, true)) return null;
    const session = db
      .query(
        `SELECT s.payload_json FROM orchestration_v2_projection_provider_threads t
         JOIN orchestration_v2_projection_provider_sessions s ON s.provider_session_id = t.provider_session_id
         WHERE t.provider_thread_id = ?`
      )
      .get(turn.provider_thread_id) as { payload_json: string } | null;
    const can = parse<{ capabilities?: { turns?: Record<string, unknown> } }>(session?.payload_json)?.capabilities?.turns;
    // Some agents read along only by dropping the command they are running
    if (can?.supportsActiveSteering !== true || (can.activeSteeringInterruptsTools ?? false) !== false) return null;

    const working = db
      .query("SELECT 1 FROM orchestration_v2_projection_provider_turns WHERE run_attempt_id = ? AND status = 'running'")
      .get(activeAttemptId ?? null);
    const asking = db
      .query("SELECT 1 FROM orchestration_v2_projection_runtime_requests WHERE thread_id = ? AND status = 'pending'")
      .get(threadId);
    const began = db
      .query("SELECT payload_json FROM orchestration_v2_projection_messages WHERE message_id = ?")
      .get(userMessageId ?? null) as { payload_json: string } | null;
    const said = parse<{ text?: unknown }>(began?.payload_json)?.text;
    if (!working || asking || typeof said !== "string") return null;
    // T3 is doing something of its own, which a message would cut short
    return /^\/(compact|logout)\b/i.test(said.trim()) ? null : turn.run_id;
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

/**
 * Moves a message that T3 has in line into the turn that is running, and says whether it did.
 *
 * It is always put in line first, by the same command as ever, and then moved. So there is only ever
 * one of it: whatever goes wrong here, also without hearing back, it is in line or in the turn.
 */
export async function moveIntoTurn(sent: unknown, message: string, t3Home: string, signIn: T3SignIn): Promise<boolean> {
  const { threadId, runId, delivery } = (sent ?? {}) as Record<string, unknown>;
  if (delivery !== "queued" || typeof threadId !== "string" || typeof runId !== "string") return false;
  // T3 reads these as commands, and some of those end a turn
  if (/^\s*[/$]/.test(message)) return false;
  const targetRunId = turnFor(t3Home, threadId, runId);
  if (!targetRunId) return false;
  return (await signIn.call("t3_queue", { action: "promote_to_steer", threadId, queuedRunId: runId, targetRunId })).ok;
}
