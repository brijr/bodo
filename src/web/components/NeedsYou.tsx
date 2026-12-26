import React, { useState } from "react";
import { flushSync } from "react-dom";
import { AlignLeft, ArrowUpRight, Clock, Ellipsis, MessageCircle } from "lucide-react";
import { cn } from "cn";
import { toast } from "@ui-sdk/react/toast";
import { rexJumpCommand } from "../../shared/rex";
import { lastWord, STILL_NEEDED } from "../../shared/tasks";
import type { NeedsYouItem } from "../../shared/types";
import { answerTarget, deferToTodo, dismissItem, errorText, nudge, postTarget, resolvePost, sendAnswer, setAlwaysYes, t3Action } from "../api";
import type { Card, Task } from "../cards";
import { ANSWER_DRAFTS } from "../drafts";
import { useDrafts, useShiftGuard, type Acting, type Defer, type Send } from "../hooks";
import {
  aboutWhat,
  ago,
  alwaysLabel,
  answeredLabel,
  copyToClipboard,
  extractMessagesFromShow,
  latestAssistantMessage,
  linkLabel,
  t3LinkProps,
  timeAgo,
  unreachableNote,
  type ThreadMessage,
} from "../utils";
import { AnswerBox, TaskAnswers, usePicked } from "./AnswerBox";
import { CopyTextButton, Markdown, plainText } from "./Markdown";
import { Gallery } from "./Gallery";
import { useAnimateLayout } from "./BoardMotion";
import { ReplyForm } from "./ReplyForm";
import { SwipeCard } from "./SwipeCard";
import { ProjectAvatar } from "./Icons";
import { PostHeader, avatarColumn, galleryBleed, postGrid, postText } from "./Post";
import { RowDivider, ThreadLine, listClass } from "./Row";
import { AgentAvatar, Thread, ThreadPost } from "./Thread";
import { Button } from "./ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu";

interface NeedsYouProps {
  /** What needs an answer now. */
  items: NeedsYouItem[];
  /** What can wait, under it. */
  tasks: Task[];
  /** Show every task, as in a search. */
  allTasks: boolean;
  multiHost: boolean;
  defer: Defer;
  send: Send;
  /** What is on its way to Bodo, or can still be undone. */
  acting: ReadonlyMap<string, Acting>;
}

/** Tasks shown before the rest wait behind a button. */
const FEW = 3;

interface ThreadPeek {
  loading: boolean;
  message: ThreadMessage | null;
  error?: string;
}

const quietAction =
  "relative inline-flex items-center gap-1 self-start rounded-sm text-[13px] leading-5 text-foreground/75 transition-[color,scale] duration-(--duration-state) ease-(--easing-state) outline-none hover:text-foreground active:scale-[0.97] focus-visible:ring-3 focus-visible:ring-ring/50 pointer-coarse:after:absolute pointer-coarse:after:-inset-x-2 pointer-coarse:after:-inset-y-3";

async function copy(text: string, done: string) {
  toast((await copyToClipboard(text)) ? done : "Could not copy");
}

const about = (item: Card) => aboutWhat(item.repo, plainText(item.message));

/** Everything that waits on you, each on a card you answer it from. */
export function NeedsYou({ items, tasks, allTasks, multiHost, defer, send, acting }: NeedsYouProps) {
  const [unfolded, setUnfolded] = useState(false);
  const shown: Card[] = [...items, ...(allTasks || unfolded ? tasks : tasks.slice(0, FEW))];
  const [drafts, setDraft] = useDrafts(ANSWER_DRAFTS);
  /** What a T3 item said when you wrote back. It stays on the board until T3 has caught up. */
  const [sentTo, setSentTo] = useState<Record<string, string>>({});
  const [openThreads, setOpenThreads] = useState<Record<string, boolean>>({});
  const [openDetails, setOpenDetails] = useState<Record<string, boolean>>({});
  const [threadPeeks, setThreadPeeks] = useState<Record<string, ThreadPeek>>({});
  const [picked, toggle] = usePicked();
  const animateLayout = useAnimateLayout();
  const guard = useShiftGuard(
    shown.map((i) => `${i.id}:${i.kind === "post" ? i.replies.length : 0}`)
  );

  if (shown.length === 0) return null;

  // What you just wrote was in front of you too, though the board doesn't have it yet
  const target = (item: Card, close = true) =>
    item.kind === "post"
      ? postTarget({ id: item.postId, replies: item.replies, resolvedAt: null }, close, [...acting.values()].map((a) => a.key))
      : answerTarget(item);

  /** Whether a tap was meant for the card it landed on, and not for one that had just moved away. */
  function meant(e: React.MouseEvent): boolean {
    // detail is 0 for keyboard clicks, which target a known item
    if (e.detail > 0 && guard.justShifted()) return false;
    guard.expect();
    return true;
  }

  /** One-tap actions: gone at once, sent after the undo window. */
  function act(e: React.MouseEvent, item: Card, label: string, run: (key: string) => Promise<void>) {
    if (meant(e)) defer(item.id, label, run, about(item));
  }

  function answer(e: React.MouseEvent, item: Card, text: string) {
    if (meant(e)) send({ id: item.id, label: answeredLabel(text), about: about(item), to: target(item), text });
  }

  /** Its card stays where it is, waiting for the agent. */
  function ask(item: Task) {
    if (item.notSent) {
      nudge(item.postId).then(
        () => toast("Asked again"),
        (err) => toast.error("Not sent", { description: errorText(err) })
      );
      return;
    }
    send({
      id: `ask:${item.id}`,
      label: answeredLabel(STILL_NEEDED, "Asked"),
      about: about(item),
      to: target(item, false),
      text: STILL_NEEDED,
    });
  }

  /** Moves a question down to what can wait. */
  function later(item: Extract<Card, { kind: "post" }>) {
    guard.expect();
    defer(`later:${item.id}`, "Saved for later", () => deferToTodo(item.postId), about(item));
  }

  function sendDraft(item: Card) {
    const text = (drafts[item.id] || "").trim();
    if (!text) return;
    guard.expect();
    send({
      id: item.id,
      label: answeredLabel(text),
      about: about(item),
      to: target(item),
      text,
      draftKey: item.id,
      onSent: () => item.kind !== "post" && setSentTo((s) => ({ ...s, [item.id]: item.message })),
    });
  }

  async function loadThreadPeek(item: Extract<Card, { kind: "post" }>) {
    if (!item.threadId) return;
    setThreadPeeks((p) => ({
      ...p,
      [item.id]: { loading: true, message: p[item.id]?.message ?? null },
    }));
    try {
      const output = await t3Action(
        { host: item.host, action: "show", threadId: item.threadId },
        "Could not load thread"
      );
      const messages = extractMessagesFromShow(output, { maxChars: 4000, limit: 0 });
      animateLayout(() =>
        setThreadPeeks((p) => ({
          ...p,
          [item.id]: { loading: false, message: latestAssistantMessage(messages) },
        }))
      );
    } catch (err) {
      animateLayout(() =>
        setThreadPeeks((p) => ({
          ...p,
          [item.id]: { loading: false, message: null, error: errorText(err) },
        }))
      );
    }
  }

  function toggleThreadPeek(item: Extract<Card, { kind: "post" }>) {
    const next = !openThreads[item.id];
    animateLayout(() => setOpenThreads((o) => ({ ...o, [item.id]: next })));
    if (next) void loadThreadPeek(item);
  }

  function card(item: Card) {
    const task = item.state === "todo" ? item : null;
    const own = task?.actor.toLowerCase() === "you";
    const isBlocked = item.state === "blocked";
    const isT3Approval = item.kind === "t3-request" && item.requestKind !== "waiting";
    const canPeekThread = item.kind === "post" && Boolean(item.threadId) && !isT3Approval;
    const threadOpen = canPeekThread && Boolean(openThreads[item.id]);
    const peek = threadPeeks[item.id];
    const choices =
      item.kind === "post" || item.kind === "t3-question" ? item.choices : [];
    // A post's title is its topic, a short code name for agents; a T3 item's names the thread
    const threadTitle =
      item.kind !== "post" && item.title !== item.repo && item.title !== item.actor ? item.title : null;
    const details = item.kind === "post" || item.kind === "t3-request" ? (item.details ?? null) : null;
    const asking = acting.get(`ask:${item.id}`);
    const said = task && lastWord({ agent: task.actor, replies: task.replies });
    const asked =
      task && asking && !task.replies.some((r) => r.id === `rep_${asking.key}`)
        ? new Date(asking.at).toISOString()
        : said?.message === STILL_NEEDED
          ? said.createdAt
          : null;
    // The button says that you asked
    const replies = item.kind !== "post" ? [] : task && choices.length === 0 ? item.replies.filter((r) => r.message !== STILL_NEEDED) : item.replies;
    const source = [
      multiHost && item.host,
      item.kind === "post" && item.title !== item.repo && item.title !== item.actor && item.title,
    ].filter(Boolean).join(", ");
    const open = Boolean(openDetails[item.id]);
    const detailsOpen = open && Boolean(details || source);
    const multi = item.kind === "post" && item.multiSelect;

    const canDefer = item.kind === "post" && !task;
    const always =
      item.kind === "post" && item.alwaysKind && item.repo && item.recommended
        ? { repo: item.repo, kind: item.alwaysKind, answer: item.recommended }
        : null;
    const note =
      item.kind !== "post"
        ? null
        : item.askedAnyway
          ? `Asking you because ${item.askedAnyway}.`
          : task?.notSent && asked
            ? `${task.actor} didn’t get your question.`
            : item.unreachable
              ? unreachableNote("answer")
              : null;
    const rexBlock = item.kind === "post" ? item.rexBlock : null;
    const rexJump = item.kind === "post" && rexBlock ? rexJumpCommand(item) : null;
    const openT3Url = isT3Approval ? null : item.t3Url;
    const dismiss =
      item.kind === "post"
        ? () => resolvePost(item.postId)
        : item.id.startsWith("t3stop:")
          ? () => dismissItem(item.id)
          : null;
    const threaded = detailsOpen || threadOpen || replies.length > 0;
    const canAnswer = choices.length > 0 || !isT3Approval;
    // With answers to tap, writing one is a tap away
    const canReply = !isT3Approval && !own && ((choices.length === 0 && !task) || open || Boolean(drafts[item.id]));
    const setOpen = (next: boolean) => animateLayout(() => setOpenDetails((o) => ({ ...o, [item.id]: next })));
    const answerBox = canAnswer && (
      <AnswerBox
        choices={choices}
        recommended={item.kind === "post" ? item.recommended : null}
        multi={multi}
        chosen={picked[item.id]}
        onToggle={(c) => toggle(item.id, c)}
        onAnswer={(e, choice) => answer(e, item, choice)}
        note={note}
      >
        {task && choices.length === 0 && (
          <TaskAnswers
            own={own}
            asked={asked && !task.notSent ? ago(asked) : null}
            onAnswer={(e, choice) => (own ? act(e, item, "Done", () => resolvePost(task.postId)) : answer(e, item, choice))}
            onAsk={() => ask(task)}
          />
        )}
        {canReply && (
          <ReplyForm
            label={`Reply to ${item.actor}`}
            placeholder="Reply…"
            quiet={choices.length > 0 || Boolean(task)}
            // Its words line up with the answers above
            className="max-w-md pl-4"
            value={drafts[item.id] || ""}
            onChange={(v) => setDraft(item.id, v)}
            onSend={() => sendDraft(item)}
            notice={sentTo[item.id] === item.message ? "Sent. Waiting for T3 to sync…" : undefined}
          />
        )}
      </AnswerBox>
    );
    const actions = !detailsOpen && !isT3Approval && (!canReply || details || source) && (
          <div className="flex items-center gap-4">
            {!canReply && !own && (
              <button
                type="button"
                data-open-reply=""
                onClick={(e) => {
                  const post = e.currentTarget.closest("[data-nav-item]");
                  flushSync(() => setOpen(true));
                  post?.querySelector<HTMLElement>("[data-reply]")?.focus();
                }}
                className={quietAction}
              >
                <MessageCircle aria-hidden="true" className="size-[18px]" strokeWidth={1.75} />
                Reply
                <span className="sr-only">{` to ${item.actor}`}</span>
              </button>
            )}
            {(details || source) && (
              <button type="button" data-toggle="" aria-expanded={false} onClick={() => setOpen(true)} className={quietAction}>
                <AlignLeft aria-hidden="true" className="size-[18px]" strokeWidth={1.75} />
                Details
                <span className="sr-only">{` from ${item.actor}`}</span>
              </button>
            )}
          </div>
        );
    const cardBody = (
      <div
        data-motion={`n:${item.id}`}
        data-nav-item=""
        tabIndex={-1}
        className={cn(
          "scroll-mb-20 bg-background px-3 pt-3 pb-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring sm:rounded-lg"
        )}
      >
        <div className={postGrid}>
        <div className={avatarColumn}>
          {item.repo ? (
            <ProjectAvatar name={item.repo} />
          ) : (
            <AgentAvatar agent={item.actor} provider={item.kind === "post" ? item.provider : undefined} />
          )}
          {threaded && <ThreadLine className="mt-1.5" />}
        </div>
        <div className={cn("flex min-w-0 flex-col gap-2.5", threaded && "pb-4")}>
        <div>
        <PostHeader
          name={item.repo ?? item.actor}
          status={
            task
              ? { label: "No rush", tone: "neutral" }
              : isBlocked
                ? { label: "Blocked", tone: "danger" }
                : { label: isT3Approval ? "Approval" : "Needs you", tone: "warn" }
          }
          time={timeAgo(item.createdAt)}
          note={item.kind === "post" && rexBlock && !item.rexConnected && "watcher offline"}
        >
          {(canPeekThread || openT3Url || rexBlock || dismiss) && (
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label="More actions"
                    className="-my-1.5 -mr-1.5 shrink-0 text-muted-foreground"
                  />
                }
              >
                <Ellipsis aria-hidden="true" className="size-5" />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="min-w-44">
                {canPeekThread && item.kind === "post" && (
                  <DropdownMenuItem onClick={() => toggleThreadPeek(item)}>
                    {threadOpen ? "Hide latest message" : "Show latest message"}
                  </DropdownMenuItem>
                )}
                {openT3Url && (
                  <DropdownMenuItem render={<a {...t3LinkProps(openT3Url)} />}>Open T3</DropdownMenuItem>
                )}
                {rexJump && (
                  <DropdownMenuItem onClick={() => void copy(rexJump, "Jump command copied")}>
                    Copy Rex jump command
                  </DropdownMenuItem>
                )}
                {rexBlock && (
                  <DropdownMenuItem onClick={() => void copy(rexBlock, "Block ID copied")}>
                    Copy Rex block ID
                  </DropdownMenuItem>
                )}
                {always && (
                  <DropdownMenuItem
                    onClick={(e) =>
                      act(e, item, `Always yes to ${alwaysLabel(always.kind, always.repo)}`, async (key) => {
                        await sendAnswer(target(item), always.answer, key);
                        await setAlwaysYes(always.repo, always.kind, true);
                      })
                    }
                  >
                    {`Always yes to ${alwaysLabel(always.kind, always.repo)}`}
                  </DropdownMenuItem>
                )}
                {item.kind === "post" && !task && <DropdownMenuItem onClick={() => later(item)}>Later</DropdownMenuItem>}
                {/* The ones without choices have a button for it */}
                {task && choices.length > 0 && (
                  <DropdownMenuItem disabled={asked !== null && !task.notSent} onClick={() => ask(task)}>
                    {STILL_NEEDED}
                  </DropdownMenuItem>
                )}
                {dismiss && (
                  <DropdownMenuItem onClick={(e) => act(e, item, "Dismissed", dismiss)}>
                    Dismiss
                  </DropdownMenuItem>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
          {/* The E key's target, since the menu's items only exist while it is open */}
          {dismiss && (
            <button
              type="button"
              hidden
              data-done=""
              onClick={(e) => act(e, item, "Dismissed", dismiss)}
            />
          )}
        </PostHeader>

        {threadTitle && <p className={cn(postText, "mb-1 text-muted-foreground")}>{threadTitle}</p>}
        {isT3Approval ? (
          <pre className="rounded-lg bg-foreground/5 px-2.5 py-2 font-mono text-sm leading-relaxed whitespace-pre-wrap wrap-anywhere text-foreground">
            {item.message}
          </pre>
        ) : (
          <>
            <Markdown text={item.message} className={postText} />
            {detailsOpen && (
              <button type="button" data-toggle="" aria-expanded onClick={() => setOpen(false)} className={cn(quietAction, "mt-1.5")}>
                Less
                <span className="sr-only">{` from ${item.actor}`}</span>
              </button>
            )}
          </>
        )}
        </div>

        {item.kind === "post" && item.images.length > 0 && (
          <Gallery images={item.images} bleed={galleryBleed} />
        )}

        {item.kind === "post" && item.actionUrl && (
          <Button
            variant="outline"
            size="lg"
            className="max-sm:w-full sm:self-start"
            render={<a href={item.actionUrl} target="_blank" rel="noreferrer" />}
          >
            {linkLabel(item.actionUrl)}
            <ArrowUpRight data-icon="inline-end" className="size-4" />
          </Button>
        )}

        {isT3Approval && item.t3Url && (
          <Button
            size="lg"
            data-toggle=""
            className="max-sm:w-full sm:self-start"
            render={<a {...t3LinkProps(item.t3Url)} />}
          >
            Review in T3
            <ArrowUpRight data-icon="inline-end" className="size-4" />
          </Button>
        )}

        {!threaded && answerBox}
        {!threaded && actions}
        </div>
        </div>

        {threaded && (
          <Thread>
            {detailsOpen && (
              <ThreadPost key="details" name={item.actor} time={timeAgo(item.createdAt)}>
                {details && (
                  <Markdown text={details} className={postText} />
                )}
                <div className="mt-1 flex flex-wrap items-center gap-x-3 text-[13px] leading-5 text-muted-foreground">
                  {source && <span className="min-w-0 wrap-anywhere">{source}</span>}
                  {details && (
                    <CopyTextButton
                      text={details}
                      label="Copy"
                      ariaLabel={`Copy details from ${item.actor}`}
                      className="-ml-1.5"
                    />
                  )}
                </div>
              </ThreadPost>
            )}
            {replies.map((r) => {
              const you = r.source === "human";
              return (
                <ThreadPost key={r.id} you={you} name={you ? "You" : r.author} time={timeAgo(r.createdAt)}>
                  <Markdown text={r.message} className={postText} />
                </ThreadPost>
              );
            })}
            {threadOpen && item.kind === "post" && (
              <ThreadPost key="latest" name={item.actor} note="latest in T3">
                {peek?.message ? (
                  <>
                    <Markdown
                      text={peek.message.text}
                      className={postText}
                    />
                    <CopyTextButton
                      text={peek.message.text}
                      label="Copy"
                      ariaLabel="Copy latest thread message"
                      className="mt-1 -ml-1.5"
                    />
                  </>
                ) : peek?.error ? (
                  <div className="flex items-center gap-2">
                    <p className="text-[13px] text-destructive" role="alert">
                      {peek.error}
                    </p>
                    <Button
                      variant="ghost"
                      size="xs"
                      className="text-muted-foreground"
                      onClick={() => void loadThreadPeek(item)}
                    >
                      Retry
                    </Button>
                  </div>
                ) : (
                  <p className={cn(postText, "text-muted-foreground")}>
                    {peek && !peek.loading ? "No messages from the agent yet." : "Loading thread…"}
                  </p>
                )}
              </ThreadPost>
            )}
            {canAnswer && (
              <ThreadPost key="answer" you>
                {answerBox}
                {actions && <div className="mt-2.5">{actions}</div>}
              </ThreadPost>
            )}
          </Thread>
        )}
      </div>
    );

    if (item.kind !== "post") return cardBody;
    return (
      <SwipeCard
        direction="left"
        enabled={canDefer}
        actionLabel="Later"
        actionIcon={<Clock className="size-4" />}
        actionClassName="bg-muted text-foreground"
        radiusClassName="sm:rounded-lg"
        onTrigger={() => later(item)}
      >
        {cardBody}
      </SwipeCard>
    );
  }

  return (
    <section className={cn("feed-part", listClass)} aria-label="Waiting on you">
      {shown.map((item, i) => (
        <React.Fragment key={item.id}>
          {i > 0 && <RowDivider />}
          {card(item)}
        </React.Fragment>
      ))}
      {!allTasks && tasks.length > FEW && (
        <div data-motion="more-tasks">
          <RowDivider />
          <button
            type="button"
            aria-expanded={unfolded}
            onClick={() => animateLayout(() => setUnfolded(!unfolded))}
            className="flex h-12 w-full items-center pl-15 text-[15px] text-muted-foreground outline-none transition-colors duration-(--duration-state) hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset"
          >
            {unfolded ? "Show fewer" : `Show ${tasks.length - FEW} more`}
          </button>
        </div>
      )}
    </section>
  );
}
