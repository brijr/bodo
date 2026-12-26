import { ALWAYS_AUTHOR, alwaysKind, mustAsk, type AlwaysKind } from "../shared/always";
import type { PostKind } from "../shared/kinds";
import { searchWords } from "../shared/search";
import { DONE, lastWord, STILL_NEEDED, YOU_DO_IT } from "../shared/tasks";
import { STREAM_LIMIT } from "../shared/types";
import type {
  AgentEvent,
  BoardSettings,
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
  T3Run,
  T3Thread,
  T3WorkflowQuestion,
  ThreadPost,
  WorkState,
} from "../shared/types";
import { normalizeRepo, type BoardDb, type StoredT3Node } from "./db";
import {
  failedAfter,
  FAILS_WITHIN_MS,
  GAPS,
  nextTry,
  nextUp,
  outcomeOf,
  startedRun,
  type Delivery,
  type Outcome,
  type SentRun,
} from "./delivery";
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
import { SignIns } from "./signins";
import { executeLocalT3Action } from "../t3/actions";
import type { T3SignIn } from "../t3/signin";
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
  /** Waits between tries at a T3 thread that refuses an answer (ms). */
  deliveryGaps?: number[];
  /** Coalesce per-thread tool approval alerts within this cooldown window (ms). */
  approvalCooldownMs?: number;
  /** Suppress `t3stop` when the human sent a direct T3 message within this many minutes of the stop. */
  humanActiveWindowMinutes?: number;
}

const byHuman = (r: Reply) => r.source === "human" || r.source === "cli";

/** How an agent is told what was written on its post. A task it left isn't a question it asked, unless it was one. */
function replyWords(post: Post): { did: string; about: string; reply: string } {
  if (post.state !== "todo") return { did: "answered your question", about: "You asked", reply: "Answer" };
  if (!post.deferred) return { did: "wrote back on the task you left them", about: "Your task", reply: "Reply" };
  return post.resolvedAt
    ? { did: "answered your question", about: "You asked", reply: "Answer" }
    : { did: "wrote back on your question", about: "You asked", reply: "Reply" };
}

/** What the human's last word on a task means for its agent, beyond the words themselves. */
export function taskStatus(post: Post): string[] {
  const said = lastWord(post)?.message;
  if (post.state !== "todo" || !said) return [];
  const reply = `bodo_reply(post_id="${post.id}", message="…", author="${post.agent}")`;
  if (post.resolvedAt) {
    if (said === DONE) return ["They did it, so this is finished."];
    if (said === YOU_DO_IT) return ["They want you to do it yourself. That is their OK for what it says and nothing more. It is closed now."];
    return post.deferred ? [] : ["The task is closed with this. If you still need something from them, ask again."];
  }
  if (said === STILL_NEEDED) {
    return [
      `They want to know whether this is still needed. If it isn't, close it: bodo_reply(post_id="${post.id}", action="resolve", author="${post.agent}"). If it is, write back on the same post with where things stand, in a line or two: ${reply}.`,
    ];
  }
  return [`It is still open on their board. If this needs an answer, write back on the same post: ${reply}.`];
}

/** The human said they did it, which agents can ask to hear about on its own. */
const isTaskDone = (post: Post) =>
  post.state === "todo" && post.resolvedAt !== null && lastWord(post)?.message === DONE;

/** The human's own words back to them, short enough for a message on a phone. */
function quote(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return `“${flat.length > 60 ? `${flat.slice(0, 59).trimEnd()}…` : flat}”`;
}

const ACTIVE_RUN_STATUSES = new Set(["running", "queued", "preparing", "starting", "waiting"]);
const EMPTY_REPLY_IDS: ReadonlySet<string> = new Set();
/** A machine that couldn't be reached is tried again as it checks in, this many times. Then it waits its turn. */
const CHECK_IN_TRIES = 3;
/** How long the board says that it stopped trying. */
const GAVE_UP_SHOWN_MS = 2 * 24 * 60 * 60 * 1000;
/** The setting that says whether agents may wake each other. */
const AGENTS_WAKE = "agents-wake";
/** The setting that says what a busy agent does with what the human writes. */
const WHEN_BUSY = "when-busy";

/** An answer for T3, and the request or message it is about. */
interface T3Send {
  key: string;
  card: string | null;
  message: string;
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
  /** Posts with an answer about to be delivered to a pane or webhook. What goes to T3 is in the database. */
  private deliveries = new Map<string, ReturnType<typeof setTimeout>>();
  /** What is being sent to T3 this moment, by post, with its thread. */
  private sending = new Map<string, string>();
  /** What T3 last said about the runs it has, and when to ask again. */
  private asked = new Map<string, { outcome: Outcome; again: number }>();
  /** Posts whose machine didn't take the last try, rather than its T3 refusing it. */
  private unreached = new Set<string>();
  private pumpTimer: ReturnType<typeof setTimeout> | undefined;
  private failedDeliveries = new Set<string>();
  /** What a browser is sending to T3, by the key it gave each tap. What got there is in the database. */
  private sendingToT3 = new Map<string, T3Send & { result: ReturnType<BoardHub["runT3Action"]> }>();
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
  private deliveryGaps: number[];
  private approvalCooldownMs: number;
  private humanActiveWindowMinutes: number;
  private hasGracedStop = false;
  private localT3Refresh: (() => Promise<void>) | null = null;
  /** Bodo's own sign-in to the T3 on this machine, which only the human can give. */
  localSignIn: T3SignIn | null = null;
  readonly signIns = new SignIns(this);
  /**
   * Answers that were typed on the board. Agents can write as anyone, and Bodo answers some
   * questions itself. After a restart those that are left just wait their turn.
   */
  private typed = new Set<string>();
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
    this.deliveryGaps = opts.deliveryGaps ?? GAPS;
    this.approvalCooldownMs = opts.approvalCooldownMs ?? DEFAULT_APPROVAL_COOLDOWN_MS;
    this.humanActiveWindowMinutes = opts.humanActiveWindowMinutes ?? DEFAULT_HUMAN_ACTIVE_WINDOW_MINUTES;
    // Questions expire and graced interactive stops mature with nobody posting
    this.ticker = setInterval(() => {
      if (this.db.tick() || this.hasGracedStop) this.broadcastStateAndAlerts();
    }, 20_000);
    this.ticker.unref?.();
    // Go on with what the last process left. What it was sending just then may not have got there
    const left = this.db.listDeliveries();
    for (const d of left) {
      if (d.nextAt === null && d.runs.length === 0 && !d.gaveUpAt) this.db.saveDelivery({ ...d, nextAt: Date.now() });
    }
    if (left.length > 0) this.pumpTimer = setTimeout(() => this.pump(), this.deliveryGraceMs);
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

  async refreshLocalT3(): Promise<void> {
    await this.localT3Refresh?.().catch(() => {});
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
        ...(!scope && node.payload.signIn && { signIn: node.payload.signIn }),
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

    const wanted = (p: Post) =>
      (!filter?.host || p.host === filter.host) &&
      (!filter?.repo || p.repo?.toLowerCase() === filter.repo.toLowerCase());
    const attentionPosts = this.db.listUnresolvedAttentionPosts(policy).filter(wanted);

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

    const undelivered = this.asStream(this.db.listUndelivered(policy).filter(wanted), storedNodes);
    const todos = this.asStream(this.db.listOpenTodos(policy).filter(wanted), storedNodes).map((p) => ({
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
      undelivered,
      nodes,
      ...(scope ? {} : { hooks: this.db.listAgentHooks(), alwaysYes: this.db.listAlwaysYes(), settings: this.settings() }),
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
    const deliveries = new Map(this.db.listDeliveries().map((d) => [d.postId, d]));
    return posts.map(this.destinations(nodes)).map((p) => {
      if (p.pickup !== "waiting" || p.nudgedAt) return p;
      const d = deliveries.get(p.id);
      const delivering = this.sending.has(p.id) || Boolean(d?.runs.some((r) => r.runId));
      return {
        ...p,
        canNudge: this.replyDeliveryTarget(p, nodes) !== null,
        deliveryFailed: this.failedDeliveries.has(p.id) || Boolean(d && (d.fails > 0 || d.gaveUpAt)) || undefined,
        delivering: delivering || undefined,
        retryAt: !delivering && d?.fails && d.nextAt !== null ? new Date(d.nextAt).toISOString() : undefined,
        gaveUp: Boolean(d?.gaveUpAt) || undefined,
      };
    });
  }

  /** Every post there is, or those with all the words of `q` in them: the state has only the newest. */
  posts(
    { q = "", ...opts }: { q?: string; repo?: string; kind?: PostKind; limit?: number; cursor?: string },
    scope?: ScopeContext
  ): { posts: Post[]; next: string | null } {
    const policy = scope?.policy;
    const { posts, next } = this.db.pagePosts({ ...opts, words: searchWords(q), policy });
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

  /** Whether what the human writes goes into the turn a busy agent is on, or waits for it to end. */
  whenBusy(): "wait" | "now" {
    return this.db.getSetting(WHEN_BUSY) === "now" ? "now" : "wait";
  }

  setWhenBusy(when: "wait" | "now"): void {
    this.db.setSetting(WHEN_BUSY, when);
    this.broadcastStateAndAlerts();
  }

  /** Whether to try that on a machine. The human has to allow it there first, for as long as T3 lets them. */
  private steers(host: string): boolean {
    const state = this.db.getT3Node(host)?.payload.signIn?.state;
    return this.whenBusy() === "now" && (state === "on" || state === "partly");
  }

  settings(): BoardSettings {
    return { agentsWake: this.agentsWake(), whenBusy: this.whenBusy() };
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
      this.deliver({ postId: post.id, host, threadId, message, byHuman });
    }
    return wakeNote(post, found.route);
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
    for (const d of this.db.listDeliveries()) {
      if (postIds.includes(d.postId) && !this.sending.has(d.postId)) this.forget(d);
    }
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
        event: byHuman(res.reply) && isTaskDone(res.post) ? "todo_done" : "reply",
        agent: res.post.agent,
        postId: res.post.id,
        createdAt: res.reply.createdAt,
        text,
        post: res.post,
        reply: res.reply,
      });
    }
    if (deliver && input.author !== ALWAYS_AUTHOR) this.typed.add(res.reply.id);
    if (deliver && res.reply.source === "human") this.scheduleDelivery(res.post);
    this.emit({ type: "reply", data: via ? { ...res.reply, via } : res.reply });
    this.broadcastStateAndAlerts();
    return { post: res.post };
  }

  dismissItem(id: string): void {
    this.db.dismissItem(id);
    this.broadcastStateAndAlerts();
  }

  resolvePost(postId: string, by: string | null = null): Post | null {
    const post = this.db.resolvePost(postId, by);
    if (!post) return null;
    this.emit({ type: "resolved", data: post });
    this.broadcastStateAndAlerts();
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
    if (!this.db.markPickedUp(postIds, unshown)) return;
    this.pump();
    this.broadcastStateAndAlerts();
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
    const done = isTaskDone(post);
    const callback = this.db.getPostCallback(post.id);
    if (callback) {
      return { kind: "webhook", url: callback.url, secret: callback.secret, hookAgent: null, event: done ? "todo_done" : "reply" };
    }
    // An agent-wide hook can belong to another pane.
    if (post.rexBlock) return null;
    const hook = this.db.getAgentHook(post.agent);
    const event = (["todo_done", "reply"] as const).find((e) => hook?.events.includes(e) && (e === "reply" || done));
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
    const target = this.replyDeliveryTarget(post, this.db.listT3Nodes());
    if (!target) {
      // Show Nudge as soon as the watcher reconnects. Never replay old terminal input automatically.
      if (post.rexBlock) this.failedDeliveries.add(post.id);
      return;
    }
    clearTimeout(this.deliveries.get(post.id));
    // Between two waits, an agent may take a while to ask again
    const polling = Date.now() - (this.lastWaited.get(post.id) ?? 0) < 60_000;
    const grace = this.deliveryGraceMs * (polling ? 5 : 1);
    if (target.kind === "t3") {
      const { host, threadId } = target;
      this.deliver({ postId: post.id, host, threadId, message: null, byHuman: true }, grace);
      return;
    }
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
    this.deliveries.set(post.id, setTimeout(run, grace));
  }

  /** Puts an answer or a handoff on its way to a T3 thread, where it is sent until its agent has it. */
  private deliver(d: Pick<Delivery, "postId" | "host" | "threadId" | "message" | "byHuman">, wait = 0): void {
    const runs = this.db.getDelivery(d.postId)?.runs ?? [];
    this.db.saveDelivery({ ...d, fails: 0, nextAt: Date.now() + wait, runs, gaveUpAt: null });
    this.pump();
  }

  /** Sends what is due, asks after what T3 has, and drops what is over. Then waits for the next of those. */
  private pump(): void {
    clearTimeout(this.pumpTimer);
    if (this.stopped) return;
    const now = Date.now();
    const rows = this.db.listDeliveries().filter((d) => {
      // T3 that can't say how a run went has had its time to show the thread as failed
      const runs = d.runs.filter((r) => r.runId || now - Date.parse(r.sentAt) < FAILS_WITHIN_MS);
      if (runs.length < d.runs.length) this.db.saveDelivery(Object.assign(d, { runs }));
      return this.sending.has(d.postId) || !this.isOver(d);
    });
    if (rows.length === 0) return;

    const unsure = new Set(this.sending.values());
    for (const d of rows) {
      for (const run of d.runs) {
        if (!run.runId) continue;
        const last = this.asked.get(run.runId);
        if (!last || last.outcome === "early") unsure.add(d.threadId);
        if (!last || last.again <= now) void this.askAfter(d, run);
      }
    }
    const busy = this.busyThreads();
    for (const d of nextUp(rows.filter((d) => !this.sending.has(d.postId)), now, unsure, busy)) void this.send(d);

    // Whatever is held back is looked at again when something changes, and now and then in case nothing says so
    const later = now + this.deliveryGraceMs * 4;
    const next = Math.min(
      ...rows.flatMap((d) => [
        ...(d.nextAt === null ? [] : [d.nextAt > now ? d.nextAt : later]),
        ...(d.gaveUpAt ? [Date.parse(d.gaveUpAt) + GAVE_UP_SHOWN_MS] : []),
        ...d.runs.map((r) => (r.runId ? (this.asked.get(r.runId)?.again ?? later) : Date.parse(r.sentAt) + FAILS_WITHIN_MS)),
      ])
    );
    const wait = Math.min(Math.max(next - now + 2, this.deliveryGraceMs / 2), 10 * 60_000);
    this.pumpTimer = setTimeout(() => this.pump(), wait);
  }

  /** Threads on a turn right now. One that waits on the human there isn't getting anywhere, so it doesn't count. */
  private busyThreads(): Set<string> {
    const since = Date.now() - this.nodeOnlineTtlSeconds * 1000;
    return new Set(
      this.db
        .listT3Nodes()
        .filter((n) => Date.parse(n.syncedAt) >= since && !this.steers(n.host))
        .flatMap((n) => n.payload.threads.filter((t) => t.runStatus !== "waiting" && ACTIVE_RUN_STATUSES.has(t.runStatus)))
        .map((t) => t.id)
    );
  }

  /** Drops a delivery whose agent has it, or no longer needs it. */
  private isOver(d: Delivery): boolean {
    const now = Date.now();
    const post = this.db.getPost(d.postId);
    const by = post?.resolvedBy?.toLowerCase();
    let had = false;
    let over = !post || (d.gaveUpAt !== null && now - Date.parse(d.gaveUpAt) > GAVE_UP_SHOWN_MS);
    if (post && d.message === null) {
      had = post.pickup !== "waiting";
      over ||= by === post.agent.toLowerCase() || by === "expired" || by?.startsWith("replaced by ") === true;
    } else if (post) {
      had = Boolean(post.handoff?.wokenAt) || (d.nextAt === null && !d.runs.some((r) => r.runId));
      over ||= Boolean(post.resolvedAt) || post.handoff?.status === "taken" || d.gaveUpAt !== null;
      over ||= !d.byHuman && !this.agentsWake();
    }
    if (!over && (!had || d.runs.some((r) => !r.runId))) return false;
    if (d.fails > 0 && !d.gaveUpAt) this.log(d, had ? "has arrived" : "is no longer needed");
    this.forget(d);
    return true;
  }

  private forget(d: Delivery): void {
    for (const run of d.runs) {
      this.asked.delete(run.runId);
      if (run.claim) this.db.releaseDeliveryClaim(d.postId, run.claim);
    }
    this.unreached.delete(d.postId);
    this.db.dropDelivery(d.postId);
  }

  /** For the log of the board's own machine: never what was asked or answered. */
  private log(d: Delivery, what: string): void {
    console.log(`${d.message === null ? "Answer" : "Handoff"} to post:${d.postId} for T3 thread ${d.threadId} ${what}.`);
  }

  private async send(d: Delivery): Promise<void> {
    const post = this.db.getPost(d.postId)!;
    if (d.message !== null) {
      await this.sendToT3(d, d.message, [], null, post.scope ? this.scopes.get(post.scope) : undefined);
      if (this.stopped) return;
      this.pump();
      this.broadcastStateAndAlerts();
      return;
    }
    if (post.pickup !== "waiting") return this.db.saveDelivery({ ...d, nextAt: null });
    const target = this.replyDeliveryTarget(post, this.db.listT3Nodes());
    if (target && target.kind !== "t3") {
      this.forget(d);
      this.scheduleDelivery(post);
      return;
    }
    await this.nudge(d.postId).catch(() => null);
    const row = this.stopped ? null : this.db.getDelivery(d.postId);
    // It didn't get as far as T3
    if (row && row.nextAt === d.nextAt && !this.sending.has(d.postId)) {
      this.refused({ ...row, nextAt: null }, "could not be sent");
      this.pump();
      this.broadcastStateAndAlerts();
    }
  }

  /**
   * T3 taking a message isn't its agent having it: the run it starts can be refused straight away.
   * So it counts once that run turns out to be a real one. T3 that doesn't name the run is taken at
   * its word, unless the thread shows as failed soon after.
   */
  private async sendToT3(
    d: Delivery,
    message: string,
    replyIds: string[],
    claim: string | null,
    scope?: ScopeContext
  ): Promise<{ ok: boolean; error?: string }> {
    const sentAt = new Date().toISOString();
    this.sending.set(d.postId, d.threadId);
    this.db.saveDelivery({ ...d, nextAt: null, gaveUpAt: null });
    // It already failed before this, so that says nothing about it
    for (const { payload } of this.db.listT3Nodes()) {
      for (const t of payload.threads) if (t.id === d.threadId && t.runStatus === "failed") this.noteFailure(t);
    }
    const theirs = d.message === null ? replyIds.every((id) => this.typed.has(id)) : d.byHuman;
    const mode = theirs && this.steers(d.host) ? { mode: "steer" as const } : {};
    const res = await this.runT3Action({ action: "send", host: d.host, threadId: d.threadId, message, ...mode }, scope)
      .catch((err) => ({ ok: false, error: String(err), output: undefined }))
      .finally(() => this.sending.delete(d.postId));
    if (this.stopped) return { ok: false, error: "Board stopped." };

    // A second answer may have come in meanwhile, with a time of its own
    const row = this.db.getDelivery(d.postId);
    if (row && !res.ok) {
      this.unreached.add(d.postId);
      if (claim) this.db.releaseDeliveryClaim(d.postId, claim);
      this.refused(row, "could not be sent");
    } else if (row) {
      this.unreached.delete(d.postId);
      const { read = false, ...started } = startedRun(res.output) ?? { runId: "", messageId: null, steered: false };
      const run: SentRun = { ...started, replyIds, sentAt, claim };
      if (d.fails > 0) this.log(d, "was sent again");
      this.db.saveDelivery({ ...row, runs: [...row.runs, run] });
      if (!run.runId || read) this.landed(d.postId, run, read);
    }
    return res;
  }

  /** Asks T3 how a run it started is doing. */
  private async askAfter(d: Delivery, run: SentRun): Promise<void> {
    const { runId, messageId } = run;
    const last = this.asked.get(runId)?.outcome ?? "early";
    this.asked.set(runId, { outcome: last, again: Infinity });
    const res = await this.runT3Action({
      action: "run",
      host: d.host,
      threadId: d.threadId,
      runId,
      messageId: messageId ?? undefined,
    }).catch(() => null);
    if (this.stopped) return;
    const row = this.db.getDelivery(d.postId);
    // Its agent got it some other way meanwhile
    if (!row?.runs.some((r) => r.runId === runId)) return void this.asked.delete(runId);

    const now = Date.now();
    const age = now - Date.parse(run.sentAt);
    const state = res?.ok ? (res.output as T3Run | null | undefined) : null;
    // T3 may take a moment to write a run down. A machine with an older Bodo doesn't know the question
    const cantSay = res?.ok ? !state && age > this.deliveryGraceMs * 4 : /^Unknown T3 action/.test(res?.error ?? "");
    const outcome = state ? outcomeOf(state, run.steered) : res?.ok ? "early" : "going";
    const others = { ...row, runs: row.runs.filter((r) => r.runId !== runId) };
    if (cantSay) {
      this.db.saveDelivery({ ...others, runs: [...others.runs, { ...run, runId: "" }] });
      this.landed(d.postId, { ...run, runId: "" }, false);
    } else if (outcome === "had") {
      this.landed(d.postId, run, true);
    } else if (outcome === "refused" || outcome === "dropped" || (!state && nextTry(0, now, Date.parse(run.sentAt)) === null)) {
      if (run.claim) this.db.releaseDeliveryClaim(d.postId, run.claim);
      if (outcome === "refused") this.refused(others, "was refused");
      else this.gaveUp(others);
    } else {
      this.asked.set(runId, { outcome, again: now + this.deliveryGraceMs * (outcome === "early" ? 0.5 : 4) });
      if (outcome === last) return this.pump();
    }
    if (!this.db.getDelivery(d.postId)?.runs.some((r) => r.runId === runId)) this.asked.delete(runId);
    this.pump();
    this.broadcastStateAndAlerts();
  }

  /** The agent has what was in this run, or T3 can't say more than that it was sent. */
  private landed(postId: string, run: SentRun, had: boolean): void {
    const row = this.db.getDelivery(postId)!;
    if (row.message === null) {
      // Never the same moment, which would read as not knowing
      const hadAt = had ? new Date(Math.max(Date.now(), Date.parse(run.sentAt) + 1)).toISOString() : run.sentAt;
      this.db.markNudged(postId, run.replyIds, run.claim ?? undefined, run.sentAt, hadAt);
    } else this.db.markWoken(postId);
    if (!had) return;
    this.db.saveDelivery({ ...row, runs: row.runs.filter((r) => r.runId !== run.runId) });
    this.hurry((d) => d.threadId === row.threadId);
  }

  /** Has what was refused go now rather than wait for its time. */
  private hurry(which: (d: Delivery) => boolean): void {
    const now = Date.now();
    for (const d of this.db.listDeliveries()) {
      if (d.fails > 0 && d.nextAt !== null && d.nextAt > now && which(d)) this.db.saveDelivery({ ...d, nextAt: now });
    }
  }

  /** It didn't get to its agent. `d` is without the run it was in. */
  private refused(d: Delivery, why: string): void {
    const now = Date.now();
    const post = this.db.getPost(d.postId);
    if (!post) return;
    const since = Date.parse((d.message === null && post.replies.findLast(byHuman)?.createdAt) || post.createdAt);
    const at = nextTry(d.fails + 1, now, since, this.deliveryGaps);
    // A later answer goes when it was going to, and takes this one along
    if (at === null && d.nextAt === null) return this.gaveUp({ ...d, fails: d.fails + 1 });
    this.db.saveDelivery({ ...d, fails: d.fails + 1, nextAt: d.nextAt ?? at });
    this.log(d, `${why}. Trying again in ${Math.max(0, Math.round(((d.nextAt ?? at!) - now) / 1000))} s`);
    // The thread would refuse these too
    for (const o of this.db.listDeliveries()) {
      if (o.postId === d.postId || o.threadId !== d.threadId || o.nextAt === null || at === null || o.nextAt >= at) continue;
      this.db.saveDelivery({ ...o, fails: Math.max(o.fails, 1), nextAt: at });
    }
  }

  private gaveUp(d: Delivery): void {
    this.log(d, "was given up");
    this.db.saveDelivery({ ...d, nextAt: null, gaveUpAt: new Date().toISOString() });
  }

  /** This failure of a thread says nothing about what is sent from here on. */
  private noteFailure(t: T3Thread): void {
    this.handledFailedDeliveries.add(`${t.id}:${t.updatedAt}`);
    if (this.handledFailedDeliveries.size > 500) {
      const first = this.handledFailedDeliveries.values().next().value;
      if (first) this.handledFailedDeliveries.delete(first);
    }
  }

  /** Sends everything the human wrote that the agent hasn't had to the destination that asked. */
  async nudge(postId: string): Promise<{ ok: boolean; status: number; error?: string }> {
    const post = this.db.getPost(postId);
    if (!post) return { ok: false, status: 404, error: "Post not found" };
    const missing = this.db.listUnhad(postId);
    if (post.pickup !== "waiting" || missing.length === 0) {
      return { ok: false, status: 409, error: "Its agent already has this answer." };
    }
    const delivery = this.db.getDelivery(postId);
    const going = new Set(delivery?.runs.flatMap((r) => r.replyIds));
    const unhad = missing.filter((r) => !going.has(r.id));
    if (unhad.length === 0) return { ok: false, status: 409, error: "T3 has it, and its agent gets it next." };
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
    const newest = post.replies.findLast(byHuman)!;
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
      // One that had to be sent again can come in after what replaced it
      ...(newest.id === latest.id ? [] : [`This came before ${quote(newest.message)}, which is their last word.`]),
      ...taskStatus(post),
      "If you already have this answer, there is nothing more to do.",
    ].join("\n\n");
    let delivered = false;
    try {
      if (target.kind === "rex") {
        const ok = await this.rex.deliver(post, { postId, replyId: latest.id, claim, text: formattedMessage });
        if (!ok) return { ok: false, status: 502, error: "Rex did not confirm submission." };
      } else if (target.kind === "t3") {
        const { host, threadId } = target;
        const d = delivery ?? { postId, message: null, byHuman: true, fails: 0, nextAt: null, runs: [], gaveUpAt: null };
        // It says itself what became of the answer, and lets go of it
        delivered = true;
        const res = await this.sendToT3({ ...d, host, threadId }, formattedMessage, unhad.map((r) => r.id), claim);
        return res.ok ? { ok: true, status: 200 } : { ok: false, status: 502, error: res.error ?? "Could not reach T3." };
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
      if (target.kind === "t3" && !this.stopped) {
        this.pump();
        this.broadcastStateAndAlerts();
      }
    }
  }

  stop(): void {
    this.stopped = true;
    this.rex.stop();
    this.push?.stop();
    clearInterval(this.ticker);
    for (const timer of this.deliveries.values()) clearTimeout(timer);
    this.deliveries.clear();
    clearTimeout(this.pumpTimer);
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
        this.reopenFailed(payload.host, t);
      } else if (!running && prev?.payload.threads.some((was) => was.id === t.id && was.runStatus !== t.runStatus)) {
        // It finished something, so it may take a message again
        this.hurry((d) => d.threadId === t.id);
      }
    }
    this.db.syncThreadPresence(payload.host, live, stopped);
    const wasAway = !prev || Date.now() - Date.parse(prev.syncedAt) > this.nodeOnlineTtlSeconds * 1000;
    this.hurry((d) => d.host === payload.host && this.unreached.has(d.postId) && (wasAway || d.fails < CHECK_IN_TRIES));
    this.pump();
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

  /** What went to a thread just before it failed didn't arrive, though T3 couldn't say so itself. */
  private reopenFailed(host: string, t: T3Thread): void {
    if (this.handledFailedDeliveries.has(`${t.id}:${t.updatedAt}`)) return;
    const reopened = new Set(this.db.reopenFailedDelivery(t.id, t.updatedAt));
    for (const d of this.db.listDeliveries()) {
      if (d.threadId !== t.id || d.message === null) continue;
      if (d.runs.some((r) => !r.runId && failedAfter(r.sentAt, t.updatedAt))) reopened.add(d.postId);
    }
    if (reopened.size === 0) return;
    this.noteFailure(t);
    for (const postId of reopened) {
      const d = this.db.getDelivery(postId) ?? {
        postId, host, threadId: t.id, message: null, byHuman: true, fails: 0, nextAt: null, runs: [], gaveUpAt: null,
      };
      if (d.message !== null) this.db.unmarkWoken(postId);
      this.refused({ ...d, runs: d.runs.filter((r) => r.runId) }, "was refused");
    }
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
    const mode = req.action === "send" && this.steers(req.host || this.hubHost) ? { mode: "steer" as const } : {};
    const result = this.runT3Action({ ...req, ...mode })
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
      const result = await executeLocalT3Action(req, undefined, undefined, this.localSignIn);
      if (result.ok && req.action !== "run") {
        await this.refreshLocalT3();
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
        body: JSON.stringify(req.mode ? { ...req, ticket: this.signIns.ticket(targetHost, req) } : req),
        // Longer than the other side gives it, so a slow send isn't taken for a failed one
        signal: AbortSignal.timeout(req.mode ? 95_000 : req.action === "send" ? 75_000 : 30_000),
      });
      const json = (await res.json()) as { ok: boolean; output?: unknown; error?: string };
      if (json.ok && req.action !== "run") {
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

    this.push?.changed(state.needsYou);
    for (const item of state.needsYou) {
      if (!this.shouldAlert(item)) continue;
      this.emit({ type: "needs_you", data: item });
      void this.push?.alert(item, state.needsYou);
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
