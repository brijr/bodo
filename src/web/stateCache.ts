import type { BoardState, Post, T3NodeSummary, T3Thread } from "../shared/types";

export const STATE_CACHE_KEY = "bodo:state:v1";
export const HEARD_AT_KEY = "bodo:heard:v1";
export const MAX_CACHED_STREAM_POSTS = 20;
export const DEFAULT_HIDE_THROTTLE_MS = 60_000;

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** This device's storage, or null where the browser doesn't allow it. */
export function browserStorage(): StorageLike | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

function stripPostDetails(post: Post): Post {
  return post.details ? { ...post, details: null } : post;
}

function stripThreadFullMessage(thread: T3Thread): T3Thread {
  if (thread.latestMessageFull === undefined) return thread;
  const { latestMessageFull: _drop, ...rest } = thread;
  return rest;
}

function stripNodeSyncedAt(node: T3NodeSummary): T3NodeSummary {
  return node.syncedAt ? { ...node, syncedAt: "" } : node;
}

/**
 * Produces a compact, deterministic first-paint snapshot for localStorage.
 * Strips volatile timestamps (`generatedAt`, `nodes[].syncedAt`) and off-screen
 * payload bulk (`details`, `latestMessageFull`, `hooks`, older stream items) so
 * identical board states serialize identically and writes stay small.
 */
export function trimStateForCache(state: BoardState): BoardState {
  return {
    generatedAt: "",
    boardUrl: state.boardUrl,
    mcpUrl: state.mcpUrl,
    hubHost: state.hubHost,
    needsYou: state.needsYou,
    todos: (state.todos ?? []).map(stripPostDetails),
    now: {
      t3Threads: state.now.t3Threads.map(stripThreadFullMessage),
      agents: state.now.agents,
    },
    stream: state.stream.slice(0, MAX_CACHED_STREAM_POSTS).map(stripPostDetails),
    undelivered: (state.undelivered ?? []).map(stripPostDetails),
    nodes: (state.nodes ?? []).map(stripNodeSyncedAt),
  };
}

export function readCachedState(storage: StorageLike | null = browserStorage()): BoardState | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(STATE_CACHE_KEY);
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

/** When this device last had word from Bodo, so a saved board can say how old it is. */
export function readHeardAt(storage: StorageLike | null = browserStorage()): number | null {
  try {
    return Number(storage?.getItem(HEARD_AT_KEY)) || null;
  } catch {
    return null;
  }
}

export function saveHeardAt(at: number, storage: StorageLike | null = browserStorage()): void {
  try {
    storage?.setItem(HEARD_AT_KEY, String(at));
  } catch {
    // Private browsing or quota full
  }
}

/** Drops a saved board that can't be shown, like one from a release that kept it differently. */
export function forgetCachedState(): void {
  try {
    localStorage.removeItem(STATE_CACHE_KEY);
  } catch {}
}

export interface StateCachePersister {
  /** Records the latest live state in memory without touching localStorage on steady-state ticks. */
  update(next: BoardState): boolean;
  /** Flushes the latest state to localStorage (called on pagehide / visibilitychange hidden). */
  flush(opts?: { force?: boolean }): boolean;
}

/**
 * Prevents WebKit/Safari WebApp `localstorage.sqlite3-wal` from growing multi-GB
 * by keeping live SSE updates strictly in memory and only persisting the trimmed
 * first-paint snapshot on lifecycle transitions (`visibilitychange` hidden / `pagehide`)
 * — or once on bootstrap if no cache existed yet — skipping unchanged payloads.
 */
export function createStateCachePersister(options?: {
  storage?: StorageLike | null;
  now?: () => number;
  hideThrottleMs?: number;
  initialState?: BoardState | null;
}): StateCachePersister {
  const storage = options?.storage !== undefined ? options.storage : browserStorage();
  const now = options?.now ?? Date.now;
  const hideThrottleMs = options?.hideThrottleMs ?? DEFAULT_HIDE_THROTTLE_MS;

  let latest: BoardState | null = options?.initialState ?? null;
  let bootstrapDone = options?.initialState != null;
  let lastSavedSerialized: string | null = options?.initialState
    ? JSON.stringify(trimStateForCache(options.initialState))
    : null;
  let lastSavedAt = 0;

  const write = (force: boolean): boolean => {
    if (!storage || !latest) return false;
    const ts = now();
    if (!force && lastSavedAt > 0 && ts - lastSavedAt < hideThrottleMs) {
      return false;
    }
    const serialized = JSON.stringify(trimStateForCache(latest));
    if (serialized === lastSavedSerialized) {
      return false;
    }
    try {
      storage.setItem(STATE_CACHE_KEY, serialized);
      lastSavedSerialized = serialized;
      lastSavedAt = ts;
      return true;
    } catch {
      // Private browsing or quota full
      return false;
    }
  };

  return {
    update(next: BoardState): boolean {
      latest = next;
      if (!bootstrapDone) {
        bootstrapDone = true;
        return write(true);
      }
      return false;
    },
    flush(opts?: { force?: boolean }): boolean {
      return write(Boolean(opts?.force));
    },
  };
}
