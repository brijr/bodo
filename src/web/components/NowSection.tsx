import React, { useRef, useState } from "react";
import { ArrowUpRight } from "lucide-react";
import { RexTarget } from "./RexTarget";
import type { AgentPresence, T3Thread } from "../../shared/types";
import { errorText, t3Action } from "../api";
import { useDrafts, useIsPhone, useNewestFirst } from "../hooks";
import { looksLikeLog } from "../fold";
import {
  extractMessagesFromShow,
  isActiveT3Status,
  isFailedT3Status,
  t3LinkProps,
  timeAgo,
  type ThreadMessage,
} from "../utils";
import { useAnimateLayout } from "./BoardMotion";
import { Meta, ProjectIcon, withIcon } from "./Icons";
import { Markdown, plainText } from "./Markdown";
import { ReplyForm } from "./ReplyForm";
import { FeedRow, RowDivider, listClass, type RowStatus } from "./Row";
import { PostPage } from "./PostPage";
import { AgentAvatar, Thread, ThreadPost, replyInThread } from "./Thread";
import { Button } from "./ui/button";

interface NowSectionProps {
  t3Threads: T3Thread[];
  agents: AgentPresence[];
  multiHost: boolean;
  repoFilter: string | null;
  /** The whole list. Closed, only what failed shows. */
  open: boolean;
  onHide?: () => void;
  onRefresh: () => void;
}

interface ThreadDetail {
  loading: boolean;
  messages: ThreadMessage[];
  error?: string;
}

type Row =
  | { key: string; kind: "agent"; agent: AgentPresence }
  | { key: string; kind: "thread"; thread: T3Thread };

const MAX_ACTIVE = 5;

const updatedAt = (r: Row) => (r.kind === "agent" ? r.agent.updatedAt : r.thread.updatedAt);
export const agentMotionId = (a: Pick<AgentPresence, "key">) => `a:${a.key}`;
export const threadMotionId = (t: T3Thread) => `t:${threadKey(t)}`;
const threadKey = (t: T3Thread) => `${t.host}:${t.id}`;
const isLive = (t: T3Thread) => isActiveT3Status(t.runStatus) || t.pendingRequests.length > 0;
const isFailed = (t: T3Thread) => isFailedT3Status(t.runStatus) && !isLive(t);
const isFailedRow = (r: Row) => r.kind === "thread" && isFailed(r.thread);
/** A thread named for the work ("Fix webhook retry backoff…"), not for the agent ("bodo orchestrator"). */
const namedForTask = (title: string) =>
  title.trim().split(/\s+/).length >= 5 && !/orchestrator|agent|monitor|worker|reviewer/i.test(title);
/** Cron/system instructions shouldn't leak verbatim as a human task title. */
const looksLikePrompt = (text: string) =>
  /^(run one\b|you are\b|strictly\b|act as\b|do not\b|<system)/i.test(text.trim()) ||
  /strictly read-only/i.test(text);
const sideBranch = (b: string | null) => (b && b !== "main" && b !== "master" ? b : null);

/**
 * What the agent told the human on Bodo, else what it last said in its thread, or the
 * thread's name when that isn't written for a person.
 */
function latestUpdate(t: T3Thread): string | null {
  if (t.post) return plainText(t.post.message);
  const said = t.latestMessage ? plainText(t.latestMessage) : "";
  if (!said) return null;
  return looksLikePrompt(said) || looksLikeLog(said) ? t.title : said;
}

/** Running goes without saying in a list of active agents. */
function threadStatus(t: T3Thread): RowStatus | null {
  if (t.runStatus === "waiting" || t.pendingRequests.length > 0) {
    return { tone: "warn", label: "Waiting" };
  }
  if (isActiveT3Status(t.runStatus)) return null;
  if (isFailedT3Status(t.runStatus)) return { tone: "danger", label: "Failed" };
  return { tone: "neutral", label: t.runStatus === "completed" ? "Finished" : t.runStatus === "idle" ? "Idle" : `${t.runStatus[0]!.toUpperCase()}${t.runStatus.slice(1)}` };
}

export function NowSection({
  t3Threads,
  agents,
  multiHost,
  repoFilter,
  open,
  onHide,
  onRefresh,
}: NowSectionProps) {
  const animateLayout = useAnimateLayout();
  const phone = useIsPhone();
  const lastOpen = useRef<Row | null>(null);
  const [showAll, setShowAll] = useState(false);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [details, setDetails] = useState<Record<string, ThreadDetail>>({});
  const [drafts, setDraft] = useDrafts("bodo:drafts:now");
  const [sending, setSending] = useState<Record<string, boolean>>({});
  const [sendError, setSendError] = useState<Record<string, string>>({});
  const [sent, setSent] = useState(0);
  const [sendNotice, setSendNotice] = useState<Record<string, string>>({});

  const topLevel = t3Threads.filter((t) => !t.isSubagent);
  const toRow = (t: T3Thread): Row => ({ key: threadKey(t), kind: "thread", thread: t });

  // Whatever just started or failed is on top
  const scope = repoFilter ?? "";
  const current = useNewestFirst<Row>(
    [
      ...agents.map<Row>((a) => ({ key: a.key, kind: "agent", agent: a })),
      ...topLevel.filter((t) => isLive(t) || isFailed(t)).map(toRow),
    ].sort((a, b) => updatedAt(b).localeCompare(updatedAt(a))),
    (r) => (isFailedRow(r) ? `failed:${r.key}` : r.key),
    scope
  );
  // Failures never hide behind "Show more"
  let shownActive = 0;
  const capped = current.filter((r) => isFailedRow(r) || shownActive++ < MAX_ACTIVE);
  const closed = current.filter((r) => isFailedRow(r) || r.key === expandedId);
  const rows = !open ? closed : showAll ? current : capped;
  const hiddenCount = open ? current.length - rows.length : 0;

  async function loadThreadMessages(t: T3Thread) {
    const key = threadKey(t);
    setDetails((d) => ({ ...d, [key]: { loading: true, messages: d[key]?.messages || [] } }));
    try {
      const output = await t3Action(
        { host: t.host, action: "show", threadId: t.id },
        "Could not load thread"
      );
      animateLayout(() =>
        setDetails((d) => ({
          ...d,
          [key]: { loading: false, messages: extractMessagesFromShow(output) },
        }))
      );
    } catch (err) {
      animateLayout(() =>
        setDetails((d) => ({
          ...d,
          [key]: { loading: false, messages: [], error: errorText(err) },
        }))
      );
    }
  }

  async function sendToThread(t: T3Thread) {
    const key = threadKey(t);
    const msg = (drafts[key] || "").trim();
    if (!msg) return;
    setSending((s) => ({ ...s, [key]: true }));
    setSendError((e) => ({ ...e, [key]: "" }));
    try {
      await t3Action(
        { host: t.host, action: "send", threadId: t.id, message: msg },
        "Failed to send"
      );
      setDraft(key, "");
      setSent((n) => n + 1);
      setDetails((d) => ({
        ...d,
        [key]: {
          loading: false,
          messages: [...(d[key]?.messages || []), { role: "user", text: msg }],
        },
      }));
      setSendNotice((n) => ({ ...n, [key]: "Sent to T3." }));
      setTimeout(() => animateLayout(() => setSendNotice((n) => ({ ...n, [key]: "" }))), 2500);
      onRefresh();
      void loadThreadMessages(t);
    } catch (err) {
      setSendError((e) => ({ ...e, [key]: errorText(err) }));
    } finally {
      setSending((s) => ({ ...s, [key]: false }));
    }
  }

  function renderRow({
    key,
    motionId,
    status,
    name,
    avatar,
    title,
    latest,
    meta,
    updatedAt,
    pr,
    onOpen,
    posts,
    reply,
    action,
  }: {
    key: string;
    motionId: string;
    status: RowStatus | null;
    name: string;
    avatar?: React.ReactNode;
    title: string;
    /** What it is doing this minute, on a closed row. Open, its messages say so. */
    latest?: string | null;
    meta: Array<React.ReactNode | null | undefined | false>;
    updatedAt: string;
    pr?: { number: number; url: string };
    onOpen?: () => void;
    /** What was said, oldest first. */
    posts: React.ReactNode;
    reply?: React.ReactNode;
    /** Where else it can be opened. */
    action?: React.ReactNode;
  }) {
    const isOpen = expandedId === key;
    const parts = (
      <>
        <Meta parts={meta} />
        {pr && (
          <a
            href={pr.url}
            target="_blank"
            rel="noreferrer"
            className="pointer-events-auto relative shrink-0 rounded-sm text-foreground underline decoration-foreground/25 underline-offset-2 outline-none after:absolute after:-inset-x-1 after:-inset-y-1.5 hover:decoration-foreground focus-visible:ring-3 focus-visible:ring-ring/50 pointer-coarse:after:-inset-y-3"
          >
            #{pr.number}
          </a>
        )}
      </>
    );
    return {
      name,
      action,
      reply,
      body: (
        <>
          <p className="mb-1 text-[17px] leading-6 font-semibold text-pretty wrap-anywhere">{title}</p>
          <div className="mb-4 flex flex-wrap items-center gap-x-3 text-[13px] leading-5 text-muted-foreground">{parts}</div>
          <Thread max={4} still>{posts}</Thread>
        </>
      ),
      row: (
        <FeedRow
          key={key}
          motionId={motionId}
          highlight
          label={`${name}: ${title}`}
          name={name}
          avatar={avatar}
          status={status}
          time={timeAgo(updatedAt)}
          text={latest || title}
          lines={2}
          open={isOpen && !phone}
          onOpenChange={(next) => {
            if (phone) setExpandedId(next ? key : null);
            else animateLayout(() => setExpandedId(next ? key : null));
            if (next) onOpen?.();
          }}
          meta={
            <>
              <p className="w-full text-[15px] leading-[22px] text-foreground wrap-anywhere">{title}</p>
              {parts}
            </>
          }
        >
          {isOpen && !phone && (
            <Thread max={4}>
              {posts}
              {reply && (
                <ThreadPost key="reply" you>
                  {reply}
                  {action && <div className="mt-1 -ml-2.5">{action}</div>}
                </ThreadPost>
              )}
            </Thread>
          )}
        </FeedRow>
      ),
    };
  }

  function renderAgent(a: AgentPresence) {
    // Answered posts leave Needs You but the agent hasn't reported back yet.
    const working = a.state === "working" && !a.quiet;
    return renderRow({
      key: a.key,
      motionId: agentMotionId(a),
      status: working ? null : { tone: "neutral", label: a.quiet ? "Quiet" : "Answered" },
      name: (repoFilter ? null : a.repo) ?? a.agent,
      avatar: repoFilter || !a.repo ? <AgentAvatar agent={a.agent} provider={a.provider} /> : undefined,
      title: a.agent,
      latest: plainText(a.message),
      meta: [
        a.rexBlock && "Rex",
        sideBranch(a.branch),
        !a.rexBlock && multiHost && a.host,
      ],
      updatedAt: a.updatedAt,
      posts: (
          <ThreadPost name={a.agent} provider={a.provider} time={timeAgo(a.updatedAt)}>
            <Markdown text={a.message} className="text-[15px] leading-[22px] text-foreground text-pretty" />
            {a.rexBlock && (
              <div className="mt-2">
                <RexTarget target={a} />
              </div>
            )}
          </ThreadPost>
      ),
    });
  }

  function renderThread(t: T3Thread) {
    const key = threadKey(t);
    const detail = details[key];
    const status = threadStatus(t);
    // What it is doing: the thread's name if it names the work, else its latest update or what
    // it was asked. Then the thread's name says who.
    const who = t.post?.agent ?? t.provider;
    const askText = t.latestAsk ? plainText(t.latestAsk) : null;
    const task = namedForTask(t.title)
      ? null
      : t.post
        ? plainText(t.post.message)
        : askText && !looksLikePrompt(askText)
          ? askText
          : null;
    return renderRow({
      key,
      motionId: threadMotionId(t),
      status,
      name: repoFilter ? who : t.projectTitle,
      avatar: repoFilter ? <AgentAvatar agent={who} provider={t.provider} /> : undefined,
      title: task ?? t.title,
      latest: latestUpdate(t),
      meta: [
        task && t.title,
        t.post?.repo &&
          t.post.repo.toLowerCase() !== t.projectTitle.toLowerCase() &&
          withIcon(<ProjectIcon name={t.post.repo} />, t.post.repo),
        sideBranch(t.post?.branch ?? null),
        t.host,
        !!t.subagentCount && `${t.subagentCount} subagent${t.subagentCount === 1 ? "" : "s"}`,
      ],
      updatedAt: t.updatedAt,
      pr: t.pullRequests[0],
      onOpen: () => void loadThreadMessages(t),
      posts: (
          <>
            {t.post && (
              <ThreadPost
                key="post"
                name={t.post.agent}
                provider={t.provider}
                time={timeAgo(t.post.updatedAt)}
                note="on Bodo"
              >
                <Markdown text={t.post.message} className="text-[15px] leading-[22px] text-foreground text-pretty" />
              </ThreadPost>
            )}
            {(!detail || (detail.loading && detail.messages.length === 0)) && (
              <ThreadPost key="loading" name={who} provider={t.provider}>
                <p className="text-[15px] leading-[22px] text-muted-foreground">
                  {t.latestMessage ? plainText(t.latestMessage) : "Loading messages…"}
                </p>
              </ThreadPost>
            )}
            {detail?.messages.map((m, idx) => {
              const you = m.role === "user";
              return (
                <ThreadPost
                  key={idx}
                  you={you}
                  name={you ? "You" : m.role === "assistant" ? who : m.role}
                  provider={t.provider}
                >
                  <Markdown text={m.text} className="text-[15px] leading-[22px] text-foreground text-pretty" />
                </ThreadPost>
              );
            })}
          </>
      ),
      reply: (
        <ReplyForm
          label={`Message T3 thread ${t.title}`}
          placeholder="Send a message…"
          quiet={!phone}
          className={phone ? undefined : replyInThread}
          value={drafts[key] || ""}
          onChange={(v) => setDraft(key, v)}
          onSend={() => void sendToThread(t)}
          busy={sending[key]}
          error={sendError[key] || detail?.error}
          notice={sendNotice[key]}
        />
      ),
      action: t.t3Url && (
        <Button
          variant="ghost"
          size="sm"
          className="shrink-0 text-muted-foreground"
          render={<a {...t3LinkProps(t.t3Url)} />}
        >
          Open T3
          <ArrowUpRight data-icon="inline-end" className="size-3.5" />
        </Button>
      ),
    });
  }

  const render = (r: Row) => (r.kind === "agent" ? renderAgent(r.agent) : renderThread(r.thread));
  // What was opened, even once it has finished and left the list
  const openRow =
    current.find((r) => r.key === expandedId) ?? topLevel.filter((t) => threadKey(t) === expandedId).map(toRow)[0];
  if (openRow) lastOpen.current = openRow;
  const page = phone && lastOpen.current ? render(lastOpen.current) : null;
  const postPage = page && (
    <PostPage
      open={expandedId !== null}
      onClose={() => setExpandedId(null)}
      title={page.name}
      action={page.action}
      reply={page.reply}
      sent={sent}
    >
      {page.body}
    </PostPage>
  );

  // The headline already says when nobody is working
  if (rows.length === 0) return postPage;

  return (
    <section className="mb-8" aria-labelledby="in-progress">
      {postPage}
      <div data-motion={open ? "h:in-progress" : "h:failed"} className="mb-0.5 flex items-center justify-between">
        <h2 id="in-progress" className="scroll-mt-16 text-[13px] font-medium text-muted-foreground">
          {open ? "Active agents" : "Failed"}
        </h2>
        {open && onHide && (
          <Button variant="ghost" size="xs" className="-mr-2 text-muted-foreground" onClick={onHide}>
            Hide
          </Button>
        )}
      </div>
      <div className={listClass}>
        {rows.map((r, idx) => (
          <React.Fragment key={r.key}>
            {idx > 0 && <RowDivider />}
            {render(r).row}
          </React.Fragment>
        ))}
      </div>
      {open && (hiddenCount > 0 || showAll) && (
        <Button
          variant="ghost"
          size="sm"
          data-motion="more-agents"
          className="mt-1 -ml-2.5 text-muted-foreground"
          onClick={() => animateLayout(() => setShowAll((v) => !v))}
        >
          {showAll ? "Show fewer" : `Show ${hiddenCount} more`}
        </Button>
      )}
    </section>
  );
}
