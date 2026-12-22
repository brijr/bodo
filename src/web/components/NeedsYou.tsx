import React, { useState } from "react";
import { flushSync } from "react-dom";
import { ArrowUpRight, Check, Clock, Ellipsis } from "lucide-react";
import { cn } from "cn";
import { toast } from "@ui-sdk/react/toast";
import { rexJumpCommand } from "../../shared/rex";
import type { NeedsYouItem } from "../../shared/types";
import { answerItem, deferToTodo, dismissItem, errorText, resolvePost, setAlwaysYes, t3Action } from "../api";
import { haptic } from "../haptics";
import { useDrafts, useShiftGuard } from "../hooks";
import {
  alwaysLabel,
  extractMessagesFromShow,
  latestAssistantMessage,
  linkLabel,
  t3LinkProps,
  timeAgo,
  truncate,
  type ThreadMessage,
} from "../utils";
import { CopyTextButton, Markdown, copyToClipboard } from "./Markdown";
import { Gallery } from "./Gallery";
import { useAnimateLayout } from "./BoardMotion";
import { ReplyForm } from "./ReplyForm";
import { SwipeCard } from "./SwipeCard";
import { ProjectAvatar } from "./Icons";
import { RowDivider, ThreadLine, galleryBleed, listClass } from "./Row";
import { AgentAvatar, Thread, ThreadPost } from "./Thread";
import { Button } from "./ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu";
import { Kbd } from "./ui/kbd";

interface NeedsYouProps {
  items: NeedsYouItem[];
  multiHost: boolean;
  onRefresh: () => void;
  defer: (id: string, label: string, run: () => Promise<void>) => void;
}

interface ThreadPeek {
  loading: boolean;
  message: ThreadMessage | null;
  error?: string;
}

const quietAction =
  "relative self-start rounded-sm text-[13px] leading-5 font-medium text-muted-foreground transition-[color,scale] duration-(--duration-state) ease-(--easing-state) outline-none hover:text-foreground active:scale-[0.97] focus-visible:ring-3 focus-visible:ring-ring/50 pointer-coarse:after:absolute pointer-coarse:after:-inset-x-2 pointer-coarse:after:-inset-y-3";

async function copy(text: string, done: string) {
  toast((await copyToClipboard(text)) ? done : "Could not copy");
}

export function NeedsYou({ items, multiHost, onRefresh, defer }: NeedsYouProps) {
  const [drafts, setDraft] = useDrafts("bodo:drafts:needs-you");
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [notices, setNotices] = useState<Record<string, string>>({});
  const [openThreads, setOpenThreads] = useState<Record<string, boolean>>({});
  const [openDetails, setOpenDetails] = useState<Record<string, boolean>>({});
  const [threadPeeks, setThreadPeeks] = useState<Record<string, ThreadPeek>>({});
  /** Choices ticked on a question that takes several. */
  const [picked, setPicked] = useState<Record<string, string[]>>({});
  const toggle = (id: string, choice: string) => {
    haptic("light");
    setPicked((p) => {
      const now = p[id] ?? [];
      return { ...p, [id]: now.includes(choice) ? now.filter((c) => c !== choice) : [...now, choice] };
    });
  };
  const animateLayout = useAnimateLayout();
  const guard = useShiftGuard(
    items.map((i) => `${i.id}:${i.kind === "post" ? i.replies.length : 0}`)
  );

  if (items.length === 0) return null;

  /** One-tap actions: gone at once, sent after the undo window. */
  function act(e: React.MouseEvent, item: NeedsYouItem, label: string, run: () => Promise<void>) {
    // detail is 0 for keyboard clicks, which target a known item
    if (e.detail > 0 && guard.justShifted()) return;
    guard.expect();
    defer(item.id, label, run);
  }

  async function sendDraft(item: NeedsYouItem) {
    const text = (drafts[item.id] || "").trim();
    if (!text) return;
    haptic("light");
    setBusy((b) => ({ ...b, [item.id]: true }));
    setErrors((e) => ({ ...e, [item.id]: "" }));
    try {
      await answerItem(item, text);
      setDraft(item.id, "");
      if (item.kind !== "post") {
        setNotices((n) => ({ ...n, [item.id]: "Sent. Waiting for T3 to sync…" }));
      }
      guard.expect();
      onRefresh();
    } catch (err) {
      setErrors((e) => ({ ...e, [item.id]: errorText(err) }));
    } finally {
      setBusy((b) => ({ ...b, [item.id]: false }));
    }
  }

  async function loadThreadPeek(item: Extract<NeedsYouItem, { kind: "post" }>) {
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

  function toggleThreadPeek(item: Extract<NeedsYouItem, { kind: "post" }>) {
    const next = !openThreads[item.id];
    animateLayout(() => setOpenThreads((o) => ({ ...o, [item.id]: next })));
    if (next) void loadThreadPeek(item);
  }

  function card(item: NeedsYouItem) {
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
    const detailsOpen = Boolean(openDetails[item.id]);
    const details = item.kind === "post" || item.kind === "t3-request" ? (item.details ?? null) : null;
    const replies = item.kind === "post" ? item.replies : [];
    const source = [
      multiHost && item.host,
      item.kind === "post" && item.title !== item.repo && item.title !== item.actor && item.title,
    ].filter(Boolean).join(", ");
    const multi = item.kind === "post" && item.multiSelect;
    const chosen = picked[item.id] ?? [];
    // In the order they were offered, whatever order they were ticked in
    const multiAnswer = choices.filter((c) => chosen.includes(c)).join(", ");

    const canDefer = item.kind === "post";
    const always =
      item.kind === "post" && item.alwaysKind && item.repo && item.recommended
        ? { repo: item.repo, kind: item.alwaysKind, answer: item.recommended }
        : null;
    const note =
      item.kind !== "post"
        ? null
        : item.askedAnyway
          ? `Asking you because ${item.askedAnyway}.`
          : item.unreachable
            ? "Your answer can’t wake this agent. It waits here until the agent checks."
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
    const canReply = !isT3Approval && (choices.length === 0 || detailsOpen || Boolean(drafts[item.id]));
    const setOpen = (next: boolean) => animateLayout(() => setOpenDetails((o) => ({ ...o, [item.id]: next })));
    const answerBox = canAnswer && (
      <div className="flex flex-col gap-3">
        {choices.length > 0 && (
          <div className="flex max-w-md flex-col gap-1.5">
            {choices.map((c, i) => (
              <Button
                key={c}
                variant={!multi && item.kind === "post" && c === item.recommended ? "default" : "outline"}
                size="lg"
                data-choice=""
                aria-pressed={multi ? chosen.includes(c) : undefined}
                className={cn(
                  "h-auto min-h-10 w-full justify-start py-2 text-left text-[15px] whitespace-normal max-sm:min-h-11",
                  multi &&
                    chosen.includes(c) &&
                    "border-foreground bg-foreground/[0.06] dark:border-foreground dark:bg-foreground/10"
                )}
                disabled={busy[item.id]}
                onClick={(e) =>
                  multi
                    ? toggle(item.id, c)
                    : act(e, item, `Answered “${truncate(c, 32)}”`, () => answerItem(item, c))
                }
              >
                {multi && (
                  <span
                    aria-hidden="true"
                    className={cn(
                      "flex size-4 shrink-0 items-center justify-center rounded-[4px] border",
                      chosen.includes(c)
                        ? "border-foreground bg-foreground text-background"
                        : "border-foreground/30"
                    )}
                  >
                    {chosen.includes(c) && <Check className="size-3" strokeWidth={3} />}
                  </span>
                )}
                {i < 9 && (
                  <Kbd
                    aria-hidden="true"
                    className={cn(
                      "pointer-coarse:hidden",
                      !multi && "-ml-1.5",
                      !multi && item.kind === "post" && c === item.recommended && "bg-background/20 text-background"
                    )}
                  >
                    {i + 1}
                  </Kbd>
                )}
                <span className="min-w-0 wrap-anywhere">
                  {c}{" "}
                  {item.kind === "post" && c === item.recommended && (
                    // The solid button says it for a single answer
                    <span
                      className={
                        multi ? "ml-1 text-[13px] font-normal whitespace-nowrap text-muted-foreground" : "sr-only"
                      }
                    >
                      Recommended
                    </span>
                  )}
                </span>
              </Button>
            ))}
          </div>
        )}

        {multi && (
          <div className="flex items-center gap-3">
            <Button
              size="lg"
              data-send=""
              className="max-sm:flex-1"
              disabled={busy[item.id] || chosen.length === 0}
              onClick={(e) =>
                act(e, item, `Answered “${truncate(multiAnswer, 32)}”`, () => answerItem(item, multiAnswer))
              }
            >
              {chosen.length > 0 ? `Send ${chosen.length}` : "Send"}
              <Kbd aria-hidden="true" className="-mr-1 pointer-coarse:hidden">
                ↵
              </Kbd>
            </Button>
            <span className="text-[13px] text-muted-foreground">Pick any that apply</span>
          </div>
        )}

        {canReply && (
          <ReplyForm
            label={`Reply to ${item.actor}`}
            placeholder="Reply…"
            quiet={choices.length > 0}
            className="max-w-md"
            value={drafts[item.id] || ""}
            onChange={(v) => setDraft(item.id, v)}
            onSend={() => void sendDraft(item)}
            busy={busy[item.id]}
            error={errors[item.id]}
            notice={notices[item.id]}
          />
        )}
        {note && <p className="text-[13px] leading-5 text-muted-foreground text-pretty">{note}</p>}
      </div>
    );
    const actions = !detailsOpen && !isT3Approval && (!canReply || details || source) && (
          <div className="flex items-center gap-4">
            {!canReply && (
              <button
                type="button"
                data-toggle=""
                onClick={(e) => {
                  const post = e.currentTarget.closest("[data-nav-item]");
                  flushSync(() => setOpen(true));
                  post?.querySelector<HTMLElement>("[data-reply]")?.focus();
                }}
                className={quietAction}
              >
                Reply
                <span className="sr-only">{` to ${item.actor}`}</span>
              </button>
            )}
            {(details || source) && (
              <button type="button" data-toggle="" aria-expanded={false} onClick={() => setOpen(true)} className={quietAction}>
                Details
                <span className="sr-only">{` from ${item.actor}`}</span>
              </button>
            )}
          </div>
        );
    const cardBody = (
      <div
        key={canDefer ? undefined : item.id}
        data-motion={`n:${item.id}`}
        data-nav-item=""
        tabIndex={-1}
        className={cn(
          "scroll-mb-20 rounded-lg bg-background px-3 pt-3 pb-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
        )}
      >
        <div className="grid grid-cols-[2rem_minmax(0,1fr)] gap-x-3">
        <div className="flex flex-col items-center">
          {item.repo ? (
            <ProjectAvatar name={item.repo} />
          ) : (
            <AgentAvatar agent={item.actor} provider={item.kind === "post" ? item.provider : undefined} />
          )}
          {threaded && <ThreadLine className="mt-1.5" />}
        </div>
        <div className={cn("flex min-w-0 flex-col gap-2.5", threaded && "pb-4")}>
        <div className="-mb-2.5 flex h-[22px] select-none items-center gap-2 text-[13px] text-muted-foreground">
          <span className="flex min-w-0 flex-1 items-center gap-2 leading-[22px]">
            <span className="min-w-0 truncate text-[15px] font-medium text-foreground">{item.repo ?? item.actor}</span>
            <span className={cn("shrink-0 font-medium", isBlocked ? "text-destructive" : "text-warning")}>
              {isBlocked ? "Blocked" : isT3Approval ? "Approval" : "Needs you"}
            </span>
            {item.kind === "post" && rexBlock && !item.rexConnected && (
              <span className="shrink-0">watcher offline</span>
            )}
          </span>
          <span className="shrink-0 tabular-nums">{timeAgo(item.createdAt)}</span>
          {(canPeekThread || openT3Url || rexBlock || dismiss) && (
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label="More actions"
                    className="-mr-1.5 -ml-1 shrink-0 text-muted-foreground"
                    disabled={busy[item.id]}
                  />
                }
              >
                <Ellipsis aria-hidden="true" className="size-4" />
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
                      act(e, item, `Always yes to ${alwaysLabel(always.kind, always.repo)}`, async () => {
                        await answerItem(item, always.answer);
                        await setAlwaysYes(always.repo, always.kind, true);
                      })
                    }
                  >
                    {`Always yes to ${alwaysLabel(always.kind, always.repo)}`}
                  </DropdownMenuItem>
                )}
                {item.kind === "post" && (
                  <DropdownMenuItem
                    onClick={(e) => act(e, item, "Moved to your tasks", () => deferToTodo(item.postId))}
                  >
                    Move to your tasks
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
              disabled={busy[item.id]}
              onClick={(e) => act(e, item, "Dismissed", dismiss)}
            />
          )}
        </div>

        {threadTitle && <p className="text-[15px] leading-snug text-muted-foreground">{threadTitle}</p>}
        {isT3Approval ? (
          <pre className="rounded-lg bg-foreground/5 px-2.5 py-2 font-mono text-sm leading-relaxed whitespace-pre-wrap wrap-anywhere text-foreground">
            {item.message}
          </pre>
        ) : (
          <div>
            <Markdown
              text={item.message}
              className="text-[15px] leading-[22px] text-foreground text-pretty"
            />
            {detailsOpen && (
              <button type="button" data-toggle="" aria-expanded onClick={() => setOpen(false)} className={cn(quietAction, "mt-0.5")}>
                Less
                <span className="sr-only">{` from ${item.actor}`}</span>
              </button>
            )}
          </div>
        )}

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
                  <Markdown text={details} className="text-[15px] leading-[22px] text-foreground text-pretty" />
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
                  <Markdown text={r.message} className="text-[15px] leading-[22px] text-foreground text-pretty" />
                </ThreadPost>
              );
            })}
            {threadOpen && item.kind === "post" && (
              <ThreadPost key="latest" name={item.actor} note="latest in T3">
                {peek?.message ? (
                  <>
                    <Markdown
                      text={peek.message.text}
                      className="text-[15px] leading-[22px] text-foreground text-pretty"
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
                  <p className="text-[15px] leading-[22px] text-muted-foreground">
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

    if (!canDefer) return cardBody;
    return (
      <SwipeCard
        key={item.id}
        direction="left"
        actionLabel="Later"
        actionIcon={<Clock className="size-4" />}
        actionClassName="bg-muted text-foreground"
        radiusClassName="rounded-lg"
        onTrigger={() => {
          guard.expect();
          defer(item.id, "Moved to tasks", () => deferToTodo(item.postId));
        }}
      >
        {cardBody}
      </SwipeCard>
    );
  }

  return (
    <section className={cn("feed-part", listClass)} aria-label="Needs you">
      {items.map((item, i) => (
        <React.Fragment key={item.id}>
          {i > 0 && <RowDivider />}
          {card(item)}
        </React.Fragment>
      ))}
    </section>
  );
}
