import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { toast } from "@ui-sdk/react/toast";
import { errorText } from "./api";
import { haptic } from "./haptics";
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

interface PendingAction {
  run: () => Promise<void>;
  timer: ReturnType<typeof setTimeout>;
  toastId: string;
}

/**
 * Hides an item right away, then performs its action after a short undo
 * window. The delivery timer is separate from the toast's, which pauses when
 * the window loses focus: an answer must still go out if you switch apps.
 */
export function useUndoableActions(onSettled: () => void) {
  const [hidden, setHidden] = useState<ReadonlySet<string>>(() => new Set());
  const pending = useRef(new Map<string, PendingAction>());
  const settledRef = useRef(onSettled);
  settledRef.current = onSettled;

  const setItemHidden = useCallback((id: string, isHidden: boolean) => {
    setHidden((prev) => {
      const next = new Set(prev);
      if (isHidden) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);

  const commit = useCallback(
    async (id: string) => {
      const action = pending.current.get(id);
      if (!action) return;
      pending.current.delete(id);
      clearTimeout(action.timer);
      toast.dismiss(action.toastId);
      try {
        await action.run();
        settledRef.current();
        setTimeout(() => setItemHidden(id, false), SETTLE_MS);
      } catch (err) {
        setItemHidden(id, false);
        toast.error("Not sent", { description: errorText(err), duration: 10_000 });
      }
    },
    [setItemHidden]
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
      setItemHidden(target, false);
    },
    [setItemHidden]
  );

  const defer = useCallback(
    (id: string, label: string, run: () => Promise<void>) => {
      if (pending.current.has(id)) return;
      haptic("light");
      const toastId = toast(label, {
        duration: Infinity,
        action: { label: "Undo", onAction: () => undo(id) },
      });
      const timer = setTimeout(() => void commit(id), UNDO_MS);
      pending.current.set(id, { run, timer, toastId });
      setItemHidden(id, true);
    },
    [commit, setItemHidden, undo]
  );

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

  return { hidden, defer, undo };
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

const MAX_SAVED_DRAFTS = 40;

function readSavedDrafts(storageKey: string): Record<string, string> {
  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "string" && v.length > 0) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

/** Persists unsent reply drafts in localStorage so iOS PWA reloads never wipe half-typed replies. */
export function useDrafts(storageKey: string) {
  const [drafts, setDrafts] = useState<Record<string, string>>(() => readSavedDrafts(storageKey));

  const setDraft = useCallback(
    (id: string, value: string) => {
      setDrafts((prev) => {
        const next = { ...prev };
        delete next[id];
        if (value.length > 0) next[id] = value;
        const keys = Object.keys(next);
        if (keys.length > MAX_SAVED_DRAFTS) {
          for (const old of keys.slice(0, keys.length - MAX_SAVED_DRAFTS)) delete next[old];
        }
        try {
          if (Object.keys(next).length === 0) localStorage.removeItem(storageKey);
          else localStorage.setItem(storageKey, JSON.stringify(next));
        } catch {
          // Ignore quota or private-mode errors
        }
        return next;
      });
    },
    [storageKey]
  );

  return [drafts, setDraft] as const;
}

const LAST_SEEN_KEY = "bodo:lastSeenAt";
const NEW_SINCE_KEY = "bodo:newSince";
const AWAY_THRESHOLD_MS = 60_000;

/**
 * Tracks when the user last looked at the board, so it can show what finished since.
 * A reload is not a new look. The first visit starts from now.
 */
export function useLastSeen() {
  const [seenBefore, setSeenBefore] = useState<number>(() => {
    const now = Date.now();
    try {
      const read = (key: string) => Number(localStorage.getItem(key)) || 0;
      const last = read(LAST_SEEN_KEY);
      if (last > 0) return now - last < AWAY_THRESHOLD_MS ? read(NEW_SINCE_KEY) || last : last;
      localStorage.setItem(LAST_SEEN_KEY, String(now));
    } catch {
      // Ignore storage errors
    }
    return now;
  });
  useEffect(() => {
    try {
      localStorage.setItem(NEW_SINCE_KEY, String(seenBefore));
    } catch {
      // Ignore storage errors
    }
  }, [seenBefore]);

  const hiddenAtRef = useRef<number | null>(null);

  const stampNow = useCallback(() => {
    const now = Date.now();
    try {
      localStorage.setItem(LAST_SEEN_KEY, String(now));
    } catch {
      // Ignore storage errors
    }
    return now;
  }, []);

  const markSeen = useCallback(() => {
    const now = stampNow();
    setSeenBefore(now);
  }, [stampNow]);

  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === "hidden") {
        hiddenAtRef.current = stampNow();
      } else if (hiddenAtRef.current !== null) {
        const leftAt = hiddenAtRef.current;
        hiddenAtRef.current = null;
        if (Date.now() - leftAt >= AWAY_THRESHOLD_MS) {
          setSeenBefore(leftAt);
        }
      }
    };
    const onHide = () => {
      hiddenAtRef.current = stampNow();
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", onHide);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", onHide);
    };
  }, [stampNow]);

  return { seenBefore, markSeen };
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
