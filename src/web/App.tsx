import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { ArrowDown, ArrowUp, ChevronDown, Loader2, Plus, Search, Settings, X } from "lucide-react";
import { toast } from "@ui-sdk/react/toast";
import { cn } from "cn";
import { haptic } from "./haptics";
import { isUndelivered, lastSaid } from "./fold";
import { tasksFrom, type Card } from "./cards";
import { useOlderPosts, withOlder } from "./feed";
import { type BoardCopy, copyBoard, keepsHistory, useSwipeBack } from "./back";
import { alertText } from "../shared/alert";
import { kindOf, type PostKind } from "../shared/kinds";
import { MAX_SEARCH, searchWords } from "../shared/search";
import { lastWord, STILL_NEEDED } from "../shared/tasks";
import { answerTarget, errorText } from "./api";
import type { Outgoing } from "./drafts";
import { APP_EVENT, askApp, inApp, tellApp } from "./native";
import { readTheme } from "./theme";
import { aboutWhat, ago, answeredLabel, formatCount, isActiveT3Status, isFailedT3Status } from "./utils";
import type { BoardState, NeedsYouItem, Post, Reply, T3Project } from "../shared/types";
import { ComposerModal, type ComposerMode } from "./components/ComposerModal";
import { Logo } from "./components/Logo";
import { FeedEnd } from "./components/FeedEnd";
import { FeedMenu, type Pulse } from "./components/FeedMenu";
import { ProjectIconsContext } from "./components/Icons";
import { NeedsYou, type CardsHandle } from "./components/NeedsYou";
import { ArrivalBanners, type Banner } from "./components/ArrivalBanners";
import { BoardMotion, pageBottom, showStackStart } from "./components/BoardMotion";
import { plainText } from "./components/Markdown";
import { NowSection, agentMotionId, threadMotionId } from "./components/NowSection";
import { avatarClass, avatarColumn, postGrid } from "./components/Post";
import { BEHIND_PAGE, closePost } from "./components/PostPage";
import { SettingsPage } from "./components/SettingsPage";
import { ShortcutsDialog } from "./components/ShortcutsDialog";
import { StreamSection } from "./components/StreamSection";
import { UndeliveredAnswers } from "./components/UndeliveredAnswers";
import { TabBar, type Tab } from "./components/TabBar";
import { WaitingAnswers } from "./components/WaitingAnswers";
import { Button } from "./components/ui/button";
import { Kbd } from "./components/ui/kbd";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "./components/ui/empty";
import { ToastRegion } from "./components/ui/toast";
import {
  appAlertsOn,
  disablePush,
  enablePush,
  needsInstall,
  pushSupported,
  setShowsQuestion,
  showsQuestion,
  testPush,
} from "./push";
import {
  useBoardHotkeys,
  useBoardPage,
  useDrafts,
  useKeyboardInset,
  useOldestFirst,
  usePullToRefresh,
  useSingleTaps,
  useStableOrder,
  useUndoableActions,
} from "./hooks";
import { createStateCachePersister, readCachedState, readHeardAt, saveHeardAt } from "./stateCache";
import { swapIfJustOpened, updateChecker } from "./updates";

declare const __BODO_BUILD__: string;
const BUILD = typeof __BODO_BUILD__ === "string" ? __BODO_BUILD__ : "dev";
/** How long Bodo has to answer before the board says it can't be reached. */
const ANSWER_WAIT_MS = 10_000;

const NO_ITEMS: NeedsYouItem[] = [];
const jumpClass =
  "relative cursor-pointer rounded-sm transition-colors outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 pointer-coarse:after:absolute pointer-coarse:after:-inset-x-1 pointer-coarse:after:-inset-y-2.5";

/** Only answers that fit on one line, and only when the whole question and nothing to look at is in the banner. */
const canAnswerInBanner = (
  i: NeedsYouItem,
  text: string
): i is Extract<NeedsYouItem, { kind: "post" | "t3-question" }> =>
  (i.kind === "post" ? !i.multiSelect && i.images.length === 0 : i.kind === "t3-question") &&
  "choices" in i &&
  i.choices.length > 0 &&
  i.choices.length <= 3 &&
  i.choices.every((c) => c.length <= 36 / i.choices.length) &&
  text.length <= 110;

const rowFor = (motionId: string) =>
  document.querySelector<HTMLElement>(`[data-motion="${CSS.escape(motionId)}"]`);
const isCard = (motionId: string) => motionId.startsWith("n:");

export function App() {
  const initialCachedState = useMemo(() => readCachedState(), []);
  const stateCacheRef = useRef<ReturnType<typeof createStateCachePersister> | null>(null);
  if (!stateCacheRef.current) {
    stateCacheRef.current = createStateCachePersister({ initialState: initialCachedState });
  }
  const [state, setState] = useState<BoardState | null>(initialCachedState);
  const [connected, setConnected] = useState(false);
  /** Whether this board came from Bodo since the app opened, not from what was saved. */
  const [heard, setHeard] = useState(false);
  const heardAt = useRef(useMemo(readHeardAt, []));
  const [loadFailed, setLoadFailed] = useState(false);
  const [scrolled, setScrolled] = useState(false);
  const [activeRepo, setRepo] = useState<string | null>(null);
  const [kind, setKind] = useState<PostKind | null>(null);
  const [composerOpen, setComposerOpen] = useState(false);
  const [composerMode, setComposerMode] = useState<ComposerMode | undefined>(undefined);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [showRunning, setShowRunning] = useState(false);
  const { page, openPage, closePage } = useBoardPage();
  const [searchQuery, setSearchQuery] = useState("");
  const searchInputRef = useRef<HTMLInputElement>(null);
  const openSearch = useCallback(() => {
    setSearchOpen(true);
    requestAnimationFrame(() => searchInputRef.current?.focus());
  }, []);
  // What a swipe back uncovers
  const boardCopy = useRef<BoardCopy | null>(null);
  const keepBoard = () => {
    if (!page && !searchOpen && !searchQuery && !keepsHistory()) boardCopy.current = copyBoard();
  };
  const startSearch = () => {
    keepBoard();
    if (page) {
      flushSync(closePage);
      toTop(false);
    }
    openSearch();
  };
  const clearSearch = useCallback(() => {
    setSearchQuery("");
    setSearchOpen(false);
  }, []);
  const [alertsHint, setAlertsHint] = useState("");
  useEffect(() => setAlertsHint(""), [page]);
  const [, setTick] = useState(0);
  const reconnectRef = useRef<(() => void) | null>(null);
  const olderRef = useRef<((changed: string) => void) | null>(null);
  const [pendingCompose, setPendingCompose] = useState<ComposerMode | null>(() => {
    const raw = new URLSearchParams(location.search).get("compose");
    return raw === "t3" || raw === "note" ? raw : null;
  });

  useKeyboardInset();
  const [alertsEnabled, setAlertsEnabled] = useState<boolean>(() => {
    try {
      return localStorage.getItem("bodo:alerts") === "1";
    } catch {
      return false;
    }
  });

  // This device gets alerts from the server, so the page must not repeat them
  const [pushOn, setPushOn] = useState(false);
  const [questionInAlerts, setQuestionInAlerts] = useState(showsQuestion);
  const pageAlerts = useRef(false);
  pageAlerts.current = alertsEnabled && !pushOn;
  // The question a tapped alert asked to open
  const [pendingItem, setPendingItem] = useState<string | null>(() =>
    new URLSearchParams(location.search).get("item")
  );
  // Reloading would lose it
  const openedFor = useRef(pendingItem ?? pendingCompose);

  const takeState = useCallback((next: BoardState) => {
    setState(next);
    stateCacheRef.current?.update(next);
    setHeard(true);
    heardAt.current = Date.now();
    setLoadFailed(false);
  }, []);

  const fetchState = useCallback(async () => {
    try {
      const res = await fetch("/api/state", { cache: "no-store", signal: AbortSignal.timeout(ANSWER_WAIT_MS) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      takeState((await res.json()) as BoardState);
      return true;
    } catch {
      setLoadFailed(true);
      return false;
    }
  }, [takeState]);

  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 4);
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  // A newer release is saved behind the page, and opens with the next reload
  const checkForUpdate = useMemo(
    () =>
      updateChecker(BUILD, (version) => {
        if (!openedFor.current && swapIfJustOpened(version)) return;
        toast("Update ready", {
          duration: Infinity,
          action: { label: "Reload", onAction: () => location.reload() },
        });
      }),
    []
  );
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === "visible") checkForUpdate();
    };
    checkForUpdate();
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [checkForUpdate]);
  // Bodo restarts to change its version
  useEffect(() => {
    if (connected) checkForUpdate();
  }, [connected, checkForUpdate]);

  useEffect(() => {
    let es: EventSource | null = null;
    let live = false;
    let lastRefreshAt = 0;
    let retry: ReturnType<typeof setTimeout> | undefined;

    const refresh = () => {
      const now = Date.now();
      if (now - lastRefreshAt < 1500) return;
      lastRefreshAt = now;
      // It can look connected long after the other end went to sleep
      void fetchState().then((ok) => ok || (live && connect()));
    };

    const setLive = (on: boolean) => {
      if (live && !on) heardAt.current = Date.now();
      live = on;
      setConnected(on);
      clearTimeout(retry);
      // Bodo may take the call and never answer, or turn it down, and neither is tried again by itself
      if (!on) retry = setTimeout(connect, ANSWER_WAIT_MS);
    };

    const connect = () => {
      es?.close();
      setLive(false);
      const next = new EventSource("/api/events");
      es = next;
      next.onopen = () => {
        setLive(true);
        setLoadFailed(false);
      };
      next.onerror = () => setLive(false);

      next.addEventListener("state", (ev) => {
        try {
          takeState(JSON.parse((ev as MessageEvent).data) as BoardState);
          setLive(true);
        } catch {
          // Ignore
        }
      });

      // The state leaves out older posts, so those further down the feed have to be told
      next.addEventListener("reply", (ev) => olderRef.current?.(JSON.parse((ev as MessageEvent).data).postId));
      next.addEventListener("resolved", (ev) => olderRef.current?.(JSON.parse((ev as MessageEvent).data).id));

      next.addEventListener("needs_you", (ev) => {
        try {
          const item = JSON.parse((ev as MessageEvent).data) as NeedsYouItem;
          if (
            pageAlerts.current &&
            typeof Notification !== "undefined" &&
            Notification.permission === "granted"
          ) {
            const { title, body } = alertText(item, showsQuestion());
            new Notification(title, { body, tag: item.id });
          }
        } catch {
          // Ignore
        }
      });
    };

    reconnectRef.current = connect;

    const keepHeardAt = () => {
      if (live) heardAt.current = Date.now();
      if (heardAt.current) saveHeardAt(heardAt.current);
    };

    const onResume = () => {
      if (document.visibilityState === "hidden") {
        stateCacheRef.current?.flush();
        keepHeardAt();
        return;
      }
      refresh();
      if (!es || es.readyState === EventSource.CLOSED) connect();
    };
    const onPageHide = () => {
      stateCacheRef.current?.flush({ force: true });
      keepHeardAt();
    };

    refresh();
    connect();
    document.addEventListener("visibilitychange", onResume);
    window.addEventListener("focus", onResume);
    window.addEventListener("online", onResume);
    window.addEventListener("pagehide", onPageHide);

    return () => {
      reconnectRef.current = null;
      document.removeEventListener("visibilitychange", onResume);
      window.removeEventListener("focus", onResume);
      window.removeEventListener("online", onResume);
      window.removeEventListener("pagehide", onPageHide);
      clearTimeout(retry);
      es?.close();
    };
  }, [fetchState, takeState]);

  const handlePullRefresh = useCallback(async () => {
    await fetchState();
    reconnectRef.current?.();
  }, [fetchState]);

  const ptr = usePullToRefresh(
    handlePullRefresh,
    !composerOpen && !shortcutsOpen
  );

  useEffect(() => {
    const id = setInterval(() => setTick((t) => t + 1), 30_000);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    if (!pushSupported() || inApp()) return;
    // Covers alerts turned on before they worked while closed, and expired subscriptions
    if (alertsEnabled && Notification.permission === "granted") {
      enablePush().then(
        () => setPushOn(true),
        () => {}
      );
    }
    const onMessage = (ev: MessageEvent) => {
      if (ev.data?.type !== "open-item") return;
      setPendingItem(String(ev.data.item));
      // The connection may have slept in the background
      void fetchState();
    };
    navigator.serviceWorker.addEventListener("message", onMessage);
    return () => navigator.serviceWorker.removeEventListener("message", onMessage);
  }, [fetchState]);

  useEffect(() => {
    if (!pendingItem) return;
    if (location.search) history.replaceState(null, "", location.pathname);
    // A saved board may not have it yet. A live one that doesn't had it answered already
    if (!heard) return;
    const id = setTimeout(() => setPendingItem(null), 10_000);
    return () => clearTimeout(id);
  }, [pendingItem, heard]);

  const cardsRef = useRef<CardsHandle>(null);
  const singleTaps = useSingleTaps();
  const { acting: hidden, defer, send, undo, waiting, undoWaiting, adopt } = useUndoableActions(
    () => void fetchState(),
    (id, byKey) => {
      // The toast goes at once, with a card's answers maybe right under it
      singleTaps();
      cardsRef.current?.undone(id.replace(/^later:/, ""), byKey);
    },
    connected
  );

  // In the iPhone app, which has the notifications and knows what was tapped or answered there
  useEffect(() => {
    if (!inApp()) return;
    tellApp("theme", { theme: readTheme() });
    void appAlertsOn().then(
      (on) => {
        setAlertsEnabled(on);
        setPushOn(on);
      },
      () => {}
    );
    const take = async () => {
      const { item, answers } = await askApp<{ item?: string; answers: Outgoing[] }>("take");
      if (answers.length > 0) {
        adopt(answers);
        tellApp("took", { keys: answers.map((a) => a.key) });
      }
      if (!item) return;
      setPendingItem(item);
      void fetchState();
    };
    const onApp = () => void take().catch(() => {});
    onApp();
    window.addEventListener(APP_EVENT, onApp);
    return () => window.removeEventListener(APP_EVENT, onApp);
  }, [adopt, fetchState]);

  const openComposer = useCallback((mode?: ComposerMode) => {
    setComposerMode(mode);
    setComposerOpen(true);
  }, []);

  useEffect(() => {
    if (!pendingCompose || !state) return;
    openComposer(pendingCompose);
    setPendingCompose(null);
    if (location.search) history.replaceState(null, "", location.pathname);
  }, [pendingCompose, state, openComposer]);

  useBoardHotkeys({
    enabled: Boolean(state) && !composerOpen && !shortcutsOpen,
    onCompose: () => openComposer(),
    onSearch: startSearch,
    onUndo: () => undo(),
    onHelp: () => setShortcutsOpen(true),
  });

  async function toggleAlerts() {
    setAlertsHint("");
    if (alertsEnabled) {
      setAlertsEnabled(false);
      try {
        localStorage.setItem("bodo:alerts", "0");
      } catch {}
      setPushOn(false);
      if (pushSupported()) disablePush().catch(() => {});
      return;
    }
    if (inApp()) {
      try {
        await enablePush();
        setAlertsEnabled(true);
        setPushOn(true);
      } catch (err) {
        setAlertsHint(errorText(err));
      }
      return;
    }
    if (needsInstall()) {
      setAlertsHint("On iPhone, add Bodo to your Home Screen first, then turn this on there.");
      return;
    }
    if (typeof Notification === "undefined") {
      setAlertsHint("Alerts need HTTPS.");
      return;
    }
    if (Notification.permission === "denied") {
      setAlertsHint("Notifications are blocked in browser settings.");
      return;
    }
    if (Notification.permission === "default") {
      const perm = await Notification.requestPermission();
      if (perm !== "granted") {
        setAlertsHint("Permission was not granted.");
        return;
      }
    }
    setAlertsEnabled(true);
    try {
      localStorage.setItem("bodo:alerts", "1");
    } catch {}
    if (!pushSupported()) return;
    try {
      await enablePush();
      setPushOn(true);
    } catch {
      setAlertsHint("On while Bodo is open. This browser couldn't set up alerts for when it's closed.");
    }
  }

  async function toggleQuestion(on: boolean) {
    const set = (next: boolean) => {
      setQuestionInAlerts(next);
      setShowsQuestion(next);
    };
    set(on);
    if (!pushOn) return;
    try {
      await enablePush();
    } catch (err) {
      set(!on);
      toast.error("That didn't change", { description: errorText(err) });
    }
  }

  async function sendTestAlert() {
    setAlertsHint("Sending…");
    try {
      await testPush();
      setAlertsHint("Sent. It should arrive in a few seconds.");
    } catch (err) {
      setAlertsHint(err instanceof Error ? err.message : String(err));
    }
  }

  const orderedNeedsYou = useOldestFirst(state?.needsYou ?? NO_ITEMS);
  const openNeedsYou = useMemo(
    () => orderedNeedsYou.filter((i) => !hidden.has(i.id) && !hidden.has(`later:${i.id}`)),
    [orderedNeedsYou, hidden]
  );
  const openTasks = useMemo(() => {
    const putOff = orderedNeedsYou.flatMap((i) => (i.kind === "post" && hidden.has(`later:${i.id}`) ? i : []));
    return tasksFrom(state?.todos ?? [], putOff).filter((t) => !hidden.has(t.id));
  }, [state?.todos, orderedNeedsYou, hidden]);

  const needsYouCount = openNeedsYou.length;
  useEffect(() => {
    document.title = needsYouCount > 0 ? `(${needsYouCount}) Bodo` : "Bodo";
    // A saved board can be older than the last alert, which brought a number of its own
    if (!heard) return;
    const nav = navigator as Navigator & {
      setAppBadge?: (n: number) => Promise<void>;
      clearAppBadge?: () => Promise<void>;
    };
    const setBadge = () => {
      if (inApp()) return tellApp("badge", { count: needsYouCount });
      void (needsYouCount > 0 ? nav.setAppBadge?.(needsYouCount) : nav.clearAppBadge?.())?.catch(() => {});
    };
    setBadge();
    // An alert that came while this was open may have counted a question you had just answered
    const onHide = () => {
      if (document.visibilityState === "hidden" && connected) setBadge();
    };
    document.addEventListener("visibilitychange", onHide);
    return () => document.removeEventListener("visibilitychange", onHide);
  }, [needsYouCount, heard, connected]);

  const repoNames = useMemo(() => {
    if (!state) return [];
    const active = new Set<string>();
    const all = new Map<string, string>();
    const add = (name: string | null, isActive = false) => {
      if (!name) return;
      const id = name.toLowerCase();
      if (!all.has(id)) all.set(id, name);
      if (isActive) active.add(id);
    };
    for (const i of state.needsYou) add(i.repo, true);
    for (const p of state.todos ?? []) add(p.repo, true);
    for (const a of state.now.agents) add(a.repo, true);
    for (const t of state.now.t3Threads) {
      if (t.isSubagent) continue;
      const liveOrFailed =
        isActiveT3Status(t.runStatus) || t.pendingRequests.length > 0 || isFailedT3Status(t.runStatus);
      // Only surface projects that actually have a visible row (skip idle/settled threads)
      if (!liveOrFailed) continue;
      add(t.projectTitle, true);
      if (t.post) add(t.post.repo, true);
    }
    for (const p of state.stream) add(p.repo);
    // Keep the selected repo even after its last item ages out
    add(activeRepo);

    return [...all]
      .sort(([a, an], [b, bn]) => {
        const hot = Number(active.has(b)) - Number(active.has(a));
        return hot || an.localeCompare(bn);
      })
      .map(([, name]) => name);
  }, [state, activeRepo]);
  const repos = useStableOrder(repoNames, (r) => r.toLowerCase());

  // Remembered on this device, like a draft
  const [clearedAnswers, setClearedAnswer] = useDrafts("bodo:cleared-answers");

  const repoPulse = useMemo(() => {
    const map = new Map<string, Pulse>();
    const get = (repo: string | null) => {
      if (!repo) return null;
      const id = repo.toLowerCase();
      let entry = map.get(id);
      if (!entry) {
        entry = { waiting: 0, running: 0, failed: 0 };
        map.set(id, entry);
      }
      return entry;
    };
    const needsYouPostIds = new Set<string>();
    const needsYouThreads = new Set<string>();
    for (const i of orderedNeedsYou) {
      if (i.kind === "post") needsYouPostIds.add(i.postId);
      else if (i.kind === "t3-request") needsYouThreads.add(`${i.host}:${i.threadId}`);
    }
    for (const i of [...openNeedsYou, ...openTasks]) {
      const entry = get(i.repo);
      if (entry) entry.waiting += 1;
    }
    for (const a of state?.now.agents ?? []) {
      if (needsYouPostIds.has(a.postId) || a.state !== "working" || a.quiet) continue;
      const entry = get(a.repo);
      if (entry) entry.running += 1;
    }
    for (const t of state?.now.t3Threads ?? []) {
      if (t.isSubagent || needsYouThreads.has(`${t.host}:${t.id}`)) continue;
      const repo = t.post?.repo || t.projectTitle;
      const live = isActiveT3Status(t.runStatus) || t.pendingRequests.length > 0;
      const failed = !live && isFailedT3Status(t.runStatus);
      const entry = get(repo);
      if (!entry) continue;
      if (live) entry.running += 1;
      else if (failed) entry.failed += 1;
    }
    return map;
  }, [state, openNeedsYou, openTasks, orderedNeedsYou]);

  // The state saved from last time is cut short, so it can't say where older posts start
  const live = state !== initialCachedState;
  const older = useOlderPosts(searchQuery, activeRepo, kind, live ? (state?.stream ?? null) : null, !scrolled && !page);
  olderRef.current = (changed) => {
    if (older.posts.some((p) => p.id === changed)) void older.refresh();
  };

  const projectIcons = useMemo(() => {
    const icons = new Map<string, NonNullable<T3Project["icon"]>>();
    for (const n of state?.nodes ?? []) {
      for (const p of n.projects) if (p.icon) icons.set(p.title.toLowerCase(), p.icon);
    }
    return icons;
  }, [state?.nodes]);

  const multiHost = useMemo(() => {
    if (!state) return false;
    const hosts = new Set<string>();
    for (const n of state.nodes) hosts.add(n.host);
    for (const a of state.now.agents) hosts.add(a.host);
    for (const p of state.stream.slice(0, 15)) hosts.add(p.host);
    return hosts.size > 1;
  }, [state]);

  const filtered = useMemo(() => {
    if (!state) return null;
    const matchRepo = (r: string | null) =>
      !activeRepo || (r !== null && r.toLowerCase() === activeRepo.toLowerCase());

    const tokens = searchWords(searchQuery);
    const matchText = (...fields: Array<string | null | undefined>) => {
      if (tokens.length === 0) return true;
      const hay = fields.filter(Boolean).join(" ").toLowerCase();
      return tokens.every((tok) => hay.includes(tok));
    };
    // The same fields the server looks in, or what it finds could be dropped here
    const said = (replies: Reply[]) => replies.map((r) => `${r.author} ${r.message}`);
    const matchPost = (p: Post) =>
      matchText(
        p.message,
        p.details,
        p.repo,
        p.agent,
        p.topic,
        p.branch,
        p.actionUrl,
        p.rexBlock,
        p.rexSession,
        ...said(p.replies)
      );

    const waits = (i: Card) =>
      ((i.kind === "t3-question" && i.repo === null) || matchRepo(i.repo)) &&
      matchText(i.title, i.message, i.actor, i.repo, i.host,
        ...(i.kind === "post"
          ? [i.details, i.branch, i.actionUrl, i.rexBlock, i.rexSession, ...said(i.replies)]
          : []));
    // Asking for one kind of post is asking for the feed
    const needsYou = kind ? [] : openNeedsYou.filter(waits);
    const tasks = kind ? [] : openTasks.filter(waits);
    const waiting = kind ? [...openNeedsYou, ...openTasks].filter(waits).length : needsYou.length + tasks.length;

    // An agent waiting on you is shown only by its question, including while the answer can still be undone
    const needsYouPostIds = new Set<string>();
    const needsYouThreads = new Set<string>();
    for (const i of orderedNeedsYou) {
      if (i.kind === "post") needsYouPostIds.add(i.postId);
      else if (i.kind === "t3-request") needsYouThreads.add(`${i.host}:${i.threadId}`);
    }

    const undelivered = (state.undelivered ?? []).filter(
      (p) =>
        !kind &&
        matchRepo(p.repo) &&
        !hidden.has(`post:${p.id}`) &&
        // Its card says so
        !(p.resolvedAt === null && lastWord(p)?.message === STILL_NEEDED) &&
        matchPost(p)
    );

    const agents = state.now.agents.filter(
      (a) =>
        matchRepo(a.repo) &&
        !needsYouPostIds.has(a.postId) &&
        matchText(a.message, a.repo, a.agent, a.branch, a.host, a.rexBlock, a.rexSession)
    );

    const t3Threads = state.now.t3Threads.filter(
      (t) =>
        (matchRepo(t.projectTitle) || (t.post && matchRepo(t.post.repo))) &&
        !needsYouThreads.has(`${t.host}:${t.id}`) &&
        matchText(
          t.title,
          t.projectTitle,
          t.branch,
          t.provider,
          t.latestAsk,
          t.latestMessage,
          t.post?.message,
          t.post?.agent
        )
    );

    // What is still open has a card instead
    const stream = withOlder(state.stream, older.posts).filter((p) => kindOf(p) && matchRepo(p.repo) && matchPost(p));

    const threads = t3Threads.filter((t) => !t.isSubagent);
    const isLive = (t: (typeof threads)[number]) =>
      isActiveT3Status(t.runStatus) || t.pendingRequests.length > 0;
    const working =
      agents.filter((a) => a.state === "working" && !a.quiet).length + threads.filter(isLive).length;
    const failed = threads.filter((t) => isFailedT3Status(t.runStatus) && !isLive(t)).length;
    return { needsYou, tasks, waiting, undelivered, t3Threads, agents, stream, working, failed };
  }, [state, activeRepo, kind, openNeedsYou, openTasks, orderedNeedsYou, hidden, searchQuery, older.posts]);

  // Tick faster (10s) when agents are actively running so durations feel live
  const hasLiveWork = (filtered?.working ?? 0) > 0;
  useEffect(() => {
    if (!hasLiveWork) return;
    const id = setInterval(() => setTick((t) => t + 1), 10_000);
    return () => clearInterval(id);
  }, [hasLiveWork]);

  // Celebratory "All clear" micro-moment when the last card clears
  const [justCleared, setJustCleared] = useState(false);
  const prevNeedsRef = useRef<{ count: number; view: string } | null>(null);
  const visibleNeedsCount = filtered?.waiting ?? 0;
  // Picking a project or typing a filter hides cards without answering them
  const needsView = `${activeRepo ?? ""}\n${searchQuery.trim()}`;
  useEffect(() => {
    if (!filtered) return;
    const prev = prevNeedsRef.current;
    prevNeedsRef.current = { count: visibleNeedsCount, view: needsView };
    if (visibleNeedsCount > 0 || prev?.view !== needsView) setJustCleared(false);
    else if (prev.count > 0) setJustCleared(true);
  }, [filtered, visibleNeedsCount, needsView]);
  useEffect(() => {
    if (!justCleared) return;
    haptic("light");
    const h2 = setTimeout(() => haptic("medium"), 95);
    const t = setTimeout(() => setJustCleared(false), 4500);
    return () => {
      clearTimeout(h2);
      clearTimeout(t);
    };
  }, [justCleared]);

  // What counts as news, and the notification each would show. An entry's key
  // changes when the same row has something new to say (it failed, or restarted).
  // What started is news only to someone watching the list
  const runningShown = showRunning && !page;
  const { known, bannerFor, postFor } = useMemo(() => {
    const known = new Map<string, string>();
    const bannerFor = new Map<string, Banner>();
    const postFor = new Map<string, string>();
    for (const i of orderedNeedsYou) {
      const id = `n:${i.id}`;
      known.set(id, id);
      if (hidden.has(i.id)) continue;
      const blocked = i.state === "blocked";
      const text = plainText(i.message);
      bannerFor.set(id, {
        id,
        name: i.repo || i.actor,
        status: blocked ? { label: "Blocked", tone: "danger" } : { label: "Needs you", tone: "warn" },
        text,
        ...(canAnswerInBanner(i, text) && {
          choices: i.choices,
          recommended: i.kind === "post" ? i.recommended : null,
        }),
      });
    }
    // Known even while it sits in Needs You, so its row isn't news once you answer.
    // Only rows on this board get a notification.
    for (const a of state?.now.agents ?? []) {
      const id = agentMotionId(a);
      known.set(id, id);
      postFor.set(id, a.postId);
      if (!runningShown || !filtered?.agents.includes(a)) continue;
      bannerFor.set(id, {
        id,
        name: a.repo || a.agent,
        status: { label: "Running", tone: "neutral" },
        text: plainText(a.message),
      });
    }
    for (const t of state?.now.t3Threads ?? []) {
      if (t.isSubagent) continue;
      const id = threadMotionId(t);
      // Still known if it splits off again, like when its machine goes to sleep
      if (t.post) {
        known.set(agentMotionId({ key: t.post.presenceKey }), id);
        postFor.set(id, t.post.postId);
      }
      const live = isActiveT3Status(t.runStatus) || t.pendingRequests.length > 0;
      const failed = !live && isFailedT3Status(t.runStatus);
      if (!live && !failed) continue;
      known.set(`${id}:${failed ? "failed" : "live"}`, id);
      if ((!failed && !runningShown) || !filtered?.t3Threads.includes(t)) continue;
      bannerFor.set(id, {
        id,
        name: t.projectTitle || t.provider || "T3",
        status: failed ? { label: "Failed", tone: "danger" } : { label: "Started", tone: "neutral" },
        text: t.title,
      });
    }
    // From all posts, so one whose card you answered isn't news
    for (const p of state?.todos ?? []) known.set(`n:post:${p.id}`, `n:post:${p.id}`);
    for (const p of state?.stream ?? []) known.set(`p:${p.id}`, `p:${p.id}`);
    return { known, bannerFor, postFor };
  }, [state, filtered, orderedNeedsYou, hidden, runningShown]);

  const [bannerIds, setBannerIds] = useState<string[]>([]);
  const dismissBanner = useCallback((id: string) => {
    setBannerIds((prev) => prev.filter((b) => b !== id));
  }, []);
  // Looked up as they show, so one answered elsewhere goes by itself
  const covered = composerOpen || shortcutsOpen;
  const banners = covered ? [] : bannerIds.flatMap((id) => bannerFor.get(id) ?? []);
  const visible = (row: HTMLElement | null) => {
    if (!row?.offsetParent || document.querySelector("[data-post-page]")) return false;
    const { top } = row.getBoundingClientRect();
    return top >= 0 && top + 48 <= pageBottom();
  };
  /** The row, or the stack that has the card somewhere under the top one. */
  const placeOf = (id: string) =>
    rowFor(id) ??
    ([...(filtered?.needsYou ?? []), ...(filtered?.tasks ?? [])].some((i) => `n:${i.id}` === id)
      ? document.querySelector<HTMLElement>("[data-stack]")
      : null);
  // An agent's post can be in view while its row is not
  const inView = (id: string) => visible(rowFor(id)) || visible(rowFor(`p:${postFor.get(id)}`));
  // Came in above where you had scrolled to
  const [newIds, setNewIds] = useState<string[]>([]);
  useEffect(() => setNewIds([]), [page, activeRepo, kind, searchQuery]);
  const newAbove = banners.length > 0 ? [] : newIds.filter((id) => !bannerIds.includes(id));
  const showNew = () => {
    const rows = newAbove.flatMap((id) => placeOf(id) ?? []);
    setNewIds([]);
    const top = rows.sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top)[0];
    const smooth = !matchMedia("(prefers-reduced-motion: reduce)").matches;
    top?.scrollIntoView({ block: "start", behavior: smooth ? "smooth" : "auto" });
  };
  const wasLive = useRef(false);
  useEffect(() => {
    wasLive.current = live;
  }, [live]);
  const showMissed = (ids: string[]) => {
    const above = ids.filter((id) => (placeOf(id)?.getBoundingClientRect().top ?? 0) < 0);
    if (above.length > 0) setNewIds((prev) => [...new Set([...above, ...prev])]);
    // What came in while you were away is counted on the stack. A banner each would only cover it
    const wasAway = !wasLive.current || ids.filter(isCard).length > 1;
    const fresh = ids.filter((id) => bannerFor.has(id) && !inView(id) && !(wasAway && isCard(id) && visible(placeOf(id))));
    if (fresh.length === 0) return;
    // Questions go in front of news
    setBannerIds((prev) => {
      const all = [...fresh, ...prev.filter((id) => !fresh.includes(id))];
      return [...all.filter(isCard), ...all.filter((id) => !isCard(id))].slice(0, 20);
    });
  };
  // Once you get to the row yourself, there is nothing left to announce
  const inViewRef = useRef(inView);
  inViewRef.current = inView;
  // Or it has gone since
  const gotToRef = useRef(inView);
  gotToRef.current = (id) => inView(id) || !placeOf(id) || visible(placeOf(id));
  const hasNews = banners.length > 0 || newIds.length > 0;
  useEffect(() => {
    if (!hasNews) return;
    const drop = (gone: (id: string) => boolean) => (prev: string[]) => (prev.some(gone) ? prev.filter((id) => !gone(id)) : prev);
    const timer = setInterval(() => {
      setBannerIds(drop((id) => inViewRef.current(id)));
      setNewIds(drop((id) => gotToRef.current(id)));
    }, 400);
    return () => clearInterval(timer);
  }, [hasNews]);
  const answerBanner = (id: string, choice: string) => {
    const item = openNeedsYou.find((i) => `n:${i.id}` === id);
    if (!item) return;
    const about = aboutWhat(item.repo, plainText(item.message));
    singleTaps();
    send({ id: item.id, label: answeredLabel(choice), about, to: answerTarget(item), text: choice });
  };

  const jumpToSection = (id: string) => {
    const el = document.getElementById(id);
    if (!el) return;
    haptic("light");
    const smooth = !matchMedia("(prefers-reduced-motion: reduce)").matches;
    el.scrollIntoView({ behavior: smooth ? "smooth" : "auto", block: "start" });
  };

  const openBanner = (id: string) => {
    if (closePost(() => openBannerRef.current(id))) return;
    if (page) flushSync(closePage);
    const find = () => rowFor(id);
    const bringUp = () => isCard(id) && cardsRef.current?.open(id.slice(2));
    const go = () => {
      const row = find();
      if (!row) return;
      const smooth = !matchMedia("(prefers-reduced-motion: reduce)").matches;
      const stacked = row.hasAttribute("data-stack");
      if (stacked) showStackStart(smooth ? "smooth" : "instant");
      else row.scrollIntoView({ block: "center", behavior: smooth ? "smooth" : "auto" });
      // On top of the stack it needs no ring to be found
      const options = { preventScroll: true, ...(stacked && { focusVisible: false }) };
      (stacked ? row.querySelector<HTMLElement>("[data-nav-item]") : row)?.focus(options);
    };
    bringUp();
    if (find()) return go();
    // It is filtered out
    flushSync(showEverything);
    bringUp();
    go();
  };

  const showEverything = () => {
    setRepo(null);
    setKind(null);
  };
  const openBannerRef = useRef(openBanner);
  openBannerRef.current = openBanner;

  useEffect(() => {
    if (!pendingItem || ![...openNeedsYou, ...openTasks].some((i) => i.id === pendingItem)) return;
    setPendingItem(null);
    // Outside the effect, where it can switch the repo filter at once
    queueMicrotask(() => openBanner(`n:${pendingItem}`));
  }, [pendingItem, openNeedsYou, openTasks]);

  // By what you wrote, since you can write on a task again. "1" is from before that
  const isCleared = (p: Post) => ["1", lastSaid(p)?.id].includes(clearedAnswers[p.id] ?? "");
  const undelivered = (filtered?.undelivered ?? []).filter((p) => isUndelivered(p) && !isCleared(p));
  const undeliveredIds = new Set(undelivered.map((p) => p.id));
  const hasSearch = searchQuery.trim().length > 0;
  const isBrandNewEmpty =
    filtered &&
    !activeRepo &&
    !kind &&
    !hasSearch &&
    filtered.waiting === 0 &&
    filtered.agents.length === 0 &&
    filtered.t3Threads.length === 0 &&
    filtered.stream.length === 0;

  const nothingFound =
    filtered &&
    filtered.waiting + filtered.agents.length + filtered.stream.length === 0 &&
    !filtered.t3Threads.some((t) => !t.isSubagent);

  // Not worth saying about a board from moments ago
  const age =
    heardAt.current && Date.now() - heardAt.current > 60_000 ? ago(new Date(heardAt.current).toISOString()) : "";
  const tab: Tab = page ?? (searchOpen || hasSearch ? "search" : "home");
  const toTop = (smooth: boolean) =>
    window.scrollTo({
      top: 0,
      behavior: smooth && !matchMedia("(prefers-reduced-motion: reduce)").matches ? "smooth" : "instant",
    });
  /** Changes what the page shows, from its top. */
  const look = (change: () => void) => {
    flushSync(change);
    toTop(false);
  };
  const selectTab = (next: Tab) => {
    // Where you already are, it takes you back to the top
    if (next === tab && next !== "search") return toTop(true);
    if (next !== "home") keepBoard();
    if (next === "settings") {
      clearSearch();
      openPage(next);
      return;
    }
    if (page) flushSync(closePage);
    if (next === "home") {
      if (tab === "search") {
        clearSearch();
        toTop(false);
      }
      return;
    }
    // Focused in the same tap, or a phone won't bring up its keyboard
    flushSync(openSearch);
    toTop(false);
    searchInputRef.current?.focus();
  };

  useSwipeBack(tab !== "home" && !keepsHistory(), boardCopy, () => {
    clearSearch();
    closePage();
  });

  const searchField = (searchOpen || hasSearch) && (
    <div className="mb-3 flex items-center gap-2 rounded-xl border border-foreground/12 bg-card px-3 py-1.5 shadow-[0_1px_2px_rgb(0_0_0/0.03)] transition-[border-color,box-shadow] focus-within:border-foreground/30 focus-within:ring-2 focus-within:ring-foreground/[0.06] dark:border-white/12 dark:shadow-none dark:focus-within:border-white/30 dark:focus-within:ring-white/[0.07]">
      <Search aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
      <input
        ref={searchInputRef}
        type="search"
        aria-label="Search"
        placeholder="Search posts, tasks and agents"
        maxLength={MAX_SEARCH}
        value={searchQuery}
        onChange={(e) => setSearchQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            clearSearch();
          }
        }}
        className="h-7 w-full min-w-0 flex-1 bg-transparent text-base text-foreground outline-none placeholder:text-muted-foreground/75 pointer-fine:text-[15px] [&::-webkit-search-cancel-button]:hidden"
      />
      <button
        type="button"
        aria-label="Close search"
        onClick={clearSearch}
        className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
      >
        <X className="size-3.5" aria-hidden="true" />
      </button>
    </div>
  );

  return (
    <div className="relative min-h-dvh isolate">
      {/* Clipped, or a page on its way out briefly counts toward the width and the scroll position jumps */}
      <div id={BEHIND_PAGE} className="overflow-x-clip">
      <header
        className={cn(
          "bodo-header sticky top-0 z-30 select-none border-b transition-[border-color] duration-(--duration-state)",
          scrolled ? "border-border/70" : "border-transparent"
        )}
        style={{ paddingTop: "var(--bodo-header-inset)" }}
      >
        <div
          aria-hidden="true"
          className={cn(
            "bodo-header-backdrop pointer-events-none absolute inset-x-0 bottom-0 bg-background/90 backdrop-blur-xl backdrop-saturate-180 transition-opacity duration-(--duration-state)",
            scrolled ? "opacity-100" : "opacity-0"
          )}
          // Behind the clock iOS paints a page from the Home Screen itself, but not one in an app
          style={{ top: inApp() ? 0 : "env(safe-area-inset-top, 0px)" }}
        />
        <div
          className="relative z-10 mx-auto flex h-13 max-w-[680px] items-center justify-between gap-3"
          style={{
            paddingRight: "calc(var(--bodo-page-x) + env(safe-area-inset-right, 0px))",
            paddingLeft: "calc(var(--bodo-page-x) + env(safe-area-inset-left, 0px))",
          }}
        >
          <div className="flex min-w-0 items-center gap-1.5">
            <button
              type="button"
              onClick={() => {
                if (window.scrollY > 12) {
                  const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
                  window.scrollTo({ top: 0, behavior: reduced ? "auto" : "smooth" });
                }
              }}
              className={cn(
                "bodo-brand inline-flex items-center gap-1.5 rounded-md transition-[scale] duration-(--duration-state) ease-(--easing-state) outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
                scrolled ? "cursor-pointer active:scale-[0.97]" : "cursor-default"
              )}
            >
              <Logo
                live={connected}
                label={connected ? "Connected" : "Reconnecting"}
                className="-ml-0.5"
              />
              <span className="inline-grid items-center justify-items-start overflow-hidden text-[15px] font-semibold leading-tight text-foreground">
                <span className="bodo-wordmark-en">Bodo</span>
                <span aria-hidden="true" className="bodo-wordmark-ja select-none">
                  ボード
                </span>
              </span>
            </button>
            {!connected && state && (
              <span className="bodo-late ml-1 flex min-w-0 items-center gap-1 truncate text-[13px] text-muted-foreground" role="status">
                <span className="truncate">Reconnecting…</span>
                <Button variant="ghost" size="xs" onClick={() => void fetchState()}>
                  Retry
                </Button>
              </span>
            )}
          </div>
          <div className="flex min-w-0 items-center gap-1">
            {state && !page && !isBrandNewEmpty && (
              <FeedMenu
                repos={repos}
                pulse={repoPulse}
                repo={activeRepo}
                onRepo={(repo) => look(() => setRepo(repo))}
                kind={kind}
                onKind={(kind) =>
                  look(() => {
                    setKind(kind);
                    setShowRunning(false);
                  })
                }
                onEverything={() => look(showEverything)}
                onCompose={() => openComposer()}
              />
            )}
            {state && (
              <Button
                variant="ghost"
                size="sm"
                aria-label="Search"
                aria-expanded={searchOpen || hasSearch}
                className={cn(
                  "gap-1.5 text-muted-foreground max-sm:hidden",
                  (searchOpen || hasSearch) && "bg-muted text-foreground"
                )}
                onClick={() => (searchOpen && !hasSearch ? setSearchOpen(false) : startSearch())}
              >
                <Search className="size-3.5" aria-hidden="true" />
                <span>Search</span>
                <Kbd aria-hidden="true" className="pointer-coarse:hidden max-sm:hidden">
                  /
                </Kbd>
              </Button>
            )}
            {state && (
              <Button
                variant="ghost"
                size="sm"
                data-shortcut="c"
                className="gap-1.5 text-muted-foreground max-sm:hidden"
                onClick={() => openComposer()}
              >
                <Plus className="size-3.5" aria-hidden="true" />
                <span>New</span>
                <Kbd aria-hidden="true" className="pointer-coarse:hidden">
                  C
                </Kbd>
              </Button>
            )}
            {state && (
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="Settings"
                aria-current={page === "settings" ? "page" : undefined}
                className={cn("-mr-2 text-muted-foreground max-sm:hidden", page === "settings" && "bg-muted text-foreground")}
                onClick={() => (page === "settings" ? closePage() : selectTab("settings"))}
              >
                <Settings aria-hidden="true" />
              </Button>
            )}
          </div>
        </div>
      </header>

      <div
        aria-hidden={ptr.pullPx === 0 && !ptr.refreshing}
        className="pointer-events-none fixed inset-x-0 z-20 flex justify-center select-none"
        style={{ top: "calc(3.25rem + var(--bodo-header-inset))" }}
      >
        <div
          className={cn(
            "flex size-8 items-center justify-center rounded-full bg-card text-muted-foreground shadow-(--elevation-popup)",
            (ptr.refreshing || ptr.pullPx === 0) &&
              "transition-[transform,opacity] duration-[220ms] ease-(--easing-enter) motion-reduce:transition-opacity"
          )}
          style={{
            opacity: ptr.refreshing ? 1 : Math.min(1, ptr.pullPx / 32),
            transform: `translate3d(0, ${Math.round(ptr.pullPx > 0 || ptr.refreshing ? Math.max(8, ptr.pullPx - 28) : -12)}px, 0) scale(${ptr.refreshing ? 1 : 0.72 + Math.min(0.28, (ptr.pullPx / ptr.threshold) * 0.28)})`,
          }}
        >
          {ptr.refreshing ? (
            <Loader2 className="size-4 animate-[spin_700ms_linear_infinite] text-foreground motion-reduce:animate-none" />
          ) : (
            <ArrowDown
              className={cn(
                "size-4 transition-transform duration-(--duration-state) ease-(--easing-state)",
                ptr.ready && "rotate-180 text-foreground"
              )}
            />
          )}
        </div>
      </div>

      <main
        className="mx-auto max-w-[680px]"
        style={{
          paddingTop: "1rem",
          paddingRight: "calc(var(--bodo-page-x) + env(safe-area-inset-right, 0px))",
          paddingBottom: "calc(3rem + var(--bodo-tab-bar) + env(safe-area-inset-bottom, 0px))",
          paddingLeft: "calc(var(--bodo-page-x) + env(safe-area-inset-left, 0px))",
        }}
      >
      {/* The other pages show their name */}
      {!page && <h1 className="sr-only">{tab === "search" ? "Search" : "Home"}</h1>}

      {!filtered ? (
        loadFailed ? (
          <div
            className="flex items-center justify-between gap-3 rounded-lg bg-muted/70 px-3 py-2 text-xs text-muted-foreground ring-1 ring-border"
            role="alert"
          >
            <span>Could not reach Bodo hub.</span>
            <Button variant="ghost" size="xs" onClick={() => void fetchState()}>
              Retry
            </Button>
          </div>
        ) : (
          <div aria-label="Connecting" role="status" className="animate-pulse motion-reduce:animate-none">
            {["w-4/5", "w-3/5", "w-2/3"].map((width) => (
              <div key={width} className={cn(postGrid, "pt-3 pb-6")}>
                <div className={avatarColumn}>
                  <div className={cn(avatarClass, "bg-foreground/8")} />
                </div>
                <div className="flex flex-col gap-2.5 pt-1.5">
                  <div className="h-3 w-28 rounded-full bg-foreground/8" />
                  <div className="h-3 w-full rounded-full bg-foreground/5" />
                  <div className={cn("h-3 rounded-full bg-foreground/5", width)} />
                </div>
              </div>
            ))}
          </div>
        )
      ) : (
        <ProjectIconsContext.Provider value={projectIcons}>
        <BoardMotion known={known} scope={`${activeRepo} ${kind} ${page}`} onMissed={showMissed}>
          {page === "settings" && state ? (
            <SettingsPage
              state={state}
              version={BUILD}
              onBack={closePage}
              onRefresh={fetchState}
              onShortcuts={() => setShortcutsOpen(true)}
              alertsEnabled={alertsEnabled}
              alertsHint={alertsHint}
              onToggleAlerts={() => void toggleAlerts()}
              pushOn={pushOn}
              showsQuestion={questionInAlerts}
              onToggleQuestion={(on) => void toggleQuestion(on)}
              onTestAlert={() => void sendTestAlert()}
            />
          ) : isBrandNewEmpty ? (
            <Empty variant="outline">
              <EmptyHeader>
                <EmptyTitle>Bodo is ready</EmptyTitle>
                <EmptyDescription>
                  Point any agent on your tailnet at the MCP endpoint and updates, active T3 threads,
                  and decisions needing your input will appear here live.
                </EmptyDescription>
              </EmptyHeader>
              <EmptyContent>
                <Button size="sm" onClick={() => selectTab("settings")}>
                  Connect an agent
                </Button>
              </EmptyContent>
            </Empty>
          ) : (
          <>
            {searchField}
            {!hasSearch && (
            <div className="mb-2 select-none">
              {justCleared && (
                <div data-motion="all-clear" className="mb-1 flex items-center gap-2">
                  <span
                    aria-hidden="true"
                    className="inline-flex size-6 shrink-0 items-center justify-center rounded-full bg-success/15 text-success"
                  >
                    <svg viewBox="0 0 16 16" width={14} height={14} className="size-3.5" fill="none">
                      <path
                        d="M3.25 8.5L6.5 11.75L12.75 4.75"
                        stroke="currentColor"
                        strokeWidth="2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        className="bodo-check-path"
                      />
                    </svg>
                  </span>
                  <p className="text-[20px] leading-7 font-semibold tracking-[-0.015em] text-foreground">All clear</p>
                </div>
              )}

              <p data-motion="status" className="text-[13px] leading-5 text-muted-foreground tabular-nums">
                {!connected && age && <span className="bodo-late">{`As of ${age}: `}</span>}
                {filtered.waiting > 0 && `${formatCount(filtered.waiting)} waiting on you, `}
                {filtered.working > 0 ? (
                  <button
                    type="button"
                    aria-expanded={showRunning}
                    onClick={() => {
                      flushSync(() => setShowRunning(!showRunning));
                      if (!showRunning) jumpToSection("in-progress");
                    }}
                    className={cn(jumpClass, "inline-flex items-center gap-0.5")}
                  >
                    {formatCount(filtered.working)} running
                    <ChevronDown
                      aria-hidden="true"
                      className={cn(
                        "-mr-0.5 size-3.5 transition-transform duration-(--duration-state) ease-(--easing-state)",
                        showRunning && "rotate-180"
                      )}
                    />
                  </button>
                ) : (
                  filtered.waiting > 0 ? "nothing running" : "Nothing running"
                )}
                {filtered.failed > 0 && (
                  <>
                    {", "}
                    <button
                      type="button"
                      onClick={() => {
                        flushSync(() => setKind(null));
                        jumpToSection("failed");
                      }}
                      className={cn(jumpClass, "text-destructive hover:text-destructive")}
                    >
                      {formatCount(filtered.failed)} failed
                    </button>
                  </>
                )}
              </p>
            </div>
            )}
            <WaitingAnswers answers={waiting} connected={connected} onUndo={undoWaiting} />
            <NeedsYou
              ref={cardsRef}
              items={filtered.needsYou}
              tasks={filtered.tasks}
              searching={hasSearch}
              scope={`${activeRepo ?? ""} ${kind ?? ""}`}
              live={live}
              multiHost={multiHost}
              defer={defer}
              send={send}
              singleTaps={singleTaps}
              acting={hidden}
            />
            <UndeliveredAnswers
              posts={undelivered}
              onClear={(p) => setClearedAnswer(p.id, lastSaid(p)?.id ?? "1")}
              onRefresh={() => void fetchState()}
            />
            {(!kind || showRunning) && (
              <NowSection
                t3Threads={filtered.t3Threads}
                agents={filtered.agents}
                multiHost={multiHost}
                repoFilter={activeRepo}
                open={showRunning || hasSearch}
                onRefresh={() => void fetchState()}
              />
            )}
            <StreamSection
              posts={filtered.stream.filter((p) => !undeliveredIds.has(p.id))}
              kind={kind}
              repoFilter={activeRepo}
              onRefresh={() => void fetchState()}
            />
            <FeedEnd
              status={older.status}
              view={older.key}
              onLoad={older.load}
              query={searchQuery.trim()}
              narrowed={activeRepo !== null || kind !== null}
              onEverything={() => look(showEverything)}
              empty={Boolean(nothingFound)}
            />
          </>
          )}
        </BoardMotion>
        </ProjectIconsContext.Provider>
      )}
      </main>
      </div>

      {state && (
        <>
          <ComposerModal
            open={composerOpen}
            onOpenChange={(next) => {
              setComposerOpen(next);
              if (!next) setComposerMode(undefined);
            }}
            nodes={state.nodes}
            hooks={state.hooks ?? []}
            repos={repos}
            hubHost={state.hubHost}
            initialMode={composerMode}
            defaultRepo={activeRepo}
            onCreated={() => void fetchState()}
          />
          <ShortcutsDialog open={shortcutsOpen} onOpenChange={setShortcutsOpen} />
        </>
      )}
      <p className="sr-only" role="status">
        {state && (needsYouCount === 1 ? "1 item needs you" : `${needsYouCount} items need you`)}
      </p>
      <ProjectIconsContext.Provider value={projectIcons}>
        <ArrivalBanners
          banners={banners}
          onOpen={(id) => {
            // The others would cover what you came to see, and the board lists them
            setBannerIds([]);
            singleTaps();
            openBanner(id);
          }}
          onAnswer={answerBanner}
          onDismiss={dismissBanner}
        />
      </ProjectIconsContext.Provider>
      {newAbove.length > 0 && (
        <button
          type="button"
          onClick={() => {
            haptic("light");
            showNew();
          }}
          className="bodo-new-pill fixed top-[calc(3.75rem+var(--bodo-header-inset))] left-1/2 z-30 flex h-9 -translate-x-1/2 items-center gap-1.5 rounded-full bg-foreground pr-4 pl-3 text-[14px] font-medium text-background tabular-nums shadow-(--elevation-overlay) outline-none active:scale-[0.97] focus-visible:ring-3 focus-visible:ring-ring/50"
        >
          <ArrowUp aria-hidden="true" className="size-4" />
          {formatCount(newAbove.length)} new
        </button>
      )}
      {state && <TabBar current={tab} waiting={needsYouCount} onSelect={selectTab} />}
      <ToastRegion side="bottom" align="center" expanded />
    </div>
  );
}
