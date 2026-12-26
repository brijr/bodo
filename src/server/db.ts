import type { AlwaysKind, AlwaysRule } from "../shared/always";
import type { PostKind } from "../shared/kinds";
import { Database } from "bun:sqlite";
import { mkdirSync, renameSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  AgentHookSummary,
  AgentPresence,
  CreatePostInput,
  CreateReplyInput,
  Decision,
  Handoff,
  HookEvent,
  Post,
  PostImage,
  PostSource,
  Reply,
  T3NodeSyncPayload,
  WorkState,
} from "../shared/types";
import { failedAfter, type Delivery } from "./delivery";
import type { AgentSession } from "./handoffs";
import { ImageFiles, imageId, type StoredImage } from "./image-files";
import { type ImageInfo, MAX_IMAGES_PER_POST } from "./images";
import type { ScopePolicy } from "./scope";
import { validateWebhookUrl } from "./webhook";

export interface PushSubscriptionKeys {
  endpoint: string;
  p256dh: string;
  auth: string;
  /** Whether this device's alerts say what is asked. Left as it was when not given. */
  showQuestion?: boolean;
  /** The machine it is on, if the tailnet knows it. */
  device?: string | null;
  /** The bundle ID of the iPhone app, when it is that and not a browser. */
  topic?: string | null;
  /** Apple's test server knows this phone, because its app came straight from Xcode. */
  sandbox?: boolean;
}

export interface PushLogEntry {
  id: number;
  sentAt: string;
  alertKey: string | null;
  endpointHost: string;
  status: number | null;
  ok: boolean;
  error: string | null;
}

export interface StoredT3Node {
  host: string;
  t3Url: string | null;
  relayUrl: string | null;
  syncedAt: string;
  payload: T3NodeSyncPayload;
}

export function defaultDbPath(): string {
  const dir = process.env.BODO_HOME || path.join(os.homedir(), ".bodo");
  return path.join(dir, "bodo.sqlite");
}

function makeId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

/** Agents write the same repo as "gui", "brijr/gui" or a clone URL. */
export function normalizeRepo(repo: string | null | undefined): string | null {
  const name = repo
    ?.trim()
    .replace(/[\\/]+$/, "")
    .replace(/\.git$/i, "")
    .split(/[\\/:]/)
    .at(-1)
    ?.trim();
  return name || null;
}

function buildPresenceKey(
  agent: string,
  host: string,
  repo: string | null,
  branch: string | null,
  threadId: string | null,
  rexBlock: string | null
): string {
  if (rexBlock) return JSON.stringify(["rex", agent.toLowerCase(), host.toLowerCase(), rexBlock]);
  const scope = threadId || branch || "_";
  return `${agent}@${host}:${repo?.toLowerCase() || "_"}:${scope}`;
}

function scopePostSql(
  policy: ScopePolicy,
  alias = ""
): { clause: string; params: [string, string, string] } {
  const col = (name: string) => (alias ? `${alias}.${name}` : name);
  const shortHost = `lower(CASE WHEN instr(${col("host")}, '.') > 0 THEN substr(${col("host")}, 1, instr(${col("host")}, '.') - 1) ELSE ${col("host")} END)`;
  return {
    clause: `((${col("scope")} IS NOT NULL AND lower(${col("scope")}) = ?) OR (${col("scope")} IS NULL AND ${shortHost} IN (SELECT value FROM json_each(?)) AND (${col("repo")} IS NULL OR lower(${col("repo")}) IN (SELECT value FROM json_each(?)))))`,
    params: [policy.name, JSON.stringify([...policy.hosts]), JSON.stringify([...policy.repos])],
  };
}

/** Everything about a post that a search looks in, one field to a line. The browser's filter reads the same ones. */
const SEARCHED = ["message", "details", "repo", "agent", "topic", "branch", "action_url", "rex_block", "rex_session"]
  .map((col) => `coalesce(posts.${col}, '')`)
  .join(` || char(10) || `);

/**
 * A pattern for text with `word` somewhere in it, in capitals or not. GLOB rather than LIKE, which
 * only knows the capitals of English and gives % and _ a meaning. In brackets, every character is itself.
 */
export function containsPattern(word: string): string {
  const letter = (c: string) => {
    const forms = new Set([c, c.toLowerCase(), c.toUpperCase()].filter((f) => [...f].length === 1));
    return forms.size > 1 || "*?[".includes(c) ? `[${[...forms].join("")}]` : c;
  };
  return `*${[...word].map(letter).join("")}*`;
}

/** Where a search left off: the last post it returned. Says nothing the caller hasn't been given. */
const searchCursor = (p: Post) => `${p.createdAt},${p.id}`;

/** Something left for an agent to take on. A post in any other state is about its own author's work. */
const IS_HANDOFF = `(state = 'note' AND to_target IS NOT NULL)`;
/** Something the human writes on this post is owed to its agent: on a question once it closes, on a task at any point. */
const owesAnswer = (t = "posts") =>
  `(${t}.state IN ('needs-you', 'blocked') AND ${t}.resolved_at IS NOT NULL
    OR ${t}.state = 'todo' AND lower(${t}.agent) <> 'you')`;
/** The human wrote something on this post that its agent has neither read nor been sent. */
const HAS_UNHAD = `EXISTS (SELECT 1 FROM replies r
   WHERE r.post_id = posts.id AND r.source IN ('human', 'cli') AND r.had_at IS NULL)`;
/** `kindOf`, for the database. */
const IS_KIND: Record<PostKind, string> = {
  done: `state = 'done'`,
  answered: `(state IN ('needs-you', 'blocked', 'todo') AND resolved_at IS NOT NULL)`,
  progress: `state = 'working'`,
  notes: `state = 'note'`,
};
/** What SQLite takes a negative limit to mean. */
const NO_LIMIT = -1;
/** A handoff nobody finishes closes by itself after this long. */
const HANDOFF_DAYS = 14;

const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 3_600_000).toISOString();

function handoffOf(row: Record<string, unknown>): Handoff | null {
  if (row.state !== "note" || !row.to_target) return null;
  const text = (value: unknown) => (value ? String(value) : null);
  const wokenAt = text(row.woken_at);
  if (row.resolved_at) {
    const by = text(row.resolved_by);
    return by === "expired"
      ? { status: "expired", by: null, at: String(row.resolved_at), wokenAt }
      : { status: "done", by, at: String(row.resolved_at), wokenAt };
  }
  if (row.taken_at) return { status: "taken", by: text(row.taken_by), at: String(row.taken_at), wokenAt };
  // From before this was recorded
  if (row.taken_at === "") return null;
  return { status: "open", by: null, at: String(row.created_at), wokenAt };
}

export class BoardDb {
  readonly db: Database;
  /** Where pictures are kept. A board in memory has no folder and keeps them in the database. */
  private readonly imageFiles: ImageFiles | null = null;

  constructor(dbPath = defaultDbPath()) {
    if (dbPath !== ":memory:") {
      mkdirSync(path.dirname(dbPath), { recursive: true });
      this.imageFiles = new ImageFiles(path.join(path.dirname(dbPath), "images"));
    }
    this.db = new Database(dbPath, { create: true });
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec("PRAGMA busy_timeout = 3000;");
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS posts (
        id TEXT PRIMARY KEY,
        created_at TEXT NOT NULL,
        agent TEXT NOT NULL,
        source TEXT NOT NULL,
        host TEXT NOT NULL,
        repo TEXT,
        branch TEXT,
        topic TEXT,
        to_target TEXT,
        state TEXT NOT NULL,
        message TEXT NOT NULL,
        thread_id TEXT,
        choices_json TEXT,
        recommended TEXT,
        details TEXT,
        resolved_at TEXT,
        picked_up_at TEXT,
        nudged_at TEXT,
        delivery_claim TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_posts_created_at ON posts(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_posts_state_resolved ON posts(state, resolved_at);
      CREATE INDEX IF NOT EXISTS idx_posts_repo ON posts(repo);

      CREATE TABLE IF NOT EXISTS images (
        id TEXT PRIMARY KEY,
        created_at TEXT NOT NULL,
        mime TEXT NOT NULL,
        width INTEGER NOT NULL,
        height INTEGER NOT NULL,
        -- Empty when the picture is a file in the images folder
        data BLOB NOT NULL
      );
      CREATE TABLE IF NOT EXISTS image_scopes (
        image_id TEXT NOT NULL REFERENCES images(id) ON DELETE CASCADE,
        scope TEXT NOT NULL,
        PRIMARY KEY (image_id, scope)
      );
      CREATE TABLE IF NOT EXISTS replies (
        id TEXT PRIMARY KEY,
        post_id TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL,
        author TEXT NOT NULL,
        source TEXT NOT NULL,
        message TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_replies_post_id ON replies(post_id, created_at ASC);

      CREATE TABLE IF NOT EXISTS presence (
        key TEXT PRIMARY KEY,
        agent TEXT NOT NULL,
        source TEXT NOT NULL,
        host TEXT NOT NULL,
        repo TEXT,
        branch TEXT,
        topic TEXT,
        state TEXT NOT NULL,
        message TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        post_id TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_presence_updated_at ON presence(updated_at DESC);

      CREATE TABLE IF NOT EXISTS t3_nodes (
        host TEXT PRIMARY KEY,
        t3_url TEXT,
        relay_url TEXT,
        synced_at TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS notified_alerts (
        alert_key TEXT PRIMARY KEY,
        notified_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS dismissed_items (
        id TEXT PRIMARY KEY,
        dismissed_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS t3_sends (
        key TEXT PRIMARY KEY,
        card TEXT,
        message TEXT NOT NULL,
        sent_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      -- What is on its way to a T3 thread
      CREATE TABLE IF NOT EXISTS deliveries (
        post_id TEXT PRIMARY KEY REFERENCES posts(id) ON DELETE CASCADE,
        host TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        message TEXT,
        by_human INTEGER NOT NULL,
        fails INTEGER NOT NULL,
        next_at INTEGER,
        runs_json TEXT NOT NULL,
        gave_up_at TEXT
      );

      CREATE TABLE IF NOT EXISTS push_subscriptions (
        endpoint TEXT PRIMARY KEY,
        p256dh TEXT NOT NULL,
        auth TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS push_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        sent_at TEXT NOT NULL,
        alert_key TEXT,
        endpoint_host TEXT NOT NULL,
        status INTEGER,
        ok INTEGER NOT NULL,
        error TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_push_log_sent_at ON push_log(sent_at DESC);

      CREATE TABLE IF NOT EXISTS agent_hooks (
        agent TEXT PRIMARY KEY COLLATE NOCASE,
        url TEXT NOT NULL,
        secret TEXT,
        events_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_sent_at TEXT,
        last_status INTEGER,
        last_error TEXT
      );

      CREATE TABLE IF NOT EXISTS always_yes (
        repo TEXT NOT NULL COLLATE NOCASE,
        kind TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (repo, kind)
      );
    `);

    // Additive migrations for existing databases
    for (const sql of [
      `ALTER TABLE posts ADD COLUMN choices_json TEXT;`,
      `ALTER TABLE posts ADD COLUMN recommended TEXT;`,
      `ALTER TABLE posts ADD COLUMN to_target TEXT;`,
      `ALTER TABLE posts ADD COLUMN details TEXT;`,
      `ALTER TABLE posts ADD COLUMN multi_select INTEGER NOT NULL DEFAULT 0;`,
      `ALTER TABLE posts ADD COLUMN images_json TEXT;`,
      `ALTER TABLE posts ADD COLUMN action_url TEXT;`,
      `ALTER TABLE posts ADD COLUMN touches_json TEXT;`,
      `ALTER TABLE posts ADD COLUMN expires_at TEXT;`,
      `ALTER TABLE posts ADD COLUMN remind_at TEXT;`,
      `ALTER TABLE posts ADD COLUMN resolved_by TEXT;`,
      `ALTER TABLE posts ADD COLUMN replace_key TEXT;`,
      `ALTER TABLE posts ADD COLUMN rex_block TEXT;`,
      `ALTER TABLE posts ADD COLUMN rex_session TEXT;`,
      `ALTER TABLE presence ADD COLUMN rex_block TEXT;`,
      `ALTER TABLE presence ADD COLUMN rex_session TEXT;`,
      `ALTER TABLE presence ADD COLUMN thread_id TEXT;`,
      `ALTER TABLE presence ADD COLUMN thread_host TEXT;`,
      `ALTER TABLE posts ADD COLUMN nudged_at TEXT;`,
      `ALTER TABLE posts ADD COLUMN delivery_claim TEXT;`,
      `ALTER TABLE posts ADD COLUMN callback_url TEXT;`,
      `ALTER TABLE posts ADD COLUMN callback_secret TEXT;`,
      `ALTER TABLE posts ADD COLUMN scope TEXT;`,
      // Nobody recorded who saw these answers; '' means unknown
      `ALTER TABLE posts ADD COLUMN picked_up_at TEXT;
       UPDATE posts SET picked_up_at = '' WHERE resolved_at IS NOT NULL;`,
      `ALTER TABLE push_subscriptions ADD COLUMN show_question INTEGER NOT NULL DEFAULT 1;`,
      `ALTER TABLE push_subscriptions ADD COLUMN device TEXT;`,
      `ALTER TABLE push_subscriptions ADD COLUMN topic TEXT;`,
      `ALTER TABLE push_subscriptions ADD COLUMN sandbox INTEGER NOT NULL DEFAULT 0;`,
      `ALTER TABLE posts ADD COLUMN taken_by TEXT;`,
      `ALTER TABLE posts ADD COLUMN woken_at TEXT;`,
      `ALTER TABLE posts ADD COLUMN deferred_at TEXT;`,
      // This was only kept for a post as a whole. The last answer to a question is still owed if the
      // post says so. What was written on tasks never went anywhere, and is too late to send now
      `ALTER TABLE replies ADD COLUMN had_at TEXT;
       UPDATE replies SET had_at = '';
       UPDATE posts SET picked_up_at = ''
       WHERE state = 'todo' AND picked_up_at IS NULL
         AND EXISTS (SELECT 1 FROM replies r WHERE r.post_id = posts.id);
       UPDATE replies SET had_at = NULL WHERE rowid IN (
         SELECT max(r.rowid) FROM replies r JOIN posts p ON p.id = r.post_id
         WHERE ${owesAnswer("p")} AND p.picked_up_at IS NULL AND r.source IN ('human', 'cli')
         GROUP BY p.id);`,
      // Nobody recorded what became of these either, so old ones don't all come back as open
      `ALTER TABLE posts ADD COLUMN taken_at TEXT;
       UPDATE posts SET taken_at = ''
       WHERE to_target IS NOT NULL AND created_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-3 days');`,
    ]) {
      try {
        this.db.exec(sql);
      } catch {
        // Column already exists
      }
    }
    this.db.exec(`CREATE INDEX IF NOT EXISTS idx_posts_scope ON posts(scope);`);
  }

  createPost(input: CreatePostInput, fallbackHost: string): Post {
    const id = makeId("post");
    const createdAt = new Date().toISOString();
    const agent = (input.agent || "agent").trim().slice(0, 80);
    const source: PostSource = input.source || "http";
    const hostName = (input.host || fallbackHost).trim().slice(0, 80);
    const host = input.rexBlock ? hostName.toLowerCase() : hostName;
    const repo = normalizeRepo(input.repo);
    const branch = input.branch?.trim() || null;
    const topic = input.topic?.trim() || null;
    const to = input.to?.trim().replace(/^@/, "") || null;
    const state: WorkState = input.state || "note";
    const message = input.message.trim();
    const details = input.details?.trim() || null;
    const threadId = input.threadId?.trim() || null;
    const rexBlock = input.rexBlock?.trim() || null;
    const rexSession = input.rexSession?.trim() || null;
    const choices = Array.isArray(input.choices)
      ? input.choices
          .map((c) => String(c).trim())
          .filter(Boolean)
          .slice(0, 8)
      : [];
    const recommended = choices.find((c) => c === input.recommended?.trim()) ?? null;
    const choicesJson = choices.length > 0 ? JSON.stringify(choices) : null;
    const multiSelect = choices.length > 1 && input.multiSelect === true;
    const images = this.findImages(input.images ?? []);
    const actionUrl = webUrl(input.actionUrl);
    const touches = normalizeTouches(input.touches);
    const asks = state === "needs-you" || state === "blocked";
    const minutes = Number(input.expiresInMinutes);
    const expiresAt =
      asks && minutes > 0
        ? new Date(Date.parse(createdAt) + Math.min(minutes, 7 * 24 * 60) * 60_000).toISOString()
        : null;
    const replaceKey = input.replaceKey?.trim().slice(0, 120) || null;
    const checkedCallback = input.callbackUrl ? validateWebhookUrl(input.callbackUrl) : null;
    const callbackUrl = checkedCallback?.ok ? checkedCallback.url : null;
    const callbackSecret = callbackUrl ? input.callbackSecret?.trim() || null : null;
    const scope = input.scope?.trim().toLowerCase() || null;

    if (replaceKey) {
      // A monitor's last check gives way to its new one, unless someone answered it.
      // Scoped posts can only replace posts within the same scope.
      if (scope) {
        this.db
          .query(
            `DELETE FROM posts
             WHERE lower(agent) = lower(?1) AND replace_key = ?2
               AND rex_block IS ?3 AND (?3 IS NULL OR host = ?4)
               AND lower(scope) = ?5
               AND NOT EXISTS (SELECT 1 FROM replies r WHERE r.post_id = posts.id)
               AND NOT (state IN ('needs-you', 'blocked') AND resolved_at IS NULL)
               AND NOT (${IS_HANDOFF} AND resolved_at IS NULL AND coalesce(taken_at, '') <> '')`
          )
          .run(agent, replaceKey, rexBlock, host, scope);
      } else {
        this.db
          .query(
            `DELETE FROM posts
             WHERE lower(agent) = lower(?1) AND replace_key = ?2
               AND rex_block IS ?3 AND (?3 IS NULL OR host = ?4)
               AND NOT EXISTS (SELECT 1 FROM replies r WHERE r.post_id = posts.id)
               AND NOT (state IN ('needs-you', 'blocked') AND resolved_at IS NULL)
               AND NOT (${IS_HANDOFF} AND resolved_at IS NULL AND coalesce(taken_at, '') <> '')`
          )
          .run(agent, replaceKey, rexBlock, host);
      }
    }

    this.db
      .query(
        `INSERT INTO posts (id, created_at, agent, source, host, repo, branch, topic, to_target, state, message, thread_id, choices_json, recommended, details, multi_select, images_json, action_url, touches_json, expires_at, replace_key, callback_url, callback_secret, rex_block, rex_session, scope, resolved_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25, ?26, NULL)`
      )
      .run(
        id,
        createdAt,
        agent,
        source,
        host,
        repo,
        branch,
        topic,
        to,
        state,
        message,
        threadId,
        choicesJson,
        recommended,
        details,
        multiSelect ? 1 : 0,
        images.length > 0 ? JSON.stringify(images) : null,
        actionUrl,
        touches.length > 0 ? JSON.stringify(touches) : null,
        expiresAt,
        replaceKey,
        callbackUrl,
        callbackSecret,
        rexBlock,
        rexSession,
        scope
      );

    if (input.supersedes) {
      this.db
        .query(
          `UPDATE posts SET resolved_at = ?1, resolved_by = ?2
           WHERE id = ?3 AND lower(agent) = lower(?4) AND resolved_at IS NULL`
        )
        .run(createdAt, `replaced by ${id}`, input.supersedes.trim(), agent);
      this.db.query(`DELETE FROM presence WHERE post_id = ?1`).run(input.supersedes.trim());
    }

    this.prunePresence();

    // Scoped presence key prevents concurrent sessions on different branches/threads from clobbering each other
    const presenceKey = buildPresenceKey(agent, host, repo, branch, threadId, rexBlock);
    // One T3 thread is one session, whatever repo or branch it said it was on before
    let endedOwnRow = false;
    if (threadId && state !== "note") {
      const { changes } = this.db
        .query(
          `DELETE FROM presence
           WHERE thread_id = ?1 AND lower(agent) = lower(?2)
             AND (key <> ?3 OR (?4 = 'done' AND (?5 IS NULL OR topic IS NULL OR lower(topic) = lower(?5))))`
        )
        .run(threadId, agent, presenceKey, state, topic);
      endedOwnRow = state === "done" && changes > 0;
      // The same agent in the same place, before it said which thread it was in
      if (state !== "done" || endedOwnRow) {
        this.db
          .query(
            `DELETE FROM presence
             WHERE thread_id IS NULL AND rex_block IS NULL AND lower(agent) = lower(?1) AND host = ?2
               AND lower(repo) IS lower(?3) AND (branch IS ?4 OR branch IS NULL)`
          )
          .run(agent, host, repo, branch);
      }
    }
    if (state === "working" || state === "blocked" || state === "needs-you") {
      this.db
        .query(
          `INSERT INTO presence (key, agent, source, host, repo, branch, topic, state, message, updated_at, post_id, thread_id, thread_host, rex_block, rex_session)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, NULL, ?13, ?14)
           ON CONFLICT(key) DO UPDATE SET
             source = excluded.source,
             branch = excluded.branch,
             topic = excluded.topic,
             state = excluded.state,
             message = excluded.message,
             updated_at = excluded.updated_at,
             post_id = excluded.post_id,
             thread_id = excluded.thread_id,
             rex_block = excluded.rex_block,
             rex_session = excluded.rex_session,
             repo = excluded.repo,
             thread_host = NULL`
        )
        .run(presenceKey, agent, source, host, repo, branch, topic, state, message, createdAt, id, threadId, rexBlock, rexSession);
    } else if (state === "done") {
      const cleared = endedOwnRow ? null : this.clearPresence({
        key: presenceKey,
        agent,
        host: input.host ? host : null,
        repo,
        branch,
        threadId,
        rexBlock,
        topic,
        scope,
      });
      // A done for one task closes that task's questions, and leaves the agent's others open.
      // Scoped posts never close questions outside their scope.
      if (scope) {
        this.db
          .query(
            `UPDATE posts
             SET resolved_at = ?1, resolved_by = ?2
             WHERE agent = ?2
               AND rex_block IS ?8
               AND (lower(scope) = ?9 OR (scope IS NULL AND lower(host) = lower(?3)))
               AND ((?8 IS NOT NULL AND host = ?3) OR thread_id = ?6
                    OR (host = ?3 AND lower(repo) IS lower(?4) AND branch IS ?5
                        AND (?6 IS NULL OR thread_id IS NULL)))
               AND (?7 IS NULL OR topic IS NULL OR lower(topic) = lower(?7))
               AND state IN ('needs-you', 'blocked') AND resolved_at IS NULL`
          )
          .run(createdAt, agent, cleared?.host ?? host, repo, cleared ? cleared.branch : branch, threadId, topic, rexBlock, scope);
      } else {
        this.db
          .query(
            `UPDATE posts
             SET resolved_at = ?1, resolved_by = ?2
             WHERE agent = ?2
               AND rex_block IS ?8
               AND ((?8 IS NOT NULL AND host = ?3) OR thread_id = ?6
                    OR (host = ?3 AND lower(repo) IS lower(?4) AND branch IS ?5
                        AND (?6 IS NULL OR thread_id IS NULL)))
               AND (?7 IS NULL OR topic IS NULL OR lower(topic) = lower(?7))
               AND state IN ('needs-you', 'blocked') AND resolved_at IS NULL`
          )
          .run(createdAt, agent, cleared?.host ?? host, repo, cleared ? cleared.branch : branch, threadId, topic, rexBlock);
      }
    }

    return {
      id,
      createdAt,
      agent,
      source,
      host,
      repo,
      branch,
      topic,
      to,
      state,
      message,
      details,
      threadId,
      rexBlock,
      rexSession,
      choices,
      multiSelect,
      recommended,
      images,
      actionUrl,
      touches,
      expiresAt,
      resolvedBy: null,
      resolvedAt: null,
      pickup: null,
      nudgedAt: null,
      scope,
      handoff: state === "note" && to ? { status: "open", by: null, at: createdAt, wokenAt: null } : null,
      replies: [],
    };
  }

  /**
   * Clears the presence a "done" refers to. Agents often leave out the host or
   * branch they started with, so when there is no exact match but only one row
   * it could mean, that row is cleared. With several, guessing could hide
   * another live session, so none are.
   */
  private clearPresence(done: {
    key: string;
    agent: string;
    host: string | null;
    repo: string | null;
    branch: string | null;
    threadId: string | null;
    rexBlock: string | null;
    topic: string | null;
    scope?: string | null;
  }): { host: string; branch: string | null } | null {
    const take = (row: Record<string, unknown>) => {
      this.db.query(`DELETE FROM presence WHERE key = ?1`).run(String(row.key));
      return { host: String(row.host), branch: row.branch ? String(row.branch) : null };
    };
    // Finishing one task leaves the row for another one the agent is on
    const otherTask = (row: Record<string, unknown>) =>
      Boolean(done.topic && row.topic && String(row.topic).toLowerCase() !== done.topic.toLowerCase());
    const inSameScope = (row: Record<string, unknown>) => {
      if (!done.scope) return true;
      const post = this.getPost(String(row.post_id));
      if (post?.scope) return post.scope.toLowerCase() === done.scope.toLowerCase();
      return Boolean(done.host && String(row.host).toLowerCase() === done.host.toLowerCase());
    };

    const exact = this.db
      .query(`SELECT key, host, branch, topic, post_id FROM presence WHERE key = ?1`)
      .get(done.key) as Record<string, unknown> | null;
    if (exact) return otherTask(exact) || !inSameScope(exact) ? null : take(exact);

    if (done.rexBlock) return null;
    const candidates = this.listPresenceFor(done.agent, done.repo).filter(
      (r) =>
        !r.rex_block &&
        (!done.host || r.host === done.host) &&
        // Another thread's row is another session
        (!done.threadId || !r.thread_id) &&
        (!done.branch || !r.branch || r.branch === done.branch) &&
        !otherTask(r) &&
        inSameScope(r)
    );
    return candidates.length === 1 ? take(candidates[0]!) : null;
  }

  private listPresenceFor(agent: string, repo: string | null): Record<string, unknown>[] {
    return this.db
      .query(`SELECT * FROM presence WHERE lower(agent) = lower(?1) AND lower(repo) IS lower(?2)`)
      .all(agent, normalizeRepo(repo)) as Record<string, unknown>[];
  }

  /** Branches (or null) this agent is still shown as active on for a repo. */
  activeScopes(
    agent: string,
    repo: string | null,
    policy?: ScopePolicy
  ): Array<{ host: string; branch: string | null; topic: string | null }> {
    return this.listPresenceFor(agent, repo)
      .filter((r) => {
        if (!policy) return true;
        const post = this.getPost(String(r.post_id));
        return policy.allowsPresence(
          { host: String(r.host), repo: r.repo ? String(r.repo) : null },
          post
        );
      })
      .map((r) => ({
        host: String(r.host),
        branch: r.branch ? String(r.branch) : null,
        topic: r.topic ? String(r.topic) : null,
      }));
  }

  activeSessions(
    agent: string,
    repo: string,
    policy?: ScopePolicy
  ): Array<{ host: string; threadId: string | null }> {
    return this.listPresenceFor(agent, repo)
      .filter((r) => {
        if (r.rex_block) return false;
        if (!policy) return true;
        const post = this.getPost(String(r.post_id));
        return policy.allowsPresence(
          { host: String(r.host), repo: r.repo ? String(r.repo) : null },
          post
        );
      })
      .map((r) => ({
        host: String(r.host),
        threadId: r.thread_id ? String(r.thread_id) : null,
      }));
  }

  /**
   * Returns this agent's active `thread_id` on `host` + `repo` (narrowed by
   * `branch` when provided) only when there is exactly one distinct `thread_id`.
   */
  findUniqueSessionThreadId(
    agent: string,
    host: string,
    repo: string | null,
    branch: string | null
  ): string | null {
    const b = branch?.trim() || null;
    const rows = this.db
      .query(
        `SELECT DISTINCT thread_id FROM presence
         WHERE lower(agent) = lower(?1) AND host = ?2
           AND lower(repo) IS lower(?3) AND thread_id IS NOT NULL
           AND (?4 IS NULL OR branch = ?4)
         LIMIT 2`
      )
      .all(agent, host, normalizeRepo(repo), b) as Array<{ thread_id: string }>;
    return rows.length === 1 ? rows[0]!.thread_id : null;
  }

  /**
   * The agent's own posts that got a reply, or were closed, since it last
   * posted from the same place. Posting again is how an agent shows it moved on.
   * An answer it has already seen (picked up by a read or wait, or delivered to
   * its thread) isn't handed over again, nor a question it closed itself.
   */
  listAnsweredPosts(
    agent: string,
    opts: {
      repo?: string | null;
      host?: string | null;
      threadId?: string | null;
      rexBlock?: string | null;
      withinHours?: number;
      limit?: number;
      policy?: ScopePolicy;
    } = {}
  ): Post[] {
    const cutoff = new Date(Date.now() - (opts.withinHours ?? 48) * 3_600_000).toISOString();
    const scoped = opts.policy ? scopePostSql(opts.policy, "p") : null;
    const scopeClause = scoped ? `AND ${scoped.clause}` : "";
    const rows = this.db
      .query(
        `SELECT p.* FROM posts p
         WHERE lower(p.agent) = lower(?)
           AND (p.created_at >= ?
                -- Some wait on the human for days
                OR EXISTS (SELECT 1 FROM replies r
                           WHERE r.post_id = p.id AND r.source IN ('human', 'cli') AND r.created_at >= ?))
           AND (? IS NULL OR lower(p.repo) = lower(?))
           AND (? IS NULL OR p.host = ?)
           AND (? IS NULL OR p.thread_id IS NULL OR p.thread_id = ?)
           AND p.rex_block IS ? AND (? IS NULL OR ? IS NOT NULL)
           ${scopeClause}
           AND (
             max(
               coalesce((SELECT max(r.created_at) FROM replies r
                         WHERE r.post_id = p.id AND lower(r.author) <> lower(p.agent)), ''),
               CASE WHEN p.state IN ('needs-you', 'blocked', 'todo') THEN coalesce(p.resolved_at, '') ELSE '' END
             ) > (SELECT max(q.created_at) FROM posts q
                  WHERE lower(q.agent) = lower(p.agent) AND q.host = p.host AND q.repo IS p.repo AND q.rex_block IS p.rex_block)
             OR (
               ${owesAnswer("p")}
               AND p.picked_up_at IS NULL
               AND EXISTS (SELECT 1 FROM replies r WHERE r.post_id = p.id AND r.source IN ('human', 'cli'))
             )
           )
           AND (p.picked_up_at IS NULL OR p.picked_up_at = '')
           AND p.delivery_claim IS NULL
           AND NOT (lower(coalesce(p.resolved_by, '')) = lower(p.agent)
                    AND NOT EXISTS (SELECT 1 FROM replies r WHERE r.post_id = p.id AND lower(r.author) <> lower(p.agent)))
         ORDER BY p.created_at DESC LIMIT ?`
      )
      .all(
        agent,
        cutoff,
        cutoff,
        normalizeRepo(opts.repo),
        normalizeRepo(opts.repo),
        opts.host ?? null,
        opts.host ?? null,
        opts.threadId ?? null,
        opts.threadId ?? null,
        opts.rexBlock ?? null,
        opts.rexBlock ?? null,
        opts.host ?? null,
        ...(scoped ? scoped.params : []),
        opts.limit ?? 10
      ) as Record<
      string,
      unknown
    >[];
    const replies = this.listRepliesForPosts(rows.map((r) => String(r.id)));
    const posts = rows.map((r) => this.mapPost(r, replies.get(String(r.id)) || []));
    return opts.policy ? posts.filter((p) => opts.policy!.allowsPost(p)) : posts;
  }

  /** What the human wrote on a post that its agent has not had yet, oldest first. */
  listUnhad(postId: string): Reply[] {
    const rows = this.db
      .query(
        `SELECT id FROM replies
         WHERE post_id = ?1 AND source IN ('human', 'cli') AND had_at IS NULL`
      )
      .all(postId) as { id: string }[];
    const unhad = new Set(rows.map((r) => r.id));
    return (this.listRepliesForPosts([postId]).get(postId) ?? []).filter((r) => unhad.has(r.id));
  }

  /**
   * The asker has seen what the human wrote on these, except for `unshown`: replies on their way to
   * it that a read leaves out. Returns whether that was news.
   */
  markPickedUp(postIds: string[], unshown: string[] = []): boolean {
    if (postIds.length === 0) return false;
    this.db
      .query(
        `UPDATE replies SET had_at = ?1
         WHERE post_id IN (SELECT value FROM json_each(?2)) AND source IN ('human', 'cli') AND had_at IS NULL
           AND id NOT IN (SELECT value FROM json_each(?3))`
      )
      .run(new Date().toISOString(), JSON.stringify(postIds), JSON.stringify(unshown));
    return this.settlePickup(postIds);
  }

  /** A post is picked up once its agent has had everything the human wrote on it. Returns whether any now is. */
  private settlePickup(postIds: string[]): boolean {
    const { changes } = this.db
      .query(
        `UPDATE posts SET picked_up_at = ?1
         WHERE id IN (SELECT value FROM json_each(?2)) AND picked_up_at IS NULL
           AND ${owesAnswer()}
           AND EXISTS (SELECT 1 FROM replies r WHERE r.post_id = posts.id AND r.source IN ('human', 'cli'))
           AND NOT ${HAS_UNHAD}`
      )
      .run(new Date().toISOString(), JSON.stringify(postIds));
    return changes > 0;
  }

  /**
   * Claims a waiting answer before sending it, so concurrent reads or posts
   * don't hand over the same answer while the send is in flight.
   */
  claimDelivery(postId: string, replyId: string): string | null {
    const claim = makeId("clm");
    const { changes } = this.db
      .query(
        `UPDATE posts SET delivery_claim = ?1
         WHERE id = ?2
           AND picked_up_at IS NULL
           AND nudged_at IS NULL
           AND delivery_claim IS NULL
           AND ${owesAnswer()}
           AND EXISTS (
             SELECT 1 FROM replies r
             WHERE r.id = ?3 AND r.post_id = posts.id AND r.source IN ('human', 'cli')
           )
           AND NOT EXISTS (
             SELECT 1 FROM replies r
             WHERE r.post_id = posts.id AND r.source IN ('human', 'cli') AND r.had_at IS NULL
               AND r.rowid > (SELECT rowid FROM replies WHERE id = ?3)
           )`
      )
      .run(claim, postId, replyId);
    return changes > 0 ? claim : null;
  }

  /** Releases an in-flight delivery claim if the send failed and nothing superseded it. */
  releaseDeliveryClaim(postId: string, claim: string): boolean {
    const { changes } = this.db
      .query(`UPDATE posts SET delivery_claim = NULL WHERE id = ?1 AND delivery_claim = ?2`)
      .run(postId, claim);
    return changes > 0;
  }

  /** Clears stale in-flight delivery claims left behind by a previous process. What T3 has keeps its own. */
  clearDeliveryClaims(): void {
    this.db
      .query(
        `UPDATE posts SET delivery_claim = NULL
         WHERE delivery_claim IS NOT NULL
           AND id NOT IN (SELECT post_id FROM deliveries WHERE runs_json <> '[]')`
      )
      .run();
  }

  listDeliveries(): Delivery[] {
    const rows = this.db.query(`SELECT * FROM deliveries ORDER BY next_at, rowid`).all() as Record<string, unknown>[];
    return rows.map((r) => ({
      postId: String(r.post_id),
      host: String(r.host),
      threadId: String(r.thread_id),
      message: r.message === null ? null : String(r.message),
      byHuman: r.by_human === 1,
      fails: Number(r.fails),
      nextAt: r.next_at === null ? null : Number(r.next_at),
      runs: JSON.parse(String(r.runs_json)),
      gaveUpAt: r.gave_up_at === null ? null : String(r.gave_up_at),
    }));
  }

  getDelivery(postId: string): Delivery | null {
    return this.listDeliveries().find((d) => d.postId === postId) ?? null;
  }

  saveDelivery(d: Delivery): void {
    this.db
      .query(
        `INSERT INTO deliveries (post_id, host, thread_id, message, by_human, fails, next_at, runs_json, gave_up_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
         ON CONFLICT(post_id) DO UPDATE SET
           host = excluded.host, thread_id = excluded.thread_id, message = excluded.message,
           by_human = excluded.by_human, fails = excluded.fails, next_at = excluded.next_at,
           runs_json = excluded.runs_json, gave_up_at = excluded.gave_up_at`
      )
      .run(d.postId, d.host, d.threadId, d.message, d.byHuman ? 1 : 0, d.fails, d.nextAt, JSON.stringify(d.runs), d.gaveUpAt);
  }

  dropDelivery(postId: string): void {
    this.db.query(`DELETE FROM deliveries WHERE post_id = ?1`).run(postId);
  }

  /**
   * The destination accepted these replies, so the agent's next read or post won't show them again.
   * The post counts as picked up unless the human has since said something else. `hadAt` is when the
   * agent turned out to have them. Without it nobody knows more than that they were sent.
   */
  markNudged(
    postId: string,
    replyIds: string[],
    claim?: string,
    sentAt = new Date().toISOString(),
    hadAt = sentAt
  ): void {
    this.db
      .query(
        `UPDATE replies SET had_at = ?1
         WHERE post_id = ?2 AND id IN (SELECT value FROM json_each(?3))`
      )
      .run(hadAt, postId, JSON.stringify(replyIds));
    if (claim) this.releaseDeliveryClaim(postId, claim);
    this.db
      .query(
        `UPDATE posts SET nudged_at = ?1, picked_up_at = coalesce(picked_up_at, ?3)
         WHERE id = ?2 AND NOT ${HAS_UNHAD}`
      )
      .run(sentAt, postId, hadAt);
  }

  /**
   * If a T3 thread's run fails immediately after Bodo nudged a human answer into it,
   * the agent never processed that answer. Clear `nudged_at` and `picked_up_at` (only
   * when `picked_up_at` came from that nudge itself) so the UI can flag it for retry
   * and the agent's next `bodo_read` / `bodo_post` hands the answer over again.
   */
  reopenFailedDelivery(threadId: string, failedAt: string, windowMs?: number): string[] {
    const rows = this.db
      .query(
        `SELECT id, nudged_at
         FROM posts
         WHERE thread_id = ?1
           AND ${owesAnswer()}
           AND nudged_at IS NOT NULL
           AND picked_up_at = nudged_at`
      )
      .all(threadId) as { id: string; nudged_at: string }[];

    const reopened: string[] = [];
    for (const row of rows) {
      if (failedAfter(row.nudged_at, failedAt, windowMs)) {
        const { changes } = this.db
          .query(
            `UPDATE posts
             SET nudged_at = NULL, picked_up_at = NULL
             WHERE id = ?1 AND nudged_at = ?2 AND picked_up_at = ?2`
          )
          .run(row.id, row.nudged_at);
        if (changes === 0) continue;
        this.db.query(`UPDATE replies SET had_at = NULL WHERE post_id = ?1 AND had_at = ?2`).run(row.id, row.nudged_at);
        reopened.push(row.id);
      }
    }
    return reopened;
  }

  getPost(postId: string): Post | null {
    const row = this.db
      .query(`SELECT * FROM posts WHERE id = ?1`)
      .get(postId) as Record<string, unknown> | null;
    if (!row) return null;
    const replies = this.listRepliesForPosts([postId]).get(postId) || [];
    return this.mapPost(row, replies);
  }

  listPosts(opts?: {
    limit?: number;
    repo?: string;
    host?: string;
    state?: WorkState;
    source?: PostSource;
    since?: string;
    forTarget?: string;
    policy?: ScopePolicy;
  }): Post[] {
    const limit = Math.min(Math.max(opts?.limit ?? 60, 1), 200);
    const clauses: string[] = [];
    const params: (string | number)[] = [];

    if (opts?.repo) {
      clauses.push(`lower(repo) = lower(?)`);
      params.push(normalizeRepo(opts.repo) ?? opts.repo);
    }
    if (opts?.host) {
      clauses.push(`host = ?`);
      params.push(opts.host);
    }
    if (opts?.state) {
      clauses.push(`state = ?`);
      params.push(opts.state);
    }
    if (opts?.source) {
      clauses.push(`source = ?`);
      params.push(opts.source);
    }
    if (opts?.since) {
      clauses.push(`created_at > ?`);
      params.push(opts.since);
    }
    if (opts?.forTarget) {
      clauses.push(`lower(to_target) = lower(?)`);
      params.push(opts.forTarget.replace(/^@/, ""));
    }
    if (opts?.policy) {
      const scoped = scopePostSql(opts.policy);
      clauses.push(scoped.clause);
      params.push(...scoped.params);
    }

    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .query(`SELECT * FROM posts ${where} ORDER BY created_at DESC, rowid DESC LIMIT ?`)
      .all(...params, limit) as Record<string, unknown>[];

    const ids = rows.map((r) => String(r.id));
    const repliesByPost = this.listRepliesForPosts(ids);
    const posts = rows.map((r) => this.mapPost(r, repliesByPost.get(String(r.id)) || []));
    return opts?.policy ? posts.filter((p) => opts.policy!.allowsPost(p)) : posts;
  }

  /**
   * Every stored post with all of `words` in it or in its replies, newest first. `next` picks up
   * after the last one, and is null when there are no more.
   */
  pagePosts(opts: {
    words: string[];
    repo?: string;
    kind?: PostKind;
    limit?: number;
    cursor?: string;
    policy?: ScopePolicy;
  }): { posts: Post[]; next: string | null } {
    const limit = Math.min(Math.max(Math.trunc(opts.limit || 60), 1), 100);
    const clauses: string[] = [];
    const params: string[] = [];
    for (const word of opts.words) {
      const pattern = containsPattern(word);
      clauses.push(
        `(${SEARCHED} GLOB ? OR EXISTS (
           SELECT 1 FROM replies r WHERE r.post_id = posts.id AND r.author || char(10) || r.message GLOB ?))`
      );
      params.push(pattern, pattern);
    }
    if (opts.repo) {
      clauses.push(`lower(repo) = lower(?)`);
      params.push(normalizeRepo(opts.repo) ?? opts.repo);
    }
    if (opts.kind) clauses.push(IS_KIND[opts.kind]);
    if (opts.cursor) {
      const at = opts.cursor.indexOf(",");
      clauses.push(`(created_at, id) < (?, ?)`);
      params.push(opts.cursor.slice(0, at), opts.cursor.slice(at + 1));
    }
    // One more than asked for, to know whether there are any
    const found = this.queryPosts(
      clauses.length ? clauses.join(" AND ") : "1",
      params,
      `created_at DESC, id DESC`,
      limit + 1,
      opts.policy
    );
    const posts = found.slice(0, limit);
    return { posts, next: found.length > limit ? searchCursor(posts.at(-1)!) : null };
  }

  /**
   * What is waiting for an agent: notes left for it until they are done, results until it has seen
   * them, and questions sent its way, with the answer for a day after.
   */
  listDirected(agent: string, opts: { since?: string; limit?: number; policy?: ScopePolicy } = {}): Post[] {
    return this.queryPosts(
      `lower(to_target) = lower(?) AND (? IS NULL OR created_at > ?)
       AND CASE state
         WHEN 'note' THEN resolved_at IS NULL AND taken_at IS NOT ''
         WHEN 'done' THEN resolved_at IS NULL AND taken_at IS NULL AND created_at > ?
         WHEN 'working' THEN created_at > ?
         ELSE resolved_at IS NULL OR resolved_at > ? END`,
      [agent.replace(/^@/, ""), opts.since ?? null, opts.since ?? null, daysAgo(7), daysAgo(1), daysAgo(1)],
      `created_at DESC, rowid DESC`,
      opts.limit ?? 10,
      opts.policy
    );
  }

  /** Notes agents left for each other: unfinished first, then those finished in the last day. */
  listHandoffs(opts: { from?: string; repo?: string; limit?: number; policy?: ScopePolicy } = {}): Post[] {
    const from = opts.from?.replace(/^@/, "") ?? null;
    const repo = normalizeRepo(opts.repo);
    return this.queryPosts(
      `${IS_HANDOFF} AND taken_at IS NOT '' AND (resolved_at IS NULL OR resolved_at > ?)
       AND (? IS NULL OR lower(agent) = lower(?)) AND (? IS NULL OR lower(repo) = lower(?))`,
      [daysAgo(1), from, from, repo, repo],
      `resolved_at IS NOT NULL, created_at DESC, rowid DESC`,
      opts.limit ?? 10,
      opts.policy
    );
  }

  private queryPosts(
    where: string,
    params: (string | null)[],
    order: string,
    limit: number,
    policy?: ScopePolicy
  ): Post[] {
    const scoped = policy ? scopePostSql(policy) : null;
    const rows = this.db
      .query(`SELECT * FROM posts WHERE ${where} ${scoped ? `AND ${scoped.clause}` : ""} ORDER BY ${order} LIMIT ?`)
      .all(...params, ...(scoped ? scoped.params : []), limit) as Record<string, unknown>[];
    const replies = this.listRepliesForPosts(rows.map((r) => String(r.id)));
    const posts = rows.map((r) => this.mapPost(r, replies.get(String(r.id)) || []));
    return policy ? posts.filter((p) => policy.allowsPost(p)) : posts;
  }

  /** Marks a handoff as somebody's. `won` is false when it was already taken or closed. */
  takeHandoff(postId: string, by: string): { post: Post; won: boolean } | null {
    const { changes } = this.db
      .query(
        `UPDATE posts SET taken_at = ?1, taken_by = ?2
         WHERE id = ?3 AND ${IS_HANDOFF} AND resolved_at IS NULL AND (taken_at IS NULL OR taken_at = '')`
      )
      .run(new Date().toISOString(), by.trim().slice(0, 80), postId);
    const post = this.getPost(postId);
    return post?.handoff ? { post, won: changes > 0 } : null;
  }

  /** The agent a post is for was told about it. A result needs nothing more than that. */
  markWoken(postId: string): void {
    const now = new Date().toISOString();
    this.db.query(`UPDATE posts SET woken_at = ?1 WHERE id = ?2`).run(now, postId);
    this.markResultsSeen([postId], now);
  }

  /** It wasn't told after all: the run that was to tell it failed. */
  unmarkWoken(postId: string): void {
    this.db
      .query(
        `UPDATE posts SET woken_at = NULL, taken_at = CASE WHEN taken_at = woken_at THEN NULL ELSE taken_at END
         WHERE id = ?1`
      )
      .run(postId);
  }

  /** Records that the agent a finished update was for has seen it. */
  markResultsSeen(postIds: string[], at = new Date().toISOString()): void {
    if (postIds.length === 0) return;
    this.db
      .query(
        `UPDATE posts SET taken_at = ?1
         WHERE id IN (SELECT value FROM json_each(?2))
           AND state = 'done' AND to_target IS NOT NULL AND taken_at IS NULL`
      )
      .run(at, JSON.stringify(postIds));
  }

  /** T3 threads an agent has posted from since `since`, the latest first. */
  listAgentSessions(agent: string, since: string): AgentSession[] {
    const rows = this.db
      .query(
        `SELECT thread_id, host, repo, scope, max(created_at) AS last_at,
                (SELECT min(q.created_at) FROM posts q
                 WHERE q.thread_id = p.thread_id AND lower(q.agent) = lower(p.agent)) AS first_at
         FROM posts p
         WHERE lower(agent) = lower(?1) AND thread_id IS NOT NULL AND created_at > ?2
         GROUP BY thread_id ORDER BY last_at DESC`
      )
      .all(agent, since) as Array<Record<string, string | null>>;
    return rows.map((r) => ({
      threadId: r.thread_id!,
      host: r.host!,
      repo: r.repo,
      scope: r.scope,
      firstAt: r.first_at!,
      lastAt: r.last_at!,
    }));
  }

  /** Where an agent last posted from. Its older T3 threads say nothing once it has moved elsewhere. */
  lastPostedFrom(agent: string): "t3" | "rex" | "elsewhere" | null {
    const row = this.db
      .query(
        `SELECT thread_id, rex_block FROM posts WHERE lower(agent) = lower(?1) ORDER BY created_at DESC, rowid DESC LIMIT 1`
      )
      .get(agent) as { thread_id: string | null; rex_block: string | null } | null;
    if (!row) return null;
    return row.rex_block ? "rex" : row.thread_id ? "t3" : "elsewhere";
  }

  /** Who has posted from a T3 thread since `since`, the latest first, and how often. */
  listThreadAgents(threadId: string, since: string): { agent: string; posts: number }[] {
    return this.db
      .query(
        `SELECT agent, count(*) AS posts FROM posts WHERE thread_id = ?1 AND created_at > ?2
         GROUP BY lower(agent) ORDER BY max(created_at) DESC, max(rowid) DESC`
      )
      .all(threadId, since) as { agent: string; posts: number }[];
  }

  /** How many notes and results `from` left for `to` since `since`. */
  countDirected(from: string, to: string, since: string): number {
    const row = this.db
      .query(
        `SELECT count(*) AS n FROM posts
         WHERE lower(agent) = lower(?1) AND lower(to_target) = lower(?2) AND state IN ('note', 'done') AND created_at > ?3`
      )
      .get(from, to, since) as { n: number };
    return row.n;
  }

  /** Whether a post with this key would replace a handoff still waiting for the same agent, that it has had. */
  hasWaitingHandoff(from: string, to: string, replaceKey: string): boolean {
    return Boolean(
      this.db
        .query(
          `SELECT 1 FROM posts
           WHERE lower(agent) = lower(?1) AND lower(to_target) = lower(?2) AND replace_key = ?3
             AND ${IS_HANDOFF} AND resolved_at IS NULL AND taken_at IS NULL
             AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.post_id = posts.id AND d.fails > 0) LIMIT 1`
        )
        .get(from, to, replaceKey)
    );
  }

  /** Open questions, every one: a limit would drop those that have waited longest. */
  listUnresolvedAttentionPosts(policy?: ScopePolicy): Post[] {
    const where = `state IN ('needs-you', 'blocked') AND resolved_at IS NULL`;
    return this.queryPosts(where, [], `created_at DESC, rowid DESC`, NO_LIMIT, policy);
  }

  /** Open tasks for the human (state = 'todo'), every one. */
  listOpenTodos(policy?: ScopePolicy): Post[] {
    return this.queryPosts(`state = 'todo' AND resolved_at IS NULL`, [], `created_at DESC, rowid DESC`, NO_LIMIT, policy);
  }

  /**
   * What the human wrote in the last day that its agent hasn't had, and what the hub stopped trying
   * to send. The browser shows it once it is overdue.
   */
  listUndelivered(policy?: ScopePolicy): Post[] {
    return this.queryPosts(
      `${owesAnswer()} AND picked_up_at IS NULL AND nudged_at IS NULL AND ${HAS_UNHAD}
       AND (CASE state
         WHEN 'todo' THEN (SELECT max(r.created_at) FROM replies r WHERE r.post_id = posts.id AND r.source IN ('human', 'cli'))
         ELSE resolved_at END > ?
         OR id IN (SELECT post_id FROM deliveries WHERE gave_up_at IS NOT NULL))`,
      [daysAgo(1)],
      `created_at DESC, rowid DESC`,
      NO_LIMIT,
      policy
    );
  }

  /** Saves an open question or blocker for later, without buzzing. One that was closed meanwhile stays closed. */
  convertToTodo(postId: string): Post | null {
    const res = this.db
      .query(
        `UPDATE posts SET state = 'todo',
           deferred_at = CASE WHEN state = 'todo' THEN deferred_at ELSE ?2 END
         WHERE id = ?1 AND state IN ('needs-you', 'blocked', 'todo') AND resolved_at IS NULL`
      )
      .run(postId, new Date().toISOString());
    if (res.changes === 0) {
      const post = this.getPost(postId);
      return post?.resolvedAt ? post : null;
    }
    // It may have read what was written on it while it was still an open question
    this.settlePickup([postId]);
    this.db.query(`DELETE FROM presence WHERE post_id = ?1`).run(postId);
    return this.getPost(postId);
  }

  /** Latest resolution timestamp per thread for recently resolved attention posts. */
  listLatestResolvedAttentionByThread(withinHours = 8): Map<string, string> {
    const cutoff = new Date(Date.now() - withinHours * 3_600_000).toISOString();
    const rows = this.db
      .query(
        `SELECT thread_id, max(resolved_at) AS resolved_at
         FROM posts
         WHERE state IN ('needs-you', 'blocked')
           AND resolved_at IS NOT NULL
           AND thread_id IS NOT NULL
           AND resolved_at >= ?1
         GROUP BY thread_id`
      )
      .all(cutoff) as Array<{ thread_id: string; resolved_at: string }>;
    return new Map(rows.map((r) => [r.thread_id, r.resolved_at]));
  }

  resolvePost(postId: string, by: string | null = null): Post | null {
    // Whoever finished a handoff first is who finished it
    const existing = this.getPost(postId);
    if (existing?.handoff && existing.resolvedAt) return existing;
    const now = new Date().toISOString();
    const res = this.db
      .query(`UPDATE posts SET resolved_at = ?1, resolved_by = ?3 WHERE id = ?2`)
      .run(now, postId, by);
    if (res.changes === 0) return null;
    // It may have read what was written on it while it was still an open question
    this.settlePickup([postId]);
    this.db.query(`DELETE FROM presence WHERE post_id = ?1`).run(postId);
    return this.getPost(postId);
  }

  /** Whether this very reply is already stored, when a browser that never heard back sends it again. */
  hasReply(id: string): boolean {
    return Boolean(this.db.query(`SELECT 1 FROM replies WHERE id = ?1`).get(id));
  }

  /** The last thing the human wrote on a post, by the order it came in rather than by the clock. */
  lastByHuman(postId: string): { id: string; author: string; message: string } | null {
    return this.db
      .query(
        `SELECT id, author, message FROM replies
         WHERE post_id = ?1 AND source IN ('human', 'cli') ORDER BY rowid DESC LIMIT 1`
      )
      .get(postId) as { id: string; author: string; message: string } | null;
  }

  /** Keeps what a browser sent to T3 for a day, by the key it gave the tap. `card` is what it answered. */
  recordT3Send(send: { key: string; card: string | null; message: string }): void {
    this.db.query(`DELETE FROM t3_sends WHERE sent_at < ?1`).run(daysAgo(1));
    this.db
      .query(`INSERT OR REPLACE INTO t3_sends (key, card, message, sent_at) VALUES (?1, ?2, ?3, ?4)`)
      .run(send.key, send.card, send.message, new Date().toISOString());
  }

  hasT3Send(key: string): boolean {
    return Boolean(this.db.query(`SELECT 1 FROM t3_sends WHERE key = ?1`).get(key));
  }

  lastT3Send(card: string): { key: string; message: string } | null {
    return this.db
      .query(`SELECT key, message FROM t3_sends WHERE card = ?1 ORDER BY rowid DESC LIMIT 1`)
      .get(card) as { key: string; message: string } | null;
  }

  createReply(
    input: CreateReplyInput,
    opts?: { keepWorking?: boolean }
  ): { reply: Reply; post: Post } | null {
    const existing = this.getPost(input.postId);
    if (!existing) return null;

    const id = input.id ?? makeId("rep");
    const createdAt = new Date().toISOString();
    const author = (input.author || "human").trim().slice(0, 80);
    const source: PostSource = input.source || "human";
    const message = input.message.trim();

    this.db
      .query(
        `INSERT INTO replies (id, post_id, created_at, author, source, message)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)`
      )
      .run(id, input.postId, createdAt, author, source, message);

    const isAttention = existing.state === "needs-you" || existing.state === "blocked";
    const byHuman = source === "human" || source === "cli";
    const shouldResolve = input.resolve === true || (input.resolve !== false && isAttention && byHuman);

    if (shouldResolve && isAttention) {
      this.db
        .query(
          `UPDATE posts SET resolved_at = ?1, resolved_by = ?4,
             picked_up_at = CASE WHEN ?3 THEN NULL ELSE picked_up_at END,
             nudged_at = CASE WHEN ?3 THEN NULL ELSE nudged_at END,
             delivery_claim = CASE WHEN ?3 THEN NULL ELSE delivery_claim END
           WHERE id = ?2`
        )
        // A second answer hasn't been seen, even if the first was
        .run(createdAt, input.postId, byHuman, author);
      // Transition presence back to working only if a live session/waiter/webhook can resume;
      // otherwise clear presence so one-shot scripts don't linger in "In progress".
      if (opts?.keepWorking !== false) {
        this.db
          .query(`UPDATE presence SET state = 'working', updated_at = ?1 WHERE post_id = ?2`)
          .run(createdAt, input.postId);
      } else {
        this.db.query(`DELETE FROM presence WHERE post_id = ?1`).run(input.postId);
      }
    } else if (existing.state === "todo" && byHuman) {
      // Its agent hasn't seen this, even if it saw what was said before
      this.db
        .query(`UPDATE posts SET picked_up_at = NULL, nudged_at = NULL, delivery_claim = NULL WHERE id = ?1`)
        .run(input.postId);
      // A saved question is over once it is answered. Any other task stays until the human finishes it
      if (input.resolve ?? existing.deferred) this.resolvePost(input.postId, author);
    } else if (input.resolve === true && (existing.handoff || (existing.state === "todo" && author.toLowerCase() === existing.agent.toLowerCase()))) {
      // Whoever left a task can also call it off
      this.resolvePost(input.postId, author);
    }

    const updated = this.getPost(input.postId)!;
    return {
      reply: { id, postId: input.postId, createdAt, author, source, message },
      post: updated,
    };
  }

  /** Rows long past showing. One whose thread is running on a joined machine ends with that thread. */
  private prunePresence(): void {
    const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();
    this.db
      .query(
        `DELETE FROM presence
         WHERE updated_at < ?1
            OR (state = 'working' AND thread_host IS NULL AND updated_at < ?2)`
      )
      // Answering a question older than a day shouldn't bring its agent back
      .run(hoursAgo(24), hoursAgo(2));
  }

  /**
   * Ends rows whose T3 thread has stopped. A thread this machine has never
   * listed may belong to a T3 we can't see, so it is left alone.
   * Open questions stay: they outlive the thread that asked.
   */
  syncThreadPresence(host: string, liveThreadIds: string[], stoppedThreadIds: string[] = []): void {
    this.prunePresence();
    const live = JSON.stringify(liveThreadIds);
    // It may have posted, or been answered, moments before T3 shows it running
    this.db
      .query(
        `DELETE FROM presence
         WHERE state = 'working' AND updated_at < ?1
           AND thread_id IN (SELECT value FROM json_each(?2))`
      )
      .run(new Date(Date.now() - 2 * 60_000).toISOString(), JSON.stringify(stoppedThreadIds));
    this.db
      .query(
        `UPDATE presence SET thread_host = ?1
         WHERE thread_id IN (SELECT value FROM json_each(?2)) AND thread_host IS NOT ?1`
      )
      .run(host, live);
    this.db
      .query(
        `DELETE FROM presence
         WHERE thread_host = ?1 AND state = 'working'
           AND thread_id NOT IN (SELECT value FROM json_each(?2))`
      )
      .run(host, live);
  }

  listActivePresence(ttlMinutes = 45): AgentPresence[] {
    const cutoff = new Date(Date.now() - ttlMinutes * 60 * 1000).toISOString();
    const rows = this.db
      .query(
        `SELECT * FROM presence WHERE updated_at >= ?1 ORDER BY updated_at DESC LIMIT 50`
      )
      .all(cutoff) as Record<string, unknown>[];

    return rows.map((r) => ({
      key: String(r.key),
      agent: String(r.agent),
      source: String(r.source) as PostSource,
      host: String(r.host),
      repo: r.repo ? String(r.repo) : null,
      branch: r.branch ? String(r.branch) : null,
      topic: r.topic ? String(r.topic) : null,
      state: String(r.state) as WorkState,
      message: String(r.message),
      updatedAt: String(r.updated_at),
      postId: String(r.post_id),
      threadId: r.thread_id ? String(r.thread_id) : null,
      rexBlock: r.rex_block ? String(r.rex_block) : null,
      rexSession: r.rex_session ? String(r.rex_session) : null,
      threadHost: r.thread_host ? String(r.thread_host) : null,
      quiet: false,
    }));
  }

  upsertT3Node(payload: T3NodeSyncPayload): StoredT3Node {
    const syncedAt = new Date().toISOString();
    this.db
      .query(
        `INSERT INTO t3_nodes (host, t3_url, relay_url, synced_at, payload_json)
         VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(host) DO UPDATE SET
           t3_url = excluded.t3_url,
           relay_url = excluded.relay_url,
           synced_at = excluded.synced_at,
           payload_json = excluded.payload_json`
      )
      .run(
        payload.host,
        payload.t3Url,
        payload.relayUrl,
        syncedAt,
        JSON.stringify(payload)
      );
    return {
      host: payload.host,
      t3Url: payload.t3Url,
      relayUrl: payload.relayUrl,
      syncedAt,
      payload,
    };
  }

  listT3Nodes(): StoredT3Node[] {
    const rows = this.db
      .query(`SELECT * FROM t3_nodes ORDER BY host ASC`)
      .all() as Record<string, unknown>[];
    return rows.map((r) => ({
      host: String(r.host),
      t3Url: r.t3_url ? String(r.t3_url) : null,
      relayUrl: r.relay_url ? String(r.relay_url) : null,
      syncedAt: String(r.synced_at),
      payload: JSON.parse(String(r.payload_json)) as T3NodeSyncPayload,
    }));
  }

  getT3Node(host: string): StoredT3Node | null {
    const row = this.db
      .query(`SELECT * FROM t3_nodes WHERE host = ?1`)
      .get(host) as Record<string, unknown> | null;
    if (!row) return null;
    return {
      host: String(row.host),
      t3Url: row.t3_url ? String(row.t3_url) : null,
      relayUrl: row.relay_url ? String(row.relay_url) : null,
      syncedAt: String(row.synced_at),
      payload: JSON.parse(String(row.payload_json)) as T3NodeSyncPayload,
    };
  }

  markAlertNotified(alertKey: string): boolean {
    const now = new Date().toISOString();
    const res = this.db
      .query(
        `INSERT OR IGNORE INTO notified_alerts (alert_key, notified_at) VALUES (?1, ?2)`
      )
      .run(alertKey, now);
    return res.changes > 0;
  }

  /**
   * Records a rate-limited alert key (persisted in SQLite so cooldowns survive restarts).
   * Returns true if `alertKey` has not been notified within `cooldownMs`, updating `notified_at`.
   */
  markAlertNotifiedWithCooldown(alertKey: string, cooldownMs: number): boolean {
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    if (cooldownMs <= 0) {
      this.db
        .query(
          `INSERT INTO notified_alerts (alert_key, notified_at) VALUES (?1, ?2)
           ON CONFLICT(alert_key) DO UPDATE SET notified_at = excluded.notified_at`
        )
        .run(alertKey, now);
      return true;
    }
    const cutoff = new Date(nowMs - cooldownMs).toISOString();
    const res = this.db
      .query(
        `INSERT INTO notified_alerts (alert_key, notified_at) VALUES (?1, ?2)
         ON CONFLICT(alert_key) DO UPDATE SET notified_at = excluded.notified_at
         WHERE notified_alerts.notified_at <= ?3`
      )
      .run(alertKey, now, cutoff);
    return res.changes > 0;
  }

  getSetting(key: string): string | null {
    const row = this.db.query(`SELECT value FROM settings WHERE key = ?1`).get(key) as {
      value: string;
    } | null;
    return row?.value ?? null;
  }

  setSetting(key: string, value: string): void {
    this.db
      .query(
        `INSERT INTO settings (key, value) VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`
      )
      .run(key, value);
  }

  listPushSubscriptions(): PushSubscriptionKeys[] {
    const rows = this.db
      .query(`SELECT endpoint, p256dh, auth, show_question, device, topic, sandbox FROM push_subscriptions`)
      .all() as Array<Omit<PushSubscriptionKeys, "sandbox"> & { show_question: number; sandbox: number }>;
    return rows.map(({ show_question, sandbox, ...sub }) => ({
      ...sub,
      showQuestion: show_question === 1,
      sandbox: sandbox === 1,
    }));
  }

  savePushSubscription(sub: PushSubscriptionKeys, keep = 20): void {
    this.db
      .query(
        `INSERT INTO push_subscriptions (endpoint, p256dh, auth, created_at, show_question, device, topic)
         VALUES (?1, ?2, ?3, ?4, coalesce(?5, 1), ?6, ?7)
         ON CONFLICT(endpoint) DO UPDATE SET
           p256dh = excluded.p256dh, auth = excluded.auth, created_at = excluded.created_at,
           show_question = coalesce(?5, show_question), device = coalesce(?6, device), topic = excluded.topic`
      )
      .run(sub.endpoint, sub.p256dh, sub.auth, new Date().toISOString(), sub.showQuestion ?? null, sub.device ?? null, sub.topic ?? null);
    // Apple gives a phone a new name now and then, and the old one goes on working for a while
    if (sub.topic) {
      this.db
        .query(`DELETE FROM push_subscriptions WHERE topic = ?1 AND endpoint != ?2 AND (device = ?3 OR p256dh = ?4)`)
        .run(sub.topic, sub.endpoint, sub.device ?? null, sub.p256dh);
    }
    this.db
      .query(
        `DELETE FROM push_subscriptions WHERE rowid NOT IN
           (SELECT rowid FROM push_subscriptions ORDER BY created_at DESC, rowid DESC LIMIT ?1)`
      )
      .run(keep);
  }

  setPushSandbox(endpoint: string, sandbox: boolean): void {
    this.db.query(`UPDATE push_subscriptions SET sandbox = ?2 WHERE endpoint = ?1`).run(endpoint, sandbox ? 1 : 0);
  }

  deletePushSubscription(endpoint: string): void {
    this.db.query(`DELETE FROM push_subscriptions WHERE endpoint = ?1`).run(endpoint);
  }

  logPush(entry: {
    alertKey?: string | null;
    endpointHost: string;
    status?: number | null;
    ok: boolean;
    error?: string | null;
    sentAt?: string;
  }): void {
    this.db
      .query(
        `INSERT INTO push_log (sent_at, alert_key, endpoint_host, status, ok, error)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)`
      )
      .run(
        entry.sentAt ?? new Date().toISOString(),
        entry.alertKey ?? null,
        entry.endpointHost,
        entry.status ?? null,
        entry.ok ? 1 : 0,
        entry.error ?? null
      );
  }

  listPushLogs(limit = 50): PushLogEntry[] {
    const rows = this.db
      .query(`SELECT * FROM push_log ORDER BY sent_at DESC, id DESC LIMIT ?1`)
      .all(Math.max(limit, 1)) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: Number(r.id),
      sentAt: String(r.sent_at),
      alertKey: r.alert_key != null ? String(r.alert_key) : null,
      endpointHost: String(r.endpoint_host),
      status: r.status != null ? Number(r.status) : null,
      ok: Number(r.ok) === 1,
      error: r.error != null ? String(r.error) : null,
    }));
  }

  prunePushLogs(olderThanDays = 14, now = new Date()): number {
    const cutoff = new Date(now.getTime() - olderThanDays * 24 * 3_600_000).toISOString();
    const { changes } = this.db
      .query(`DELETE FROM push_log WHERE sent_at < ?1`)
      .run(cutoff);
    return changes;
  }

  dismissItem(id: string): void {
    const now = new Date();
    this.db
      .query(
        `INSERT INTO dismissed_items (id, dismissed_at) VALUES (?1, ?2)
         ON CONFLICT(id) DO UPDATE SET dismissed_at = excluded.dismissed_at`
      )
      .run(id, now.toISOString());
    const cutoff = new Date(now.getTime() - 7 * 24 * 3_600_000).toISOString();
    this.db.query(`DELETE FROM dismissed_items WHERE dismissed_at < ?1`).run(cutoff);
  }

  listDismissedItemIds(): Set<string> {
    const rows = this.db.query(`SELECT id FROM dismissed_items`).all() as Array<{ id: string }>;
    return new Set(rows.map((r) => String(r.id)));
  }

  private listRepliesForPosts(postIds: string[]): Map<string, Reply[]> {
    const map = new Map<string, Reply[]>();
    if (postIds.length === 0) return map;
    const placeholders = postIds.map(() => "?").join(",");
    const rows = this.db
      .query(
        `SELECT * FROM replies WHERE post_id IN (${placeholders}) ORDER BY created_at ASC`
      )
      .all(...postIds) as Record<string, unknown>[];

    for (const r of rows) {
      const postId = String(r.post_id);
      const list = map.get(postId) || [];
      list.push({
        id: String(r.id),
        postId,
        createdAt: String(r.created_at),
        author: String(r.author),
        source: String(r.source) as PostSource,
        message: String(r.message),
      });
      map.set(postId, list);
    }
    return map;
  }

  private mapPost(row: Record<string, unknown>, replies: Reply[]): Post {
    let choices: string[] = [];
    if (typeof row.choices_json === "string" && row.choices_json) {
      try {
        const parsed = JSON.parse(row.choices_json);
        if (Array.isArray(parsed)) choices = parsed.map((c) => String(c));
      } catch {
        choices = [];
      }
    }
    const isTask = row.state === "todo";
    // The same rule as owesAnswer
    const answeredByHuman =
      (isTask
        ? String(row.agent).toLowerCase() !== "you"
        : (row.state === "needs-you" || row.state === "blocked") && Boolean(row.resolved_at)) &&
      replies.some((r) => r.source === "human" || r.source === "cli");
    return {
      id: String(row.id),
      createdAt: String(row.created_at),
      agent: String(row.agent),
      source: String(row.source) as PostSource,
      host: String(row.host),
      repo: row.repo ? String(row.repo) : null,
      branch: row.branch ? String(row.branch) : null,
      topic: row.topic ? String(row.topic) : null,
      to: row.to_target ? String(row.to_target) : null,
      state: String(row.state) as WorkState,
      message: String(row.message),
      details: row.details ? String(row.details) : null,
      rexBlock: row.rex_block ? String(row.rex_block) : null,
      rexSession: row.rex_session ? String(row.rex_session) : null,
      threadId: row.thread_id ? String(row.thread_id) : null,
      choices,
      multiSelect: Number(row.multi_select) === 1,
      recommended: row.recommended ? String(row.recommended) : null,
      images: parseImages(row.images_json),
      actionUrl: row.action_url ? String(row.action_url) : null,
      touches: parseList(row.touches_json),
      expiresAt: row.expires_at ? String(row.expires_at) : null,
      resolvedBy: row.resolved_by ? String(row.resolved_by) : null,
      resolvedAt: row.resolved_at ? String(row.resolved_at) : null,
      pickup:
        !answeredByHuman || row.picked_up_at === ""
          ? null
          : row.picked_up_at
            ? "picked-up"
            : "waiting",
      nudgedAt: row.nudged_at ? String(row.nudged_at) : null,
      scope: row.scope ? String(row.scope) : null,
      handoff: this.withWaking(String(row.id), handoffOf(row)),
      // From before this was kept, one with answers to pick from can only have been a question
      ...(isTask && (row.deferred_at || choices.length > 0) && { deferred: true }),
      replies,
    };
  }

  /** T3 may have a handoff in line for its agent, which is neither woken nor missed. */
  private withWaking(postId: string, handoff: Handoff | null): Handoff | null {
    if (handoff?.status !== "open" || handoff.wokenAt) return handoff;
    const sent = this.db.query(`SELECT 1 FROM deliveries WHERE post_id = ?1 AND runs_json <> '[]'`).get(postId);
    return sent ? { ...handoff, waking: true } : handoff;
  }

  /**
   * What is wrong with a post's references, said so the agent can fix it, or null. Checked before
   * posting, so a bad one posts nothing.
   */
  checkPost(input: CreatePostInput, policy?: ScopePolicy): string | null {
    try {
      this.findImages(input.images ?? [], policy);
    } catch (err) {
      if (err instanceof UnknownImageError) return err.message;
      throw err;
    }
    if (input.actionUrl && !webUrl(input.actionUrl)) return "the action URL must be an http or https link.";
    if (input.callbackUrl) {
      const checked = validateWebhookUrl(input.callbackUrl);
      if (!checked.ok) return checked.error;
    }
    if (input.supersedes) {
      const old = this.getPost(input.supersedes.trim());
      if (!old || (policy && !policy.allowsPost(old))) return `no post \`${input.supersedes}\` to replace.`;
      if ((old.rexBlock || input.rexBlock) && (old.rexBlock !== input.rexBlock || old.host !== input.host)) {
        return "A Rex post can only replace a post from the same pane.";
      }
      if (old.agent.toLowerCase() !== (input.agent ?? "").trim().toLowerCase()) {
        return `${input.supersedes} is ${old.agent}'s post; you can only replace your own.`;
      }
    }
    return null;
  }

  /** Closes open questions whose time ran out, and handoffs nobody finished. Returns whether any did. */
  tick(): boolean {
    const now = new Date().toISOString();
    const expired = this.db
      .query(
        `SELECT id FROM posts
         WHERE resolved_at IS NULL
           AND ((state IN ('needs-you', 'blocked') AND expires_at <= ?1)
                OR (${IS_HANDOFF} AND taken_at IS NOT '' AND coalesce(taken_at, created_at) <= ?2))`
      )
      .all(now, daysAgo(HANDOFF_DAYS)) as Array<{ id: string }>;
    for (const { id } of expired) this.resolvePost(id, "expired");
    return expired.length > 0;
  }

  /** Questions the human answered, and tasks they wrote something on, newest first. */
  listDecisions(
    opts: { repo?: string; agent?: string; since?: string; limit?: number; policy?: ScopePolicy } = {}
  ): Decision[] {
    const scoped = opts.policy ? scopePostSql(opts.policy, "p") : null;
    const rows = this.db
      .query(
        `SELECT p.* FROM posts p
         WHERE (p.state IN ('needs-you', 'blocked') OR p.state = 'todo' AND lower(p.agent) <> 'you')
           AND EXISTS (SELECT 1 FROM replies r WHERE r.post_id = p.id AND r.source IN ('human', 'cli'))
           AND (? IS NULL OR lower(p.repo) = lower(?))
           AND (? IS NULL OR lower(p.agent) = lower(?))
           AND (? IS NULL OR p.created_at > ?)
           ${scoped ? `AND ${scoped.clause}` : ""}
         ORDER BY p.created_at DESC, p.rowid DESC LIMIT ?`
      )
      .all(
        normalizeRepo(opts.repo),
        normalizeRepo(opts.repo),
        opts.agent?.trim() || null,
        opts.agent?.trim() || null,
        opts.since ?? null,
        opts.since ?? null,
        ...(scoped ? scoped.params : []),
        Math.min(Math.max(opts.limit ?? 25, 1), 200)
      ) as Record<string, unknown>[];
    const replies = this.listRepliesForPosts(rows.map((r) => String(r.id)));
    const posts = rows
      .map((row) => this.mapPost(row, replies.get(String(row.id)) || []))
      .filter((p) => !opts.policy || opts.policy.allowsPost(p));
    return posts.map((p) => ({
      postId: p.id,
      agent: p.agent,
      repo: p.repo,
      topic: p.topic,
      question: p.message,
      choices: p.choices,
      askedAt: p.createdAt,
      answers: p.replies
        .filter((r) => r.source === "human" || r.source === "cli")
        .map((r) => ({ message: r.message, author: r.author, source: r.source, at: r.createdAt })),
    }));
  }

  /** Stores an image, once per picture: the same bytes get the same ID. */
  saveImage(bytes: Uint8Array, info: ImageInfo, scope?: string | null): PostImage {
    const id = imageId(bytes);
    // The file first: a row must never point to a picture that isn't there
    this.imageFiles?.write({ id, mime: info.mime }, bytes);
    const values = [id, new Date().toISOString(), info.mime, info.width, info.height] as const;
    const insert = (data: string) =>
      `INSERT OR IGNORE INTO images (id, created_at, mime, width, height, data) VALUES (?1, ?2, ?3, ?4, ?5, ${data})`;
    if (this.imageFiles) this.db.query(insert("x''")).run(...values);
    else this.db.query(insert("?6")).run(...values, bytes);
    const cleanScope = scope?.trim().toLowerCase() || null;
    if (cleanScope) {
      this.db
        .query(`INSERT OR IGNORE INTO image_scopes (image_id, scope) VALUES (?1, ?2)`)
        .run(id, cleanScope);
    }
    return { id, width: info.width, height: info.height };
  }

  getImage(id: string): { mime: string; data: Uint8Array } | null {
    const row = this.db.query(`SELECT mime, data FROM images WHERE id = ?1`).get(id) as
      | { mime: string; data: Uint8Array | null }
      | null;
    if (!row) return null;
    const data = row.data?.length ? row.data : this.imageFiles?.read({ id, mime: row.mime });
    return data ? { mime: row.mime, data } : null;
  }

  /**
   * Moves pictures an earlier version kept in the database out to files. A picture leaves the
   * database only once its file reads back as the same picture, so stopping halfway loses nothing
   * and the next start carries on. Returns how many moved, and any that had to stay.
   */
  moveImagesToFiles(): { moved: number; stayed: string[] } {
    const files = this.imageFiles;
    if (!files) return { moved: 0, stayed: [] };
    const ids = this.db.query(`SELECT id FROM images WHERE length(data) > 0`).all() as Array<{ id: string }>;
    const stayed: string[] = [];
    for (const { id } of ids) {
      const { mime, data } = this.db.query(`SELECT mime, data FROM images WHERE id = ?1`).get(id) as {
        mime: string;
        data: Uint8Array;
      };
      try {
        files.write({ id, mime }, data);
        const saved = files.read({ id, mime });
        if (!saved || imageId(saved) !== id) throw new Error("the file is not the same picture");
        this.db.query(`UPDATE images SET data = x'' WHERE id = ?1`).run(id);
      } catch {
        stayed.push(id);
      }
    }
    this.reclaimSpace();
    return { moved: ids.length - stayed.length, stayed };
  }

  /** Gives disk space back when most of the database file is empty. */
  private reclaimSpace(): void {
    const pragma = (name: string) => Number(Object.values(this.db.query(`PRAGMA ${name}`).get() as object)[0]);
    if (pragma("freelist_count") * 2 < pragma("page_count")) return;
    try {
      this.db.exec("VACUUM;");
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    } catch {
      // Somebody else is reading it. The space is reused meanwhile, and the next start tries again.
    }
  }

  /** Copies pictures to `dir`, for database backups kept `keepDays` to go with. Returns how many were new. */
  backUpImagesTo(dir: string, keepDays: number, now = new Date()): number {
    if (!this.imageFiles) return 0;
    const live = this.db.query(`SELECT id, mime FROM images WHERE length(data) = 0`).all() as StoredImage[];
    return this.imageFiles.backUpTo(dir, live, keepDays, now);
  }

  /** Whether an image was uploaded under `policy` or attached to a post allowed by `policy`. */
  isImageInScope(id: string, policy: ScopePolicy): boolean {
    const direct = this.db
      .query(`SELECT 1 FROM image_scopes WHERE image_id = ?1 AND lower(scope) = ?2 LIMIT 1`)
      .get(id, policy.name);
    if (direct) return true;
    const rows = this.db
      .query(`SELECT scope, host, repo, images_json FROM posts WHERE images_json LIKE ?1`)
      .all(`%"${id}"%`) as Array<{
      scope: string | null;
      host: string;
      repo: string | null;
      images_json: string | null;
    }>;
    for (const row of rows) {
      if (!parseImages(row.images_json).some((img) => img.id === id)) continue;
      if (
        policy.allowsPost({
          scope: row.scope,
          host: row.host,
          repo: row.repo,
        })
      ) {
        return true;
      }
    }
    return false;
  }

  /** The uploaded images these IDs name, in order. Throws on one that was never uploaded. */
  findImages(ids: string[], policy?: ScopePolicy): PostImage[] {
    const unique = [...new Set(ids.map((i) => i.trim()).filter(Boolean))];
    if (unique.length > MAX_IMAGES_PER_POST) {
      throw new UnknownImageError(`at most ${MAX_IMAGES_PER_POST} images per post (got ${unique.length}).`);
    }
    return unique.map((id) => {
      const row = this.db.query(`SELECT id, width, height FROM images WHERE id = ?1`).get(id) as PostImage | null;
      if (!row || (policy && !this.isImageInScope(id, policy))) {
        throw new UnknownImageError(
          `no uploaded image \`${id}\`. Upload it first: POST the file's bytes to /api/images, then pass the \`id\` it returns.`
        );
      }
      return { id: row.id, width: Number(row.width), height: Number(row.height) };
    });
  }

  /** Safe online snapshot (WAL-compatible) via VACUUM INTO + atomic rename. Pictures are copied separately. */
  backupTo(destPath: string): void {
    const dir = path.dirname(destPath);
    mkdirSync(dir, { recursive: true });
    const tmpPath = path.join(
      dir,
      `.${path.basename(destPath)}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`
    );
    try {
      this.db.query(`VACUUM INTO ?1`).run(tmpPath);
      renameSync(tmpPath, destPath);
    } catch (err) {
      try {
        rmSync(tmpPath, { force: true });
      } catch {
        // Best-effort cleanup of any partial backup file
      }
      throw err;
    }
  }

  /**
   * Deletes stored images that are no longer referenced by any unresolved or recent post,
   * while sparing freshly uploaded images within the orphan grace window.
   */
  pruneOldImages(olderThanDays = 30, orphanGraceHours = 24, now = new Date()): number {
    const cutoff = new Date(now.getTime() - olderThanDays * 24 * 3_600_000).toISOString();
    const orphanCutoff = new Date(now.getTime() - orphanGraceHours * 3_600_000).toISOString();
    const rows = this.db
      .query(
        `SELECT images_json FROM posts
         WHERE images_json IS NOT NULL
           AND (resolved_at IS NULL OR coalesce(resolved_at, created_at) >= ?1)`
      )
      .all(cutoff) as Array<{ images_json: string }>;

    const keepIds = new Set<string>();
    for (const row of rows) {
      for (const img of parseImages(row.images_json)) {
        if (img?.id) keepIds.add(img.id);
      }
    }

    const pruned = this.db
      .query(
        `DELETE FROM images
         WHERE created_at < ?1
           AND id NOT IN (SELECT value FROM json_each(?2))
         RETURNING id, mime`
      )
      .all(orphanCutoff, JSON.stringify([...keepIds])) as StoredImage[];
    for (const image of pruned) this.imageFiles?.remove(image);
    return pruned.length;
  }

  /** Internal server-only lookup for a post's optional per-post webhook callback. */
  getPostCallback(postId: string): { url: string; secret: string | null } | null {
    const row = this.db
      .query(`SELECT callback_url, callback_secret FROM posts WHERE id = ?1`)
      .get(postId) as { callback_url: string | null; callback_secret: string | null } | null;
    if (!row?.callback_url) return null;
    return { url: row.callback_url, secret: row.callback_secret ?? null };
  }

  /** Registers or updates an outbound webhook for an agent (e.g. Grok Bot routine trigger). */
  upsertAgentHook(input: {
    agent: string;
    url: string;
    secret?: string | null;
    events?: HookEvent[];
  }): AgentHookSummary {
    const agent = input.agent.trim().replace(/^@/, "").slice(0, 80);
    const now = new Date().toISOString();
    const events = normalizeHookEvents(input.events);
    const existing = this.getAgentHook(agent);
    // Preserve saved secret if caller omits `secret`; empty string or null clears it.
    const nextSecret =
      input.secret === undefined
        ? (existing?.secret ?? null)
        : input.secret === null || input.secret.trim() === ""
          ? null
          : input.secret.trim();

    this.db
      .query(
        `INSERT INTO agent_hooks (agent, url, secret, events_json, created_at, updated_at, last_sent_at, last_status, last_error)
         VALUES (?1, ?2, ?3, ?4, ?5, ?5, NULL, NULL, NULL)
         ON CONFLICT(agent) DO UPDATE SET
           agent = excluded.agent,
           url = excluded.url,
           secret = excluded.secret,
           events_json = excluded.events_json,
           updated_at = excluded.updated_at`
      )
      .run(agent, input.url.trim(), nextSecret, JSON.stringify(events), now);

    return this.toHookSummary(this.getAgentHook(agent)!);
  }

  /** Lists registered agent webhooks without exposing signing secrets. */
  listAlwaysYes(): AlwaysRule[] {
    return this.db
      .query(`SELECT repo, kind, created_at AS createdAt FROM always_yes ORDER BY lower(repo), kind`)
      .all() as AlwaysRule[];
  }

  setAlwaysYes(repo: string, kind: AlwaysKind, on: boolean): void {
    if (on) {
      this.db
        .query(`INSERT OR IGNORE INTO always_yes (repo, kind, created_at) VALUES (?1, ?2, ?3)`)
        .run(repo, kind, new Date().toISOString());
    } else {
      this.db.query(`DELETE FROM always_yes WHERE repo = ?1 AND kind = ?2`).run(repo, kind);
    }
  }

  listAgentHooks(): AgentHookSummary[] {
    const rows = this.db
      .query(`SELECT * FROM agent_hooks ORDER BY lower(agent) ASC`)
      .all() as Record<string, unknown>[];
    return rows.map((r) => this.toHookSummary(this.mapAgentHook(r)));
  }

  /** Internal server-only lookup for an agent's webhook including its signing secret. */
  getAgentHook(agent: string): (AgentHookSummary & { secret: string | null }) | null {
    const name = agent.trim().replace(/^@/, "");
    if (!name) return null;
    const row = this.db
      .query(`SELECT * FROM agent_hooks WHERE lower(agent) = lower(?1)`)
      .get(name) as Record<string, unknown> | null;
    return row ? this.mapAgentHook(row) : null;
  }

  deleteAgentHook(agent: string): boolean {
    const name = agent.trim().replace(/^@/, "");
    if (!name) return false;
    const { changes } = this.db
      .query(`DELETE FROM agent_hooks WHERE lower(agent) = lower(?1)`)
      .run(name);
    return changes > 0;
  }

  recordHookDelivery(agent: string, status: number | null, error: string | null): void {
    const name = agent.trim().replace(/^@/, "");
    if (!name) return;
    this.db
      .query(
        `UPDATE agent_hooks
         SET last_sent_at = ?1, last_status = ?2, last_error = ?3
         WHERE lower(agent) = lower(?4)`
      )
      .run(new Date().toISOString(), status, error, name);
  }

  private mapAgentHook(row: Record<string, unknown>): AgentHookSummary & { secret: string | null } {
    const secret = row.secret ? String(row.secret) : null;
    return {
      agent: String(row.agent),
      url: String(row.url),
      hasSecret: Boolean(secret),
      secret,
      events: normalizeHookEvents(parseList(row.events_json) as HookEvent[]),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      lastSentAt: row.last_sent_at ? String(row.last_sent_at) : null,
      lastStatus: row.last_status !== null && row.last_status !== undefined ? Number(row.last_status) : null,
      lastError: row.last_error ? String(row.last_error) : null,
    };
  }

  private toHookSummary(hook: AgentHookSummary & { secret?: string | null }): AgentHookSummary {
    const { secret: _secret, ...summary } = hook;
    return summary;
  }

  close(): void {
    this.db.close();
  }
}

const VALID_HOOK_EVENTS: readonly HookEvent[] = ["reply", "handoff", "todo_done"];

export function normalizeHookEvents(raw?: readonly string[] | null): HookEvent[] {
  if (!raw || raw.length === 0) return ["reply", "handoff", "todo_done"];
  const picked = VALID_HOOK_EVENTS.filter((e) => raw.includes(e));
  return picked.length > 0 ? picked : ["reply", "handoff", "todo_done"];
}

/** An image ID in a post that the hub doesn't have. Its message is shown to the agent. */
export class UnknownImageError extends Error {}

/** An http(s) link, or null. */
function webUrl(raw: string | null | undefined): string | null {
  const text = raw?.trim();
  if (!text || !URL.canParse(text)) return null;
  const url = new URL(text);
  return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
}

/** PR numbers as "#123", paths as written without a leading "./". */
function normalizeTouches(raw: string[] | undefined): string[] {
  const out = new Set<string>();
  for (const item of raw ?? []) {
    const text = String(item).trim();
    const pr = text.match(/^(?:pr\s*|pull\/)?#?(\d+)$/i) ?? text.match(/\/pull\/(\d+)/);
    const value = pr ? `#${pr[1]}` : text.replace(/^\.\//, "").replace(/\/+$/, "");
    if (value) out.add(value.slice(0, 200));
  }
  return [...out].slice(0, 20);
}

function parseList(json: unknown): string[] {
  if (typeof json !== "string" || !json) return [];
  try {
    const parsed = JSON.parse(json);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

function parseImages(json: unknown): PostImage[] {
  if (typeof json !== "string" || !json) return [];
  try {
    const parsed = JSON.parse(json);
    return Array.isArray(parsed) ? (parsed as PostImage[]) : [];
  } catch {
    return [];
  }
}
