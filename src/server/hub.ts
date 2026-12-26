import { ALWAYS_AUTHOR, alwaysKind, mustAsk, type AlwaysKind } from "../shared/always";
import { searchWords } from "../shared/search";
import { STREAM_LIMIT } from "../shared/types";
import type {
  AgentEvent,
  BoardState,
  CreatePostInput,
  CreateReplyInput,
  NeedsYouItem,
  Post,
  Reply,
  SeenCard,
  SeenPost,
  T3ActionRequest,
  T3NodeSummary,
  T3NodeSyncPayload,
  T3PendingRequest,
  T3Thread,
  T3WorkflowQuestion,
  ThreadPost,
  WorkState,
} from "../shared/types";
import { normalizeRepo, type BoardDb, type StoredT3Node } from "./db";
import {
  currentSession,
  handoffText,
  SESSION_DAYS,
  SHARED_NAME,
  threadOwner,
  wakeNote,
  WAKES_PER_HOUR,
  type WakeRoute,
} from "./handoffs";
import { RexWatchers } from "./rex";
import type { Peer } from "./peers";
import type { ScopeContext } from "./scope";
import { executeLocalT3Action } from "../t3/actions";
import type { PushSender } from "./push";
import { closingAsk, refersToBodo, splitQuestion } from "./waiting";
import {
  sendWebhook,
  summarizePost,
  summarizeReply,
  type WebhookPayload,
  type WebhookSendResult,
} from "./webhook";

/** How long a T3 thread that stopped on a question stays in Needs you. */
const STOPPED_ASK_WINDOW_MS = 6 * 60 * 60 * 1000;
/** Default cooldown between tool-approval alerts for the same T3 thread (10 minutes). */
const DEFAULT_APPROVAL_COOLDOWN_MS = 10 * 60 * 1000;
/** Grace minutes after an interactive T3 turn stops before surfacing unanswered questions in Needs you. */
const DEFAULT_HUMAN_ACTIVE_WINDOW_MINUTES = 3;
/** Turns finishing within 15 minutes of a direct human message are treated as interactive (subject to the grace window). */
const INTERACTIVE_TURN_WINDOW_MS = 15 * 60 * 1000;

export interface HubEvent {
  type: "state" | "needs_you" | "post" | "reply" | "resolved" | "t3_sync" | "agent_event";
  data: unknown;
}

type Subscriber = (event: HubEvent) => void;

export interface BoardHubOptions {
  hubHost: string;
  boardUrl: string;
  presenceTtlMinutes?: number;
  quietAfterMinutes?: number;
  nodeOnlineTtlSeconds?: number;
  t3ActiveWindowMinutes?: number;
  notifyMacos?: boolean;
  push?: PushSender;
  deliveryGraceMs?: number;
  /** Coalesce per-thread tool approval alerts within this cooldown window (ms). */
  approvalCooldownMs?: number;
  /** Suppress `t3stop` when the human sent a direct T3 message within this many minutes of the stop. */
  humanActiveWindowMinutes?: number;
}

const byHuman = (r: Reply) => r.source === "human" || r.source === "cli";

/** How an agent is told what was written on its post. A task it left isn't a question it asked, unless it was one. */
function replyWords(post: Post): { did: string; about: string; reply: string } {
  return post.state === "todo" && !post.deferred
    ? { did: "wrote back on the task you left them", about: "Your task", reply: "Reply" }
    : { did: "answered your question", about: "You asked", reply: "Answer" };
}

/** Where a task stands after a reply, since only some replies finish one. */
function taskStatus(post: Post): string[] {
  if (post.state !== "todo" || post.deferred) return [];
  return [
    post.resolvedAt
      ? "They finished the task with this."
      : `The task is still open on their list. If this needs an answer, write back on the same post: bodo_reply(post_id="${post.id}", message="…", author="${post.agent}").`,
  ];
}

/** The human's own words back to them, short enough for a message on a phone. */
function quote(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return `“${flat.length > 60 ? `${flat.slice(0, 59).trimEnd()}…` : flat}”`;
}

const ACTIVE_RUN_STATUSES = new Set(["running", "queued", "preparing", "starting", "waiting"]);
const EMPTY_REPLY_IDS: ReadonlySet<string> = new Set();
/** Tries to wake an agent whose machine doesn't answer, one each time it checks in, for a day. */
const WAKE_TRIES = 3;
const WAKE_WITHIN_MS = 24 * 60 * 60 * 1000;
/** The setting that says whether agents may wake each other. */
const AGENTS_WAKE = "agents-wake";

/** An answer for T3, and the request or message it is about. */
interface T3Send {
  key: string;
  card: string | null;
  message: string;
}

interface WakeJob {
  host: string;
  byHuman: boolean;
  tries: number;
  send: () => Promise<boolean>;
}

/** Where a post came in, which decides who it speaks for and what it can reach. */
export interface PostContext {
  scope?: ScopeContext;
  /** Written on the primary board itself, so it is the human's word. */
  byHuman?: boolean;
}

export class BoardHub {
  readonly rex = new RexWatchers(() => this.broadcastStateAndAlerts());
  private subscribers = new Set<Subscriber>();
  private stopped = false;
  /** In-flight deliveries keyed by post ID, with their DB claim and reply IDs being sent. */
  private inFlightDeliveries = new Map<string, { claim: string; replyIds: Set<string> }>();
  /** Posts with an answer about to be delivered. */
  private deliveries = new Map<string, ReturnType<typeof setTimeout>>();
  private failedDeliveries = new Set<string>();
  /** What a browser is sending to T3, by the key it gave each tap. What got there is in the database. */
  private sendingToT3 = new Map<string, T3Send & { result: ReturnType<BoardHub["runT3Action"]> }>();
  /** Handoffs whose agent couldn't be reached, tried again when its machine checks in. */
  private unwoken = new Map<string, WakeJob>();
  /** Scoped boards by name, to tell what an agent on one of them can see. */
  private scopes = new Map<string, ScopeContext>();
  /** Failed T3 run timestamps already checked for delivery reopening (`postId:updatedAt`). */
  private handledFailedDeliveries = new Set<string>();
  /** Monotonic sequence + short in-memory replay buffer for `GET /api/events/agent` `Last-Event-ID`. */
  private agentEventSeq = 0;
  private recentAgentEvents: AgentEvent[] = [];
  /** When somebody last waited on a post. */
  private lastWaited = new Map<string, number>();
  /** Calls waiting on a post's answer right now. */
  private waiters = new Map<string, number>();
  private deliveryGraceMs: number;
  private approvalCooldownMs: number;
  private humanActiveWindowMinutes: number;
  private hasGracedStop = false;
  private localT3Refresh: (() => Promise<void>) | null = null;
  readonly db: BoardDb;
  readonly hubHost: string;
  boardUrl: string;
  private presenceTtlMinutes: number;
  private quietAfterMinutes: number;
  private nodeOnlineTtlSeconds: number;
  private t3ActiveWindowMinutes: number;
  private notifyMacos: boolean;
  readonly push: PushSender | null;

  constructor(db: BoardDb, opts: BoardHubOptions) {
    this.db = db;
    this.db.clearDeliveryClaims();
    this.hubHost = opts.hubHost;
    this.boardUrl = opts.boardUrl.replace(/\/$/, "");
    this.presenceTtlMinutes = opts.presenceTtlMinutes ?? 45;
    this.quietAfterMinutes = opts.quietAfterMinutes ?? 20;
    this.nodeOnlineTtlSeconds = opts.nodeOnlineTtlSeconds ?? 45;
    this.t3ActiveWindowMinutes = opts.t3ActiveWindowMinutes ?? 90;
    this.notifyMacos = opts.notifyMacos ?? false;
    this.push = opts.push ?? null;
    this.deliveryGraceMs = opts.deliveryGraceMs ?? 4_000;
    this.approvalCooldownMs = opts.approvalCooldownMs ?? DEFAULT_APPROVAL_COOLDOWN_MS;
    this.humanActiveWindowMinutes = opts.humanActiveWindowMinutes ?? DEFAULT_HUMAN_ACTIVE_WINDOW_MINUTES;
    // Questions expire and graced interactive stops mature with nobody posting
    this.ticker = setInterval(() => {
      if (this.db.tick() || this.hasGracedStop) this.broadcastStateAndAlerts();
    }, 20_000);
    this.ticker.unref?.();
  }

  private ticker: ReturnType<typeof setInterval>;

  get mcpUrl(): string {
    return `${this.boardUrl}/mcp`;
  }

  setBoardUrl(url: string): void {
    const normalized = url.replace(/\/$/, "");
    if (!normalized || normalized === this.boardUrl) return;
    this.boardUrl = normalized;
    this.emit({ type: "state", data: this.getState() });
  }

  addScope(scope: ScopeContext): void {
    this.scopes.set(scope.policy.name, scope);
  }

  setLocalT3Refresh(fn: (() => Promise<void>) | null): void {
    this.localT3Refresh = fn;
  }

  subscribe(fn: Subscriber): () => void {
    this.subscribers.add(fn);
    return () => {
      this.subscribers.delete(fn);
    };
  }

  private emit(event: HubEvent): void {
    for (const sub of this.subscribers) {
      try {
        sub(event);
      } catch {
        // Ignore broken client stream
      }
    }
  }

  getState(
    filter?: {
      repo?: string;
      host?: string;
      limit?: number;
      since?: string;
    },
    scope?: ScopeContext
  ): BoardState {
    if (filter?.repo) filter = { ...filter, repo: normalizeRepo(filter.repo) ?? filter.repo };
    const policy = scope?.policy;
    const nowMs = Date.now();
    const allStoredNodes = this.db.listT3Nodes();
    const storedNodes = policy ? allStoredNodes.filter((n) => policy.allowsNode(n)) : allStoredNodes;
    const nodes: T3NodeSummary[] = [];
    const t3Threads: T3Thread[] = [];
    const needsYou: NeedsYouItem[] = [];
    const askedOnBoard = new Set(
      this.db.listUnresolvedAttentionPosts(policy).flatMap((p) => (p.threadId ? [p.threadId] : []))
    );
    const resolvedOnBoard = this.db.listLatestResolvedAttentionByThread();
    const dismissedItems = this.db.listDismissedItemIds();
    /** Only the primary board can answer in T3. */
    const seen = (card: string): { seen?: SeenCard } => {
      if (scope) return {};
      const last = this.db.lastT3Send(card);
      return { seen: { card, replies: last ? [last.key] : [] } };
    };
    let sawGracedStop = false;

    const activeCutoffMs = nowMs - this.t3ActiveWindowMinutes * 60 * 1000;

    for (const node of storedNodes) {
      const syncedMs = Date.parse(node.syncedAt);
      const online = nowMs - syncedMs <= this.nodeOnlineTtlSeconds * 1000;
      const threads = node.payload.threads || [];

      const matchingThreads = threads.filter((t) => {
        if (filter?.host && t.host !== filter.host) return false;
        if (filter?.repo && t.projectTitle.toLowerCase() !== filter.repo.toLowerCase()) {
          return false;
        }
        return true;
      });

      const activeCount = online
        ? threads.filter(
            (t) =>
              !t.isSubagent &&
              (ACTIVE_RUN_STATUSES.has(t.runStatus) || t.pendingRequests.length > 0)
          ).length
        : 0;

      nodes.push({
        host: node.host,
        t3Url: node.t3Url,
        relayUrl: node.relayUrl,
        syncedAt: node.syncedAt,
        online,
        projectCount: node.payload.projects.length,
        activeThreadCount: activeCount,
        projects: node.payload.projects,
      });

      for (const t of matchingThreads) {
        const isLive =
          online &&
          (ACTIVE_RUN_STATUSES.has(t.runStatus) || t.pendingRequests.length > 0);
        const isRecent = Date.parse(t.updatedAt) >= activeCutoffMs;
        if (isLive || isRecent) {
          const normalized: T3Thread = online
            ? t
            : {
                ...t,
                runStatus: ACTIVE_RUN_STATUSES.has(t.runStatus) ? "idle" : t.runStatus,
              };
          t3Threads.push(normalized);
        }

        if (online) {
          for (const req of t.pendingRequests) {
            needsYou.push({
              id: requestCardId(t, req),
              ...seen(requestCardId(t, req)),
              kind: "t3-request",
              host: t.host,
              repo: t.projectTitle,
              branch: t.branch,
              actor: `T3/${t.provider}`,
              state: "needs-you",
              title: t.title,
              message: req.summary || `Waiting on ${req.kind}`,
              createdAt: req.createdAt,
              threadId: t.id,
              t3Url: t.t3Url,
              requestKind: req.kind,
            });
          }
          if (t.runStatus === "waiting" && t.pendingRequests.length === 0) {
            const raw = t.latestMessageFull || t.latestMessage || "Thread is waiting for your input";
            const { summary, details } = splitQuestion(raw);
            needsYou.push({
              id: `t3wait:${t.host}:${t.id}`,
              ...seen(stopAlertId(t)),
              kind: "t3-request",
              host: t.host,
              repo: t.projectTitle,
              branch: t.branch,
              actor: `T3/${t.provider}`,
              state: "needs-you",
              title: t.title,
              message: summary,
              details,
              createdAt: t.updatedAt,
              threadId: t.id,
              t3Url: t.t3Url,
              requestKind: "waiting",
            });
          } else if (
            t.runStatus === "completed" &&
            t.pendingRequests.length === 0 &&
            !t.isSubagent &&
            !isSubagentThreadId(t.id) &&
            !askedOnBoard.has(t.id) &&
            !answeredAfterStop(resolvedOnBoard.get(t.id), t.latestMessageAt || t.updatedAt) &&
            (t.latestMessageFull || t.latestMessage) &&
            nowMs - Date.parse(t.latestMessageAt || t.updatedAt) <= STOPPED_ASK_WINDOW_MS &&
            !refersToBodo((t.latestMessageFull || t.latestMessage)!)
          ) {
            const stopId = stopAlertId(t);
            const ask = closingAsk(t.latestMessageFull, t.latestMessage);
            if (!ask || dismissedItems.has(stopId)) {
              // It asked nothing, or the human already dismissed this stop card
            } else if (this.isHumanActiveThread(t, nowMs)) {
              sawGracedStop = true;
            } else {
              // The agent ended its turn on a question in T3 and never asked on the board.
              needsYou.push({
                id: stopId,
                ...seen(stopId),
                kind: "t3-request",
                host: t.host,
                repo: t.projectTitle,
                branch: t.branch,
                actor: `T3/${t.provider}`,
                state: "needs-you",
                title: t.title,
                message: ask.summary,
                details: ask.details,
                createdAt: t.latestMessageAt || t.updatedAt,
                threadId: t.id,
                t3Url: t.t3Url,
                requestKind: "waiting",
              });
            }
          }
        }
      }

      if (online) {
        for (const q of node.payload.workflowQuestions || []) {
          if (filter?.host && node.host !== filter.host) continue;
          needsYou.push({
            id: questionCardId(node.host, q),
            ...seen(questionCardId(node.host, q)),
            kind: "t3-question",
            host: node.host,
            repo: null,
            branch: null,
            actor: `T3 workflow · ${q.workflowName}`,
            state: "needs-you",
            title: q.workflowName,
            message: q.prompt,
            createdAt: q.createdAt,
            runId: q.runId,
            waitName: q.waitName,
            choices: q.choices,
            t3Url: node.t3Url,
          });
        }
      }
    }

    t3Threads.sort((a, b) => {
      const aActive = ACTIVE_RUN_STATUSES.has(a.runStatus) || a.pendingRequests.length > 0 ? 1 : 0;
      const bActive = ACTIVE_RUN_STATUSES.has(b.runStatus) || b.pendingRequests.length > 0 ? 1 : 0;
      if (aActive !== bActive) return bActive - aActive;
      return b.updatedAt.localeCompare(a.updatedAt);
    });

    const attentionPosts = this.db.listUnresolvedAttentionPosts(policy).filter((p) => {
      if (filter?.host && p.host !== filter.host) return false;
      if (filter?.repo && p.repo?.toLowerCase() !== filter.repo.toLowerCase()) return false;
      return true;
    });

    const threadUrls = new Map(
      storedNodes.flatMap((n) => n.payload.threads.map((t) => [t.id, t.t3Url] as const))
    );
    const providers = new Map(
      storedNodes.flatMap((n) => n.payload.threads.map((t) => [t.id, t.provider] as const))
    );
    const withDestination = this.destinations(storedNodes);

    const waitedFor = (postId: string) =>
      this.waiters.has(postId) || nowMs - (this.lastWaited.get(postId) ?? 0) < 60_000;
    for (const p of attentionPosts.toReversed()) {
      const always = scope ? null : this.alwaysKindOf(p);
      const alwaysOn = Boolean(always && this.hasAlwaysYes(p.repo!, always));
      needsYou.push({
        id: `post:${p.id}`,
        kind: "post",
        host: p.host,
        repo: p.repo,
        branch: p.branch,
        actor: p.agent,
        state: p.state === "blocked" ? "blocked" : "needs-you",
        title: p.topic || p.repo || p.agent,
        message: p.message,
        details: p.details,
        createdAt: p.createdAt,
        postId: p.id,
        choices: p.choices,
        multiSelect: p.multiSelect,
        recommended: p.recommended,
        images: p.images,
        actionUrl: p.actionUrl,
        replies: p.replies,
        threadId: p.threadId,
        ...(p.rexBlock && { rexBlock: p.rexBlock, rexSession: p.rexSession, rexConnected: this.rex.connected(p) }),
        t3Url: (p.threadId && threadUrls.get(p.threadId)) || null,
        provider: (p.threadId && providers.get(p.threadId)) || undefined,
        unreachable: (!waitedFor(p.id) && !this.replyDeliveryTarget(p, storedNodes)) || undefined,
        alwaysKind: (!alwaysOn && always) || undefined,
        askedAnyway: (alwaysOn && mustAsk(p)) || undefined,
      });
    }

    // Whoever has waited longest is first, and a new question goes to the end
    needsYou.sort((a, b) => a.createdAt.localeCompare(b.createdAt));

    const onlineHosts = new Set(nodes.filter((n) => n.online).map((n) => n.host));
    const quietCutoffMs = nowMs - this.quietAfterMinutes * 60 * 1000;
    const presence = this.db
      .listActivePresence(this.presenceTtlMinutes)
      .filter((a) => !policy || policy.allowsPresence(a, this.db.getPost(a.postId)))
      .map((a) => ({
        ...withDestination(a),
        quiet:
          Date.parse(a.updatedAt) < quietCutoffMs &&
          !(a.threadHost && onlineHosts.has(a.threadHost)),
      }));
    const listedThreads = t3Threads.slice(0, 40);
    const running = new Set(
      listedThreads
        .filter((t) => !t.isSubagent && (ACTIVE_RUN_STATUSES.has(t.runStatus) || t.pendingRequests.length > 0))
        .map((t) => t.id)
    );
    const posts = new Map<string, ThreadPost>();
    const agents = presence.filter((a) => {
      if (filter?.host && a.host !== filter.host) return false;
      if (filter?.repo && a.repo?.toLowerCase() !== filter.repo.toLowerCase()) return false;
      return true;
    });

    // An agent that says which thread it is in is that thread, not a second worker.
    // Only by ID: repo and host can match somebody else's thread.
    const separateAgents = agents.filter((a) => {
      if (a.state !== "working" || !a.threadId || !running.has(a.threadId)) return true;
      // Newest first, so a thread keeps its latest post
      if (!posts.has(a.threadId)) {
        posts.set(a.threadId, {
          presenceKey: a.key,
          postId: a.postId,
          agent: a.agent,
          repo: a.repo,
          branch: a.branch,
          message: a.message,
          updatedAt: a.updatedAt,
        });
      }
      return false;
    });

    const stream = this.asStream(
      this.db.listPosts({
        limit: filter?.limit ?? STREAM_LIMIT,
        repo: filter?.repo,
        host: filter?.host,
        since: filter?.since,
        policy,
      }),
      storedNodes
    );

    const openTodos = this.db.listOpenTodos(policy).filter((p) => {
      if (filter?.host && p.host !== filter.host) return false;
      if (filter?.repo && p.repo?.toLowerCase() !== filter.repo.toLowerCase()) return false;
      return true;
    });
    const todos = this.asStream(openTodos, storedNodes).map((p) => ({
      ...p,
      t3Url: (p.threadId && threadUrls.get(p.threadId)) || null,
      unreachable:
        (p.agent.toLowerCase() !== "you" && !waitedFor(p.id) && !this.replyDeliveryTarget(p, storedNodes)) || undefined,
    }));

    if (!filter && !scope) this.hasGracedStop = sawGracedStop;

    return {
      generatedAt: new Date(nowMs).toISOString(),
      boardUrl: scope ? scope.boardUrl : this.boardUrl,
      mcpUrl: scope ? scope.mcpUrl : this.mcpUrl,
      hubHost: scope ? scope.policy.name : this.hubHost,
      needsYou,
      todos,
      now: {
        t3Threads: listedThreads.map((t) => (posts.has(t.id) ? { ...t, post: posts.get(t.id) } : t)),
        agents: separateAgents,
      },
      stream,
      nodes,
      ...(scope ? {} : { hooks: this.db.listAgentHooks(), alwaysYes: this.db.listAlwaysYes(), settings: { agentsWake: this.agentsWake() } }),
    };
  }

  /** Adds which agent runs a post's thread, or whether its Rex pane is connected. */
  private destinations(nodes: StoredT3Node[]) {
    const providers = new Map(nodes.flatMap((n) => n.payload.threads.map((t) => [t.id, t.provider] as const)));
    return <T extends Pick<Post, "threadId" | "agent" | "host" | "rexBlock">>(x: T): T => {
      if (x.rexBlock) return { ...x, rexConnected: this.rex.connected(x) };
      const provider = x.threadId ? providers.get(x.threadId) : undefined;
      return provider ? { ...x, provider } : x;
    };
  }

  /** Posts as the board shows them, with whether your answer is still on its way and can be sent again. */
  private asStream(posts: Post[], nodes: StoredT3Node[]): Post[] {
    return posts.map(this.destinations(nodes)).map((p) =>
      p.pickup === "waiting" && !p.nudgedAt
        ? {
            ...p,
            canNudge: this.replyDeliveryTarget(p, nodes) !== null,
            deliveryFailed: this.failedDeliveries.has(p.id) || undefined,
          }
        : p
    );
  }

  /** Every post with all the words of `q` in it, not only those recent enough to be in the state. */
  search(
    { q, ...opts }: { q: string; repo?: string; limit?: number; cursor?: string },
    scope?: ScopeContext
  ): { posts: Post[]; next: string | null } {
    const policy = scope?.policy;
    const words = searchWords(q);
    if (words.length === 0) return { posts: [], next: null };
    const { posts, next } = this.db.searchPosts({ ...opts, words, policy });
    const nodes = this.db.listT3Nodes().filter((n) => !policy || policy.allowsNode(n));
    return { posts: this.asStream(posts, nodes), next };
  }

  findActiveOverlaps(
    repo: string | null,
    branch: string | null,
    self?: { postId: string; threadId: string | null },
    scope?: ScopeContext
  ): string[] {
    const repoLower = normalizeRepo(repo)?.toLowerCase();
    if (!repo || !repoLower) return [];
    const state = this.getState({ repo }, scope);
    const hits: string[] = [];

    for (const a of state.now.agents) {
      if (a.postId === self?.postId) continue;
      if (a.repo?.toLowerCase() !== repoLower) continue;
      if (!branch || !a.branch || a.branch === branch) {
        hits.push(`${a.agent} on ${a.host}${a.branch ? ` (${a.branch})` : ""}: "${a.message.slice(0, 70)}"`);
      }
    }

    for (const t of state.now.t3Threads) {
      if (t.isSubagent || t.id === self?.threadId) continue;
      if (!t.post && !ACTIVE_RUN_STATUSES.has(t.runStatus)) continue;
      if (t.projectTitle.toLowerCase() !== repoLower) continue;
      const on = t.post?.branch ?? t.branch;
      if (!branch || !on || on === branch) {
        const who = t.post?.agent ?? `T3/${t.provider}`;
        hits.push(`${who} on ${t.host}${on ? ` (${on})` : ""}: "${t.post?.message.slice(0, 70) ?? t.title}"`);
      }
    }
    return hits;
  }

  /**
   * Other active agents on the same repo that said they are changing any of the same PRs or
   * paths. Branches don't show this when every agent has its own worktree.
   */
  findTouchOverlaps(
    repo: string | null,
    touches: string[],
    self: { postId: string; threadId: string | null },
    scope?: ScopeContext
  ): string[] {
    const repoLower = normalizeRepo(repo)?.toLowerCase();
    if (!repoLower || touches.length === 0) return [];
    const state = this.getState({ repo: repoLower }, scope);
    const active = [
      ...state.now.agents.map((a) => ({ postId: a.postId, threadId: a.threadId, agent: a.agent, host: a.host })),
      ...state.now.t3Threads.flatMap((t) =>
        t.post ? [{ postId: t.post.postId, threadId: t.id, agent: t.post.agent, host: t.host }] : []
      ),
    ];
    const hits: string[] = [];
    for (const a of active) {
      if (a.postId === self.postId || (self.threadId && a.threadId === self.threadId)) continue;
      const theirs = this.db.getPost(a.postId)?.touches ?? [];
      const shared = theirs.filter((t) => touches.some((mine) => sameTouch(mine, t)));
      if (shared.length > 0) hits.push(`${a.agent} on ${a.host} is changing ${shared.join(", ")}`);
    }
    return hits;
  }

  async waitForReply(
    postId: string,
    waitSeconds: number,
    afterCount?: number,
    signal?: AbortSignal
  ): Promise<Post | null> {
    const initial = this.db.getPost(postId);
    if (!initial) return null;
    const minCount = afterCount !== undefined ? afterCount : 0;
    if (initial.replies.length > minCount || initial.resolvedAt || waitSeconds <= 0) {
      return initial;
    }

    const timeoutMs = Math.min(Math.max(waitSeconds, 1), 55) * 1000;
    return new Promise<Post | null>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        unsub();
        signal?.removeEventListener("abort", finish);
        const left = (this.waiters.get(postId) ?? 1) - 1;
        if (left > 0) this.waiters.set(postId, left);
        else this.waiters.delete(postId);
        // A caller that went away isn't about to ask again
        if (!signal?.aborted) this.waitedOn(postId);
        resolve(this.db.getPost(postId));
      };
      const unsub = this.subscribe((ev) => {
        // A human can close a question without replying; that ends the wait too.
        if (
          (ev.type === "reply" && (ev.data as Reply).postId === postId) ||
          (ev.type === "resolved" && (ev.data as Post).id === postId)
        ) {
          finish();
        }
      });
      const timer = setTimeout(finish, timeoutMs);
      this.waiters.set(postId, (this.waiters.get(postId) ?? 0) + 1);
      // The board says when nothing can wake the asker, which stops being true now
      if (!this.lastWaited.has(postId) && !this.canWake(initial)) this.broadcastStateAndAlerts();
      signal?.addEventListener("abort", finish);
    });
  }

  private waitedOn(postId: string): void {
    const now = Date.now();
    for (const [id, at] of this.lastWaited) if (now - at > 60_000) this.lastWaited.delete(id);
    this.lastWaited.set(postId, now);
  }

  /** Use the same machine identity for Rex posts, scoped reads and watcher registration. */
  rexHost(host: string | undefined, peer: Peer | null, scope?: ScopeContext): string {
    if (scope) {
      const peerHost = peer ? (peer.self ? this.hubHost : peer.name) : null;
      if (peerHost && scope.policy.allowsHost(peerHost)) return peerHost.toLowerCase();
      return (host?.trim() || "").toLowerCase();
    }
    return (peer ? (peer.self ? this.hubHost : peer.name) : host?.trim() || this.hubHost).toLowerCase();
  }

  /**
   * Where a post really comes from. Its T3 thread settles it, then a machine we
   * know by that name, then the machine the request came from.
   */
  normalizePost<T extends CreatePostInput>(input: T, peer: Peer | null, scope?: ScopeContext): T {
    return this.normalizePostWithMeta(input, peer, scope).input;
  }

  /**
   * Like `normalizePost`, also reporting whether a missing `threadId` was taken from
   * the one thread this agent already said it is in.
   */
  normalizePostWithMeta<T extends CreatePostInput>(
    input: T,
    peer: Peer | null,
    scope?: ScopeContext
  ): { input: T; inferredThreadId: boolean; scopeError?: string } {
    const policy = scope?.policy;
    if (input.rexBlock) {
      return {
        input: { ...input, host: this.rexHost(input.host, peer, scope), repo: normalizeRepo(input.repo) },
        inferredThreadId: false,
      };
    }
    const allNodes = this.db.listT3Nodes();
    const nodes = policy ? allNodes.filter((n) => policy.allowsNode(n)) : allNodes;
    const ownerIn = (list: StoredT3Node[], id: string) => {
      for (const node of list) {
        const thread = node.payload.threads.find((t) => t.id === id);
        if (thread) return { host: node.host, thread };
      }
      return null;
    };
    const ownerOf = (id: string) => ownerIn(nodes, id);

    let threadId = input.threadId?.trim().replace(/^\[(.*)\]$/, "$1") || null;
    // The variable's name instead of its value, when the shell didn't have it
    if (threadId && /^[$-]/.test(threadId)) threadId = null;
    if (threadId && /^(t3-thread|https?):\/\//.test(threadId)) {
      try {
        threadId = decodeURIComponent(threadId.replace(/[?#].*$/, "").split("/").at(-1)!) || null;
      } catch {
        threadId = null;
      }
    }
    // The board shows [thread:ID], but a delegate's real ID starts that way too
    const bare = threadId?.replace(/^thread:/, "");
    if (threadId && bare && bare !== threadId && !ownerOf(threadId) && ownerOf(bare)) threadId = bare;
    const owner = threadId ? ownerOf(threadId) : null;

    // On a scoped listener, refuse a threadId that belongs to a host outside the scope
    if (policy && threadId && !owner) {
      const foreignOwner = ownerIn(allNodes, threadId) ?? (bare ? ownerIn(allNodes, bare) : null);
      if (foreignOwner && !policy.allowsHost(foreignOwner.host)) {
        return {
          input,
          inferredThreadId: false,
          scopeError: `Thread "${threadId}" is outside scope "${policy.name}".`,
        };
      }
    }

    const named = (name: string | null | undefined): string | null => {
      const label = name?.trim().toLowerCase().split(".")[0];
      if (!label) return null;
      if (label === this.hubHost.toLowerCase() && (!policy || policy.allowsHost(this.hubHost))) {
        return this.hubHost;
      }
      const node = nodes.find(
        (n) =>
          n.host.toLowerCase() === label ||
          (n.relayUrl && URL.canParse(n.relayUrl) && new URL(n.relayUrl).hostname.split(".")[0] === label)
      );
      return node?.host ?? null;
    };
    const rawCaller = peer && (peer.self ? this.hubHost : (named(peer.name) ?? peer.name));
    const caller = policy && rawCaller && !policy.allowsHost(rawCaller) ? null : rawCaller;

    const resolvedHost = owner?.host ?? named(input.host) ?? caller ?? input.host;
    const resolvedRepo = normalizeRepo(input.repo) ?? normalizeRepo(owner?.thread.projectTitle);

    let inferredThreadId = false;
    const agent = input.agent?.trim();
    // Only the agent's own earlier word. A thread that merely runs in the same project can be
    // somebody else's, and would get this agent's answers.
    if (!threadId && agent && resolvedHost && (!policy || policy.allowsHost(resolvedHost))) {
      const inferred = this.db.findUniqueSessionThreadId(
        agent,
        resolvedHost.trim(),
        resolvedRepo,
        input.branch?.trim() || null
      );
      if (inferred) {
        threadId = inferred;
        inferredThreadId = true;
      }
    }

    return {
      input: {
        ...input,
        threadId: threadId ?? undefined,
        host: resolvedHost,
        repo: resolvedRepo,
      },
      inferredThreadId,
    };
  }

  /** Whether an answer to this post can be sent to its agent, rather than waiting to be fetched. */
  canWake(post: Post): boolean {
    return this.replyDeliveryTarget(post, this.db.listT3Nodes()) !== null;
  }

  /** Whether the board already shows this thread as running. */
  runsInT3(threadId: string): boolean {
    return this.db
      .listT3Nodes()
      .some((n) => n.payload.threads.some((t) => t.id === threadId && ACTIVE_RUN_STATUSES.has(t.runStatus)));
  }

  /** Whether agents on this machine are likely to be in T3. */
  hasT3(host: string, scope?: ScopeContext): boolean {
    if (scope && !scope.policy.allowsHost(host)) return false;
    return this.db.getT3Node(host) !== null;
  }

  createPost(input: CreatePostInput, ctx: PostContext = {}): Post {
    return this.createPostFor(input, ctx).post;
  }

  /** Posts it, wakes the agent it is for, and says whether it could. */
  createPostFor(input: CreatePostInput, ctx: PostContext = {}): { post: Post; wake: string | null } {
    const fallbackHost = input.source === "mcp" ? "remote" : this.hubHost;
    const to = input.to?.trim().replace(/^@/, "");
    // A monitor's next run says the same thing again
    const repeats = Boolean(
      to &&
        input.replaceKey &&
        (input.state === "done" || this.db.hasWaitingHandoff(input.agent ?? "", to, input.replaceKey.trim()))
    );
    const post = this.db.createPost(input, fallbackHost);
    this.emit({ type: "post", data: post });
    const wake = this.wakeRecipient(post, ctx, repeats);
    const settled = this.answerAlways(post);
    if (settled) return { post: settled, wake };
    this.broadcastStateAndAlerts();
    return { post, wake };
  }

  /** Whether what one agent leaves for another may wake it. What the human writes always does. */
  agentsWake(): boolean {
    return this.db.getSetting(AGENTS_WAKE) !== "off";
  }

  setAgentsWake(on: boolean): void {
    this.db.setSetting(AGENTS_WAKE, on ? "on" : "off");
    this.broadcastStateAndAlerts();
  }

  /** Tells the agent a post is for about it. Returns what to tell the one who left it. */
  private wakeRecipient(post: Post, ctx: PostContext, repeats: boolean): string | null {
    if (!post.to || post.to.toLowerCase() === post.agent.toLowerCase()) return null;
    const byHuman = ctx.byHuman === true && !ctx.scope;
    const forIt = post.state === "note" || post.state === "done";
    if (!byHuman && !this.agentsWake()) {
      return forIt ? wakeNote(post, { kind: "none", why: "the human turned off agents waking each other" }) : null;
    }
    const text = handoffText(post, { byHuman, boardUrl: this.boardUrl });
    this.emitAgentEvent({
      event: "handoff",
      agent: post.to,
      postId: post.id,
      createdAt: post.createdAt,
      text,
      post,
    });
    const hook = this.db.getAgentHook(post.to);
    if (hook && hook.events.includes("handoff")) {
      void this.deliverWebhookToHook(hook, {
        event: "handoff",
        boardUrl: this.boardUrl,
        agent: hook.agent,
        text,
        post: summarizePost(post),
      }).then((res) => {
        if (res.ok && !this.stopped) this.db.markWoken(post.id);
      });
      return wakeNote(post, { kind: "webhook" });
    }
    if (!forIt) return null;

    const found = this.findRecipient(post, ctx, repeats);
    if (found.route.kind === "t3") {
      const { host, threadId } = found.route;
      const message = handoffText(post, { byHuman, boardUrl: found.boardUrl });
      const send = async () => {
        const res = await this.runT3Action({ action: "send", host, threadId, message }, ctx.scope).catch(() => null);
        return res?.ok === true;
      };
      void this.wake(post.id, { host, byHuman, tries: 0, send });
    }
    return wakeNote(post, found.route);
  }

  private async wake(postId: string, job: WakeJob): Promise<void> {
    this.unwoken.delete(postId);
    if (!job.byHuman && !this.agentsWake()) return;
    const post = this.db.getPost(postId);
    // Closed, taken or replaced since: nothing left to wake anyone for
    if (!post || post.resolvedAt || post.handoff?.status === "taken") return;
    const sent = await job.send();
    if (this.stopped) return;
    if (sent) {
      this.db.markWoken(postId);
      this.broadcastStateAndAlerts();
    } else if (job.tries + 1 < WAKE_TRIES) {
      this.unwoken.set(postId, { ...job, tries: job.tries + 1 });
    }
  }

  /** The machine is there again: tell its agents what came in for them meanwhile. */
  private wakeAgentsOn(host: string): void {
    for (const [postId, job] of this.unwoken) {
      if (job.host !== host) continue;
      const post = this.db.getPost(postId);
      if (!post || Date.now() - Date.parse(post.createdAt) > WAKE_WITHIN_MS) this.unwoken.delete(postId);
      else void this.wake(postId, job);
    }
  }

  /** The T3 thread the agent a post is for works in, or why it can't be told. Never a guess. */
  private findRecipient(post: Post, ctx: PostContext, repeats: boolean): { route: WakeRoute; boardUrl: string } {
    const none = (why: string) => ({ route: { kind: "none" as const, why }, boardUrl: this.boardUrl });
    const to = post.to!;
    const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
    if (repeats) return none("this repeats an update it already has");
    if (SHARED_NAME.test(to)) return none("several agents go by that name, so use the one it posts under");
    if (!ctx.byHuman && this.db.countDirected(post.agent, to, ago(60 * 60_000)) > WAKES_PER_HOUR) {
      return none(`you left it more than ${WAKES_PER_HOUR} things in the last hour`);
    }

    // Each side has to be able to see the other: a scoped board is closed both ways
    const policy = ctx.scope?.policy;
    const unknown = "no T3 thread or webhook is known for that name";
    const place = this.db.lastPostedFrom(to);
    if (place === "rex" || place === "elsewhere") {
      if (policy) return none(unknown);
      return none(place === "rex" ? "it runs in a Rex pane, which only takes the human's answers" : "it last posted from outside T3");
    }
    const since = ago(SESSION_DAYS * 24 * 60 * 60_000);
    const seesPost = (scope: string | null) => !scope || this.scopes.get(scope)?.policy.allowsPost(post) === true;
    const sessions = this.db
      .listAgentSessions(to, since)
      .filter((s) => seesPost(s.scope) && (!policy || (policy.allowsHost(s.host) && policy.allowsPost(s))));
    const session = currentSession(sessions);
    if (session === "several") return none("it is posting from several T3 threads at once, so send to one with bodo_t3");
    if (!session) return none(unknown);
    if (session.threadId === post.threadId) return none("it is the thread you are in");
    const owner = threadOwner(to, this.db.listThreadAgents(session.threadId, since));
    if (owner) return none(policy ? unknown : `the thread it last posted from is ${owner}'s`);
    const nodes = this.db.listT3Nodes();
    if (nodes.some((n) => n.payload.threads.some((t) => t.id === session.threadId && t.isSubagent))) {
      return none("that name belongs to a subagent");
    }
    const host = this.nudgeHost(session, nodes);
    if (!host || (policy && !policy.allowsHost(host))) return none("its machine can't be reached");
    const boardUrl = (session.scope && this.scopes.get(session.scope)?.boardUrl) || this.boardUrl;
    return { route: { kind: "t3", host, threadId: session.threadId }, boardUrl };
  }

  /** Someone starts on a handoff. Returns null when the post isn't one. */
  takeHandoff(postId: string, by: string): { post: Post; won: boolean } | null {
    const res = this.db.takeHandoff(postId, by);
    if (res?.won) this.broadcastStateAndAlerts();
    return res;
  }

  /** Records that an agent has seen the results left for it. */
  sawResults(postIds: string[]): void {
    this.db.markResultsSeen(postIds);
  }

  /** What a post asks for, when it is something the human may always say yes to. */
  private alwaysKindOf(post: Post): AlwaysKind | null {
    // Scoped boards never carry the human's authority, nor does a question for another agent
    if (post.scope || !post.repo || post.to || post.multiSelect || post.state !== "needs-you") return null;
    if (post.source === "human") return null;
    return alwaysKind(post.recommended);
  }

  private hasAlwaysYes(repo: string, kind: AlwaysKind): boolean {
    return this.db.listAlwaysYes().some((r) => r.kind === kind && r.repo.toLowerCase() === repo.toLowerCase());
  }

  /** Gives the yes the human left standing, before the question alerts anyone. */
  private answerAlways(post: Post): Post | null {
    const kind = this.alwaysKindOf(post);
    if (!kind || !this.hasAlwaysYes(post.repo!, kind) || mustAsk(post)) return null;
    const res = this.createReply(
      { postId: post.id, message: post.recommended!, author: ALWAYS_AUTHOR, source: "human", resolve: true },
      true
    );
    return res?.post ?? null;
  }

  setAlwaysYes(repo: string, kind: AlwaysKind, on: boolean): void {
    this.db.setAlwaysYes(repo, kind, on);
    this.broadcastStateAndAlerts();
  }

  /** Why an answer to a post comes too late, or null while the post is as the human saw it. */
  lateForPost(postId: string, seen: SeenPost): string | null {
    const post = this.db.getPost(postId);
    if (!post) return null;
    const isQuestion = post.state === "needs-you" || post.state === "blocked" || post.deferred;
    const last = this.db.lastByHuman(postId);
    if (last && !seen.replies.includes(last.id)) {
      if (last.author === ALWAYS_AUTHOR) return `Bodo already answered ${quote(last.message)} for you.`;
      return `You already ${isQuestion ? "answered" : "wrote"} ${quote(last.message)}.`;
    }
    if (!seen.open || !post.resolvedAt) return null;
    if (isQuestion) return "This question is already closed.";
    return post.state === "todo" ? "This task is already done." : null;
  }

  /** `deliver` sends an answer on to the destination that asked. */
  createReply(input: CreateReplyInput, deliver = false, via?: string): { post: Post } | null {
    const existing = this.db.getPost(input.postId);
    if (!existing) return null;
    const keepWorking =
      Boolean(existing.threadId) ||
      Date.now() - (this.lastWaited.get(existing.id) ?? 0) < 60_000 ||
      this.replyDeliveryTarget(existing, this.db.listT3Nodes()) !== null;
    const res = this.db.createReply(input, { keepWorking });
    if (!res) return null;
    this.failedDeliveries.delete(input.postId);
    if (res.reply.author.toLowerCase() !== res.post.agent.toLowerCase()) {
      const words = replyWords(res.post);
      const text = [
        `[Bodo reply to post:${res.post.id}] ${res.reply.source === "human" || res.reply.source === "cli" ? "The human" : res.reply.author} ${words.did} on Bodo.`,
        `${words.about}: ${res.post.message}`,
        `${words.reply}: ${res.reply.message}`,
        `Answered by ${res.reply.author} (source: ${res.reply.source}) at ${res.reply.createdAt}.`,
        ...(byHuman(res.reply) ? taskStatus(res.post) : []),
      ].join("\n\n");
      this.emitAgentEvent({
        event: "reply",
        agent: res.post.agent,
        postId: res.post.id,
        createdAt: res.reply.createdAt,
        text,
        post: res.post,
        reply: res.reply,
      });
    }
    if (deliver && res.reply.source === "human") this.scheduleDelivery(res.post);
    this.emit({ type: "reply", data: via ? { ...res.reply, via } : res.reply });
    this.broadcastStateAndAlerts();
    return { post: res.post };
  }

  dismissItem(id: string): void {
    this.db.dismissItem(id);
    this.broadcastStateAndAlerts();
  }

  resolvePost(postId: string, by: string | null = null, notify = false): Post | null {
    const post = this.db.resolvePost(postId, by);
    if (!post) return null;
    this.emit({ type: "resolved", data: post });
    this.broadcastStateAndAlerts();
    if (
      notify &&
      by === "you" &&
      post.state === "todo" &&
      post.agent.toLowerCase() !== "you"
    ) {
      const text = [
        `[Bodo task done for post:${post.id}] The human checked off your task on Bodo.`,
        `Task: ${post.message}`,
        `Completed at ${post.resolvedAt}.`,
      ].join("\n\n");
      this.emitAgentEvent({
        event: "todo_done",
        agent: post.agent,
        postId: post.id,
        createdAt: post.resolvedAt ?? new Date().toISOString(),
        text,
        post,
      });
      const host = post.threadId ? this.nudgeHost(post, this.db.listT3Nodes()) : null;
      if (host && post.threadId) {
        void this.runT3Action({
          action: "send",
          host,
          threadId: post.threadId,
          message: text,
        }).catch(() => {});
      } else {
        const callback = this.db.getPostCallback(post.id);
        const hook = callback ? null : this.db.getAgentHook(post.agent);
        const target = callback
          ? { url: callback.url, secret: callback.secret, hookAgent: null as string | null }
          : hook && hook.events.includes("todo_done")
            ? { url: hook.url, secret: hook.secret, hookAgent: hook.agent }
            : null;
        if (target) {
          const payload: WebhookPayload = {
            event: "todo_done",
            boardUrl: this.boardUrl,
            agent: post.agent,
            text,
            post: summarizePost(post),
          };
          void sendWebhook({ url: target.url, secret: target.secret, payload })
            .then((res) => {
              if (target.hookAgent) {
                this.db.recordHookDelivery(target.hookAgent, res.status, res.ok ? null : (res.error ?? "Failed"));
                this.broadcastStateAndAlerts();
              }
            })
            .catch(() => {});
        }
      }
    }
    return post;
  }

  /** Lists recent agent events after `afterSeq` (for SSE `Last-Event-ID` resume). */
  listAgentEventsSince(agent: string, afterSeq: number, scope?: ScopeContext): AgentEvent[] {
    const target = agent.trim().replace(/^@/, "").toLowerCase();
    return this.recentAgentEvents.filter(
      (ev) =>
        ev.seq > afterSeq &&
        ev.agent.toLowerCase() === target &&
        (!scope || scope.policy.allowsPost(ev.post))
    );
  }

  /** Sends a signed test ping to a registered agent webhook. */
  async testAgentHook(agent: string): Promise<WebhookSendResult> {
    const hook = this.db.getAgentHook(agent);
    if (!hook) return { ok: false, status: 404, error: `No webhook registered for "${agent}".` };
    const res = await this.deliverWebhookToHook(hook, {
      event: "test",
      boardUrl: this.boardUrl,
      agent: hook.agent,
      text: `Test ping from Bodo (${this.boardUrl}) — webhook delivery for ${hook.agent} is working.`,
    });
    return res;
  }

  /** Broadcasts updated state after hook CRUD. */
  notifyHooksChanged(): void {
    this.broadcastStateAndAlerts();
  }

  private emitAgentEvent(ev: Omit<AgentEvent, "seq">): void {
    const full: AgentEvent = { ...ev, seq: ++this.agentEventSeq };
    this.recentAgentEvents.push(full);
    if (this.recentAgentEvents.length > 200) {
      this.recentAgentEvents.splice(0, this.recentAgentEvents.length - 200);
    }
    this.emit({ type: "agent_event", data: full });
  }

  private async deliverWebhookToHook(
    hook: { agent: string; url: string; secret: string | null },
    payload: WebhookPayload
  ): Promise<WebhookSendResult> {
    const res = await sendWebhook({ url: hook.url, secret: hook.secret, payload });
    this.db.recordHookDelivery(hook.agent, res.status, res.ok ? null : (res.error ?? "Webhook delivery failed"));
    this.broadcastStateAndAlerts();
    return res;
  }

  /** Moves an open question/blocker onto the human's task list without alerting. */
  deferToTodo(postId: string): Post | null {
    const post = this.db.convertToTodo(postId);
    if (!post) return null;
    this.emit({ type: "resolved", data: post });
    this.broadcastStateAndAlerts();
    return post;
  }

  /** Records that the asker has seen these answers. */
  pickedUp(postIds: string[]): void {
    const unshown = postIds.flatMap((id) => [...this.inFlightReplyIds(id)]);
    if (this.db.markPickedUp(postIds, unshown)) this.broadcastStateAndAlerts();
  }

  /** The machine whose T3 can be told about this answer. */
  private nudgeHost(post: Pick<Post, "threadId" | "host">, nodes: StoredT3Node[]): string | null {
    if (!post.threadId) return null;
    const node =
      nodes.find((n) => n.payload.threads.some((t) => t.id === post.threadId)) ??
      // Settled threads aren't listed, but can still be messaged
      nodes.find((n) => n.host === post.host);
    return node && (node.host === this.hubHost || node.relayUrl) ? node.host : null;
  }

  /** Where a human's answer can be pushed: an enrolled pane, a T3 thread or a webhook. */
  private replyDeliveryTarget(
    post: Post,
    nodes: StoredT3Node[]
  ):
    | { kind: "rex" }
    | { kind: "t3"; host: string; threadId: string }
    | { kind: "webhook"; url: string; secret: string | null; hookAgent: string | null; event: "reply" | "todo_done" }
    | null {
    if (this.rex.connected(post)) return { kind: "rex" };
    const host = this.nudgeHost(post, nodes);
    if (host && post.threadId) return { kind: "t3", host, threadId: post.threadId };
    const callback = this.db.getPostCallback(post.id);
    if (callback) return { kind: "webhook", url: callback.url, secret: callback.secret, hookAgent: null, event: "reply" };
    // An agent-wide hook can belong to another pane.
    if (post.rexBlock) return null;
    const hook = this.db.getAgentHook(post.agent);
    // One that only wants to hear about finished tasks still gets the reply that finished one
    const event = (["reply", "todo_done"] as const).find(
      (e) => hook?.events.includes(e) && (e === "reply" || (post.state === "todo" && post.resolvedAt))
    );
    if (hook && event) return { kind: "webhook", url: hook.url, secret: hook.secret, hookAgent: hook.agent, event };
    return null;
  }

  /** Reply IDs currently being sent to this post's destination. */
  inFlightReplyIds(postId: string): ReadonlySet<string> {
    return this.inFlightDeliveries.get(postId)?.replyIds ?? EMPTY_REPLY_IDS;
  }

  /** An agent that is waiting on the question gets the answer first, so it isn't told twice. */
  private scheduleDelivery(post: Post): void {
    if (post.pickup !== "waiting") return;
    if (!this.replyDeliveryTarget(post, this.db.listT3Nodes())) {
      // Show Nudge as soon as the watcher reconnects. Never replay old terminal input automatically.
      if (post.rexBlock) this.failedDeliveries.add(post.id);
      return;
    }
    clearTimeout(this.deliveries.get(post.id));
    // Between two waits, an agent may take a while to ask again
    const polling = Date.now() - (this.lastWaited.get(post.id) ?? 0) < 60_000;
    const run = async () => {
      if (this.inFlightDeliveries.has(post.id)) {
        this.deliveries.set(post.id, setTimeout(run, this.deliveryGraceMs));
        return;
      }
      this.deliveries.delete(post.id);
      const res = await this.nudge(post.id).catch(() => null);
      if (this.stopped) return;
      if (res && res.status !== 502 && !(post.rexBlock && res.status === 409 && !this.rex.connected(post))) return;
      this.failedDeliveries.add(post.id);
      this.broadcastStateAndAlerts();
    };
    this.deliveries.set(post.id, setTimeout(run, this.deliveryGraceMs * (polling ? 5 : 1)));
  }

  /** Sends everything the human wrote that the agent hasn't had to the destination that asked. */
  async nudge(postId: string): Promise<{ ok: boolean; status: number; error?: string }> {
    const post = this.db.getPost(postId);
    if (!post) return { ok: false, status: 404, error: "Post not found" };
    const unhad = this.db.listUnhad(postId);
    if (post.pickup !== "waiting" || unhad.length === 0) {
      return { ok: false, status: 409, error: "Its agent already has this answer." };
    }
    if (post.nudgedAt) return { ok: false, status: 409, error: "Already sent." };
    if (this.inFlightDeliveries.has(postId)) return { ok: false, status: 409, error: "Already sending." };
    const target = this.replyDeliveryTarget(post, this.db.listT3Nodes());
    if (!target) {
      const error = post.rexBlock ? "Rex watcher is offline." : "Its T3 thread or webhook can't be reached.";
      return { ok: false, status: 409, error };
    }

    const latest = unhad.at(-1)!;
    const claim = this.db.claimDelivery(postId, latest.id);
    if (!claim) return { ok: false, status: 409, error: "Already sending." };

    this.inFlightDeliveries.set(postId, {
      claim,
      replyIds: new Set(unhad.map((r) => r.id)),
    });
    const words = replyWords(post);
    const formattedMessage = [
      `[Bodo reply to post:${post.id}] ${
        latest.author === ALWAYS_AUTHOR
          ? "The human always says yes to this kind of question here, so Bodo answered it for them."
          : `The human ${words.did} on Bodo.`
      }`,
      `${words.about}: ${post.message}`,
      ...unhad.map((r) => `${words.reply}: ${r.message}`),
      // Who and when make it a record the agent can act on
      `Answered by the human (source: ${latest.source}) at ${latest.createdAt}.`,
      ...taskStatus(post),
      "If you already have this answer, there is nothing more to do.",
    ].join("\n\n");
    let delivered = false;
    try {
      if (target.kind === "rex") {
        const ok = await this.rex.deliver(post, { postId, replyId: latest.id, claim, text: formattedMessage });
        if (!ok) return { ok: false, status: 502, error: "Rex did not confirm submission." };
      } else if (target.kind === "t3") {
        const res = await this.runT3Action({
          action: "send",
          host: target.host,
          threadId: target.threadId,
          message: formattedMessage,
        });
        if (!res.ok) return { ok: false, status: 502, error: res.error ?? "Could not reach T3." };
      } else {
        const res = await sendWebhook({
          url: target.url,
          secret: target.secret,
          payload: {
            event: target.event,
            boardUrl: this.boardUrl,
            agent: post.agent,
            text: formattedMessage,
            post: summarizePost(post),
            reply: summarizeReply(latest),
            replies: unhad.map(summarizeReply),
          },
        });
        if (target.hookAgent) {
          this.db.recordHookDelivery(
            target.hookAgent,
            res.status,
            res.ok ? null : (res.error ?? "Webhook delivery failed")
          );
        }
        if (!res.ok) return { ok: false, status: 502, error: res.error ?? "Could not reach webhook." };
      }
      if (this.stopped) return { ok: false, status: 503, error: "Board stopped." };
      delivered = true;
      this.failedDeliveries.delete(postId);
      this.db.markNudged(postId, unhad.map((r) => r.id), claim);
      this.broadcastStateAndAlerts();
      return { ok: true, status: 200 };
    } finally {
      if (!delivered && !this.stopped) this.db.releaseDeliveryClaim(postId, claim);
      if (this.inFlightDeliveries.get(postId)?.claim === claim) {
        this.inFlightDeliveries.delete(postId);
      }
    }
  }

  stop(): void {
    this.stopped = true;
    this.rex.stop();
    clearInterval(this.ticker);
    for (const timer of this.deliveries.values()) clearTimeout(timer);
    this.deliveries.clear();
    this.unwoken.clear();
  }

  syncT3Node(payload: T3NodeSyncPayload): void {
    const prev = this.db.getT3Node(payload.host);
    this.db.upsertT3Node(payload);
    const live: string[] = [];
    const stopped: string[] = [];
    for (const t of payload.threads) {
      const running = ACTIVE_RUN_STATUSES.has(t.runStatus) || t.pendingRequests.length > 0;
      (running ? live : stopped).push(t.id);
      if (t.runStatus === "failed") {
        const key = `${t.id}:${t.updatedAt}`;
        if (!this.handledFailedDeliveries.has(key)) {
          const reopened = this.db.reopenFailedDelivery(t.id, t.updatedAt);
          if (reopened.length > 0) {
            this.handledFailedDeliveries.add(key);
            if (this.handledFailedDeliveries.size > 500) {
              const first = this.handledFailedDeliveries.values().next().value;
              if (first) this.handledFailedDeliveries.delete(first);
            }
            for (const postId of reopened) this.failedDeliveries.add(postId);
          }
        }
      }
    }
    this.db.syncThreadPresence(payload.host, live, stopped);
    this.wakeAgentsOn(payload.host);
    const activeCount = payload.threads.filter(
      (t) =>
        !t.isSubagent &&
        (ACTIVE_RUN_STATUSES.has(t.runStatus) || t.pendingRequests.length > 0)
    ).length;
    const prevActiveCount = prev
      ? prev.payload.threads.filter(
          (t) =>
            !t.isSubagent &&
            (ACTIVE_RUN_STATUSES.has(t.runStatus) || t.pendingRequests.length > 0)
        ).length
      : -1;
    if (
      !prev ||
      activeCount !== prevActiveCount ||
      payload.projects.length !== prev.payload.projects.length
    ) {
      this.emit({
        type: "t3_sync",
        data: {
          host: payload.host,
          projectCount: payload.projects.length,
          activeCount,
          firstSync: !prev,
        },
      });
    }
    this.broadcastStateAndAlerts();
  }

  /**
   * The same action from the same tap only happens once. A phone that locks while an answer is on
   * its way never hears back, and sends it again. With `seen`, it only happens while T3 still waits
   * on what the human answered, and they haven't answered it since.
   */
  runT3ActionOnce(key: string, req: T3ActionRequest, seen?: SeenCard): ReturnType<BoardHub["runT3Action"]> {
    const before = this.sendingToT3.get(key);
    if (before) return before.result;
    if (this.db.hasT3Send(key)) return Promise.resolve({ ok: true });
    const error = seen && this.lateForT3(seen);
    if (error) return Promise.resolve({ ok: false, status: 409, error });
    const choice = (req.value as { choice?: unknown } | undefined)?.choice;
    const send: T3Send = { key, card: seen?.card ?? null, message: req.message ?? String(choice ?? "") };
    const result = this.runT3Action(req)
      .then((res) => {
        // One that failed can be tried again
        if (res.ok) this.db.recordT3Send(send);
        return res;
      })
      .finally(() => {
        this.sendingToT3.delete(key);
        if (seen && !this.stopped) this.broadcastStateAndAlerts();
      });
    this.sendingToT3.set(key, { ...send, result });
    return result;
  }

  /** Why an answer for T3 comes too late, or null while it is still waiting for one. */
  private lateForT3({ card, replies }: SeenCard): string | null {
    const last = [...this.sendingToT3.values()].findLast((s) => s.card === card) ?? this.db.lastT3Send(card);
    if (last && !replies.includes(last.key)) return `You already answered ${quote(last.message)}.`;
    const waits =
      !this.db.listDismissedItemIds().has(card) &&
      this.db.listT3Nodes().some(
        ({ host, payload }) =>
          (payload.workflowQuestions ?? []).some((q) => questionCardId(host, q) === card) ||
          payload.threads.some((t) =>
            t.pendingRequests.length > 0
              ? t.pendingRequests.some((r) => requestCardId(t, r) === card)
              : (t.runStatus === "waiting" || t.runStatus === "completed") && stopAlertId(t) === card
          )
      );
    return waits ? null : "This question is no longer waiting for an answer.";
  }

  /** Whether something a browser sent got here, for one that never heard back. */
  async arrived(key: string): Promise<boolean> {
    const sending = await this.sendingToT3.get(key)?.result.catch(() => null);
    return sending?.ok || this.db.hasReply(`rep_${key}`) || this.db.hasT3Send(key);
  }

  async runT3Action(
    req: T3ActionRequest,
    scope?: ScopeContext
  ): Promise<{ ok: boolean; status?: number; output?: unknown; error?: string }> {
    if (scope) {
      if (!req.host?.trim()) {
        return {
          ok: false,
          status: 403,
          error: `Scoped listener "${scope.policy.name}" requires an explicit \`host\`.`,
        };
      }
      if (!scope.policy.allowsHost(req.host)) {
        return {
          ok: false,
          status: 403,
          error: `Host "${req.host}" is outside scope "${scope.policy.name}".`,
        };
      }
    }
    const targetHost = req.host || this.hubHost;

    if (targetHost === this.hubHost) {
      const result = await executeLocalT3Action(req);
      if (result.ok) {
        if (this.localT3Refresh) {
          await this.localT3Refresh().catch(() => {});
        }
        this.broadcastStateAndAlerts();
      }
      return result;
    }

    const node = this.db.getT3Node(targetHost);
    if (!node) {
      const joinUrl = scope ? scope.boardUrl : this.boardUrl;
      return {
        ok: false,
        error: `Unknown T3 host "${targetHost}". Run "bodo join ${joinUrl}" on that machine.`,
      };
    }
    if (!node.relayUrl) {
      return { ok: false, error: `Host "${targetHost}" is registered read-only (no relay URL).` };
    }

    try {
      const res = await fetch(`${node.relayUrl.replace(/\/$/, "")}/action`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(req),
        signal: AbortSignal.timeout(30_000),
      });
      const json = (await res.json()) as { ok: boolean; output?: unknown; error?: string };
      if (json.ok) {
        this.broadcastStateAndAlerts();
      }
      return json;
    } catch (err) {
      return {
        ok: false,
        error: `Could not reach relay on "${targetHost}": ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  private broadcastStateAndAlerts(): void {
    const state = this.getState();
    this.emit({ type: "state", data: state });

    for (const item of state.needsYou) {
      if (!this.shouldAlert(item)) continue;
      this.emit({ type: "needs_you", data: item });
      void this.push?.alert(item);
      if (this.notifyMacos && process.platform === "darwin") {
        this.sendMacosNotification(item);
      }
    }
  }

  /**
   * Decides whether a NeedsYouItem should trigger external notifications (SSE `needs_you`,
   * Web Push, macOS banner). Every item is still visible in `state.needsYou`.
   * - Each item ID is marked notified once so lingering items never re-alert.
   * - Tool approvals (`kind === "t3-request"` with `requestKind !== "waiting"`) are coalesced
   *   per `(host, threadId)` to at most one alert per `approvalCooldownMs` window.
   * - Board posts (`kind === "post"`), workflow questions (`kind === "t3-question"`), and
   *   waiting/stop items (`requestKind === "waiting"`) are never throttled by approval cooldowns.
   */
  private shouldAlert(item: NeedsYouItem): boolean {
    if (!this.db.markAlertNotified(item.id)) return false;
    if (item.kind === "t3-request" && item.requestKind !== "waiting") {
      const threadKey = `t3req-thread:${item.host}:${item.threadId}`;
      return this.db.markAlertNotifiedWithCooldown(threadKey, this.approvalCooldownMs);
    }
    return true;
  }

  /**
   * Whether a stopped T3 turn is still inside its brief post-stop grace period for
   * active back-and-forth human chat. If the agent replied within 15 minutes of a
   * direct human message, we wait `humanActiveWindowMinutes` (default 3m) before
   * surfacing the unanswered question on Bodo — keeping live chat noise-free while
   * still catching threads the human walked away from. Long unattended runs (>15m)
   * and autonomous threads surface immediately.
   */
  private isHumanActiveThread(t: T3Thread, nowMs: number): boolean {
    if (!t.lastHumanMessageAt || this.humanActiveWindowMinutes <= 0) return false;
    const stopMs = Date.parse(t.latestMessageAt || t.updatedAt);
    const humanMs = Date.parse(t.lastHumanMessageAt);
    if (!Number.isFinite(stopMs) || !Number.isFinite(humanMs)) return false;
    if (stopMs - humanMs > INTERACTIVE_TURN_WINDOW_MS) return false;
    return nowMs - stopMs < this.humanActiveWindowMinutes * 60_000;
  }

  private sendMacosNotification(item: NeedsYouItem): void {
    const title = `Bodo · ${item.state === "blocked" ? "Blocked" : "Needs You"}`;
    const subtitle = [item.repo, item.host, item.actor].filter(Boolean).join(" · ");
    const body = item.message.replace(/\s+/g, " ").slice(0, 140);
    const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    const script = `display notification "${esc(body)}" with title "${esc(title)}" subtitle "${esc(subtitle)}"`;
    try {
      Bun.spawn(["osascript", "-e", script], { stdout: "ignore", stderr: "ignore" });
    } catch {
      // Non-fatal
    }
  }
}

/** Defense-in-depth check so delegated/subagent thread IDs never surface as t3stop even from older relays. */
function isSubagentThreadId(id: string): boolean {
  return /^thread:(?:delegated|subagent)/i.test(id);
}

const requestCardId = (t: T3Thread, req: T3PendingRequest) => `t3req:${t.host}:${req.id}`;
const questionCardId = (host: string, q: T3WorkflowQuestion) => `t3q:${host}:${q.runId}:${q.waitName}`;

/**
 * Stable identifier for a `t3stop` item that does not shift on millisecond `updatedAt` jitter:
 * prefers the last assistant message ID, then the last run ordinal, then a digest of the
 * closing message text for older relays that omit both fields.
 */
function stopAlertId(t: T3Thread): string {
  if (t.latestMessageId) return `t3stop:${t.host}:${t.id}:${t.latestMessageId}`;
  if (typeof t.lastRunOrdinal === "number") return `t3stop:${t.host}:${t.id}:run:${t.lastRunOrdinal}`;
  const digest = new Bun.CryptoHasher("sha256")
    .update(t.latestMessage || "")
    .digest("hex")
    .slice(0, 12);
  return `t3stop:${t.host}:${t.id}:msg:${digest}`;
}

/** Whether a Bodo question for this thread was already answered/closed at or after this stop. */
function answeredAfterStop(resolvedAt: string | undefined, stopUpdatedAt: string): boolean {
  if (!resolvedAt) return false;
  const resolvedMs = Date.parse(resolvedAt);
  const stopMs = Date.parse(stopUpdatedAt);
  return Number.isFinite(resolvedMs) && Number.isFinite(stopMs) && resolvedMs >= stopMs;
}

/** The same PR, the same path, a folder and something in it, or a glob and a path it matches. */
export function sameTouch(a: string, b: string): boolean {
  if (a === b) return true;
  if (a.startsWith("#") || b.startsWith("#")) return false;
  const inside = (dir: string, path: string) => path.startsWith(`${dir.replace(/\/\*\*$/, "")}/`);
  const globbed = (glob: string, path: string) => /[*?[{]/.test(glob) && new Bun.Glob(glob).match(path);
  return inside(a, b) || inside(b, a) || globbed(a, b) || globbed(b, a);
}

export function isValidWorkState(value: unknown): value is WorkState {
  return (
    value === "working" ||
    value === "blocked" ||
    value === "needs-you" ||
    value === "todo" ||
    value === "done" ||
    value === "note"
  );
}
