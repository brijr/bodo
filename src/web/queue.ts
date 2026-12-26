import { errorText, sendAnswer, Unreachable, wasSent } from "./api";
import { isStale, type Outbox, type Outgoing } from "./drafts";

/** How long an answer waits to go out by itself. Bodo knows a repeat for longer than this, so it can't count twice. */
export const KEEP_MS = 12 * 60 * 60_000;

/** `arrived` is for one you took back: it had got there before that. */
export type Outcome = "sent" | "waiting" | "undone" | "arrived" | { refused: string };

interface QueueOptions {
  outbox: Outbox;
  /** What waits has changed. */
  onChange: () => void;
  /** What became of one that waited. */
  onOutcome: (answer: Outgoing, outcome: Outcome) => void;
  /** All that went out in one go. */
  onSent: (answers: Outgoing[]) => void;
  send?: typeof sendAnswer;
  lookUp?: typeof wasSent;
}

/**
 * Sends answers, and keeps those that can't be sent until they can, oldest first. Each goes out under
 * the key it was given at the tap, so trying again never answers twice, and Bodo turns down one for a
 * question that has closed or has a newer answer.
 */
export function createAnswerQueue({
  outbox,
  onChange,
  onOutcome,
  onSent,
  send = sendAnswer,
  lookUp = wasSent,
}: QueueOptions) {
  const going = new Map<string, AbortController>();
  let passing: Promise<void> | null = null;
  let again = false;

  const find = (key: string) => outbox.all().find((o) => o.key === key);
  const markWaiting = (key: string) => {
    if (outbox.update(key, { waiting: true })) onChange();
  };

  /** `tellAfter` is how long to try before saying that it waits. */
  async function deliver(answer: Outgoing, tellAfter?: number): Promise<Outcome> {
    const { key, to, text, at } = answer;
    if (going.has(key)) return "waiting";
    const attempt = new AbortController();
    going.set(key, attempt);
    const slow = tellAfter === undefined ? undefined : setTimeout(() => markWaiting(key), tellAfter);
    try {
      if (!isStale(at, Date.now(), KEEP_MS)) await send(to, text, key, { signal: attempt.signal, limit: KEEP_MS });
      else if (!(await lookUp(key))) throw new Error("That was over 12 hours ago, so it didn’t go out by itself.");
      // Taken back too late. It stays listed so the next pass finds out and says so
      if (find(key)?.undone) return "undone";
      outbox.remove(key);
      return "sent";
    } catch (err) {
      const now = find(key);
      if (!now || now.undone) return "undone";
      if (!(err instanceof Unreachable)) {
        outbox.remove(key);
        return { refused: errorText(err) };
      }
      markWaiting(key);
      return "waiting";
    } finally {
      clearTimeout(slow);
      going.delete(key);
      onChange();
      if (attempt.signal.aborted) void flush();
    }
  }

  /** Whether Bodo could say if one that was taken back had arrived. */
  async function settleUndone(answer: Outgoing): Promise<boolean> {
    let arrived = false;
    try {
      arrived = await lookUp(answer.key);
    } catch (err) {
      if (err instanceof Unreachable) return false;
    }
    if (outbox.remove(answer.key) && arrived) onOutcome(answer, "arrived");
    return true;
  }

  async function pass(): Promise<void> {
    const sent: Outgoing[] = [];
    for (const { key } of outbox.all().toSorted((a, b) => a.at - b.at)) {
      // As it is now: another tab may have sent it, or you took it back
      const answer = find(key);
      if (!answer || going.has(key) || !(answer.waiting || answer.undone)) continue;
      if (answer.undone) {
        if (await settleUndone(answer)) continue;
        break;
      }
      const outcome = await deliver(answer);
      // The rest would wait as well
      if (outcome === "waiting") break;
      if (outcome === "sent") sent.push(answer);
      onOutcome(answer, outcome);
    }
    if (sent.length > 0) onSent(sent);
  }

  /** Tries everything that waits. */
  function flush(): Promise<void> {
    if (passing) {
      again = true;
      return passing;
    }
    passing = (async () => {
      do {
        again = false;
        await pass();
      } while (again);
    })().finally(() => (passing = null));
    return passing;
  }

  return {
    deliver,
    flush,
    waiting: () => outbox.all().filter((o) => o.waiting),
    /** There is a connection again, so a try left hanging on the old one starts over. */
    reconnected() {
      for (const [key, attempt] of going) if (find(key)?.waiting) attempt.abort();
      void flush();
    },
    /** Takes back one that waits. */
    undo(key: string): Outgoing | null {
      const answer = find(key);
      if (!answer?.waiting) return null;
      // It may have arrived without word of that, so Bodo is still asked
      outbox.update(key, { waiting: undefined, undone: true });
      const attempt = going.get(key);
      if (attempt) attempt.abort();
      else void flush();
      onChange();
      return answer;
    },
    /** Drops one that waits for the same card, for the answer you gave since. */
    replace(id: string) {
      for (const { key } of outbox.all().filter((o) => o.id === id && o.waiting)) {
        outbox.remove(key);
        going.get(key)?.abort();
      }
      onChange();
    },
  };
}

export type AnswerQueue = ReturnType<typeof createAnswerQueue>;
