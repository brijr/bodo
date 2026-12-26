import {
  createElement,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
} from "react";
import { toast } from "@ui-sdk/react/toast";
import { errorText, newSendKey, sendAnswer, type AnswerTarget } from "./api";
import { ANSWER_DRAFTS, createOutbox, draftStore, isStale, putBack, type Outgoing } from "./drafts";
import { haptic } from "./haptics";
import {
  AWAY_MS,
  Looking,
  cameIn,
  compact,
  isFinished,
  isNew,
  isUnseen,
  keepOlder,
  markSeen,
  mergeSeen,
  mostlyVisible,
  openSeen,
  reachesBack,
  readSeen,
  stampGone,
  stampLeft,
  writeSeen,
  type Seen,
} from "./seen";
import { browserStorage } from "./stateCache";
import type { BoardState, Post } from "../shared/types";
import { oldestFirst } from "./utils";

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
  /** What you typed, if you did. */
  text?: string;
  at: number;
}

interface PendingAction {
  key: string;
  label: string;
  about: string;
  run: (key: string) => Promise<void>;
  typed?: Outgoing;
  timer: ReturnType<typeof setTimeout>;
  toastId: string;
}

interface TypedAnswer {
  /** The item to hide until it is sent. */
  id: string;
  label: string;
  about: string;
  to: AnswerTarget;
  text: string;
  draftKey: string;
  onSent?: () => void;
}

export type Defer = (id: string, label: string, run: (key: string) => Promise<void>, about: string) => void;
export type SendTyped = (answer: TypedAnswer) => void;

const sameWords = ({ to, text }: Pick<Outgoing, "to" | "text">) => JSON.stringify([to, text]);

const oneLine = (text: string) => createElement("span", { className: "line-clamp-1 wrap-anywhere" }, text);

/**
 * Hides an item right away, then performs its action after a short undo
 * window. The delivery timer is separate from the toast's, which pauses when
 * the window loses focus: an answer must still go out if you switch apps.
 *
 * What you typed is kept on this device until Bodo has it. If the page closes
 * first, the next one sends it, under the same key so it can't arrive twice.
 */
export function useUndoableActions(onSettled: () => void) {
  const [acting, setActing] = useState<ReadonlyMap<string, Acting>>(() => new Map());
  const pending = useRef(new Map<string, PendingAction>());
  /** Keys of typed answers that failed. One may have arrived all the same, so the same words use the same key. */
  const failed = useRef(new Map<string, string>());
  const [outbox] = useState(() => createOutbox());
  const settledRef = useRef(onSettled);
  settledRef.current = onSettled;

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

  /** What you typed goes back where you typed it. */
  const restore = useCallback(
    (typed: Outgoing | undefined) => {
      if (!typed || !outbox.remove(typed.key)) return;
      const drafts = draftStore(ANSWER_DRAFTS);
      drafts.set(typed.draftKey, putBack(typed.text, drafts.read()[typed.draftKey]));
    },
    [outbox]
  );

  const deliver = useCallback(
    async (id: string, { key, about, run, typed }: Pick<PendingAction, "key" | "about" | "run" | "typed">) => {
      try {
        await run(key);
        if (typed) {
          outbox.remove(key);
          failed.current.delete(sameWords(typed));
        }
        settledRef.current();
        setTimeout(() => stop(id, key), SETTLE_MS);
      } catch (err) {
        if (typed) failed.current.set(sameWords(typed), key);
        restore(typed);
        stop(id, key);
        toast.error("Not sent", {
          description: createElement("span", null, about && oneLine(about), errorText(err)),
          duration: 10_000,
        });
      }
    },
    [outbox, restore, stop]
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

  const undo = useCallback(
    (id?: string) => {
      const target = id ?? [...pending.current.keys()].at(-1);
      const action = target ? pending.current.get(target) : undefined;
      if (!target || !action) return;
      haptic("light");
      pending.current.delete(target);
      clearTimeout(action.timer);
      toast.dismiss(action.toastId);
      restore(action.typed);
      stop(target, action.key);
    },
    [restore, stop]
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
      start(id, { key: action.key, text: action.typed?.text, at: Date.now() });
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

  const send: SendTyped = useCallback(
    ({ id, label, about, to, text, draftKey, onSent }) => {
      if (pending.current.has(id)) return;
      const key = failed.current.get(sameWords({ to, text })) ?? newSendKey();
      const typed: Outgoing = { key, id, text, about, to, draftKey, at: Date.now() };
      outbox.add(typed);
      draftStore(ANSWER_DRAFTS).set(draftKey, "");
      const run = async () => {
        await sendAnswer(to, text, key);
        onSent?.();
      };
      begin(id, { key, label, about, run, typed });
    },
    [begin, outbox]
  );

  // Left from a page that closed before it heard back
  useEffect(() => {
    const timers = outbox.all().flatMap((typed) => {
      if (isStale(typed, Date.now())) {
        restore(typed);
        return [];
      }
      const { id, key, text, about, to, at } = typed;
      start(id, { key, text, at });
      const resume = () => {
        // Sent or undone in another tab meanwhile
        if (!outbox.all().some((o) => o.key === key)) return stop(id, key);
        void deliver(id, { key, about, typed, run: () => sendAnswer(to, text, key) });
      };
      return [setTimeout(resume, Math.max(0, at + UNDO_MS + HANDOVER_MS - Date.now()))];
    });
    return () => timers.forEach(clearTimeout);
  }, [deliver, outbox, restore, start, stop]);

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

  return { acting, defer, send, undo };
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

interface HotkeyOptions {
  enabled: boolean;
  onCompose: () => void;
  onNewTask: () => void;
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
export function useBoardHotkeys({ enabled, onCompose, onNewTask, onSearch, onUndo, onHelp }: HotkeyOptions) {
  const opts = useRef({ enabled, onCompose, onNewTask, onSearch, onUndo, onHelp });
  opts.current = { enabled, onCompose, onNewTask, onSearch, onUndo, onHelp };
  const lastAnswerAt = useRef(-Infinity);

  useEffect(() => {
    const visibleItems = () =>
      [...document.querySelectorAll<HTMLElement>(NAV_ITEM)].filter((el) => el.offsetParent !== null);
    const currentItem = () => document.activeElement?.closest<HTMLElement>(NAV_ITEM) ?? null;

    const focusItem = (el: HTMLElement | undefined) => {
      if (!el) return;
      el.focus({ preventScroll: true });
      el.scrollIntoView({ block: "nearest" });
    };

    /** Runs an action that may remove the item, then lands on the one after it. */
    const actAndAdvance = (item: HTMLElement, control: HTMLElement) => {
      if (performance.now() - lastAnswerAt.current < 300) return;
      lastAnswerAt.current = performance.now();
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
      const { enabled, onCompose, onNewTask, onSearch, onUndo, onHelp } = opts.current;
      if (!enabled || e.defaultPrevented || e.isComposing) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;

      const target = e.target as HTMLElement | null;
      // A dialog, such as a picture opened full screen, has its own keys
      if (target?.closest('[role="dialog"], [role="menu"]')) return;
      const typing =
        target?.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target?.tagName ?? "");
      if (typing) {
        if (e.key === "Escape") {
          const item = currentItem();
          if (item) focusItem(item);
          else target?.blur();
        }
        return;
      }

      const item = currentItem();

      if (e.key === "j" || e.key === "k") {
        e.preventDefault();
        const items = visibleItems();
        const i = item ? items.indexOf(item) : -1;
        focusItem(
          e.key === "j" ? items[Math.min(i + 1, items.length - 1)] : items[Math.max(i - 1, 0)]
        );
        return;
      }

      if (e.repeat) return;

      if (e.key === "c") {
        e.preventDefault();
        onCompose();
      } else if (e.key === "t") {
        e.preventDefault();
        onNewTask();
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
          item.querySelector<HTMLElement>("[data-toggle]")?.click();
          requestAnimationFrame(() => requestAnimationFrame(focusReply));
        }
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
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

/** How often a list checks which of its rows are on screen. */
const LOOK_EVERY_MS = 250;
const RETRY_OLDER_MS = 30_000;

/**
 * What finished while you were not looking. A post stays new until its row has been on screen or
 * was opened, and you have then been away for a minute.
 *
 * Takes the board's latest posts, or null while they are only the ones saved from last time.
 */
export function useSeen(stream: Post[] | null) {
  const [storage] = useState(browserStorage);
  const [opened] = useState(() => openSeen(storage, Date.now()));
  const [seen, setSeen] = useState(opened.seen);
  const [left, setLeft] = useState(opened.left);
  /** What finished unseen and is no longer among the latest posts. */
  const [older, setOlder] = useState<Post[]>([]);

  const now = useRef(seen);
  const update = useCallback(
    (change: (seen: Seen) => Seen) => {
      const next = change(now.current);
      if (next === now.current) return;
      now.current = writeSeen(storage, next);
      setSeen(now.current);
    },
    [storage]
  );

  useEffect(() => {
    writeSeen(storage, now.current);
    stampGone(storage, left);
  }, [storage, left]);

  useEffect(() => {
    let leftAt: number | null = null;
    const onLeave = () => {
      leftAt = Date.now();
      stampLeft(storage, leftAt);
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") return onLeave();
      if (leftAt !== null && Date.now() - leftAt >= AWAY_MS) setLeft(leftAt);
      leftAt = null;
      // Another tab may have shown you more
      update((seen) => {
        const stored = readSeen(storage);
        return stored ? mergeSeen(seen, stored) : seen;
      });
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", onLeave);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", onLeave);
    };
  }, [storage, update]);

  const latest = useRef({ stream, left });
  /** Whether `older` has everything the stream no longer does. */
  const complete = useRef(false);
  const askedAt = useRef(-Infinity);
  const fetchOlder = useCallback(async () => {
    if (performance.now() - askedAt.current < RETRY_OLDER_MS) return;
    askedAt.current = performance.now();
    try {
      const since = new Date(now.current.since).toISOString();
      const res = await fetch(`/api/state?limit=200&since=${encodeURIComponent(since)}`, { cache: "no-store" });
      if (!res.ok) return;
      const found = ((await res.json()) as BoardState).stream;
      const { stream, left } = latest.current;
      const shown = new Set(stream?.map((p) => p.id));
      complete.current = true;
      setOlder(found.filter((p) => isFinished(p) && !shown.has(p.id) && isNew(now.current, p, left)));
    } catch {
      // Tried again with a later update
    }
  }, []);

  useEffect(() => {
    const before = latest.current.stream ?? [];
    latest.current = { stream, left };
    if (!stream) return;
    const kept = complete.current || reachesBack(now.current, stream) ? keepOlder(older, before, stream) : null;
    complete.current = kept !== null;
    if (!kept) return void fetchOlder();
    const news = kept.filter((p) => isNew(now.current, p, left));
    if (kept !== older || news.length !== older.length) setOlder(news);
    update((seen) => compact(seen, [...stream, ...news], left));
    // What is older only changes here, and what is seen matters the next time the board changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stream, left, fetchOlder, update]);

  return {
    isNew: (p: Post) => isNew(seen, p, left),
    isUnseen: (p: Post) => isUnseen(seen, p),
    markSeen: useCallback((posts: Post[]) => update((seen) => markSeen(seen, posts, Date.now())), [update]),
    /** Counts everything as seen and gone, these posts and any there are besides. */
    clear: (shown: Post[]) =>
      update(({ since }) => ({
        since: Math.max(since, ...[...shown, ...older, ...(stream ?? [])].map(cameIn)),
        posts: {},
      })),
    /** Fetches the older ones again, for something you wrote on one. */
    refreshOlder: () => {
      if (older.length === 0) return;
      askedAt.current = -Infinity;
      void fetchOlder();
    },
    /** Finished and not seen, from before the latest posts. */
    older,
    /** Changes with each new look at the board. */
    look: left,
  };
}

export type News = ReturnType<typeof useSeen>;

/** Reports rows once they have been in front of you for a second. `rows` are the ones still to see, by motion id. */
export function useLooking<T>(list: RefObject<HTMLElement | null>, rows: Map<string, T>, onSeen: (seen: T[]) => void) {
  const latest = useRef({ rows, onSeen });
  latest.current = { rows, onSeen };
  const idle = rows.size === 0;
  useEffect(() => {
    if (idle) return;
    const looking = new Looking();
    const timer = setInterval(() => {
      const { rows, onSeen } = latest.current;
      const seen = looking.step(performance.now(), onScreen(list.current, rows));
      if (seen.length > 0) onSeen(seen.map((id) => rows.get(id)!));
    }, LOOK_EVERY_MS);
    return () => clearInterval(timer);
  }, [idle, list]);
}

/** Which of these rows you can see: not behind a page or dialog, nor under the header or the tab bar. */
function onScreen(list: HTMLElement | null, rows: Map<string, unknown>): string[] {
  if (!list || document.visibilityState !== "visible") return [];
  if (document.querySelector('[data-post-page], [role="dialog"]')) return [];
  const edge = (selector: string) => document.querySelector(selector)?.getBoundingClientRect();
  const tabs = edge(".bodo-tabs");
  const view = {
    top: edge(".bodo-header")?.bottom ?? 0,
    bottom: Math.min(tabs?.height ? tabs.top : innerHeight, visualViewport ? visualViewport.offsetTop + visualViewport.height : innerHeight),
  };
  return [...list.querySelectorAll<HTMLElement>("[data-motion]")]
    .filter((el) => rows.has(el.dataset.motion!) && mostlyVisible(el.getBoundingClientRect(), view))
    .map((el) => el.dataset.motion!);
}

/** What can take the board's place. */
export type BoardPage = "activity" | "settings";

const pageInHistory = (): BoardPage | null => history.state?.page ?? null;

/**
 * Activity and settings as pages of their own, so the browser's back leaves them. The board is
 * put back where it was scrolled to.
 */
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
    // From one page to the other, back still leads to the board
    if (pageInHistory()) {
      history.replaceState({ ...history.state, page: next }, "");
    } else {
      boardScroll.current = window.scrollY;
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
    leaving.current = true;
    history.back();
  }, []);
  return { page, openPage, closePage };
}
