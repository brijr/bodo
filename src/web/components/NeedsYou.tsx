import React, { useEffect, useRef, useState } from "react";
import { ArrowUpRight, Check, ChevronDown, ChevronUp, Clock, CornerDownRight } from "lucide-react";
import { cn } from "cn";
import type { NeedsYouItem } from "../../shared/types";
import { deferToTodo, dismissItem, errorText, replyToPost, resolvePost, t3Action } from "../api";
import { haptic } from "../haptics";
import { useDrafts, useShiftGuard } from "../hooks";
import {
  ago,
  extractMessagesFromShow,
  latestAssistantMessage,
  linkLabel,
  t3LinkProps,
  type ThreadMessage,
} from "../utils";
import { AgentIcon, ProjectIcon, withIcon } from "./Icons";
import { ClampedMarkdown, CopyTextButton, Markdown } from "./Markdown";
import { Gallery } from "./Gallery";
import { useAnimateLayout } from "./BoardMotion";
import { ReplyForm } from "./ReplyForm";
import { SwipeCard } from "./SwipeCard";
import { Button } from "./ui/button";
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

/** How far each card behind the top one shows below it. */
const PEEK = 10;

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export function NeedsYou({ items, multiHost, onRefresh, defer }: NeedsYouProps) {
  const [drafts, setDraft] = useDrafts("bodo:drafts:needs-you");
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [notices, setNotices] = useState<Record<string, string>>({});
  const [openThreads, setOpenThreads] = useState<Record<string, boolean>>({});
  const [threadPeeks, setThreadPeeks] = useState<Record<string, ThreadPeek>>({});
  /** Choices ticked on a question that takes several. */
  const [picked, setPicked] = useState<Record<string, string[]>>({});
  /** Single-choice tap-to-arm state: prevents pocket taps and stray `1` keypresses from auto-submitting. */
  const [armed, setArmed] = useState<Record<string, string | null>>({});
  const armTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const armChoice = (id: string, choice: string | null) => {
    if (armTimerRef.current) clearTimeout(armTimerRef.current);
    setArmed((a) => ({ ...a, [id]: choice }));
    if (choice !== null) {
      haptic("light");
      armTimerRef.current = setTimeout(() => {
        setArmed((a) => (a[id] === choice ? { ...a, [id]: null } : a));
      }, 5000);
    }
  };
  useEffect(() => {
    return () => {
      if (armTimerRef.current) clearTimeout(armTimerRef.current);
    };
  }, []);
  const toggle = (id: string, choice: string) => {
    haptic("light");
    setPicked((p) => {
      const now = p[id] ?? [];
      return { ...p, [id]: now.includes(choice) ? now.filter((c) => c !== choice) : [...now, choice] };
    });
  };
  const [spread, setSpread] = useState(false);
  const animateLayout = useAnimateLayout();
  const setSpreadAnimated = (next: boolean) => animateLayout(() => setSpread(next));

  // Down to one card, the stack starts over closed
  useEffect(() => {
    if (items.length <= 1) setSpread(false);
  }, [items.length]);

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

  function answer(item: NeedsYouItem, choice: string): Promise<void> {
    if (item.kind === "post") return replyToPost(item.postId, choice, true);
    if (item.kind === "t3-question") {
      return t3Action(
        {
          host: item.host,
          action: "signal",
          runId: item.runId,
          waitName: item.waitName,
          value: { choice },
        },
        "Failed to answer workflow"
      ).then(() => undefined);
    }
    return t3Action(
      { host: item.host, action: "send", threadId: item.threadId, message: choice },
      "Failed to send message to T3"
    ).then(() => undefined);
  }

  async function sendDraft(item: NeedsYouItem) {
    const text = (drafts[item.id] || "").trim();
    if (!text) return;
    haptic("light");
    setBusy((b) => ({ ...b, [item.id]: true }));
    setErrors((e) => ({ ...e, [item.id]: "" }));
    try {
      await answer(item, text);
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
    const showTitle =
      item.title && item.title !== item.repo && item.title !== item.actor;
    const multi = item.kind === "post" && item.multiSelect;
    const chosen = picked[item.id] ?? [];
    const armedChoice = !multi ? (armed[item.id] ?? null) : null;
    // In the order they were offered, whatever order they were ticked in
    const multiAnswer = choices.filter((c) => chosen.includes(c)).join(", ");

    const canDefer = item.kind === "post";
    const cardBody = (
      <div
        key={canDefer ? undefined : item.id}
        data-motion={`n:${item.id}`}
        data-nav-item=""
        tabIndex={-1}
        onKeyDown={(e) => {
          if (e.key === "Escape" && armedChoice) armChoice(item.id, null);
        }}
        className={cn(
          "flex scroll-my-4 flex-col gap-3 rounded-2xl p-4 text-left shadow-(--elevation-card) ring-1 outline-none focus-visible:ring-2 focus-visible:ring-ring sm:py-5",
          isBlocked
            ? "bg-(--destructive-surface) ring-destructive/25"
            : "bg-(--warning-surface) ring-warning/30"
        )}
      >
        <div className="-my-1 flex select-none flex-wrap items-center justify-between gap-x-3 gap-y-1 text-[13px] text-muted-foreground">
          <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 leading-5">
            <span
              className={cn(
                "shrink-0 whitespace-nowrap font-semibold",
                isBlocked ? "text-destructive" : "text-warning"
              )}
            >
              {isBlocked ? "Blocked" : isT3Approval ? "Approval" : "Question"}
            </span>
            {item.repo && (
              <>
                <span aria-hidden="true">·</span>
                {withIcon(<ProjectIcon name={item.repo} />, item.repo)}
              </>
            )}
            <span aria-hidden="true">·</span>
            {withIcon(
              <AgentIcon agent={item.actor} provider={item.kind === "post" ? item.provider : undefined} />,
              item.actor
            )}
            {multiHost && (
              <span className="max-sm:hidden">
                <span aria-hidden="true">· </span>
                {item.host}
              </span>
            )}
            <span className="whitespace-nowrap tabular-nums">
              <span aria-hidden="true">· </span>
              {ago(item.createdAt)}
            </span>
          </span>
          <span className="-mx-2 flex shrink-0 flex-wrap items-center sm:ml-auto">
            {canPeekThread && item.kind === "post" && (
              <Button
                variant="ghost"
                size="xs"
                aria-expanded={threadOpen}
                className="text-muted-foreground"
                onClick={() => toggleThreadPeek(item)}
              >
                Thread
                <ChevronDown
                  aria-hidden="true"
                  data-icon="inline-end"
                  className={cn(
                    "size-3.5 transition-transform duration-(--duration-state)",
                    threadOpen && "rotate-180"
                  )}
                />
              </Button>
            )}
            {!isT3Approval && item.t3Url && (
              <Button
                variant="ghost"
                size="xs"
                className="text-muted-foreground"
                render={<a {...t3LinkProps(item.t3Url)} />}
              >
                Open T3
                <ArrowUpRight data-icon="inline-end" className="size-3.5" />
              </Button>
            )}
            {item.kind === "post" ? (
              <>
                <Button
                  variant="ghost"
                  size="xs"
                  title="Move to your tasks"
                  className="text-muted-foreground"
                  disabled={busy[item.id]}
                  onClick={(e) =>
                    act(e, item, "Moved to your tasks", () => deferToTodo(item.postId))
                  }
                >
                  Later
                </Button>
                <Button
                  variant="ghost"
                  size="xs"
                  data-done=""
                  className="text-muted-foreground"
                  disabled={busy[item.id]}
                  onClick={(e) => act(e, item, "Dismissed", () => resolvePost(item.postId))}
                >
                  Dismiss
                </Button>
              </>
            ) : item.id.startsWith("t3stop:") ? (
              <Button
                variant="ghost"
                size="xs"
                data-done=""
                className="text-muted-foreground"
                disabled={busy[item.id]}
                onClick={(e) => act(e, item, "Dismissed", () => dismissItem(item.id))}
              >
                Dismiss
              </Button>
            ) : null}
          </span>
        </div>

        {showTitle && (
          <p className="text-[17px] leading-snug font-semibold text-foreground text-balance">
            {item.title}
          </p>
        )}
        {isT3Approval ? (
          <pre className="rounded-lg bg-foreground/5 px-2.5 py-2 font-mono text-sm leading-relaxed whitespace-pre-wrap wrap-anywhere text-foreground">
            {item.message}
          </pre>
        ) : (
          <ClampedMarkdown
            text={item.message}
            details={item.kind === "post" ? item.details : null}
            label={`from ${item.actor}`}
            hotkey
            className={cn(
              "leading-normal text-foreground text-pretty",
              showTitle ? "text-[15px]" : "text-[17px]"
            )}
          />
        )}

        {threadOpen && item.kind === "post" && (
          <div className="flex flex-col gap-2 rounded-lg bg-background/80 p-3 ring-1 ring-border/70 dark:bg-card/80">
            <div className="flex min-h-6 items-center justify-between gap-2 text-[12px] text-muted-foreground">
              <span>Latest in T3 thread</span>
              {peek?.message && (
                <CopyTextButton
                  text={peek.message.text}
                  label="Copy"
                  ariaLabel="Copy latest thread message"
                  className="-mr-1.5"
                />
              )}
            </div>
            {peek?.loading && !peek.message && (
              <p className="text-[14px] text-muted-foreground">Loading thread…</p>
            )}
            {peek?.error && (
              <div className="flex items-center justify-between gap-2">
                <p className="text-xs text-destructive" role="alert">
                  {peek.error}
                </p>
                <Button
                  variant="ghost"
                  size="xs"
                  className="-mr-1.5 text-muted-foreground"
                  onClick={() => void loadThreadPeek(item)}
                >
                  Retry
                </Button>
              </div>
            )}
            {peek && !peek.loading && !peek.error && !peek.message && (
              <p className="text-[14px] text-muted-foreground">No assistant messages yet.</p>
            )}
            {peek?.message && (
              <div className="subtle-scroll max-h-96 overflow-y-auto overscroll-contain">
                <Markdown
                  text={peek.message.text}
                  className="text-[14px] leading-normal text-foreground text-pretty"
                />
              </div>
            )}
          </div>
        )}

        {item.kind === "post" && item.images.length > 0 && (
          <Gallery images={item.images} bleed="-mx-4 px-4 scroll-px-4" />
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

        {item.kind === "post" &&
          item.replies.map((r) => (
            <div key={r.id} className="flex gap-1.5 text-[15px] leading-normal">
              <CornerDownRight
                aria-hidden="true"
                className="mt-1 size-3.5 shrink-0 text-muted-foreground"
              />
              <span className="max-w-[40%] shrink-0 truncate text-muted-foreground" title={r.author}>
                {r.author}
              </span>
              <ClampedMarkdown text={r.message} label={`from ${r.author}`} className="min-w-0" />
            </div>
          ))}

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

        {choices.length > 0 && (
          <div className="flex flex-wrap gap-2 max-sm:flex-col">
            {choices.map((c, i) => {
              const isArmed = !multi && armedChoice === c;
              const isSelected = multi ? chosen.includes(c) : isArmed;
              return (
                <Button
                  key={c}
                  variant="outline"
                  size="lg"
                  data-choice=""
                  data-send={isArmed ? "" : undefined}
                  aria-pressed={isSelected}
                  className={cn(
                    "h-auto min-h-10 max-w-full bg-background py-2 text-left text-[15px] whitespace-normal max-sm:min-h-11 max-sm:justify-start dark:bg-card",
                    item.kind === "post" &&
                      c === item.recommended &&
                      !isArmed &&
                      "border-foreground/50 dark:border-foreground/50",
                    multi &&
                      chosen.includes(c) &&
                      "border-foreground bg-foreground/[0.06] dark:border-foreground dark:bg-foreground/10",
                    isArmed &&
                      "border-foreground bg-foreground text-background hover:bg-foreground/90 hover:text-background dark:border-foreground dark:bg-foreground dark:text-background dark:hover:bg-foreground/90"
                  )}
                  disabled={busy[item.id]}
                  onClick={(e) => {
                    if (multi) {
                      toggle(item.id, c);
                      return;
                    }
                    if (!isArmed) {
                      if (e.detail > 0 && guard.justShifted()) return;
                      armChoice(item.id, c);
                      return;
                    }
                    armChoice(item.id, null);
                    act(e, item, `Answered “${truncate(c, 32)}”`, () => answer(item, c));
                  }}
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
                        isArmed && "border-background/25 bg-background/15 text-background"
                      )}
                    >
                      {i + 1}
                    </Kbd>
                  )}
                  <span className="min-w-0 wrap-anywhere">
                    {c}{" "}
                    {isArmed ? (
                      <span className="ml-1.5 text-[13px] font-medium whitespace-nowrap text-background/80">
                        <span className="pointer-fine:hidden">Tap again to send</span>
                        <span className="pointer-coarse:hidden">Click or ↵ to send</span>
                      </span>
                    ) : (
                      item.kind === "post" &&
                      c === item.recommended && (
                        <span className="ml-1 text-[13px] font-normal whitespace-nowrap text-muted-foreground">
                          Recommended
                        </span>
                      )
                    )}
                  </span>
                </Button>
              );
            })}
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
                act(e, item, `Answered “${truncate(multiAnswer, 32)}”`, () => answer(item, multiAnswer))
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

        {!isT3Approval && (
          <ReplyForm
            label={`Reply to ${item.actor}`}
            placeholder={choices.length > 0 ? "Or type another reply…" : "Reply…"}
            className="bg-card dark:bg-background/60 dark:focus-within:bg-background/80"
            value={drafts[item.id] || ""}
            onChange={(v) => setDraft(item.id, v)}
            onSend={() => void sendDraft(item)}
            busy={busy[item.id]}
            error={errors[item.id]}
            notice={notices[item.id]}
          />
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
        radiusClassName="rounded-2xl"
        onTrigger={() => {
          guard.expect();
          defer(item.id, "Moved to tasks", () => deferToTodo(item.postId));
        }}
      >
        {cardBody}
      </SwipeCard>
    );
  }

  const stacked = items.length > 1 && !spread;
  const top = items[0]!;
  // Two cards show behind the top one; more than that would just be a thicker edge
  const behind = stacked ? items.slice(1, 3) : [];
  const behindLabels = stacked
    ? [...new Set(items.slice(1).map((i) => i.repo || i.actor).filter(Boolean))]
    : [];
  const behindPreview =
    behindLabels.length > 0
      ? behindLabels.length <= 3
        ? behindLabels.join(", ")
        : `${behindLabels.slice(0, 2).join(", ")} +${behindLabels.length - 2}`
      : "";

  return (
    <section className="mb-6" aria-label="Needs you">
      {stacked ? (
        <>
          <div className="relative" style={{ marginBottom: behind.length * PEEK }}>
            {behind.toReversed().map((item) => {
              const depth = behind.indexOf(item) + 1;
              return (
                <div
                  key={item.id}
                  aria-hidden="true"
                  data-motion={`n:${item.id}`}
                  onClick={() => setSpreadAnimated(true)}
                  className={cn(
                    "absolute inset-0 origin-bottom cursor-pointer rounded-2xl shadow-(--elevation-card) ring-1 transition-transform duration-(--duration-state) ease-(--easing-enter) active:scale-[0.98]",
                    item.state === "blocked"
                      ? "bg-(--destructive-surface) ring-destructive/25"
                      : "bg-(--warning-surface) ring-warning/30"
                  )}
                  style={{
                    transform: `translateY(${depth * PEEK}px) scale(${1 - depth * 0.04})`,
                    opacity: 1 - depth * 0.1,
                  }}
                />
              );
            })}
            <div className="relative">{card(top)}</div>
          </div>
          <Button
            variant="ghost"
            size="sm"
            className="mt-1 -ml-2.5 max-w-full text-muted-foreground"
            aria-expanded={false}
            onClick={() => setSpreadAnimated(true)}
          >
            <span className="truncate">
              {`Show all ${items.length}`}
              {behindPreview && (
                <span className="font-normal text-muted-foreground/75">{` · ${behindPreview}`}</span>
              )}
            </span>
            <ChevronDown data-icon="inline-end" className="size-3.5 shrink-0" />
          </Button>
        </>
      ) : (
        <>
          <div className="flex flex-col gap-3">{items.map(card)}</div>
          {items.length > 1 && (
            <Button
              variant="ghost"
              size="sm"
              className="mt-1 -ml-2.5 text-muted-foreground"
              aria-expanded={true}
              onClick={() => setSpreadAnimated(false)}
            >
              Stack them
              <ChevronUp data-icon="inline-end" className="size-3.5" />
            </Button>
          )}
        </>
      )}
    </section>
  );
}
