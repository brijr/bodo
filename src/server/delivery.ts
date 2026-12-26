import type { T3Run } from "../shared/types";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/** Waits before sending what a T3 thread refused again. The last one repeats. */
export const GAPS = [MINUTE / 4, MINUTE, 3 * MINUTE, 10 * MINUTE, 30 * MINUTE, 60 * MINUTE];
/** T3 calls a run running before its agent has the message. Most that are refused end within this. */
const EARLY_MS = 5_000;
/** An agent that hasn't started by now failed to, so a run this long is a real one. */
const STARTED_MS = MINUTE;
/** How long T3 that can't tell about its runs has to show a thread as failed. */
export const FAILS_WITHIN_MS = 2 * MINUTE;
/** The clock of another machine may trail a little. */
const SKEW_MS = 15_000;

/** A message T3 took, and the run it is in. */
export interface SentRun {
  /** Empty when T3 didn't say. */
  runId: string;
  messageId: string | null;
  /** The answers in it. Empty for a handoff. */
  replyIds: string[];
  sentAt: string;
  /** It was put into a turn that was already running. */
  steered: boolean;
  /** Keeps the answers in it out of what the agent is handed elsewhere. */
  claim: string | null;
}

/** Something on its way to a T3 thread: the human's answer to a post, or a handoff for the agent there. */
export interface Delivery {
  postId: string;
  host: string;
  threadId: string;
  /** What a handoff says. Null for answers, which are put together when they are sent. */
  message: string | null;
  byHuman: boolean;
  /** Tries that came to nothing since the human last wrote. */
  fails: number;
  /** When to send it. Null while there is nothing to send. */
  nextAt: number | null;
  /** Sent, and not known to have reached the agent. */
  runs: SentRun[];
  gaveUpAt: string | null;
}

/**
 * Where a sent message has got to. `early` is too soon to say anything, `going` is in line or
 * starting up, and `dropped` was called off by somebody in T3.
 */
export type Outcome = "early" | "going" | "had" | "refused" | "dropped";

export function outcomeOf({ status, ranMs, read, own }: T3Run, steered = false): Outcome {
  const ran = ranMs ?? 0;
  if (read || status === "completed") return "had";
  // T3 only says `read` of what is in a turn that began before it, also when Bodo never heard that it went in
  if ((steered && !own) || read === false) {
    if (status === "failed") return "refused";
    // Somebody stopped the agent, so sending it again is theirs to say
    return status === "interrupted" || status === "cancelled" ? "dropped" : "going";
  }
  switch (status) {
    case "queued":
      return "going";
    case "preparing":
    case "starting":
      return "early";
    case "running":
      return ran >= STARTED_MS ? "had" : ran >= EARLY_MS ? "going" : "early";
    case "failed":
      return ran >= STARTED_MS ? "had" : "refused";
    case "cancelled":
      return "dropped";
    case "interrupted":
      return ranMs === null ? "dropped" : "had";
    default:
      return "had";
  }
}

/** Whether a thread that failed at `failedAt` can have done so over what it was sent at `sentAt`. */
export function failedAfter(sentAt: string, failedAt: string, within = FAILS_WITHIN_MS): boolean {
  const delta = Date.parse(failedAt) - Date.parse(sentAt);
  return delta >= -SKEW_MS && delta <= within;
}

/** When to try again after `fails` tries, or null once what was written at `since` is a day old. */
export function nextTry(fails: number, now: number, since: number, gaps = GAPS): number | null {
  const at = now + gaps[Math.min(Math.max(fails, 1), gaps.length) - 1]!;
  return at < since + DAY ? at : null;
}

/**
 * What to send now: one thing per thread, so a thread that refuses is asked once and not for each.
 * `unsure` threads have something on its way that may yet be refused. What a thread refused before
 * waits while it is `busy`, since it takes messages again once it stops.
 */
export function nextUp(rows: Delivery[], now: number, unsure: Set<string>, busy: Set<string>): Delivery[] {
  const first = new Map<string, Delivery>();
  for (const row of rows) {
    if (row.nextAt === null || row.nextAt > now || unsure.has(row.threadId)) continue;
    // An answer that was refused goes after a later one still on its way, not next to it
    if (row.fails > 0 && (row.runs.some((r) => r.runId) || busy.has(row.threadId))) continue;
    if (row.nextAt < (first.get(row.threadId)?.nextAt ?? Infinity)) first.set(row.threadId, row);
  }
  return [...first.values()];
}

/** The run a send started, as `t3 thread send --json` gives it. Null from T3 that doesn't say. */
export function startedRun(output: unknown): Pick<SentRun, "runId" | "messageId" | "steered"> & { read: boolean } | null {
  const { runId, messageId, delivery, read } = (output ?? {}) as Record<string, unknown>;
  if (typeof runId !== "string" || !runId) return null;
  return {
    runId,
    messageId: typeof messageId === "string" ? messageId : null,
    steered: delivery === "steered",
    read: read === true,
  };
}
