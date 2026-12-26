import { describe, expect, test } from "bun:test";
import type { BoardState, Post, T3Thread } from "../src/shared/types";
import {
  createStateCachePersister,
  MAX_CACHED_STREAM_POSTS,
  readCachedState,
  STATE_CACHE_KEY,
  trimStateForCache,
  type StorageLike,
} from "../src/web/stateCache";

function makePost(id: string, overrides: Partial<Post> = {}): Post {
  return {
    id,
    createdAt: "2026-12-20T23:00:00.000Z",
    agent: "bodo-orchestrator",
    source: "mcp",
    host: "mac-studio",
    repo: "bodo",
    branch: "main",
    topic: "wal-fix",
    to: null,
    state: "done",
    message: `Post ${id}`,
    details: "Long markdown details ".repeat(50),
    threadId: null,
    choices: [],
    multiSelect: false,
    recommended: null,
    resolvedAt: "2026-12-20T23:01:00.000Z",
    pickup: null,
    nudgedAt: null,
    images: [],
    actionUrl: null,
    touches: [],
    expiresAt: null,
    resolvedBy: null,
    handoff: null,
    replies: [],
    ...overrides,
  };
}

function makeThread(id: string): T3Thread {
  return {
    id,
    host: "mac-studio",
    t3Url: null,
    projectId: "proj-1",
    projectTitle: "bodo",
    title: "Test thread",
    provider: "antigravity",
    branch: "main",
    worktreePath: null,
    isSubagent: false,
    parentThreadId: null,
    runStatus: "running",
    latestMessage: "Short snippet",
    latestMessageFull: "Full long closing message ".repeat(100),
    updatedAt: "2026-12-20T23:00:00.000Z",
    pullRequests: [],
    pendingRequests: [],
  };
}

function makeState(overrides: Partial<BoardState> = {}): BoardState {
  return {
    generatedAt: "2026-12-20T23:00:00.000Z",
    boardUrl: "https://bodo.taile0f16.ts.net",
    mcpUrl: "https://bodo.taile0f16.ts.net/mcp",
    hubHost: "mac-studio",
    needsYou: [],
    todos: [makePost("todo_1", { state: "todo", resolvedAt: null })],
    now: {
      t3Threads: [makeThread("thr_1")],
      agents: [],
    },
    stream: Array.from({ length: 35 }, (_, i) => makePost(`post_${i}`)),
    undelivered: [],
    nodes: [
      {
        host: "mac-studio",
        t3Url: null,
        relayUrl: null,
        syncedAt: "2026-12-20T23:00:00.000Z",
        online: true,
        projectCount: 1,
        activeThreadCount: 1,
        projects: [],
      },
    ],
    hooks: [
      {
        agent: "demo",
        url: "https://example.test/hook",
        hasSecret: true,
        events: ["reply"],
        createdAt: "2026-12-20T00:00:00.000Z",
        updatedAt: "2026-12-20T00:00:00.000Z",
        lastSentAt: null,
        lastStatus: null,
        lastError: null,
      },
    ],
    ...overrides,
  };
}

function createMemoryStorage(): StorageLike & { writes: number; map: Map<string, string> } {
  const map = new Map<string, string>();
  const storage = {
    writes: 0,
    map,
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      storage.writes += 1;
      map.set(key, value);
    },
  };
  return storage;
}

describe("client state cache persistence (Safari WebApp WAL guard)", () => {
  test("trimStateForCache caps stream, strips details/latestMessageFull/hooks and volatile timestamps", () => {
    const trimmed = trimStateForCache(makeState());
    expect(trimmed.generatedAt).toBe("");
    expect(trimmed.hooks).toBeUndefined();
    expect(trimmed.stream).toHaveLength(MAX_CACHED_STREAM_POSTS);
    expect(trimmed.stream.every((p) => p.details === null)).toBe(true);
    expect(trimmed.todos.every((p) => p.details === null)).toBe(true);
    expect(trimmed.now.t3Threads[0]?.latestMessageFull).toBeUndefined();
    expect(trimmed.nodes[0]?.syncedAt).toBe("");
  });

  test("does not write localStorage during continuous SSE ticks once bootstrapped", () => {
    const storage = createMemoryStorage();
    let clock = 1_000_000;
    const persister = createStateCachePersister({
      storage,
      now: () => clock,
      hideThrottleMs: 60_000,
    });

    // First live state bootstraps an empty cache once
    expect(persister.update(makeState({ generatedAt: "2026-12-20T23:00:00.000Z" }))).toBe(true);
    expect(storage.writes).toBe(1);

    // 500 subsequent SSE ticks (even with changing messages & timestamps) produce ZERO writes
    for (let i = 1; i <= 500; i++) {
      clock += 4_000;
      const wrote = persister.update(
        makeState({
          generatedAt: new Date(clock).toISOString(),
          stream: [makePost(`post_live_${i}`)],
        })
      );
      expect(wrote).toBe(false);
    }
    expect(storage.writes).toBe(1);

    // Hiding the page persists the latest state once
    expect(persister.flush()).toBe(true);
    expect(storage.writes).toBe(2);

    const restored = readCachedState(storage);
    expect(restored?.stream[0]?.id).toBe("post_live_500");
  });

  test("skips unchanged writes when only generatedAt or node syncedAt changed, and throttles rapid hides", () => {
    const storage = createMemoryStorage();
    let clock = 1_000_000;
    const initial = makeState();
    storage.setItem(STATE_CACHE_KEY, JSON.stringify(trimStateForCache(initial)));
    storage.writes = 0;

    const persister = createStateCachePersister({
      storage,
      now: () => clock,
      hideThrottleMs: 60_000,
      initialState: initial,
    });

    // Only volatile timestamps changed -> flush writes nothing
    persister.update(
      makeState({
        generatedAt: "2026-12-20T23:05:00.000Z",
        nodes: [{ ...initial.nodes[0]!, syncedAt: "2026-12-20T23:05:00.000Z" }],
      })
    );
    expect(persister.flush()).toBe(false);
    expect(persister.flush({ force: true })).toBe(false);
    expect(storage.writes).toBe(0);

    // Meaningful change -> first hide writes
    persister.update(makeState({ stream: [makePost("post_a")] }));
    expect(persister.flush()).toBe(true);
    expect(storage.writes).toBe(1);

    // Rapid hide 10s later with another change is throttled
    clock += 10_000;
    persister.update(makeState({ stream: [makePost("post_b")] }));
    expect(persister.flush()).toBe(false);
    expect(storage.writes).toBe(1);

    // Unload (force: true) bypasses hide throttle so iOS PWA / app quit keeps the latest snapshot
    expect(persister.flush({ force: true })).toBe(true);
    expect(storage.writes).toBe(2);
    expect(readCachedState(storage)?.stream[0]?.id).toBe("post_b");
  });

  test("does not retry localStorage on every tick when storage throws (private mode / quota)", () => {
    let attempts = 0;
    const throwingStorage: StorageLike = {
      getItem: () => null,
      setItem: () => {
        attempts += 1;
        throw new Error("QuotaExceededError");
      },
    };
    const persister = createStateCachePersister({ storage: throwingStorage });
    expect(persister.update(makeState())).toBe(false);
    expect(persister.update(makeState({ stream: [makePost("p2")] }))).toBe(false);
    expect(persister.update(makeState({ stream: [makePost("p3")] }))).toBe(false);
    expect(attempts).toBe(1);
  });
});
