import React, { useImperativeHandle, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { AlignLeft, ArrowUpRight, ChevronLeft, ChevronRight, Clock, Ellipsis, MessageCircle } from "lucide-react";
import { cn } from "cn";
import { toast } from "@ui-sdk/react/toast";
import { rexJumpCommand } from "../../shared/rex";
import { lastWord, STILL_NEEDED } from "../../shared/tasks";
import type { NeedsYouItem } from "../../shared/types";
import { answerTarget, deferToTodo, dismissItem, errorText, nudge, postTarget, resolvePost, sendAnswer, setAlwaysYes, t3Action } from "../api";
import type { Card, Task } from "../cards";
import { ANSWER_DRAFTS } from "../drafts";
import { haptic } from "../haptics";
import { useDrafts, useShiftGuard, type Acting, type Defer, type Send } from "../hooks";
import { NEW_STACK, fit, putDown, show, turn, under, type Stack } from "../stack";
import {
  aboutWhat,
  ago,
  alwaysLabel,
  answeredLabel,
  copyToClipboard,
  extractMessagesFromShow,
  latestAssistantMessage,
  linkLabel,
  readStored,
  t3LinkProps,
  timeAgo,
  unreachableNote,
  writeStored,
  type ThreadMessage,
} from "../utils";
import { AnswerBox, TaskAnswers, usePicked } from "./AnswerBox";
import { CopyTextButton, Markdown, plainText } from "./Markdown";
import { Gallery } from "./Gallery";
import { useAnimateLayout, useFollowStack } from "./BoardMotion";
import { CardStack, type Move } from "./CardStack";
import { ReplyForm } from "./ReplyForm";
import { SwipeCard } from "./SwipeCard";
import { ProjectAvatar } from "./Icons";
import { PostHeader, avatarColumn, cardGalleryBleed, galleryBleed, postGrid, postText } from "./Post";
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
  /** Lists everything that was found, and leaves the stack as it is. */
  searching: boolean;
  /** What is being looked at. Each project has a stack of its own. */
  scope: string;
  /** False while this is only what was saved from last time. */
  live: boolean;
  multiHost: boolean;
  defer: Defer;
  send: Send;
  /** Call when a tap puts another card where it landed. */
  singleTaps: () => void;
  /** What is on its way to Bodo, or can still be undone. */
  acting: ReadonlyMap<string, Acting>;
  ref?: React.Ref<CardsHandle>;
}

export interface CardsHandle {
  /** Brings a card to the top of the stack, if it is one of these. */
  open(id: string): void;
  /** The same for one that is on its way back. */
  undone(id: string, byKey: boolean): void;
}

/** Whether you had the cards spread out, on this device. */
const SPREAD_KEY = "bodo:cards";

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

/** Everything that waits on you, each on a card you answer it from: in a stack, or spread out in a list. */
export function NeedsYou({ items, tasks, searching, scope, live, multiHost, defer, send, singleTaps, acting, ref }: NeedsYouProps) {
  const cards: Card[] = [...items, ...tasks];
  const ids = cards.map((i) => i.id);
  const [spread, setSpread] = useState(() => readStored(SPREAD_KEY) === "spread");
  const listed = searching || (spread && cards.length > 1);

  const [stacks, setStacks] = useState<Record<string, Stack>>({});
  const stack = fit(stacks[scope] ?? NEW_STACK, ids);
  const hold = () => {
    if (!searching && stack !== stacks[scope]) setStacks((s) => ({ ...s, [scope]: stack }));
  };
  // What was saved from last time can't say what comes first now, unless you are already at it
  if (live) hold();
  const move = useRef<Move>("leave");
  const wasLive = useRef(live);
  if (live && !wasLive.current) move.current = "still";
  wasLive.current = live;
  const change = (next: (s: Stack) => Stack) => setStacks((s) => ({ ...s, [scope]: next(s[scope] ?? stack) }));
  const root = useRef<HTMLElement>(null);
  const followStack = useFollowStack();

  const [drafts, setDraft] = useDrafts(ANSWER_DRAFTS);
  /** What a T3 item said when you wrote back. It stays on the board until T3 has caught up. */
  const [sentTo, setSentTo] = useState<Record<string, string>>({});
  const [openThreads, setOpenThreads] = useState<Record<string, boolean>>({});
  const [openDetails, setOpenDetails] = useState<Record<string, boolean>>({});
  const [threadPeeks, setThreadPeeks] = useState<Record<string, ThreadPeek>>({});
  const [picked, toggle] = usePicked();
  const animateLayout = useAnimateLayout();
  const guard = useShiftGuard(
    cards.filter((i) => listed || i.id === stack.top).map((i) => `${i.id}:${i.kind === "post" ? i.replies.length : 0}`)
  );

  useImperativeHandle(ref, () => ({
    open(id) {
      if (!ids.includes(id)) return;
      guard.expect();
      move.current = "show";
      animateLayout(() => change((s) => show(s, id)));
    },
    undone(id, byKey) {
      guard.expect();
      followStack(byKey);
      move.current = byKey ? "still" : "show";
      // Unless you are somewhere down in the feed
      const at = document.activeElement?.closest("[data-nav-item]");
      if (!at || root.current?.contains(at)) landing.current = byKey ? "key" : "tap";
      change((s) => show(s, id));
    },
  }));

  /** After an answer of yours, the card that comes up is the one you are at. */
  const landing = useRef<"tap" | "key" | null>(null);
  useLayoutEffect(() => {
    if (!landing.current) return;
    const options = { preventScroll: true, focusVisible: landing.current === "key" };
    landing.current = null;
    root.current?.querySelector<HTMLElement>("[data-stack] > [data-nav-item]")?.focus(options);
  });

  if (cards.length === 0) return null;

  /** Call as a card goes because of you, before it does. Nothing moves for a key. */
  function leaving(byKey: boolean) {
    guard.expect();
    followStack(byKey);
    landing.current = byKey ? "key" : "tap";
    if (byKey) move.current = "still";
    else singleTaps();
  }

  /** Looks at the next card or the one before, and answers nothing. */
  function look(by: 1 | -1, byKey = false) {
    guard.expect();
    move.current = byKey ? "still" : by;
    const go = () => change((s) => turn(s, ids, by));
    if (byKey) return flushSync(go);
    haptic("light");
    animateLayout(go);
  }

  function setListed(next: boolean, byKey = false) {
    guard.expect();
    singleTaps();
    writeStored(SPREAD_KEY, next ? "spread" : "");
    if (byKey) flushSync(() => setSpread(next));
    else animateLayout(() => setSpread(next));
    // Where the way back is. The edge you may have tapped is gone
    root.current?.querySelector<HTMLElement>("[data-spread]")?.focus({ preventScroll: true });
  }

  // What you just wrote was in front of you too, though the board doesn't have it yet
  const target = (item: Card, close = true) =>
    item.kind === "post"
      ? postTarget({ id: item.postId, replies: item.replies, resolvedAt: null }, close, [...acting.values()].map((a) => a.key))
      : answerTarget(item);

  /** Whether a tap was meant for the card it landed on, and not for one that had just moved away. */
  function meant(e: React.MouseEvent): boolean {
    // detail is 0 for keyboard clicks, which target a known item
    return e.detail === 0 || !guard.justShifted();
  }

  /** One-tap actions: gone at once, sent after the undo window. */
  function act(e: React.MouseEvent, item: Card, label: string, run: (key: string) => Promise<void>) {
    if (!meant(e)) return;
    leaving(e.detail === 0);
    defer(item.id, label, run, about(item));
  }

  function answer(e: React.MouseEvent, item: Card, text: string) {
    if (!meant(e)) return;
    leaving(e.detail === 0);
    send({ id: item.id, label: answeredLabel(text), about: about(item), to: target(item), text });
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
    leaving(false);
    change((s) => (s.top === item.id ? putDown(s, ids) : s));
    defer(`later:${item.id}`, "Saved for later", () => deferToTodo(item.postId), about(item));
  }

  function sendDraft(item: Card, enter: boolean) {
    const text = (drafts[item.id] || "").trim();
    if (!text) return;
    // The keys on a touch screen are tapped
    leaving(enter && !matchMedia("(pointer: coarse)").matches);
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
            onSend={(enter) => sendDraft(item, enter)}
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
    return (
      <>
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
          <Gallery images={item.images} bleed={listed ? galleryBleed : cardGalleryBleed} />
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
      </>
    );
  }

  function row(item: Card) {
    const body = (
      <div
        data-motion={`n:${item.id}`}
        data-nav-item=""
        tabIndex={-1}
        className="scroll-mb-20 bg-background p-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring sm:rounded-lg"
      >
        {card(item)}
      </div>
    );
    if (item.kind !== "post") return body;
    return (
      <SwipeCard
        direction="left"
        enabled={item.state !== "todo"}
        actionLabel="Later"
        actionIcon={<Clock className="size-4" />}
        actionClassName="bg-muted text-foreground"
        radiusClassName="sm:rounded-lg"
        onTrigger={() => later(item)}
      >
        {body}
      </SwipeCard>
    );
  }

  const byId = new Map(cards.map((i) => [i.id, i]));
  const pick = (from: readonly string[]) => from.map((id) => byId.get(id)!);
  const next = under(stack, ids);
  const turnButton = (by: 1 | -1, label: string, Icon: typeof ChevronLeft, there: boolean) => (
    <Button
      variant="ghost"
      size="icon-sm"
      aria-label={label}
      data-turn={by}
      // Still there at the end, or it would take the focus with it
      aria-disabled={!there}
      className={cn("text-muted-foreground max-sm:sr-only", by === 1 && "pointer-coarse:ml-3.5", !there && "cursor-default opacity-35 hover:bg-transparent")}
      onClick={(e) => there && look(by, e.detail === 0)}
    >
      <Icon aria-hidden="true" className="size-4" />
    </Button>
  );

  return (
    <section ref={root} className={cn(listed && "feed-part")} aria-label="Waiting on you" onPointerDownCapture={hold} onFocusCapture={hold}>
      {cards.length > 1 && !searching && (
        // Over the card, which starts within reach of a finger on these
        <div data-motion="stack-bar" className="relative z-10 -mt-1 mb-1 flex h-8 items-center text-[13px] leading-5 text-muted-foreground tabular-nums select-none">
          <p role="status" className="mr-1.5">
            {listed ? `All ${cards.length}` : `${stack.passed.length + 1} of ${cards.length}`}
          </p>
          {!listed && turnButton(-1, "Previous card", ChevronLeft, stack.passed.length > 0)}
          {!listed && turnButton(1, "Next card", ChevronRight, next.length > 0)}
          <button type="button" data-spread="" onClick={(e) => setListed(!listed, e.detail === 0)} className={cn(quietAction, "ml-auto self-center")}>
            {listed ? "Stack" : "Show all"}
          </button>
        </div>
      )}
      {listed ? (
        <div className={listClass}>
          {cards.map((item, i) => (
            <React.Fragment key={item.id}>
              {i > 0 && <RowDivider />}
              {row(item)}
            </React.Fragment>
          ))}
        </div>
      ) : (
        <CardStack
          key={scope}
          top={byId.get(stack.top!)!}
          under={pick(next)}
          passed={pick(stack.passed)}
          move={move}
          onTurn={look}
          onSpread={() => setListed(true)}
        >
          {card}
        </CardStack>
      )}
    </section>
  );
}
