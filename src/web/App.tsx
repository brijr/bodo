import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { ArrowDown, Loader2, Plus, Search, X } from "lucide-react";
import { toast } from "@ui-sdk/react/toast";
import { cn } from "cn";
import { haptic } from "./haptics";
import { formatCount, isActiveT3Status, isFailedT3Status } from "./utils";
import type { BoardState, NeedsYouItem, Post, T3Project } from "../shared/types";
import { ComposerModal, type ComposerMode } from "./components/ComposerModal";
import { ConnectDrawer } from "./components/ConnectDrawer";
import { Logo } from "./components/Logo";
import { ProjectIcon, ProjectIconsContext } from "./components/Icons";
import { NeedsYou } from "./components/NeedsYou";
import { ArrivalBanners, type Banner } from "./components/ArrivalBanners";
import { BoardMotion } from "./components/BoardMotion";
import { plainText } from "./components/Markdown";
import { NowSection, agentMotionId, threadMotionId } from "./components/NowSection";
import { ShortcutsDialog } from "./components/ShortcutsDialog";
import { StatusDot } from "./components/StatusDot";
import { StreamSection } from "./components/StreamSection";
import { TodoSection } from "./components/TodoSection";
import { Button } from "./components/ui/button";
import { Kbd } from "./components/ui/kbd";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "./components/ui/empty";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "./components/ui/select";
import { ToastRegion } from "./components/ui/toast";
import { disablePush, enablePush, needsInstall, pushSupported, testPush } from "./push";
import {
  useBoardHotkeys,
  useKeyboardInset,
  useLastSeen,
  useNewestFirst,
  usePullToRefresh,
  useStableOrder,
  useUndoableActions,
} from "./hooks";

declare const __BODO_BUILD__: string;

const ALL_REPOS = "__all__";
const NO_ITEMS: NeedsYouItem[] = [];
const STATE_CACHE_KEY = "bodo:state:v1";

function readCachedState(): BoardState | null {
  try {
    const raw = localStorage.getItem(STATE_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<BoardState>;
    if (!parsed || !Array.isArray(parsed.needsYou) || !parsed.now || !Array.isArray(parsed.stream)) {
      return null;
    }
    return parsed as BoardState;
  } catch {
    return null;
  }
}

function writeCachedState(next: BoardState): void {
  try {
    localStorage.setItem(STATE_CACHE_KEY, JSON.stringify(next));
  } catch {
    // Private browsing or quota full
  }
}


const rowFor = (motionId: string) =>
  document.querySelector<HTMLElement>(`[data-motion="${CSS.escape(motionId)}"]`);

export function App() {
  const [state, setState] = useState<BoardState | null>(() => readCachedState());
  const [connected, setConnected] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [scrolled, setScrolled] = useState(false);
  const [composerOffscreen, setComposerOffscreen] = useState(false);
  const [repoFilter, setRepoFilter] = useState<string>(ALL_REPOS);
  const [composerOpen, setComposerOpen] = useState(false);
  const [composerMode, setComposerMode] = useState<ComposerMode | undefined>(undefined);
  const [composerHandoff, setComposerHandoff] = useState<Post | null>(null);
  const [connectOpen, setConnectOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const searchInputRef = useRef<HTMLInputElement>(null);
  const openSearch = useCallback(() => {
    setSearchOpen(true);
    requestAnimationFrame(() => searchInputRef.current?.focus());
  }, []);
  const clearSearch = useCallback(() => {
    setSearchQuery("");
    setSearchOpen(false);
  }, []);
  const [alertsHint, setAlertsHint] = useState("");
  const [, setTick] = useState(0);
  const reconnectRef = useRef<(() => void) | null>(null);
  const composerBarRef = useRef<HTMLDivElement | null>(null);
  const updatePromptedRef = useRef(false);
  const [pendingCompose, setPendingCompose] = useState<ComposerMode | null>(() => {
    const raw = new URLSearchParams(location.search).get("compose");
    return raw === "t3" || raw === "task" || raw === "note" ? raw : null;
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
  const pageAlerts = useRef(false);
  pageAlerts.current = alertsEnabled && !pushOn;
  // The question a tapped alert asked to open
  const [pendingItem, setPendingItem] = useState<string | null>(() =>
    new URLSearchParams(location.search).get("item")
  );

  const fetchState = useCallback(async () => {
    try {
      const res = await fetch("/api/state", { cache: "no-store" });
      if (res.ok) {
        const next = (await res.json()) as BoardState;
        setState(next);
        writeCachedState(next);
        setLoadFailed(false);
      } else {
        setLoadFailed(true);
      }
    } catch {
      setLoadFailed(true);
    }
  }, []);

  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 4);
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  // Zero-force-quit PWA update check against dist/web/version.json
  useEffect(() => {
    const currentBuild = typeof __BODO_BUILD__ === "string" ? __BODO_BUILD__ : "dev";
    if (!currentBuild || currentBuild === "dev") return;
    let lastCheckedAt = 0;

    const check = async () => {
      if (updatePromptedRef.current) return;
      const now = Date.now();
      if (now - lastCheckedAt < 30_000) return;
      lastCheckedAt = now;
      try {
        const res = await fetch("/version.json", { cache: "no-store" });
        if (!res.ok) return;
        const data = (await res.json()) as { version?: string };
        if (data.version && data.version !== currentBuild && !updatePromptedRef.current) {
          updatePromptedRef.current = true;
          toast("Update ready", {
            duration: Infinity,
            action: {
              label: "Reload",
              onAction: () => {
                const reload = () => location.reload();
                if (typeof caches !== "undefined") {
                  caches
                    .keys()
                    .then((ks) => Promise.all(ks.filter((k) => k.startsWith("bodo-shell-")).map((k) => caches.delete(k))))
                    .catch(() => {})
                    .finally(reload);
                } else {
                  reload();
                }
              },
            },
          });
        }
      } catch {
        // Offline or unreachable
      }
    };

    const onVisible = () => {
      if (document.visibilityState === "visible") void check();
    };
    void check();
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, []);

  // Observe inline composer visibility for mobile floating compose button
  useEffect(() => {
    const el = composerBarRef.current;
    if (!el || typeof IntersectionObserver === "undefined") {
      setComposerOffscreen(false);
      return;
    }
    const obs = new IntersectionObserver(
      ([entry]) => {
        if (!entry) return;
        setComposerOffscreen(!entry.isIntersecting && entry.boundingClientRect.bottom < 80);
      },
      { threshold: 0 }
    );
    obs.observe(el);
    return () => obs.disconnect();
  }, [Boolean(state)]);

  useEffect(() => {
    let es: EventSource | null = null;
    let lastRefreshAt = 0;

    const refresh = () => {
      const now = Date.now();
      if (now - lastRefreshAt < 1500) return;
      lastRefreshAt = now;
      void fetchState();
    };

    const connect = () => {
      es?.close();
      const next = new EventSource("/api/events");
      es = next;
      next.onopen = () => {
        setConnected(true);
        setLoadFailed(false);
      };
      next.onerror = () => setConnected(false);

      next.addEventListener("state", (ev) => {
        try {
          const parsed = JSON.parse((ev as MessageEvent).data) as BoardState;
          setState(parsed);
          writeCachedState(parsed);
          setConnected(true);
          setLoadFailed(false);
        } catch {
          // Ignore
        }
      });

      next.addEventListener("needs_you", (ev) => {
        try {
          const item = JSON.parse((ev as MessageEvent).data) as NeedsYouItem;
          if (
            pageAlerts.current &&
            typeof Notification !== "undefined" &&
            Notification.permission === "granted"
          ) {
            new Notification(
              `Bodo · ${item.state === "blocked" ? "Blocked" : "Needs you"}`,
              {
                body: `${[item.repo, item.actor].filter(Boolean).join(" · ")} — ${item.message}`,
                tag: item.id,
              }
            );
          }
        } catch {
          // Ignore
        }
      });
    };

    reconnectRef.current = connect;

    const onResume = () => {
      if (document.visibilityState === "hidden") return;
      refresh();
      if (!es || es.readyState === EventSource.CLOSED) connect();
    };

    refresh();
    connect();
    document.addEventListener("visibilitychange", onResume);
    window.addEventListener("focus", onResume);
    window.addEventListener("online", onResume);

    return () => {
      reconnectRef.current = null;
      document.removeEventListener("visibilitychange", onResume);
      window.removeEventListener("focus", onResume);
      window.removeEventListener("online", onResume);
      es?.close();
    };
  }, [fetchState]);

  const handlePullRefresh = useCallback(async () => {
    await fetchState();
    reconnectRef.current?.();
  }, [fetchState]);

  const ptr = usePullToRefresh(
    handlePullRefresh,
    !composerOpen && !connectOpen && !shortcutsOpen
  );

  useEffect(() => {
    const id = setInterval(() => setTick((t) => t + 1), 30_000);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    if (!pushSupported()) return;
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
    // It may have been answered already
    const id = setTimeout(() => setPendingItem(null), 10_000);
    return () => clearTimeout(id);
  }, [pendingItem]);

  const { hidden, defer, undo } = useUndoableActions(() => void fetchState());

  const openComposer = useCallback((mode?: ComposerMode, handoff: Post | null = null) => {
    setComposerMode(mode);
    setComposerHandoff(handoff);
    setComposerOpen(true);
  }, []);

  useEffect(() => {
    if (!pendingCompose || !state) return;
    openComposer(pendingCompose);
    setPendingCompose(null);
    if (location.search) history.replaceState(null, "", location.pathname);
  }, [pendingCompose, state, openComposer]);

  useBoardHotkeys({
    enabled: Boolean(state) && !composerOpen && !connectOpen && !shortcutsOpen,
    onCompose: () => openComposer(),
    onNewTask: () => openComposer("task"),
    onSearch: openSearch,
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

  async function sendTestAlert() {
    setAlertsHint("Sending…");
    try {
      await testPush();
      setAlertsHint("Sent. It should arrive in a few seconds.");
    } catch (err) {
      setAlertsHint(err instanceof Error ? err.message : String(err));
    }
  }

  // The server sends these newest first
  const orderedNeedsYou = useNewestFirst(state?.needsYou ?? NO_ITEMS, (i) => i.id);
  const openNeedsYou = useMemo(
    () => orderedNeedsYou.filter((i) => !hidden.has(i.id)),
    [orderedNeedsYou, hidden]
  );

  const needsYouCount = openNeedsYou.length;
  useEffect(() => {
    document.title = needsYouCount > 0 ? `(${needsYouCount}) Bodo` : "Bodo";
    const nav = navigator as Navigator & {
      setAppBadge?: (n: number) => Promise<void>;
      clearAppBadge?: () => Promise<void>;
    };
    void (needsYouCount > 0 ? nav.setAppBadge?.(needsYouCount) : nav.clearAppBadge?.())?.catch(
      () => {}
    );
  }, [needsYouCount]);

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
    if (repoFilter !== ALL_REPOS) add(repoFilter);

    return [...all]
      .sort(([a, an], [b, bn]) => {
        const hot = Number(active.has(b)) - Number(active.has(a));
        return hot || an.localeCompare(bn);
      })
      .map(([, name]) => name);
  }, [state, repoFilter]);
  const repos = useStableOrder(repoNames, (r) => r.toLowerCase());

  const { seenBefore, markSeen } = useLastSeen();

  const repoPulse = useMemo(() => {
    const map = new Map<string, { waiting: number; running: number; failed: number }>();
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
    for (const i of openNeedsYou) {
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
  }, [state, openNeedsYou, orderedNeedsYou]);

  const repoItems = useMemo(
    () => [
      { value: ALL_REPOS, label: "All projects" },
      ...repos.map((r) => ({ value: r, label: r })),
    ],
    [repos]
  );

  const activeRepo = repoFilter === ALL_REPOS ? null : repoFilter;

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

    const tokens = searchQuery.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const matchText = (...fields: Array<string | null | undefined>) => {
      if (tokens.length === 0) return true;
      const hay = fields.filter(Boolean).join(" ").toLowerCase();
      return tokens.every((tok) => hay.includes(tok));
    };

    const inRepo = (i: NeedsYouItem) =>
      (i.kind === "t3-question" && i.repo === null) || matchRepo(i.repo);

    const needsYou = openNeedsYou.filter(
      (i) =>
        inRepo(i) &&
        matchText(i.title, i.message, i.actor, i.repo, i.host, i.kind === "post" ? i.details : null)
    );

    // Anything in Needs You is shown only there, including while its answer can still be undone.
    const needsYouPostIds = new Set<string>();
    const needsYouThreads = new Set<string>();
    for (const i of orderedNeedsYou) {
      if (i.kind === "post") needsYouPostIds.add(i.postId);
      else if (i.kind === "t3-request") needsYouThreads.add(`${i.host}:${i.threadId}`);
    }

    const todos = (state.todos ?? []).filter(
      (p) =>
        matchRepo(p.repo) &&
        !hidden.has(`todo:${p.id}`) &&
        matchText(p.message, p.details, p.repo, p.agent, p.topic, p.actionUrl)
    );
    const openTodoIds = new Set((state.todos ?? []).map((p) => p.id));

    const agents = state.now.agents.filter(
      (a) =>
        matchRepo(a.repo) &&
        !needsYouPostIds.has(a.postId) &&
        matchText(a.message, a.repo, a.agent, a.branch, a.host)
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

    const stream = state.stream.filter(
      (p) =>
        matchRepo(p.repo) &&
        !needsYouPostIds.has(p.id) &&
        !openTodoIds.has(p.id) &&
        matchText(
          p.message,
          p.details,
          p.repo,
          p.agent,
          p.topic,
          p.branch,
          p.actionUrl,
          ...p.replies.map((r) => `${r.author} ${r.message}`)
        )
    );

    const threads = t3Threads.filter((t) => !t.isSubagent);
    const isLive = (t: (typeof threads)[number]) =>
      isActiveT3Status(t.runStatus) || t.pendingRequests.length > 0;
    const working =
      agents.filter((a) => a.state === "working" && !a.quiet).length + threads.filter(isLive).length;
    const failed = threads.filter((t) => isFailedT3Status(t.runStatus) && !isLive(t)).length;
    const todayStr = new Date().toDateString();
    const doneToday = stream.filter(
      (p) =>
        (p.state === "done" || (p.state === "todo" && p.resolvedAt !== null)) &&
        new Date(p.createdAt).toDateString() === todayStr
    ).length;
    const isHumanTarget = (to: string | null) =>
      Boolean(to && /^(you|human|bridger)$/i.test(to.trim()));
    const newUpdates =
      seenBefore == null
        ? 0
        : stream.filter((p) => {
            if (Date.parse(p.createdAt) <= seenBefore) return false;
            if (p.state === "working") return false;
            if (p.to && p.source !== "human" && !isHumanTarget(p.to)) return false;
            if (
              p.state === "note" &&
              p.source !== "human" &&
              p.replies.length === 0 &&
              /(monitor|watcher)/i.test(p.agent)
            ) {
              return false;
            }
            return (
              p.state === "done" ||
              p.state === "note" ||
              (p.state === "todo" && p.resolvedAt !== null) ||
              ((p.state === "needs-you" || p.state === "blocked") && p.resolvedAt !== null)
            );
          }).length;

    return { needsYou, todos, t3Threads, agents, stream, working, failed, doneToday, newUpdates };
  }, [state, activeRepo, openNeedsYou, orderedNeedsYou, hidden, seenBefore, searchQuery]);

  // Tick faster (10s) when agents are actively running so durations feel live
  const hasLiveWork = (filtered?.working ?? 0) > 0;
  useEffect(() => {
    if (!hasLiveWork) return;
    const id = setInterval(() => setTick((t) => t + 1), 10_000);
    return () => clearInterval(id);
  }, [hasLiveWork]);

  // Celebratory "All clear" micro-moment when the last Needs You card clears
  const [justCleared, setJustCleared] = useState(false);
  const prevNeedsCountRef = useRef<number | null>(null);
  const visibleNeedsCount = filtered?.needsYou.length ?? 0;
  useEffect(() => {
    if (!filtered) return;
    const prev = prevNeedsCountRef.current;
    prevNeedsCountRef.current = visibleNeedsCount;
    if (prev !== null && prev > 0 && visibleNeedsCount === 0) {
      setJustCleared(true);
      haptic("light");
      const h2 = setTimeout(() => haptic("medium"), 95);
      const t = setTimeout(() => setJustCleared(false), 4500);
      return () => {
        clearTimeout(h2);
        clearTimeout(t);
      };
    }
    if (visibleNeedsCount > 0) setJustCleared(false);
  }, [filtered, visibleNeedsCount]);

  const mood: "attention" | "danger" | "live" | "calm" = !filtered
    ? "calm"
    : filtered.needsYou.length > 0
      ? "attention"
      : filtered.failed > 0
        ? "danger"
        : filtered.working > 0
          ? "live"
          : "calm";

  // What counts as news, and the notification each would show. An entry's key
  // changes when the same row has something new to say (it failed, or restarted).
  const { known, bannerFor, postFor } = useMemo(() => {
    const known = new Map<string, string>();
    const bannerFor = new Map<string, Banner>();
    const postFor = new Map<string, string>();
    const meta = (...parts: Array<string | null>) => parts.filter(Boolean).join(" · ");
    for (const i of orderedNeedsYou) {
      const id = `n:${i.id}`;
      const blocked = i.state === "blocked";
      known.set(id, id);
      bannerFor.set(id, {
        id,
        tone: blocked ? "danger" : "warn",
        title: plainText(i.message),
        meta: meta(blocked ? "Blocked" : "Needs you", i.repo, i.actor),
      });
    }
    // Known even while it sits in Needs You, so its row isn't news once you answer.
    // Only rows on this board get a notification.
    for (const a of state?.now.agents ?? []) {
      const id = agentMotionId(a);
      known.set(id, id);
      postFor.set(id, a.postId);
      if (!filtered?.agents.includes(a)) continue;
      bannerFor.set(id, {
        id,
        tone: "live",
        title: plainText(a.message),
        meta: meta("Working", a.repo, a.agent),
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
      if (!filtered?.t3Threads.includes(t)) continue;
      bannerFor.set(id, {
        id,
        tone: failed ? "danger" : "live",
        title: t.title,
        meta: meta(failed ? "Failed" : "Started", t.projectTitle, t.provider),
      });
    }
    // From all posts, so one leaving Needs You isn't news
    for (const p of state?.todos ?? []) known.set(`todo:${p.id}`, `todo:${p.id}`);
    for (const p of state?.stream ?? []) known.set(`p:${p.id}`, `p:${p.id}`);
    return { known, bannerFor, postFor };
  }, [state, filtered, orderedNeedsYou]);

  const activePostIds = useMemo(() => new Set(postFor.values()), [postFor]);

  const [banners, setBanners] = useState<Banner[]>([]);
  const dismissBanner = useCallback((id: string) => {
    setBanners((prev) => prev.filter((b) => b.id !== id));
  }, []);
  const showMissed = (ids: string[]) => {
    // An agent's post can be in view while its row is not
    const postInView = (id: string) => {
      const row = rowFor(`p:${postFor.get(id)}`);
      if (!row?.offsetParent) return false;
      const { top } = row.getBoundingClientRect();
      return top >= 0 && top + 48 <= innerHeight;
    };
    const fresh = ids.filter((id) => !postInView(id)).flatMap((id) => bannerFor.get(id) ?? []);
    if (fresh.length === 0) return;
    const freshIds = new Set(fresh.map((b) => b.id));
    setBanners((prev) => [...fresh, ...prev.filter((b) => !freshIds.has(b.id))].slice(0, 3));
  };

  const jumpToSection = (id: string) => {
    const el = document.getElementById(id);
    if (!el) return;
    haptic("light");
    const smooth = !matchMedia("(prefers-reduced-motion: reduce)").matches;
    el.scrollIntoView({ behavior: smooth ? "smooth" : "auto", block: "start" });
  };

  const openBanner = (id: string) => {
    const find = () => rowFor(id);
    const go = () => {
      const row = find();
      if (!row) return;
      const smooth = !matchMedia("(prefers-reduced-motion: reduce)").matches;
      row.scrollIntoView({ block: "center", behavior: smooth ? "smooth" : "auto" });
      row.focus({ preventScroll: true });
    };
    if (find()) return go();
    // It belongs to a repo that is filtered out
    flushSync(() => setRepoFilter(ALL_REPOS));
    go();
  };

  useEffect(() => {
    if (!pendingItem || !openNeedsYou.some((i) => i.id === pendingItem)) return;
    setPendingItem(null);
    setConnectOpen(false);
    // Outside the effect, where it can switch the repo filter at once
    queueMicrotask(() => openBanner(`n:${pendingItem}`));
  }, [pendingItem, openNeedsYou]);

  const hasSearch = searchQuery.trim().length > 0;
  const isBrandNewEmpty =
    filtered &&
    !activeRepo &&
    !hasSearch &&
    filtered.needsYou.length === 0 &&
    filtered.todos.length === 0 &&
    filtered.agents.length === 0 &&
    filtered.t3Threads.length === 0 &&
    filtered.stream.length === 0;

  return (
    <div className="relative min-h-dvh isolate">
      <div aria-hidden="true" className="bodo-ambient" data-mood={mood} />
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
            "bodo-header-backdrop pointer-events-none absolute inset-x-0 bottom-0 bg-background/85 backdrop-blur-xl backdrop-saturate-180 transition-opacity duration-(--duration-state)",
            scrolled ? "opacity-100" : "opacity-0"
          )}
          style={{ top: "env(safe-area-inset-top, 0px)" }}
        />
        <div
          className="relative z-10 mx-auto flex h-13 max-w-[680px] items-center justify-between gap-3"
          style={{
            paddingRight: "calc(1.25rem + env(safe-area-inset-right, 0px))",
            paddingLeft: "calc(1.25rem + env(safe-area-inset-left, 0px))",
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
              <h1 className="inline-grid items-center justify-items-start overflow-hidden text-[15px] font-semibold leading-tight text-foreground">
                <span className="bodo-wordmark-en">Bodo</span>
                <span aria-hidden="true" className="bodo-wordmark-ja select-none">
                  ボード
                </span>
              </h1>
            </button>
            {!connected && state && (
              <span className="ml-1 flex min-w-0 items-center gap-1 truncate text-[13px] text-muted-foreground" role="status">
                <span className="truncate">Reconnecting…</span>
                <Button variant="ghost" size="xs" onClick={() => void fetchState()}>
                  Retry
                </Button>
              </span>
            )}
          </div>
          <div className="flex min-w-0 items-center gap-1">
            {repos.length > 1 && (
              <div className="hidden sm:block">
                <Select
                  items={repoItems}
                  value={repoFilter}
                  onValueChange={(v) => v && setRepoFilter(v)}
                >
                  <SelectTrigger
                    size="sm"
                    aria-label="Project"
                    className="max-w-44 min-w-0 border-transparent text-muted-foreground hover:bg-muted hover:text-foreground dark:bg-transparent dark:hover:bg-muted"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {repoItems.map((r) => {
                      const pulse = r.value === ALL_REPOS ? null : repoPulse.get(r.value.toLowerCase());
                      const waiting = pulse?.waiting ?? 0;
                      const failed = pulse?.failed ?? 0;
                      const running = pulse?.running ?? 0;
                      return (
                        <SelectItem key={r.value} value={r.value}>
                          <span className="flex min-w-0 items-center gap-1.5">
                            {r.value !== ALL_REPOS && <ProjectIcon name={r.value} />}
                            <span className="truncate">{r.label}</span>
                          </span>
                          {waiting > 0 ? (
                            <span className="ml-auto text-[12px] text-warning tabular-nums">
                              {formatCount(waiting)} waiting
                            </span>
                          ) : failed > 0 ? (
                            <StatusDot tone="danger" className="ml-auto h-3 w-2" />
                          ) : running > 0 ? (
                            <StatusDot tone="live" pulse className="ml-auto h-3 w-2" />
                          ) : null}
                        </SelectItem>
                      );
                    })}
                  </SelectContent>
                </Select>
              </div>
            )}
            {state && (
              <Button
                variant="ghost"
                size="sm"
                aria-label="Filter board"
                aria-expanded={searchOpen || hasSearch}
                className={cn(
                  "gap-1.5 text-muted-foreground",
                  (searchOpen || hasSearch) && "bg-muted text-foreground"
                )}
                onClick={() => (searchOpen && !hasSearch ? setSearchOpen(false) : openSearch())}
              >
                <Search className="size-3.5" aria-hidden="true" />
                <span className="max-sm:hidden">Filter</span>
                <Kbd aria-hidden="true" className="pointer-coarse:hidden max-sm:hidden">
                  /
                </Kbd>
              </Button>
            )}
            <Button
              variant="ghost"
              size="sm"
              className="text-muted-foreground"
              disabled={!state}
              onClick={() => setConnectOpen(true)}
            >
              Connect
            </Button>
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
          paddingRight: "calc(1.25rem + env(safe-area-inset-right, 0px))",
          paddingBottom: "calc(5rem + env(safe-area-inset-bottom, 0px))",
          paddingLeft: "calc(1.25rem + env(safe-area-inset-left, 0px))",
        }}
      >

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
            <div className="mb-5 select-none">
              <div className="h-8 w-52 rounded-md bg-muted" />
              <div className="mt-2.5 flex gap-1.5">
                <div className="h-6 w-24 rounded-full bg-muted/75" />
                <div className="h-6 w-20 rounded-full bg-muted/60" />
              </div>
            </div>
            <div className="mb-8 flex items-center gap-2">
              <div className="h-12 flex-1 rounded-xl bg-muted/60" />
              <div className="h-12 w-24 rounded-xl bg-muted/60" />
            </div>
            <div className="overflow-hidden rounded-2xl bg-card shadow-(--elevation-card)">
              <div className="h-[60px] bg-muted/30" />
              <div className="ml-11 h-(--border-hairline) bg-border/75" />
              <div className="h-[60px] bg-muted/20" />
            </div>
          </div>
        )
      ) : (
        <ProjectIconsContext.Provider value={projectIcons}>
        <BoardMotion known={known} scope={repoFilter} onMissed={showMissed}>
          {isBrandNewEmpty ? (
            <Empty variant="outline">
              <EmptyHeader>
                <EmptyTitle>Bodo is ready</EmptyTitle>
                <EmptyDescription>
                  Point any agent on your tailnet at the MCP endpoint and updates, active T3 threads,
                  and decisions needing your input will appear here live.
                </EmptyDescription>
              </EmptyHeader>
              <EmptyContent>
                <Button size="sm" onClick={() => setConnectOpen(true)}>
                  Connect an agent
                </Button>
              </EmptyContent>
            </Empty>
          ) : (
          <>
            <div className="mb-4 select-none">
              {(searchOpen || hasSearch) && (
                <div className="mb-3 flex items-center gap-2 rounded-xl border border-foreground/12 bg-card px-3 py-1.5 shadow-[0_1px_2px_rgb(0_0_0/0.03)] transition-[border-color,box-shadow] focus-within:border-foreground/30 focus-within:ring-2 focus-within:ring-foreground/[0.06] dark:border-white/12 dark:shadow-none dark:focus-within:border-white/30 dark:focus-within:ring-white/[0.07]">
                  <Search aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
                  <input
                    ref={searchInputRef}
                    type="search"
                    aria-label="Filter board"
                    placeholder="Filter tasks, agents, updates, PRs…"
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
                    aria-label="Close filter"
                    onClick={clearSearch}
                    className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                  >
                    <X className="size-3.5" aria-hidden="true" />
                  </button>
                </div>
              )}
              {repos.length > 1 && (
                <div
                  role="tablist"
                  aria-label="Filter by repository"
                  className="-mx-5 mb-3.5 flex items-center gap-1.5 overflow-x-auto px-5 py-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden sm:hidden"
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={repoFilter === ALL_REPOS}
                    onClick={() => {
                      haptic("light");
                      setRepoFilter(ALL_REPOS);
                    }}
                    className={cn(
                      "inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-full px-3 text-[13px] font-medium transition-[background-color,color,scale] duration-(--duration-state) ease-(--easing-state) outline-none active:scale-[0.97] focus-visible:ring-3 focus-visible:ring-ring/50",
                      repoFilter === ALL_REPOS
                        ? "bg-foreground text-background"
                        : "bg-card text-muted-foreground shadow-(--elevation-card) hover:text-foreground"
                    )}
                  >
                    All
                  </button>
                  {repos.map((r) => {
                    const active = repoFilter === r;
                    const pulse = repoPulse.get(r.toLowerCase());
                    const waiting = pulse?.waiting ?? 0;
                    const failed = pulse?.failed ?? 0;
                    const running = pulse?.running ?? 0;
                    return (
                      <button
                        key={r}
                        type="button"
                        role="tab"
                        aria-selected={active}
                        onClick={() => {
                          haptic("light");
                          setRepoFilter(r);
                        }}
                        className={cn(
                          "inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-full px-3 text-[13px] font-medium transition-[background-color,color,scale] duration-(--duration-state) ease-(--easing-state) outline-none active:scale-[0.97] focus-visible:ring-3 focus-visible:ring-ring/50",
                          active
                            ? "bg-foreground text-background"
                            : "bg-card text-muted-foreground shadow-(--elevation-card) hover:text-foreground"
                        )}
                      >
                        <ProjectIcon name={r} />
                        <span className="max-w-36 truncate">{r}</span>
                        {waiting > 0 ? (
                          <span
                            className={cn(
                              "inline-flex min-w-4 items-center justify-center rounded-full px-1 text-[11px] font-semibold tabular-nums",
                              active
                                ? "bg-background/20 text-background"
                                : "bg-warning/15 text-warning"
                            )}
                          >
                            {formatCount(waiting)}
                          </span>
                        ) : failed > 0 ? (
                          <StatusDot tone="danger" className="h-3 w-2" />
                        ) : running > 0 ? (
                          <StatusDot tone="live" pulse className="h-3 w-2" />
                        ) : null}
                      </button>
                    );
                  })}
                </div>
              )}

              <div className="flex items-center gap-2">
                {justCleared && (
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
                )}
                <p className="text-[24px] leading-tight font-semibold tracking-[-0.025em] text-balance text-foreground tabular-nums sm:text-[26px]">
                  {filtered.needsYou.length > 0
                    ? `${formatCount(filtered.needsYou.length)} waiting on you`
                    : justCleared
                      ? "All clear"
                      : filtered.failed > 0
                        ? `${formatCount(filtered.failed)} ${filtered.failed === 1 ? "run failed" : "runs failed"}`
                        : filtered.todos.length > 0
                          ? `${formatCount(filtered.todos.length)} ${filtered.todos.length === 1 ? "task for you" : "tasks for you"}`
                          : "Nothing needs you"}
                </p>
              </div>

              <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[12px] font-medium tabular-nums">
                {filtered.working > 0 ? (
                  <button
                    type="button"
                    onClick={() => jumpToSection("in-progress")}
                    className="inline-flex cursor-pointer items-center gap-1.5 rounded-full bg-success/12 px-2.5 py-1 text-success transition-[background-color,scale] duration-(--duration-state) ease-(--easing-state) outline-none hover:bg-success/18 active:scale-[0.97] focus-visible:ring-3 focus-visible:ring-ring/50"
                  >
                    <StatusDot tone="live" pulse className="h-3 w-2.5" />
                    {formatCount(filtered.working)} running
                  </button>
                ) : (
                  <span className="inline-flex items-center gap-1.5 rounded-full bg-muted/80 px-2.5 py-1 text-muted-foreground">
                    Standing by
                  </span>
                )}
                {filtered.failed > 0 && (
                  <button
                    type="button"
                    onClick={() => jumpToSection("in-progress")}
                    className="inline-flex cursor-pointer items-center gap-1.5 rounded-full bg-destructive/12 px-2.5 py-1 text-destructive transition-[background-color,scale] duration-(--duration-state) ease-(--easing-state) outline-none hover:bg-destructive/18 active:scale-[0.97] focus-visible:ring-3 focus-visible:ring-ring/50"
                  >
                    <StatusDot tone="danger" className="h-3 w-2.5" />
                    {formatCount(filtered.failed)} failed
                  </button>
                )}
                {filtered.todos.length > 0 && (
                  <button
                    type="button"
                    onClick={() => jumpToSection("your-tasks")}
                    className="inline-flex cursor-pointer items-center rounded-full bg-muted/80 px-2.5 py-1 text-muted-foreground transition-[background-color,color,scale] duration-(--duration-state) ease-(--easing-state) outline-none hover:bg-muted hover:text-foreground active:scale-[0.97] focus-visible:ring-3 focus-visible:ring-ring/50"
                  >
                    {formatCount(filtered.todos.length)} {filtered.todos.length === 1 ? "task" : "tasks"}
                  </button>
                )}
                {filtered.newUpdates > 0 && (
                  <button
                    type="button"
                    onClick={() => jumpToSection("updates")}
                    className="inline-flex cursor-pointer items-center gap-1.5 rounded-full bg-info/12 px-2.5 py-1 text-info transition-[background-color,scale] duration-(--duration-state) ease-(--easing-state) outline-none hover:bg-info/18 active:scale-[0.97] focus-visible:ring-3 focus-visible:ring-ring/50"
                  >
                    <span aria-hidden="true" className="size-1.5 rounded-full bg-info" />
                    {formatCount(filtered.newUpdates)} new
                  </button>
                )}
                {filtered.doneToday > 0 && (
                  <button
                    type="button"
                    onClick={() => jumpToSection("updates")}
                    className="inline-flex cursor-pointer items-center rounded-full bg-muted/80 px-2.5 py-1 text-muted-foreground transition-[background-color,color,scale] duration-(--duration-state) ease-(--easing-state) outline-none hover:bg-muted hover:text-foreground active:scale-[0.97] focus-visible:ring-3 focus-visible:ring-ring/50"
                  >
                    {formatCount(filtered.doneToday)} done today
                  </button>
                )}
              </div>
            </div>
            <NeedsYou
              items={filtered.needsYou}
              multiHost={multiHost}
              onRefresh={() => void fetchState()}
              defer={defer}
            />
            <div ref={composerBarRef} className="mb-6 flex items-center gap-2" data-motion="composer">
              <button
                type="button"
                data-shortcut="c"
                onClick={() => openComposer()}
                className="flex h-12 min-w-0 flex-1 items-center justify-between gap-3 rounded-xl bg-card px-4 text-left text-[15px] text-muted-foreground shadow-(--elevation-card) transition-[scale,box-shadow,color] duration-(--duration-state) ease-(--easing-state) outline-none hover:shadow-(--elevation-card-hover) active:scale-[0.97] focus-visible:ring-3 focus-visible:ring-ring/50"
              >
                <span className="truncate">
                  {state?.nodes.some((n) => n.online)
                    ? "What should an agent work on?"
                    : "Leave a note for your agents…"}
                </span>
                <Kbd aria-hidden="true" className="shrink-0 pointer-coarse:hidden">
                  C
                </Kbd>
              </button>
              <button
                type="button"
                data-shortcut="t"
                onClick={() => openComposer("task")}
                className="flex h-12 shrink-0 items-center gap-2 rounded-xl bg-card px-3.5 text-[15px] text-muted-foreground shadow-(--elevation-card) transition-[scale,box-shadow,color] duration-(--duration-state) ease-(--easing-state) outline-none hover:text-foreground hover:shadow-(--elevation-card-hover) active:scale-[0.97] focus-visible:ring-3 focus-visible:ring-ring/50"
              >
                <span>+ Task</span>
                <Kbd aria-hidden="true" className="pointer-coarse:hidden">
                  T
                </Kbd>
              </button>
            </div>
            <TodoSection
              todos={filtered.todos}
              repoFilter={activeRepo}
              canDelegate={Boolean(state?.nodes.some((n) => n.online))}
              onAdd={() => openComposer("task")}
              onHandToAgent={(todo) => openComposer("t3", todo)}
              defer={defer}
            />
            <NowSection
              t3Threads={filtered.t3Threads}
              agents={filtered.agents}
              multiHost={multiHost}
              repoFilter={activeRepo}
              onRefresh={() => void fetchState()}
            />
            <StreamSection
              posts={filtered.stream}
              activePostIds={activePostIds}
              repoFilter={activeRepo}
              searchQuery={searchQuery}
              hasOtherItems={
                filtered.needsYou.length +
                  filtered.todos.length +
                  filtered.agents.length +
                  filtered.working +
                  filtered.failed >
                0
              }
              seenBefore={seenBefore}
              onMarkSeen={markSeen}
              onRefresh={() => void fetchState()}
            />
            <Button
              variant="ghost"
              size="xs"
              className="-ml-2.5 text-muted-foreground pointer-coarse:hidden"
              onClick={() => setShortcutsOpen(true)}
            >
              Shortcuts
              <Kbd aria-hidden="true">?</Kbd>
            </Button>
          </>
          )}
        </BoardMotion>
        </ProjectIconsContext.Provider>
      )}
      </main>

      {state && (
        <>
          <ComposerModal
            open={composerOpen}
            onOpenChange={(next) => {
              setComposerOpen(next);
              if (!next) {
                setComposerMode(undefined);
                setComposerHandoff(null);
              }
            }}
            nodes={state.nodes}
            hooks={state.hooks ?? []}
            repos={repos}
            hubHost={state.hubHost}
            initialMode={composerMode}
            defaultRepo={activeRepo}
            handoff={composerHandoff}
            onCreated={() => void fetchState()}
          />
          <ConnectDrawer
            open={connectOpen}
            onOpenChange={setConnectOpen}
            boardUrl={state.boardUrl}
            nodes={state.nodes}
            hooks={state.hooks ?? []}
            onRefresh={() => void fetchState()}
            alertsEnabled={alertsEnabled}
            alertsHint={alertsHint}
            onToggleAlerts={() => void toggleAlerts()}
            pushOn={pushOn}
            onTestAlert={() => void sendTestAlert()}
          />
          <ShortcutsDialog open={shortcutsOpen} onOpenChange={setShortcutsOpen} />
        </>
      )}
      <p className="sr-only" role="status">
        {state && (needsYouCount === 1 ? "1 item needs you" : `${needsYouCount} items need you`)}
      </p>
      <ArrivalBanners banners={banners} onOpen={openBanner} onDismiss={dismissBanner} />
      <ToastRegion side="bottom" align="center" expanded />
      {state && (
        <button
          type="button"
          aria-label="New thread, task, or note"
          onClick={() => {
            haptic("light");
            openComposer();
          }}
          className={cn(
            "fixed right-4 bottom-[calc(1rem+max(env(safe-area-inset-bottom,0px),var(--kb-inset,0px)))] z-30 flex size-12 items-center justify-center rounded-full bg-foreground/92 text-background shadow-(--elevation-overlay) backdrop-blur-md transition-[translate,scale,opacity] ease-(--easing-enter) outline-none active:scale-[0.95] focus-visible:ring-3 focus-visible:ring-ring/50 motion-reduce:transition-opacity motion-reduce:translate-y-0 motion-reduce:scale-100 sm:hidden",
            composerOffscreen && !composerOpen && !connectOpen && !shortcutsOpen && banners.length === 0
              ? "pointer-events-auto translate-y-0 scale-100 opacity-100 duration-200"
              : "pointer-events-none translate-y-3 scale-90 opacity-0 duration-150"
          )}
        >
          <Plus className="size-5 stroke-[2.25]" aria-hidden="true" />
        </button>
      )}
    </div>
  );
}
