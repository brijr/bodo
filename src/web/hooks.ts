import {
  createElement,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { toast } from "@ui-sdk/react/toast";
import { errorText, newSendKey, Unreachable, type AnswerTarget } from "./api";
import { keepsHistory } from "./back";
import { ANSWER_DRAFTS, createOutbox, draftStore, isStale, OUTBOX_KEY, putBack, type Outgoing } from "./drafts";
import { haptic, isSwitchClick } from "./haptics";
import { createAnswerQueue, KEEP_MS, type AnswerQueue, type Outcome } from "./queue";
import { createKeyGuard, createTapGuard } from "./strays";
import { answeredLabel, copyToClipboard, oldestFirst } from "./utils";

/**
 * Keeps items where the user first saw them. The server re-sorts by recency on
 * every sync, which moves buttons and rows out from under the pointer. New
 * items go to the end; the first load keeps the order it is given.
 */
export function useStableOrder<T>(items: T[], keyOf: (item: T) => string): T[] {
  const seen = useRef(new Map<string, number>());
  return useMemo(() => {
    const order = seen.current;
    for (const item of items) {
      const key = keyOf(item);
      if (!order.has(key)) order.set(key, order.size);
    }
    return [...items].sort((a, b) => order.get(keyOf(a))! - order.get(keyOf(b))!);
    // keyOf is a pure accessor; only the items matter
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items]);
}

/**
 * Like useStableOrder, but new items go to the top, and so does one that left
 * and came back. A new scope starts over with the order it is given.
 */
export function useNewestFirst<T>(items: T[], keyOf: (item: T) => string, scope = ""): T[] {
  const last = useRef<{ scope: string; keys: string[] }>({ scope, keys: [] });
  return useMemo(() => {
    const byKey = new Map(items.map((item) => [keyOf(item), item]));
    const kept = last.current.scope === scope ? last.current.keys.filter((k) => byKey.has(k)) : [];
    const keptSet = new Set(kept);
    const keys = [...[...byKey.keys()].filter((k) => !keptSet.has(k)), ...kept];
    last.current = { scope, keys };
    return keys.map((k) => byKey.get(k)!);
    // keyOf is a pure accessor; only the items and scope matter
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items, scope]);
}

/** The longest waiting on top. A card keeps its place for as long as it is on the list. */
export function useOldestFirst<T extends { id: string; createdAt: string }>(items: T[]): T[] {
  const cameAt = useRef<ReadonlyMap<string, string>>(new Map());
  return useMemo(() => {
    const { sorted, at } = oldestFirst(items, cameAt.current);
    cameAt.current = at;
    return sorted;
  }, [items]);
}

const UNDO_MS = 6000;
/** T3 takes a few seconds to sync an answer back; don't flash the card meanwhile. */
const SETTLE_MS = 15_000;

/** After a reload, how long another tab gets to finish sending before this one does. */
const HANDOVER_MS = 2000;

/** Something you did that has not reached Bodo yet, or only just has. */
export interface Acting {
  /** What Bodo knows it by. A reply is stored as `rep_<key>`. */
  key: string;
  at: number;
}

interface PendingAction {
  key: string;
  label: string;
  about: string;
  run: (key: string) => Promise<void>;
  /** Kept until it is sent, if it is an answer. */
  answer?: Outgoing;
  timer: ReturnType<typeof setTimeout>;
  toastId: string;
}

interface Answer {
  /** The item to hide until it is sent. */
  id: string;
  label: string;
  about: string;
  to: AnswerTarget;
  text: string;
  /** The draft it was typed in, if it was. */
  draftKey?: string;
  onSent?: () => void;
}

export type Defer = (id: string, label: string, run: (key: string) => Promise<void>, about: string) => void;
export type Send = (answer: Answer) => void;

const oneLine = (text: string) => createElement("span", { className: "line-clamp-1 wrap-anywhere" }, text);

/** The message it is copied from stays there when that fails. */
async function copyWords(words: string) {
  const copied = await copyToClipboard(words);
  toast(copied ? "Copied" : "Could not copy");
  if (!copied) throw new Error("Could not copy");
}

/** Not worth saying that an answer waits for a connection that is back this soon. */
const TELL_AFTER_MS = { connected: 3000, not: 400 };
const RETRY_MS = 20_000;

/**
 * Hides an item right away, then performs its action after a short undo
 * window. The delivery timer is separate from the toast's, which pauses when
 * the window loses focus: an answer must still go out if you switch apps.
 *
 * An answer is kept on this device until Bodo has it. If the page closes
 * first, the next one sends it, under the same key so it can't arrive twice.
 * One that can't be sent is in `waiting`, and goes out once `connected` or
 * something else suggests that it can.
 */
export function useUndoableActions(
  onSettled: () => void,
  onUndone?: (id: string, byKey: boolean) => void,
  connected?: boolean
) {
  const [acting, setActing] = useState<ReadonlyMap<string, Acting>>(() => new Map());
  const pending = useRef(new Map<string, PendingAction>());
  const [outbox] = useState(() => createOutbox());
  const settledRef = useRef(onSettled);
  settledRef.current = onSettled;
  const undoneRef = useRef(onUndone);
  undoneRef.current = onUndone;
  const connectedRef = useRef(connected);
  connectedRef.current = connected;

  const start = useCallback((id: string, action: Acting) => {
    setActing((prev) => new Map(prev).set(id, action));
  }, []);
  const stop = useCallback((id: string, key: string) => {
    setActing((prev) => {
      // Something later may be using the same item
      if (prev.get(id)?.key !== key) return prev;
      const next = new Map(prev);
      next.delete(id);
      return next;
    });
  }, []);
  const settle = useCallback(
    (id: string, key: string) => {
      settledRef.current();
      setTimeout(() => stop(id, key), SETTLE_MS);
    },
    [stop]
  );

  /** What you typed goes back where you typed it. */
  const giveBack = useCallback((answer: Outgoing) => {
    if (!answer.draftKey) return;
    const drafts = draftStore(ANSWER_DRAFTS);
    drafts.set(answer.draftKey, putBack(answer.text, drafts.read()[answer.draftKey]));
  }, []);

  const failed = useCallback((about: string, why: string, words?: string | false, typed = true) => {
    toast.error("Not sent", {
      description: createElement(
        "span",
        null,
        about && oneLine(about),
        why,
        words && createElement("span", { className: "mt-1 line-clamp-4 whitespace-pre-wrap wrap-anywhere text-foreground" }, words)
      ),
      duration: words ? Infinity : 10_000,
      action: words && typed ? { label: "Copy", onAction: () => copyWords(words) } : undefined,
    });
  }, []);

  const became = useCallback(
    (answer: Outgoing, outcome: Outcome) => {
      const { id, key, about, text, draftKey, waiting } = answer;
      if (outcome === "sent") return settle(id, key);
      if (outcome === "arrived") {
        settledRef.current();
        toast(`${answeredLabel(text, "").trim()} had already been sent`, { description: about && oneLine(about) });
        return;
      }
      if (typeof outcome === "string") return;
      // Turned down, most likely because the board has moved on
      giveBack(answer);
      stop(id, key);
      settledRef.current();
      // The card it goes back to may be gone, so the message holds on to what you wrote. What you
      // tapped a while ago it only reminds you of
      failed(about, outcome.refused, draftKey ? text : waiting && `You answered “${text}”.`, Boolean(draftKey));
    },
    [failed, giveBack, settle, stop]
  );

  const [waiting, setWaiting] = useState<Outgoing[]>([]);
  const [queue] = useState(() => {
    const queue: AnswerQueue = createAnswerQueue({
      outbox,
      onChange: () => setWaiting(queue.waiting()),
      onOutcome: (answer, outcome) => becameRef.current(answer, outcome),
      onSent: (sent) =>
        sent.length === 1
          ? toast(answeredLabel(sent[0]!.text, "Sent"), { description: sent[0]!.about && oneLine(sent[0]!.about) })
          : toast(`${sent.length} answers sent`),
    });
    return queue;
  });
  const becameRef = useRef(became);
  becameRef.current = became;

  const deliver = useCallback(
    async (id: string, { key, about, run, answer }: Pick<PendingAction, "key" | "about" | "run" | "answer">) => {
      if (answer) {
        const on = connectedRef.current;
        const tellAfter = on === undefined ? undefined : on ? TELL_AFTER_MS.connected : TELL_AFTER_MS.not;
        const outcome = await queue.deliver(answer, tellAfter);
        if (outcome === "sent") await run(key);
        became(answer, outcome);
        return;
      }
      try {
        await run(key);
        settle(id, key);
      } catch (err) {
        stop(id, key);
        if (!(err instanceof Unreachable)) settledRef.current();
        failed(about, errorText(err));
      }
    },
    [became, failed, queue, settle, stop]
  );

  const commit = useCallback(
    async (id: string) => {
      const action = pending.current.get(id);
      if (!action) return;
      pending.current.delete(id);
      clearTimeout(action.timer);
      toast.dismiss(action.toastId);
      await deliver(id, action);
    },
    [deliver]
  );

  /** Takes over what was answered from a notification and hasn't gone out yet. */
  const adopt = useCallback(
    (answers: Outgoing[]) => {
      const known = new Set(outbox.all().map((o) => o.key));
      for (const answer of answers) {
        if (known.has(answer.key)) continue;
        outbox.add(answer);
        start(answer.id, { key: answer.key, at: answer.at });
      }
      setWaiting(queue.waiting());
      void queue.flush();
    },
    [outbox, queue, start]
  );

  /** Takes back an answer that waits for a connection. */
  const undoWaiting = useCallback(
    (key: string, byKey = false) => {
      const answer = queue.undo(key);
      if (!answer) return;
      haptic("light");
      giveBack(answer);
      stop(answer.id, key);
      undoneRef.current?.(answer.id, byKey);
    },
    [giveBack, queue, stop]
  );

  const undo = useCallback(
    (id?: string) => {
      const target = id ?? [...pending.current.keys()].at(-1);
      const action = target ? pending.current.get(target) : undefined;
      if (!target || !action) {
        const last = id ? undefined : queue.waiting().at(-1);
        if (last) undoWaiting(last.key, true);
        return;
      }
      haptic("light");
      pending.current.delete(target);
      clearTimeout(action.timer);
      toast.dismiss(action.toastId);
      if (action.answer && outbox.remove(action.answer.key)) giveBack(action.answer);
      stop(target, action.key);
      // Without one it is the key for whatever was last
      undoneRef.current?.(target, id === undefined);
    },
    [giveBack, outbox, queue, stop, undoWaiting]
  );

  const begin = useCallback(
    (id: string, action: Omit<PendingAction, "timer" | "toastId">) => {
      haptic("light");
      const toastId = toast(action.label, {
        // With several at once, which is which
        description: action.about && oneLine(action.about),
        duration: Infinity,
        action: { label: "Undo", onAction: () => undo(id) },
      });
      const timer = setTimeout(() => void commit(id), UNDO_MS);
      pending.current.set(id, { ...action, timer, toastId });
      start(id, { key: action.key, at: Date.now() });
    },
    [commit, start, undo]
  );

  const defer: Defer = useCallback(
    (id, label, run, about) => {
      if (pending.current.has(id)) return;
      begin(id, { key: newSendKey(), label, about, run });
    },
    [begin]
  );

  const send: Send = useCallback(
    ({ id, label, about, to, text, draftKey, onSent }) => {
      if (pending.current.has(id)) return;
      queue.replace(id);
      const key = newSendKey();
      const answer: Outgoing = { key, id, text, about, to, draftKey, at: Date.now() };
      outbox.add(answer);
      if (draftKey) draftStore(ANSWER_DRAFTS).set(draftKey, "");
      begin(id, { key, label, about, run: async () => onSent?.(), answer });
    },
    [begin, outbox, queue]
  );

  // Left from a page that closed before it heard back
  useEffect(() => {
    const left = outbox.all().filter((o) => !o.undone);
    const timers = left.flatMap((answer) => {
      const { id, key, about, at } = answer;
      // After this long it is only looked up, and nobody is waiting for it to go
      const late = isStale(at, Date.now(), KEEP_MS);
      if (!late) start(id, { key, at });
      // Those go with the others that wait
      if (answer.waiting) return [];
      const resume = () => {
        // Sent or undone in another tab meanwhile
        if (!outbox.all().some((o) => o.key === key)) return stop(id, key);
        void deliver(id, { key, about, answer, run: async () => {} });
      };
      return setTimeout(resume, late ? 0 : Math.max(0, at + UNDO_MS + HANDOVER_MS - Date.now()));
    });
    setWaiting(queue.waiting());
    void queue.flush();
    return () => timers.forEach(clearTimeout);
  }, [deliver, outbox, queue, start, stop]);

  // Whatever suggests that there is a connection again
  useEffect(() => {
    if (connected) queue.reconnected();
  }, [connected, queue]);
  const anyWaiting = waiting.length > 0;
  useEffect(() => {
    const retry = () => document.visibilityState === "visible" && void queue.flush();
    // Another tab sent one, or took it back
    const onStorage = (e: StorageEvent) => {
      if (e.key !== OUTBOX_KEY) return;
      setWaiting(queue.waiting());
      settledRef.current();
      const left = new Set(outbox.all().flatMap((o) => (o.undone ? [] : o.key)));
      for (const { id, key } of waitingRef.current) if (!left.has(key)) setTimeout(() => stop(id, key), SETTLE_MS);
    };
    window.addEventListener("online", queue.reconnected);
    window.addEventListener("storage", onStorage);
    document.addEventListener("visibilitychange", retry);
    const timer = anyWaiting ? setInterval(retry, RETRY_MS) : undefined;
    return () => {
      window.removeEventListener("online", queue.reconnected);
      window.removeEventListener("storage", onStorage);
      document.removeEventListener("visibilitychange", retry);
      clearInterval(timer);
    };
  }, [anyWaiting, outbox, queue, stop]);
  const waitingRef = useRef(waiting);
  waitingRef.current = waiting;

  // A hidden page can be frozen before the timer fires (phones especially).
  useEffect(() => {
    const flush = () => {
      for (const id of [...pending.current.keys()]) void commit(id);
    };
    const onVisibility = () => document.visibilityState === "hidden" && flush();
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", flush);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", flush);
    };
  }, [commit]);

  return { acting, defer, send, undo, waiting, undoWaiting, adopt };
}

/**
 * Reports whether content above an item just moved without the user causing
 * it, so a tap already in flight doesn't land on the wrong button. Appending
 * to the end moves nothing and doesn't count.
 */
export function useShiftGuard(signature: string[], windowMs = 400) {
  const previous = useRef(signature);
  const shiftedAt = useRef(-Infinity);
  const expectedAt = useRef(-Infinity);
  const joined = signature.join("\n");

  useLayoutEffect(() => {
    const before = previous.current;
    previous.current = signature;
    const moved = before.some((key, i) => signature[i] !== key);
    if (!moved) return;
    const now = performance.now();
    if (now - expectedAt.current > 1500) shiftedAt.current = now;
    expectedAt.current = -Infinity;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [joined]);

  return useMemo(
    () => ({
      /** Call before a change the user made, so it isn't treated as a surprise. */
      expect: () => {
        expectedAt.current = performance.now();
      },
      justShifted: () => performance.now() - shiftedAt.current < windowMs,
    }),
    [windowMs]
  );
}

/** Drops the second tap of a double tap. Call the result when a tap puts something else where it landed. */
export function useSingleTaps(): () => void {
  const [taps] = useState(createTapGuard);
  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      // detail is 0 for keyboard clicks
      if (e.detail === 0 || isSwitchClick(e) || !taps.isSecond(e.timeStamp)) return;
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener("click", onClick, true);
    return () => window.removeEventListener("click", onClick, true);
  }, [taps]);
  return taps.acted;
}

interface HotkeyOptions {
  enabled: boolean;
  onCompose: () => void;
  onSearch: () => void;
  onUndo: () => void;
  onHelp: () => void;
}

const NAV_ITEM = "[data-nav-item]";

/**
 * Board shortcuts. Rows mark themselves with data-nav-item and expose their
 * actions with data-choice, data-done, data-reply and data-toggle, so keys do
 * exactly what the visible control does.
 */
export function useBoardHotkeys({ enabled, onCompose, onSearch, onUndo, onHelp }: HotkeyOptions) {
  const opts = useRef({ enabled, onCompose, onSearch, onUndo, onHelp });
  opts.current = { enabled, onCompose, onSearch, onUndo, onHelp };
  const [guard] = useState(() => createKeyGuard());

  useEffect(() => {
    const visibleItems = () =>
      [...document.querySelectorAll<HTMLElement>(NAV_ITEM)].filter((el) => el.offsetParent !== null);
    const currentItem = () => document.activeElement?.closest<HTMLElement>(NAV_ITEM) ?? null;

    const focusItem = (el: HTMLElement | undefined) => {
      if (!el) return;
      el.focus({ preventScroll: true });
      el.scrollIntoView({ block: el.getBoundingClientRect().top < 0 ? "start" : "nearest" });
    };

    /** Runs an action that may remove the item, then lands on the one after it. */
    const actAndAdvance = (item: HTMLElement, control: HTMLElement) => {
      if (guard.bounces()) return;
      const items = visibleItems();
      const i = items.indexOf(item);
      const next = items[i + 1] ?? items[i - 1];
      control.click();
      requestAnimationFrame(() => {
        // Whatever took its place, such as the next card coming up off a stack
        if (!item.isConnected) focusItem(visibleItems()[i] ?? next);
      });
    };

    const onKeyDown = (e: KeyboardEvent) => {
      const { enabled, onCompose, onSearch, onUndo, onHelp } = opts.current;
      const target = e.target as HTMLElement | null;
      const typing =
        target?.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target?.tagName ?? "");
      if (typing) guard.typed(target!, e.key);
      if (!enabled || e.defaultPrevented || e.isComposing) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;

      // A dialog, such as a picture opened full screen, has its own keys
      if (target?.closest('[role="dialog"], [role="menu"]')) return;
      if (typing) {
        if (e.key === "Escape") {
          const item = currentItem();
          if (item) focusItem(item);
          else target?.blur();
        }
        return;
      }

      if (guard.isStray()) return;

      const item = currentItem();

      if (e.key === "j" || e.key === "k") {
        e.preventDefault();
        const items = visibleItems();
        const i = item ? items.indexOf(item) : -1;
        // Through the stack first
        const turn = item?.parentElement?.hasAttribute("data-stack")
          ? item.closest("section")?.querySelector<HTMLElement>(`[data-turn="${e.key === "j" ? 1 : -1}"][aria-disabled="false"]`)
          : null;
        if (turn) {
          turn.click();
          focusItem(visibleItems()[i]);
          return;
        }
        focusItem(
          e.key === "j" ? items[Math.min(i + 1, items.length - 1)] : items[Math.max(i - 1, 0)]
        );
        return;
      }

      if (e.repeat) return;

      if (e.key === "c") {
        e.preventDefault();
        onCompose();
      } else if (e.key === "/") {
        e.preventDefault();
        onSearch();
      } else if (e.key === "z") {
        e.preventDefault();
        onUndo();
      } else if (e.key === "?") {
        e.preventDefault();
        onHelp();
      } else if (!item) {
        return;
      } else if (/^[1-9]$/.test(e.key)) {
        const choice = item.querySelectorAll<HTMLElement>("[data-choice]")[Number(e.key) - 1];
        if (choice) {
          e.preventDefault();
          // A choice that toggles is not an answer yet, so nothing moves on
          if (choice.hasAttribute("aria-pressed")) {
            choice.click();
          } else {
            actAndAdvance(item, choice);
          }
        }
      } else if (e.key === "Enter") {
        const send = item.querySelector<HTMLButtonElement>("[data-send]");
        if (send && !send.disabled) {
          e.preventDefault();
          actAndAdvance(item, send);
        }
      } else if (e.key === "e") {
        const done = item.querySelector<HTMLElement>("[data-done]");
        if (done) {
          e.preventDefault();
          actAndAdvance(item, done);
        }
      } else if (e.key === "o") {
        const toggle = item.querySelector<HTMLElement>("[data-toggle]");
        if (toggle) {
          e.preventDefault();
          toggle.click();
        }
      } else if (e.key === "r") {
        e.preventDefault();
        const focusReply = () => item.querySelector<HTMLElement>("[data-reply]")?.focus();
        if (item.querySelector("[data-reply]")) {
          focusReply();
        } else {
          (item.querySelector<HTMLElement>("[data-open-reply]") ?? item.querySelector<HTMLElement>("[data-toggle]"))?.click();
          requestAnimationFrame(() => requestAnimationFrame(focusReply));
        }
      }
    };

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("pointerdown", guard.tapped, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("pointerdown", guard.tapped, true);
    };
  }, [guard]);
}

const PHONE = "(max-width: 639px)";

/** Whether the board is in its phone layout, where a post opens as its own page. */
export function useIsPhone(): boolean {
  const [phone, setPhone] = useState(() => matchMedia(PHONE).matches);
  useEffect(() => {
    const query = matchMedia(PHONE);
    const update = () => setPhone(query.matches);
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  return phone;
}

const PTR_THRESHOLD = 54;
const PTR_MAX = 78;

/**
 * Custom rubber-banded pull-to-refresh for iOS standalone PWAs (where Safari
 * disables native pull-to-refresh). Only activates at scrollY <= 1 when no
 * modal is open and the gesture is clearly vertical.
 */
export function usePullToRefresh(onRefresh: () => Promise<void>, enabled: boolean) {
  const [pullPx, setPullPx] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const refreshRef = useRef(onRefresh);
  refreshRef.current = onRefresh;
  const refreshingRef = useRef(false);
  refreshingRef.current = refreshing;

  useEffect(() => {
    if (!enabled || typeof window === "undefined") return;
    let active = false;
    let lockedVertical = false;
    let ticked = false;
    let startX = 0;
    let startY = 0;
    let currentPull = 0;

    let moveAttached = false;
    const detachMove = () => {
      if (!moveAttached) return;
      moveAttached = false;
      window.removeEventListener("touchmove", onTouchMove);
    };

    const reset = () => {
      detachMove();
      active = false;
      lockedVertical = false;
      ticked = false;
      currentPull = 0;
      setPullPx(0);
    };

    const onTouchStart = (e: TouchEvent) => {
      if (refreshingRef.current || e.touches.length !== 1) return;
      if (window.scrollY > 1) return;
      if (document.querySelector('[role="dialog"]')) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest("[data-gallery], input, textarea, select")) return;
      const t = e.touches[0]!;
      active = true;
      lockedVertical = false;
      ticked = false;
      startX = t.clientX;
      startY = t.clientY;
      currentPull = 0;
      if (!moveAttached) {
        moveAttached = true;
        window.addEventListener("touchmove", onTouchMove, { passive: false });
      }
    };

    const onTouchMove = (e: TouchEvent) => {
      if (!active || e.touches.length !== 1) return;
      const t = e.touches[0]!;
      const dx = t.clientX - startX;
      const dy = t.clientY - startY;

      if (!lockedVertical) {
        if (Math.abs(dx) < 6 && Math.abs(dy) < 6) return;
        if (dy <= 0 || dy < Math.abs(dx) * 1.35 || window.scrollY > 1) {
          active = false;
          detachMove();
          return;
        }
        lockedVertical = true;
      }

      if (dy <= 0) {
        currentPull = 0;
        setPullPx(0);
        return;
      }

      // Prevent Safari bounce while actively pulling the PTR indicator
      if (e.cancelable) e.preventDefault();
      // Asymptotic rubber-band curve similar to UIScrollView
      const damped = PTR_MAX * (1 - Math.exp(-dy / 165));
      currentPull = damped;
      setPullPx(damped);

      if (!ticked && damped >= PTR_THRESHOLD) {
        ticked = true;
        haptic("medium");
      } else if (ticked && damped < PTR_THRESHOLD * 0.85) {
        ticked = false;
      }
    };

    const onTouchEnd = () => {
      detachMove();
      if (!active) return;
      const shouldRefresh = lockedVertical && currentPull >= PTR_THRESHOLD;
      active = false;
      lockedVertical = false;
      ticked = false;
      currentPull = 0;

      if (!shouldRefresh) {
        setPullPx(0);
        return;
      }

      setRefreshing(true);
      setPullPx(44);
      const startedAt = Date.now();
      Promise.resolve(refreshRef.current())
        .catch(() => {})
        .finally(() => {
          const wait = Math.max(0, 340 - (Date.now() - startedAt));
          setTimeout(() => {
            setRefreshing(false);
            setPullPx(0);
          }, wait);
        });
    };

    window.addEventListener("touchstart", onTouchStart, { passive: true });
    window.addEventListener("touchend", onTouchEnd, { passive: true });
    window.addEventListener("touchcancel", reset, { passive: true });
    return () => {
      detachMove();
      window.removeEventListener("touchstart", onTouchStart);
      window.removeEventListener("touchend", onTouchEnd);
      window.removeEventListener("touchcancel", reset);
    };
  }, [enabled]);

  return { pullPx, refreshing, ready: pullPx >= PTR_THRESHOLD, threshold: PTR_THRESHOLD };
}

/**
 * Tracks the iOS/Android software keyboard height via `visualViewport` and writes
 * it to `--kb-inset` on `<html>` so bottom sheets and toasts lift smoothly above
 * the keyboard in standalone PWAs where `interactive-widget` is ignored.
 */
export function useKeyboardInset(): void {
  useEffect(() => {
    if (typeof window === "undefined" || !window.visualViewport) return;
    const vv = window.visualViewport;
    const root = document.documentElement;
    let raf = 0;

    const update = () => {
      raf = 0;
      const raw = Math.round(window.innerHeight - vv.height - vv.offsetTop);
      // Ignore small browser chrome jitters; real mobile keyboards are >120px tall
      const inset = raw > 90 ? raw : 0;
      root.style.setProperty("--kb-inset", `${inset}px`);
    };

    const schedule = () => {
      if (!raf) raf = requestAnimationFrame(update);
    };

    update();
    vv.addEventListener("resize", schedule);
    vv.addEventListener("scroll", schedule);
    return () => {
      if (raf) cancelAnimationFrame(raf);
      vv.removeEventListener("resize", schedule);
      vv.removeEventListener("scroll", schedule);
      root.style.removeProperty("--kb-inset");
    };
  }, []);
}

/** Persists unsent reply drafts in localStorage so iOS PWA reloads never wipe half-typed replies. */
export function useDrafts(storageKey: string) {
  const store = draftStore(storageKey);
  return [useSyncExternalStore(store.subscribe, store.read), store.set] as const;
}

/** What can take the board's place. */
export type BoardPage = "settings";

// Any other page is one Bodo used to have, and the board is there instead
const pageInHistory = (): BoardPage | null => (history.state?.page === "settings" ? "settings" : null);

/** Settings as a page of its own, so the browser's back leaves it. The board is put back where it was scrolled to. */
export function useBoardPage() {
  const [page, setPage] = useState(pageInHistory);
  // Kept with the page, so it survives a reload
  const boardScroll = useRef<number>(history.state?.from ?? 0);
  const leaving = useRef(false);

  useEffect(() => {
    // A post opened from the page has an entry of its own, and going back from it lands here
    const onPop = () => {
      leaving.current = false;
      const next = pageInHistory();
      if (!next) history.scrollRestoration = "auto";
      setPage(next);
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  const shown = useRef(page);
  useLayoutEffect(() => {
    if (shown.current === page) return;
    shown.current = page;
    window.scrollTo({ top: page ? 0 : boardScroll.current, behavior: "instant" });
  }, [page]);

  const openPage = useCallback((next: BoardPage) => {
    boardScroll.current = window.scrollY;
    // Without an entry of its own it still survives a reload
    if (!keepsHistory()) history.replaceState({ page: next, from: window.scrollY, inPlace: true }, "");
    else {
      // Or the browser scrolls the board after us on the way back
      history.scrollRestoration = "manual";
      history.pushState({ page: next, from: window.scrollY }, "");
    }
    setPage(next);
  }, []);
  const closePage = useCallback(() => {
    setPage(null);
    // Going back takes a moment, and doing it twice would leave Bodo
    if (!pageInHistory() || leaving.current) return;
    if (history.state.inPlace) return history.replaceState(null, "");
    leaving.current = true;
    history.back();
  }, []);
  return { page, openPage, closePage };
}
