import { expect, test } from "bun:test";
import { startBoardServer } from "../src/server";
import { containsPattern } from "../src/server/db";
import { kindOf, POST_KINDS, type PostKind } from "../src/shared/kinds";
import { searchWords } from "../src/shared/search";
import { STREAM_LIMIT } from "../src/shared/types";
import type { BoardState, CreatePostInput, Post, T3Thread } from "../src/shared/types";
import { endOf, fellOff, narrows, withOlder } from "../src/web/feed";

interface Results {
  posts: Post[];
  next: string | null;
}

function start(opts: { deliveryGraceMs?: number } = {}) {
  const running = startBoardServer({
    ...opts,
    port: 0,
    hostname: "127.0.0.1",
    dbPath: ":memory:",
    hubHost: "studio",
    scopedListeners: [{ name: "work", port: 0, hostname: "127.0.0.1", hosts: ["laptop"], repos: ["shop"] }],
  });
  const { hub } = running;
  const base = `http://127.0.0.1:${running.server.port}`;
  const work = `http://127.0.0.1:${running.scoped[0]!.server.port}`;
  let minute = 0;
  return {
    ...running,
    hub,
    base,
    work,
    /** Each is a minute newer than the one before. */
    post(input: Partial<CreatePostInput> & { message: string }): Post {
      const post = hub.createPost({ agent: "claude", host: "studio", repo: "shop", state: "done", ...input });
      const at = new Date(Date.UTC(2026, 0, 1, 0, minute++)).toISOString();
      hub.db.db.query("UPDATE posts SET created_at = ? WHERE id = ?").run(at, post.id);
      return { ...post, createdAt: at };
    },
    async page(path: "search" | "posts", params: Record<string, string>, at = base): Promise<Results> {
      const res = await fetch(`${at}/api/${path}?${new URLSearchParams(params)}`);
      expect(res.status).toBe(200);
      return (await res.json()) as Results;
    },
    search(params: Record<string, string>, at = base) {
      return this.page("search", params, at);
    },
  };
}

const messages = (r: Results) => r.posts.map((p) => p.message);

test("search reaches posts the board no longer loads, in the shape the board gives them", async () => {
  const b = start();
  try {
    const old = b.post({ message: "Moved the invoices to the new template", threadId: "t-old" });
    b.hub.createReply({ postId: old.id, author: "you", message: "Lovely", source: "human" });
    for (let i = 0; i < 70; i++) b.post({ message: `Nightly run ${i} went through` });
    b.hub.syncT3Node({
      host: "studio",
      t3Url: null,
      relayUrl: null,
      projects: [],
      workflowQuestions: [],
      threads: [
        {
          id: "t-old", host: "studio", t3Url: null, projectId: "p", projectTitle: "shop", title: "Invoices", provider: "codex",
          branch: null, worktreePath: null, isSubagent: false, parentThreadId: null, runStatus: "idle", latestMessage: null,
          updatedAt: new Date().toISOString(), pullRequests: [], pendingRequests: [],
        },
      ],
    });

    const state = (await (await fetch(`${b.base}/api/state`)).json()) as BoardState;
    expect(state.stream.some((p) => p.id === old.id)).toBe(false);
    const { posts, next } = await b.search({ q: "invoices" });
    expect(next).toBeNull();
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ id: old.id, provider: "codex", replies: [{ message: "Lovely" }] });

    // One on the board is the same either way
    const newest = (await b.search({ q: "nightly 69" })).posts;
    expect(newest).toEqual(state.stream.filter((p) => p.id === newest[0]!.id));
  } finally {
    b.stop();
  }
});

test("every word has to be somewhere in the post, in any field and any case", async () => {
  const b = start();
  try {
    const post = b.post({
      agent: "Shop-Lead",
      repo: "storefront",
      branch: "feat/gift-cards",
      topic: "Launch week",
      message: "Gift cards are live",
      details: "Checked on three phones",
      actionUrl: "https://example.com/preview/881",
      rexBlock: "block-0123456789abcdef",
      rexSession: "evening",
    });
    b.hub.createReply({ postId: post.id, author: "Reviewer", message: "Refunds work too", source: "mcp" });
    b.post({ message: "Something else" });

    for (const q of [
      "GIFT", "phones", "storefront", "shop-lead", "launch", "feat/gift", "preview/881", "89ABC", "evening", "reviewer", "refunds",
      // Out of order, and spread over the message, the details and a reply
      "refunds phones   cards live",
    ]) {
      expect((await b.search({ q })).posts.map((p) => p.id)).toEqual([post.id]);
    }
    expect((await b.search({ q: "gift refunds missing" })).posts).toEqual([]);
    // The end of one field and the start of the next aren't one word
    expect((await b.search({ q: "livechecked" })).posts).toEqual([]);

    expect((await b.search({ q: "gift", repo: "Storefront" })).posts).toHaveLength(1);
    expect((await b.search({ q: "gift", repo: "example/storefront" })).posts).toHaveLength(1);
    expect((await b.search({ q: "gift", repo: "shop" })).posts).toEqual([]);
  } finally {
    b.stop();
  }
});

test("signs that mean something to a database are only characters", async () => {
  const b = start();
  try {
    const odd = [
      "Usage is at 100% now",
      "Renamed user_id everywhere",
      "Path is C:\\temp\\new",
      "Star * and [brackets] and why?",
      "It's \"quoted\"; DROP TABLE posts --",
      "Le café et l'Été",
      "Плитка готова",
    ];
    for (const message of odd) b.post({ message });
    b.post({ message: "Usage is at 1000 now, userXid, a plain one" });

    const only = async (q: string, message: string) => expect(messages(await b.search({ q }))).toEqual([message]);
    await only("100%", odd[0]!);
    await only("user_id", odd[1]!);
    await only("temp\\new", odd[2]!);
    await only("*", odd[3]!);
    await only("[brackets]", odd[3]!);
    await only("why?", odd[3]!);
    await only("posts --", odd[4]!);
    await only("it's", odd[4]!);
    // Capitals in any alphabet, like the filter in the browser
    await only("CAFÉ été", odd[5]!);
    await only("ПЛИТКА", odd[6]!);
    for (const q of ["_", "%", "\\", "?"]) expect((await b.search({ q })).posts).toHaveLength(1);
    expect(containsPattern("a%_\\?")).toBe("*[aA]%_\\[?]*");
  } finally {
    b.stop();
  }
});

test("results come newest first, a page at a time, and nothing is given twice or left out", async () => {
  const b = start();
  try {
    const all = Array.from({ length: 23 }, (_, i) => b.post({ message: `Backup ${i}` }));
    // Several in the same moment, across the end of a page
    b.hub.db.db.query("UPDATE posts SET created_at = ? WHERE message IN ('Backup 11', 'Backup 12', 'Backup 13', 'Backup 14')").run(all[12]!.createdAt);

    const seen: Post[] = [];
    let cursor: string | null = null;
    const sizes: number[] = [];
    do {
      const page: Results = await b.search({ q: "backup", limit: "10", ...(cursor && { cursor }) });
      sizes.push(page.posts.length);
      seen.push(...page.posts);
      cursor = page.next;
      // One that comes in meanwhile moves nothing
      b.post({ message: `Backup made while paging, ${sizes.length}` });
    } while (cursor);
    expect(sizes).toEqual([10, 10, 3]);
    expect(new Set(seen.map((p) => p.id))).toEqual(new Set(all.map((p) => p.id)));
    expect(seen.map((p) => p.createdAt)).toEqual(seen.map((p) => p.createdAt).toSorted().reverse());

    // Exactly full, with none after it
    expect((await b.search({ q: "backup", limit: "26" })).next).toBeNull();
    expect((await b.search({ q: "backup", limit: "25" })).next).not.toBeNull();
    for (const limit of ["0", "-5", "nonsense", "100000", "2.5"]) {
      expect((await b.search({ q: "backup", limit })).posts.length).toBeGreaterThan(0);
    }
  } finally {
    b.stop();
  }
});

test("a search that makes no sense is refused with a reason", async () => {
  const b = start();
  try {
    for (const params of ["", "q=", "q=%20%20", `q=${"a".repeat(501)}`, "q=a&cursor=nonsense"]) {
      const res = await fetch(`${b.base}/api/search?${params}`);
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBeTruthy();
    }
    expect((await fetch(`${b.base}/api/search?q=a`, { method: "POST" })).status).not.toBe(200);
  } finally {
    b.stop();
  }
});

test("a restricted board can't find a post it may not see: not by its words, its replies, how many there are, or paging", async () => {
  const b = start();
  try {
    const mine = Array.from({ length: 4 }, (_, i) => b.post({ host: "laptop", message: `Shared words ${i}` }));
    b.hub.createReply({ postId: mine[1]!.id, author: "helper", message: "Only on the second", source: "mcp" });
    const look = async (params: Record<string, string>) => b.search(params, b.work);
    const queries: Array<Record<string, string>> = [
      { q: "shared" },
      { q: "shared", limit: "2" },
      { q: "shared", limit: "4" },
      { q: "shared", repo: "shop" },
      { q: "second" },
      { q: "hush" },
      { q: "hush", repo: "diary" },
      { q: "laptop" },
    ];
    const before = [];
    for (const q of queries) before.push(await look(q));
    expect(before[0]!.posts).toHaveLength(4);
    expect(before[0]!.next).toBeNull();
    const second = await look({ q: "shared", limit: "2", cursor: before[1]!.next! });
    expect(messages(second)).toEqual(["Shared words 1", "Shared words 0"]);

    // Every way a post can be outside: another machine, another project, another board's own, or no machine it knows
    const outside = [
      b.post({ host: "studio", message: "Shared hush from another machine" }),
      b.post({ host: "laptop", repo: "diary", message: "Shared hush from another project" }),
      b.post({ host: "laptop", scope: "other", message: "Shared hush from another board" }),
      b.post({ host: "laptop.elsewhere-but-not", repo: "diary", message: "Shared hush, second" }),
      b.post({ host: "", message: "Shared hush from nowhere" }),
    ];
    for (const p of outside) {
      b.hub.createReply({ postId: p.id, author: "hush", message: "Shared hush only on the second reply", source: "human" });
    }
    // Some in between and at the very same moment, where a count or a cursor would give them away
    b.hub.db.db.query("UPDATE posts SET created_at = ? WHERE id = ?").run(mine[1]!.createdAt, outside[0]!.id);
    b.hub.db.db.query("UPDATE posts SET created_at = ? WHERE id = ?").run(mine[2]!.createdAt, outside[1]!.id);

    // Not one character of any answer is different
    for (const [i, q] of queries.entries()) expect(await look(q)).toEqual(before[i]!);
    expect(await look({ q: "shared", limit: "2", cursor: before[1]!.next! })).toEqual(second);

    // Naming one in a cursor is the same as naming one that doesn't exist
    for (const p of outside) {
      const cursor = (id: string) => ({ q: "shared", cursor: `${mine[2]!.createdAt},${id}` });
      expect(await look(cursor(p.id))).toEqual(await look(cursor(p.id.slice(0, -1) + (p.id.endsWith("0") ? "1" : "0"))));
    }

    // The human's own board finds them all
    expect((await b.search({ q: "hush" })).posts).toHaveLength(outside.length);

    // And one posted on the restricted board is found there
    const res = await fetch(`${b.work}/api/posts`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ agent: "helper", host: "laptop", repo: "shop", message: "Written here" }),
    });
    expect(res.status).toBe(201);
    expect(messages(await look({ q: "written" }))).toEqual(["Written here"]);
  } finally {
    b.stop();
  }
});

test("the feed goes on past what the board loads, to the very first post", async () => {
  const b = start();
  try {
    const all = Array.from({ length: 75 }, (_, i) => b.post({ message: `Nightly run ${i} went through`, repo: i % 5 ? "shop" : "docs" }));
    // The board ends in the middle of several from the same moment
    const { stream } = (await (await fetch(`${b.base}/api/state`)).json()) as BoardState;
    const edge = all.findIndex((p) => p.id === stream.at(-1)!.id);
    b.hub.db.db.query("UPDATE posts SET created_at = ? WHERE id IN (?, ?)").run(all[edge]!.createdAt, all[edge - 1]!.id, all[edge - 2]!.id);

    const board = ((await (await fetch(`${b.base}/api/state`)).json()) as BoardState).stream;
    // Everything from that moment, so none is left out. The board has some of it already
    let cursor: string | null = `${board.at(-1)!.createdAt},~`;
    const older: Post[] = [];
    while (cursor) {
      const page: Results = await b.page("posts", { cursor, limit: "4" });
      older.push(...page.posts);
      cursor = page.next;
    }
    expect(new Set(older.map((p) => p.id)).size).toBe(older.length);
    const feed = withOlder(board, older);
    expect(new Set(feed.map((p) => p.id))).toEqual(new Set(all.map((p) => p.id)));
    expect(feed).toHaveLength(75);
    expect(feed.map((p) => p.createdAt)).toEqual(feed.map((p) => p.createdAt).toSorted().reverse());

    expect((await b.page("posts", { repo: "docs" })).posts).toHaveLength(15);
    expect(messages(await b.page("posts", { repo: "docs", q: "nightly 70" }))).toEqual(["Nightly run 70 went through"]);
    for (const params of ["cursor=nonsense", "kind=nonsense", `q=${"a".repeat(501)}`]) {
      expect((await fetch(`${b.base}/api/posts?${params}`)).status).toBe(400);
    }
  } finally {
    b.stop();
  }
});

test("the feed narrowed to one kind has the same posts the board would sort there", async () => {
  const b = start();
  try {
    for (const state of ["done", "working", "note", "needs-you", "blocked", "todo"] as const) {
      const [open, closed, saved] = ["open", "closed", "saved"].map((m) => b.post({ state, message: `${m} ${state}` }));
      b.hub.resolvePost(closed!.id, "you");
      b.hub.deferToTodo(saved!.id);
      expect(open).toBeTruthy();
    }
    const { posts } = await b.page("posts", {});
    expect(posts).toHaveLength(18);
    for (const kind of POST_KINDS) {
      const found = (await b.page("posts", { kind })).posts;
      expect(found.length).toBeGreaterThan(0);
      expect(found).toEqual(posts.filter((p) => kindOf(p) === kind));
    }
    // What still waits on you is in none of them
    expect(posts.filter((p) => !kindOf(p)).every((p) => !p.resolvedAt)).toBe(true);
    expect((await b.page("posts", { kind: "answered", limit: "2" })).next).not.toBeNull();
  } finally {
    b.stop();
  }
});

test("a restricted board's feed has only what it may see, however it is narrowed", async () => {
  const b = start();
  try {
    const mine = Array.from({ length: 3 }, (_, i) => b.post({ host: "laptop", message: `Ours ${i}` }));
    const look = (params: Record<string, string>) => b.page("posts", params, b.work);
    const queries: Array<Record<string, string>> = [{}, { limit: "2" }, { limit: "3" }, { kind: "done" }, { kind: "notes" }, { repo: "shop" }, { repo: "diary" }];
    const before = await Promise.all(queries.map(look));
    expect(messages(before[0]!)).toEqual(["Ours 2", "Ours 1", "Ours 0"]);
    expect(before[2]!.next).toBeNull();

    for (const extra of [{ host: "studio" }, { host: "laptop", repo: "diary" }, { host: "laptop", scope: "other" }, { host: "" }]) {
      const post = b.post({ message: "Not theirs", ...extra });
      b.post({ message: "Not theirs", state: "note", ...extra });
      b.hub.db.db.query("UPDATE posts SET created_at = ? WHERE id = ?").run(mine[1]!.createdAt, post.id);
    }
    expect(await Promise.all(queries.map(look))).toEqual(before);
    expect((await b.page("posts", {})).posts).toHaveLength(11);
  } finally {
    b.stop();
  }
});

const thread = (id: string, host: string): T3Thread => ({
  id, host, t3Url: null, projectId: "p", projectTitle: "shop", title: id, provider: "codex",
  branch: null, worktreePath: null, isSubagent: false, parentThreadId: null, runStatus: "idle", latestMessage: null,
  updatedAt: new Date().toISOString(), pullRequests: [], pendingRequests: [],
});

test("a result says whether your answer got there, as the feed and your tasks do", async () => {
  const b = start({ deliveryGraceMs: 10 });
  try {
    b.hub.syncT3Node({ host: "studio", t3Url: null, relayUrl: null, projects: [], workflowQuestions: [], threads: [thread("t1", "studio")] });
    b.hub.runT3Action = async () => ({ ok: false, error: "asleep" });
    const ask = (message: string, extra: Partial<CreatePostInput> = {}) =>
      b.post({ state: "needs-you", threadId: "t1", choices: ["Small", "Large"], recommended: "Large", message, ...extra });
    const answered = ask("Which plan, long ago?");
    const saved = ask("Which plan, saved for later?");
    b.hub.deferToTodo(saved.id);
    for (const { id } of [answered, saved]) {
      b.hub.createReply({ postId: id, author: "you", message: "Large", source: "human", resolve: id === answered.id }, true);
    }
    await Bun.sleep(60);

    const failed = { pickup: "waiting", canNudge: true, deliveryFailed: true };
    const found = (await b.search({ q: "which plan" })).posts;
    expect(found.map((p) => p.id)).toEqual([saved.id, answered.id]);
    expect(found[0]).toMatchObject({ ...failed, deferred: true, choices: ["Small", "Large"], recommended: "Large", resolvedAt: null });
    expect(found[1]).toMatchObject(failed);
    const state = b.hub.getState();
    expect(found).toEqual(JSON.parse(JSON.stringify(state.stream)));
    expect(state.todos[0]).toMatchObject({ ...found[0]! });

    // The same once the board no longer loads them
    for (let i = 0; i < 70; i++) b.post({ message: `Nightly run ${i} went through` });
    expect(b.hub.getState().stream.some((p) => p.id === answered.id)).toBe(false);
    expect((await b.search({ q: "which plan" })).posts).toEqual(found);
  } finally {
    b.stop();
  }
});

test("a restricted board's results say no more than its own feed", async () => {
  const b = start({ deliveryGraceMs: 10 });
  try {
    // The thread runs on a machine that board doesn't know
    b.hub.syncT3Node({ host: "studio", t3Url: null, relayUrl: null, projects: [], workflowQuestions: [], threads: [thread("t1", "studio")] });
    b.hub.runT3Action = async () => ({ ok: false, error: "asleep" });
    const own = b.post({ host: "laptop", state: "needs-you", threadId: "t1", message: "Which plan?" });
    const outside = b.post({ host: "studio", state: "needs-you", threadId: "t1", message: "Which plan, on another machine?" });
    b.hub.deferToTodo(outside.id);
    for (const { id } of [own, outside]) b.hub.createReply({ postId: id, author: "you", message: "Large", source: "human", resolve: true }, true);
    await Bun.sleep(60);

    const res = await fetch(`${b.work}/api/search?q=plan`);
    const body = (await res.json()) as Results;
    expect(Object.keys(body).sort()).toEqual(["next", "posts"]);
    expect(body.posts).toEqual(((await (await fetch(`${b.work}/api/state`)).json()) as BoardState).stream);
    expect(body.posts.map((p) => p.id)).toEqual([own.id]);
    expect(body.posts[0]!.provider).toBeUndefined();
    expect(body.posts[0]!.canNudge).toBe(false);

    // Its human has both, and can send them on
    const all = (await b.search({ q: "plan" })).posts;
    expect(all.map((p) => [p.id, p.provider])).toEqual([[outside.id, "codex"], [own.id, "codex"]]);
  } finally {
    b.stop();
  }
});

const post = (id: string, createdAt: string, message = id) => ({ id, createdAt, message }) as Post;

test("older posts join the board's own once each, newest first, and the board's copy is kept", () => {
  const stream = [post("d", "2026-01-04"), post("c", "2026-01-03", "live")];
  expect(withOlder(stream, [])).toBe(stream);
  const joined = withOlder(stream, [post("c", "2026-01-03", "stale"), post("b", "2026-01-02")], [post("b", "2026-01-02"), post("a", "2026-01-01")]);
  expect(joined.map((p) => p.id)).toEqual(["d", "c", "b", "a"]);
  expect(joined[1]!.message).toBe("live");
});

test("a post that drops off the end of the board stays in the feed you are reading", () => {
  const at = (i: number) => post(`p${i}`, `2026-01-${String(i).padStart(2, "0")}`);
  const before = [5, 4, 3, 2].map(at);
  expect(fellOff(before, before)).toEqual([]);
  expect(fellOff(before, [7, 6, 5, 4].map(at))!.map((p) => p.id)).toEqual(["p3", "p2"]);
  // One that was taken off the board, rather than pushed off it
  expect(fellOff(before, [5, 3, 2].map(at))).toEqual([]);
  // The page slept through so many that there may be some in between
  expect(fellOff(before, [20, 19, 18, 17].map(at))).toBeNull();
  // With fewer than it can hold, the board has everything
  expect(endOf(before)).toBeNull();
  expect(endOf(Array.from({ length: STREAM_LIMIT }, () => at(9)))).toBe("2026-01-09,~");
});

test("what was found stays while a filter gets narrower, and goes when it widens", () => {
  const look = (words: string, repo: string | null = null, kind: PostKind | null = null) => ({ words: searchWords(words), repo, kind });
  expect(narrows(look(""), look("dep"))).toBe(true);
  expect(narrows(look("dep"), look("deploy"))).toBe(true);
  expect(narrows(look("dep"), look("deploy friday"))).toBe(true);
  expect(narrows(look("deploy"), look("deploy", "shop", "done"))).toBe(true);
  expect(narrows(look("deploy", "Shop"), look("deploys", "shop"))).toBe(true);
  expect(narrows(look("deploy"), look("dep"))).toBe(false);
  expect(narrows(look("deploy"), look(""))).toBe(false);
  expect(narrows(look("deploy", "shop"), look("deploy"))).toBe(false);
  expect(narrows(look("deploy", "shop"), look("deploy", "docs"))).toBe(false);
  expect(narrows(look("", null, "done"), look(""))).toBe(false);
  expect(narrows(look("", null, "done"), look("", null, "notes"))).toBe(false);
  expect(narrows(look("deploy friday"), look("deploy"))).toBe(false);
});
