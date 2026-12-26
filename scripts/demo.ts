/**
 * Demo boards for editing the UI: fake data, in memory, rebuilt and reloaded on
 * save. Never touches dist/web, ~/.bodo or T3, so it is safe next to a live hub.
 */
import { watch } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { startBoardServer } from "../src/server/index";
import type { CreatePostInput, T3SignInStatus, T3Thread, T3WorkflowQuestion } from "../src/shared/types";
import { buildWeb } from "./build-web";
import { desktopShot, phoneShot } from "./demo-shots";
import { sniffImage } from "../src/server/images";

const { values: flags } = parseArgs({
  options: {
    port: { type: "string", default: "4400" },
    host: { type: "string", default: "127.0.0.1" },
    // The app as it is released, which phones keep and open without the network
    release: { type: "boolean", default: false },
  },
});

const root = path.resolve(import.meta.dir, "..");
const webDir = path.join(root, "dist", "demo");
const T3_URL = "https://example.com";

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

// ---------------------------------------------------------------- data

type DemoPost = Omit<CreatePostInput, "source" | "host" | "images"> & {
  host?: string;
  /** Made-up screenshots to attach. */
  shots?: Array<() => Uint8Array>;
  age: number;
  replies?: Array<{ author: string; message: string; human?: boolean }>;
  /** Minutes since the human answered. */
  answered?: number;
  pickedUp?: boolean;
  /** The answer hasn't got there. Minutes until it is sent again, or null once the board has given up. */
  retryIn?: number | null;
  /** Minutes since the agent it is for took it, or finished it. */
  taken?: number;
  finished?: number;
};
type DemoThread = Partial<T3Thread> & { title: string; age: number };

interface Scenario {
  name: string;
  about: string;
  posts: DemoPost[];
  threads: DemoThread[];
  questions: T3WorkflowQuestion[];
  /** Other machines, and what you let Bodo do on each. */
  machines?: Array<[string, T3SignInStatus]>;
  /** Keep new work arriving. */
  live?: boolean;
}

const LONG_NOTE =
  "Handoff: the rate limiter now lives in `src/server/limits.ts`. Old middleware is gone, so call `limit()` directly. I left two TODOs where the burst window is hard-coded, and the tests cover the sliding window but not clock skew.\n\n- Next: wire into `/api/upload`\n- Then delete the legacy config";

const history: DemoPost[] = [
  { agent: "claude", repo: "storefront", state: "done", age: 11, message: "Saved cards are live. You can now pay in one tap, and remove a card from the account page.", shots: [() => phoneShot("#f43f5e"), () => phoneShot("#f43f5e", 1), () => desktopShot("#f43f5e"), () => phoneShot("#f43f5e", 2), () => desktopShot("#f43f5e", 1)] },
  { agent: "claude", repo: "storefront", state: "working", age: 21, message: "Review comments on PR #132 are fixed, waiting for checks" },
  { agent: "claude", repo: "storefront", state: "working", age: 52, message: "Starting the saved-cards page" },
  { agent: "codex", repo: "ops", state: "done", age: 33, message: "Scheduled production check: no change. Ledger updated." },
  { agent: "docs-lead", repo: "docs", state: "note", to: "release-lead", age: 27, message: "The 2.0 notes are drafted. Can you check the upgrade steps before I publish?" },
  { agent: "codex", repo: "api", state: "note", to: "uploads-agent", age: 44, taken: 41, message: LONG_NOTE },
  { agent: "release-lead", repo: "mobile", state: "note", to: "qa-agent", age: 96, taken: 95, finished: 70, message: "Try the new sign-in on an older iPhone before the rollout.", replies: [{ author: "qa-agent", message: "Works on iOS 16 and 17. Passkeys fall back to a code, as expected." }] },
  { agent: "claude", repo: "api", state: "done", branch: "fix/cache-key", age: 62, message: "**Root cause:** stale cache key in `getUser()`. Fixed, with a regression test." },
  { agent: "claude", repo: "api", state: "working", branch: "fix/cache-key", age: 130, message: "Looking into stale profiles after a rename" },
  { agent: "antigravity", repo: "docs", state: "done", age: 74, message: "Published the CLI quickstart and updated `/llms.txt`." },
  {
    agent: "antigravity",
    repo: "docs",
    state: "needs-you",
    age: 1460,
    message: "Publish the migration guide now, or wait for the 2.0 release?",
    choices: ["Publish now", "Wait"],
    replies: [{ author: "you", message: "Publish now", human: true }],
    answered: 1456,
    pickedUp: true,
  },
  { agent: "codex", repo: "mobile", state: "done", host: "laptop", age: 1500, message: "Finished the `bun test` run, see https://example.com/runs/481 for details" },
  { agent: "antigravity", repo: "storefront", state: "done", age: 1620, message: "Landing page copy pass is live.", shots: [() => desktopShot("#10b981", 1)] },
  { agent: "codex", repo: "mobile", state: "done", age: 2200, message: "The new home screen is in the beta, in light and dark.", shots: [0, 1, 2, 3, 4, 5].map((i) => () => phoneShot("#0ea5e9", i)) },
  ...Array.from({ length: 12 }, (_, i): DemoPost => ({
    agent: ["claude", "codex", "antigravity"][i % 3]!,
    repo: ["api", "docs", "storefront", "mobile"][i % 4]!,
    state: i % 3 === 1 ? "note" : "done",
    age: 3000 + i * 700,
    message: `Merged PR #${120 - i}. ${i % 2 ? "Follow-ups are in the issue." : "All checks green."}`,
  })),
  // Older than what the board loads at first
  {
    agent: "claude",
    repo: "storefront",
    state: "needs-you",
    age: 76_000,
    message: "Should gift cards expire after a year, or never?",
    details: "Some places don't allow them to expire at all, so never is the simplest rule to keep to everywhere.",
    choices: ["After a year", "Never"],
    shots: [() => phoneShot("#0ea5e9"), () => desktopShot("#0ea5e9")],
    replies: [{ author: "you", message: "Never", human: true }],
    answered: 75_990,
    pickedUp: true,
  },
  ...Array.from({ length: 150 }, (_, i): DemoPost => ({
    agent: ["claude", "codex", "antigravity"][i % 3]!,
    repo: ["api", "docs", "storefront", "mobile", "ops"][i % 5]!,
    state: i % 4 === 1 ? "note" : "done",
    age: 30_000 + i * 300,
    message: [
      `Rotated the backup keys and checked restore ${150 - i}.`,
      `Moved invoice emails to the new template, part ${150 - i}.`,
      `Tidied up the error pages, batch ${150 - i}.`,
    ][Math.floor(i / 5) % 3]!,
    ...(i % 13 === 4 && { shots: [() => desktopShot("#6366f1", i), () => desktopShot("#f59e0b", i), () => desktopShot("#10b981", i)] }),
  })),
];

const todos: DemoPost[] = [
  // You asked, and its agent wrote back
  {
    agent: "ops-agent",
    repo: "ops",
    state: "todo",
    threadId: "t0",
    age: 2900,
    message: "Review the Q4 hosting bill before it renews",
    details: "Compare what file storage costs with how much of it the CDN serves.",
    replies: [
      { author: "you", message: "Still needed?", human: true },
      { author: "ops-agent", message: "Yes. It renews on the 14th, and the storage line has doubled since August." },
    ],
  },
  // A question saved for later
  {
    agent: "antigravity",
    repo: "docs",
    state: "todo",
    threadId: "t2",
    age: 1560,
    message: "Which domain should the new docs move to?",
    choices: ["docs.example.com", "example.com/docs", "Keep the old one"],
    recommended: "docs.example.com",
  },
  {
    agent: "release-lead",
    repo: "mobile",
    state: "todo",
    threadId: "t1",
    age: 310,
    message: "Approve the App Store privacy label. It is filled in and only needs your signature.",
    details: "Crash logs stay on the phone, and no analytics are bundled.",
    shots: [() => phoneShot("#8b5cf6", 1)],
  },
  // You asked, and it hasn't answered yet
  {
    agent: "shop-lead",
    repo: "storefront",
    state: "todo",
    threadId: "t3",
    age: 190,
    message: "Send me the new product photos when you have them",
    replies: [{ author: "you", message: "Still needed?", human: true }],
  },
  {
    agent: "docs-lead",
    repo: "docs",
    state: "todo",
    age: 49,
    message: "Turn on two-factor sign-in for the docs account",
    actionUrl: "https://example.com/settings/security",
  },
];

const idleThreads: DemoThread[] = [
  { title: "Dark mode tokens", age: 15, projectTitle: "storefront", runStatus: "interrupted" },
  { title: "Docs orchestrator", age: 38, projectTitle: "docs", provider: "antigravity", runStatus: "completed", subagentCount: 2 },
];

const stuck: DemoPost[] = [
  {
    agent: "claude",
    repo: "api",
    state: "needs-you",
    age: 9,
    threadId: "t0",
    message: "Drop the old sessions table tonight, or keep it for a week?",
    choices: ["Tonight", "Keep it a week"],
    replies: [{ author: "you", message: "Keep it a week", human: true }],
    answered: 5,
    retryIn: 3,
  },
  {
    agent: "codex",
    repo: "mobile",
    state: "needs-you",
    age: 1530,
    threadId: "t1",
    message: "Submit build 88 for review now, or wait for the new icons?",
    choices: ["Submit it", "Wait"],
    replies: [{ author: "you", message: "Wait", human: true }],
    answered: 1500,
    retryIn: null,
  },
];

const scenarios: Scenario[] = [
  {
    name: "busy",
    about: "questions, tasks that can wait, running threads, and a long feed",
    posts: [
      {
        agent: "claude",
        repo: "storefront",
        state: "needs-you",
        topic: "Backup retention",
        age: 2,
        threadId: "t0",
        message: "Keep 14 or 30 days of automated SQLite backups? 30 covers a full billing cycle and stays well under 200 MB.",
        choices: ["14 days", "30 days", "90 days"],
        recommended: "30 days",
      },
      {
        agent: "shop-lead",
        repo: "storefront",
        state: "needs-you",
        topic: "Prices with tax",
        age: 1,
        threadId: "t4",
        message: "Show prices with tax included, or add it at checkout? Most orders ship to Europe, where people expect it included.",
        choices: ["Tax included", "Add it at checkout", "Depends on the country"],
        recommended: "Tax included",
      },
      {
        agent: "antigravity",
        repo: "docs",
        state: "needs-you",
        topic: "Docs pages",
        age: 5,
        message: "Which component pages should get the new docs layout next? Pick any; I'd start with Actions and Forms.",
        shots: [() => desktopShot("#6366f1"), () => desktopShot("#0ea5e9", 1), () => phoneShot("#6366f1")],
        choices: ["Actions", "Forms", "Navigation", "Overlays"],
        multiSelect: true,
        recommended: "Actions",
      },
      {
        agent: "codex",
        repo: "mobile",
        state: "needs-you",
        topic: "Rollout order",
        age: 14,
        threadId: "t1",
        message: "Roll the new sign-in out to everyone today, or 10% first? I'd start at 10%.",
        shots: [() => phoneShot("#8b5cf6")],
        details: "What changes:\n\n- Passkeys become the default on iOS 17 and later\n- Existing sessions stay signed in\n- `AUTH_V2` can be switched off without a release\n\nAt 10% we would see about 4,000 sign-ins a day, which is enough to catch a failure rate above 0.5%.",
        choices: ["Everyone", "10% first"],
        recommended: "10% first",
      },
      {
        agent: "antigravity",
        repo: "docs",
        state: "needs-you",
        topic: "Getting started",
        age: 22,
        threadId: "t2",
        message: "Which of these should the getting-started page lead with? I have drafts of all three and the rest of the navigation depends on this one.",
        choices: ["The CLI install", "The hosted dashboard", "A short video"],
        recommended: "The CLI install",
        replies: [{ author: "claude", message: "The install page gets 4x the traffic, if that helps." }],
      },
      ...todos,
      ...history,
    ],
    threads: [
      { title: "Fix webhook retry backoff for billing deliveries", age: 0, projectTitle: "api", provider: "claude", branch: "fix/webhook-retry", subagentCount: 3, latestMessage: "Running the integration suite, 41 of 63 passing" },
      { title: "Port settings page to Tailwind v4 tokens", age: 1, projectTitle: "storefront", provider: "codex", pullRequests: [{ number: 212, repository: "example/storefront", url: "https://example.com/pull/212" }] },
      { title: "Rewriting MCP setup examples for Claude Code and Cursor", age: 3, projectTitle: "docs", provider: "antigravity", latestMessage: "Checking Streamable HTTP snippets and /llms.txt examples" },
      { title: "Flaky checkout test", age: 8, projectTitle: "storefront", provider: "codex", runStatus: "failed", latestMessage: "Build failed: TS2345 in checkout.spec.ts" },
      ...idleThreads,
    ],
    questions: [],
  },
  {
    name: "calm",
    machines: [
      ["laptop", { state: "ended", until: ago(2 * 24 * 60) }],
      ["mini", { state: "off" }],
      ["office", { state: "partly", until: ago(-12 * 24 * 60) }],
    ],
    about: "nothing waiting, agents working",
    posts: history,
    threads: [
      { title: "Running full integration suite — 72/72 passing", age: 0, projectTitle: "api", provider: "claude", subagentCount: 3, latestMessage: "Verifying webhook delivery retries across all cases" },
      { title: "Updating tailnet setup guide", age: 2, projectTitle: "docs", provider: "antigravity", latestMessage: "Adding tsnet HTTPS examples and curl installer docs" },
      ...idleThreads,
    ],
    questions: [],
  },
  { name: "empty", about: "first run, no data", posts: [], threads: [], questions: [] },
  { name: "live", about: "something new every few seconds, and answers that didn't get there", posts: [...stuck, ...history], threads: idleThreads, questions: [], live: true },
];

// ---------------------------------------------------------------- boards

function startScenario(s: Scenario, port: number): string {
  const { hub } = startBoardServer({
    port,
    hostname: flags.host,
    dbPath: ":memory:",
    hubHost: "studio",
    webDir,
  });
  const sql = hub.db.db;

  const activeAges = new Map<string, number>();

  for (const { age, replies, answered, pickedUp, retryIn, taken, finished, shots, ...post } of s.posts.toReversed()) {
    const images = (shots ?? []).map((make) => {
      const bytes = make();
      return hub.db.saveImage(bytes, sniffImage(bytes)!).id;
    });
    // Straight into the database: a handoff here must not look for a real agent to wake
    const { id } = hub.db.createPost({ host: "studio", ...post, images, source: "mcp" }, "studio");
    for (const [i, r] of (replies ?? []).entries()) {
      hub.createReply({ postId: id, author: r.author, message: r.message, source: r.human ? "human" : "mcp", resolve: r.human && post.state !== "todo" });
      // Some time between the post and now, and long since read
      sql.query("UPDATE replies SET created_at = ?1, had_at = ?1 WHERE post_id = ?2 AND message = ?3").run(ago(answered ?? age / 2 ** (i + 1)), id, r.message);
      sql.query("UPDATE posts SET picked_up_at = ?1 WHERE id = ?2").run(ago(0), id);
    }
    if (answered !== undefined) {
      sql
        .query("UPDATE posts SET resolved_at = ?1, picked_up_at = ?2 WHERE id = ?3")
        .run(ago(answered), pickedUp ? ago(answered - 1) : null, id);
      // It is a thread that stopped, or an agent that went elsewhere
      sql.query("DELETE FROM presence WHERE post_id = ?1").run(id);
    } else if (post.state !== "done" && age < 45) activeAges.set(id, age);
    if (retryIn !== undefined) {
      sql.query("UPDATE replies SET had_at = NULL WHERE post_id = ?1").run(id);
      hub.db.saveDelivery({
        postId: id, host: "studio", threadId: post.threadId!, message: null, byHuman: true, fails: 3, runs: [],
        nextAt: retryIn === null ? null : Date.now() + retryIn * 60_000,
        gaveUpAt: retryIn === null ? ago(0) : null,
      });
    }
    if (post.to) sql.query("UPDATE posts SET woken_at = ?1 WHERE id = ?2").run(ago(age), id);
    if (taken !== undefined) sql.query("UPDATE posts SET taken_at = ?1, taken_by = to_target WHERE id = ?2").run(ago(taken), id);
    if (finished !== undefined) {
      sql.query("UPDATE posts SET resolved_at = ?1, resolved_by = to_target WHERE id = ?2").run(ago(finished), id);
    }
    sql.query("UPDATE posts SET created_at = ?1 WHERE id = ?2").run(ago(age), id);
    sql.query("UPDATE presence SET updated_at = ?1 WHERE post_id = ?2").run(ago(age), id);
  }
  if (s.posts.length === 0) return `http://${flags.host}:${port}`;

  let threads: T3Thread[] = s.threads.map(({ age, ...t }, i) => ({
    id: `t${i}`,
    host: "studio",
    t3Url: T3_URL,
    projectId: t.projectTitle ?? "api",
    projectTitle: "api",
    provider: "claude",
    branch: "main",
    worktreePath: null,
    isSubagent: false,
    parentThreadId: null,
    runStatus: "running",
    latestMessage: null,
    updatedAt: ago(age),
    pullRequests: [],
    pendingRequests: [],
    ...t,
  }));
  let questions = s.questions;
  const messages: Record<string, Array<{ role: string; text: string }>> = {};

  const sync = () => {
    // Agents drop off after a while unless they keep checking in
    for (const [postId, age] of activeAges) {
      sql.query("UPDATE presence SET updated_at = ?1 WHERE post_id = ?2").run(ago(age), postId);
    }
    hub.syncT3Node({
      host: "studio",
      t3Url: T3_URL,
      relayUrl: null,
      projects: ["api", "docs", "mobile", "storefront"].map((id) => ({
        id,
        title: id,
        workspaceRoot: `/code/${id}`,
        // Some picked in T3, the rest get a letter
        icon: id === "api" ? { name: "server", color: "sky" } : id === "storefront" ? { name: "shopping-bag", color: "orange" } : null,
      })),
      threads,
      workflowQuestions: questions,
      signIn: { state: "on", until: ago(-29 * 24 * 60) },
    });
    for (const [host, signIn] of s.machines ?? []) {
      hub.syncT3Node({ host, t3Url: T3_URL, relayUrl: null, projects: [], threads: [], workflowQuestions: [], signIn });
    }
  };

  // Stands in for T3: actions change the demo, and reach nothing real
  hub.runT3Action = async (req) => {
    const id = req.threadId ?? "";
    const thread = threads.find((t) => t.id === id);
    const log = (messages[id] ??= [
      { role: "user", text: thread?.title ?? "Start" },
      { role: "assistant", text: thread?.latestMessage ?? "Running `bun test`, **41 of 63** passing." },
    ]);
    if (req.action === "show") return { ok: true, output: { messages: log } };
    if (req.action === "send") {
      log.push({ role: "user", text: req.message ?? "" });
      const asked = /^\[Bodo reply to post:(\w+)\][^]*Still needed\?/.exec(req.message ?? "")?.[1];
      const post = asked && hub.db.getPost(asked);
      if (post) {
        setTimeout(() => hub.createReply({ postId: post.id, author: post.agent, message: "Yes, it is the last thing before Friday.", source: "mcp" }), 4000);
      }
    }
    if (req.action === "signal") questions = questions.filter((q) => q.runId !== req.runId);
    if (req.action === "start") {
      const project = req.project ?? "api";
      threads = [
        {
          ...threads[0]!,
          id: crypto.randomUUID(),
          title: req.title || req.message || "New thread",
          projectId: project,
          projectTitle: project,
          subagentCount: 0,
          pullRequests: [],
          pendingRequests: [],
          runStatus: "running",
          latestMessage: "Starting…",
          updatedAt: ago(0),
        },
        ...threads,
      ];
    }
    sync();
    return { ok: true };
  };

  sync();
  setInterval(sync, 15_000);
  if (s.live) {
    let n = 0;
    const repos = ["api", "storefront", "docs", "mobile"];
    setInterval(() => {
      const repo = repos[n % 4]!;
      const worker = { agent: `worker-${n % 12}`, host: "studio", repo, source: "mcp" as const };
      const step = n++ % 6;
      if (step === 1) {
        hub.createPost({ ...worker, agent: "claude", state: "needs-you", topic: `Release ${n}`, message: "Ship this to everyone, or hold it for review?", choices: ["Ship it", "Hold"] });
      } else if (step === 3) {
        void hub.runT3Action({ action: "start", project: repo, title: `Thread ${n}: tidy up the ${repo} tests` });
      } else if (step === 5) {
        hub.createPost({ ...worker, agent: `worker-${(n + 5) % 12}`, state: "done", message: `Finished task ${n}. All checks green.` });
      } else {
        hub.createPost({ ...worker, state: "working", message: `Starting task ${n} in ${repo}` });
      }
    }, 5000);
  }
  return `http://${flags.host}:${port}`;
}

// ---------------------------------------------------------------- build

const RELOAD = `<script>
  let build;
  setInterval(async () => {
    const next = await fetch("/build.json").then((r) => r.text()).catch(() => build);
    if (build !== undefined && next !== build) {
      sessionStorage.setItem("demo-scroll", scrollY);
      location.reload();
    }
    build = next;
  }, 500);
  // The page is empty until data arrives, so the browser can't restore scroll itself
  const scroll = Number(sessionStorage.getItem("demo-scroll"));
  sessionStorage.removeItem("demo-scroll");
  if (scroll) {
    const started = Date.now();
    const restore = () => {
      scrollTo(0, scroll);
      if (scrollY < scroll && Date.now() - started < 2000) requestAnimationFrame(restore);
    };
    restore();
  }
</script>`;

async function build(): Promise<void> {
  const started = performance.now();
  try {
    await buildWeb(webDir, { dev: !flags.release });
    if (flags.release) return;
    const index = Bun.file(path.join(webDir, "index.html"));
    await Bun.write(index, (await index.text()).replace("</body>", `${RELOAD}</body>`));
    await Bun.write(path.join(webDir, "build.json"), String(Date.now()));
    console.log(`Built in ${Math.round(performance.now() - started)}ms`);
  } catch (err) {
    // Keep serving the last good build
    console.error(err);
  }
}

await rm(webDir, { recursive: true, force: true });
await build();

let building = false;
let dirty = false;
async function rebuild() {
  if (building) {
    dirty = true;
    return;
  }
  building = true;
  do {
    dirty = false;
    await build();
  } while (dirty);
  building = false;
}

let timer: Timer | undefined;
for (const dir of flags.release ? [] : ["src/web", "src/shared"]) {
  watch(path.join(root, dir), { recursive: true }, () => {
    clearTimeout(timer);
    timer = setTimeout(() => void rebuild(), 60);
  });
}

console.log("\nDemo boards (fake data, reset on restart):");
scenarios.forEach((s, i) => {
  console.log(`  ${startScenario(s, Number(flags.port) + i)}  ${s.name}: ${s.about}`);
});
console.log(flags.release ? "\nCtrl+C stops.\n" : "\nEdit src/web and save; the page reloads itself. Ctrl+C stops.\n");
