import React, { useState } from "react";
import { ArrowUpRight, Check, Send } from "lucide-react";
import { cn } from "cn";
import { RexTarget } from "./RexTarget";
import type { Post } from "../../shared/types";
import { postTarget, resolvePost, sendAnswer } from "../api";
import { ANSWER_DRAFTS } from "../drafts";
import { useDrafts, useShiftGuard, type Acting, type Defer, type SendTyped } from "../hooks";
import { aboutWhat, answeredLabel, linkLabel, t3LinkProps, timeAgo, unreachableNote } from "../utils";
import { AnswerBox, usePicked } from "./AnswerBox";
import { useAnimateLayout } from "./BoardMotion";
import { Gallery } from "./Gallery";
import { AgentIcon, Meta, withIcon } from "./Icons";
import { Markdown, plainText } from "./Markdown";
import { PostHeader, postGrid, postText } from "./Post";
import { ReplyForm } from "./ReplyForm";
import { RowDivider, listClass, rowClass } from "./Row";
import { SwipeCard } from "./SwipeCard";
import { replyInThread } from "./Thread";
import { Button } from "./ui/button";
import { CollapsiblePanel } from "@ui-sdk/react/collapsible";
import { Collapsible, CollapsibleTrigger } from "./ui/collapsible";

interface TodoSectionProps {
  todos: Post[];
  repoFilter: string | null;
  canDelegate: boolean;
  onHandToAgent: (todo: Post) => void;
  defer: Defer;
  send: SendTyped;
  /** What is on its way to Bodo, such as a reply that can still be undone. */
  acting: ReadonlyMap<string, Acting>;
}

const about = (p: Post) => aboutWhat(p.repo, plainText(p.message));

export function TodoSection({
  todos,
  repoFilter,
  canDelegate,
  onHandToAgent,
  defer,
  send,
  acting,
}: TodoSectionProps) {
  const animateLayout = useAnimateLayout();
  const [expandedId, setExpandedId] = useState<string | null>(null);
  // Shared with the question card, so half an answer comes along when you save the question for later
  const [drafts, setDraft] = useDrafts(ANSWER_DRAFTS);
  const [picked, toggle] = usePicked();
  const guard = useShiftGuard(todos.map((p) => p.id));

  if (todos.length === 0) return null;

  const written = (p: Post) => (drafts[`post:${p.id}`] ?? "").trim();
  /** What you wrote on a task that the board doesn't show yet. */
  const onItsWay = (p: Post) =>
    [...acting].filter(([id, a]) => id.startsWith(`reply:${p.id}:`) && !p.replies.some((r) => r.id === `rep_${a.key}`));
  const target = (p: Post, finish: boolean) => postTarget(p, finish, onItsWay(p).map(([, a]) => a.key));

  function reply(p: Post, finish: boolean) {
    const text = written(p);
    if (!text) return;
    const said = answeredLabel(text, p.deferred ? "Answered" : "Replied");
    send({
      id: finish ? `todo:${p.id}` : `reply:${p.id}:${Date.now()}`,
      label: finish && !p.deferred ? `${said} and finished` : said,
      about: about(p),
      to: target(p, finish),
      text,
      draftKey: `post:${p.id}`,
    });
  }

  function complete(p: Post) {
    // What you have written in front of you goes along with it
    if (expandedId === p.id && written(p)) return reply(p, true);
    defer(`todo:${p.id}`, "Task done", () => resolvePost(p.id), about(p));
  }

  function answer(e: React.MouseEvent, p: Post, choice: string) {
    if (e.detail > 0 && guard.justShifted()) return;
    guard.expect();
    const to = target(p, true);
    defer(`todo:${p.id}`, answeredLabel(choice), (sending) => sendAnswer(to, choice, sending), about(p));
  }

  return (
    <section className={cn("feed-part", listClass)} aria-label="Your tasks">
      {todos.map((p, idx) => {
        const isExpanded = expandedId === p.id;
        const fromAgent = p.agent.toLowerCase() !== "you";
        const meta: Array<React.ReactNode | null | undefined | false> = [
          fromAgent &&
            withIcon(<AgentIcon agent={p.agent} provider={p.provider} />, `from ${p.agent}`),
          p.topic && p.topic !== p.repo && p.topic,
        ];
        const draft = written(p);
        const last = p.replies.at(-1);
        const replies = [
          ...p.replies.map((r) => ({
            id: r.id,
            name: r.source === "human" ? "You" : r.author,
            time: timeAgo(r.createdAt),
            text: r.message,
          })),
          ...onItsWay(p).map(([id, a]) => ({ id, name: "You", time: "now", text: a.text ?? "" })),
        ];

        return (
          <div key={p.id} className="relative">
            {idx > 0 && <RowDivider />}
          <SwipeCard
            direction="right"
            enabled={!isExpanded}
            actionLabel="Done"
            actionIcon={<Check className="size-4 stroke-[2.5]" />}
            actionClassName="bg-success/15 text-success"
            radiusClassName="sm:rounded-lg"
            onTrigger={() => complete(p)}
          >
          <Collapsible
            data-motion={`todo:${p.id}`}
            data-nav-item=""
            tabIndex={-1}
            open={isExpanded}
            onOpenChange={(next) => animateLayout(() => setExpandedId(next ? p.id : null))}
            className={rowClass}
          >
            <div className={cn(postGrid, "relative items-start px-3 py-3")}>
              <button
                type="button"
                data-done=""
                aria-label={`${isExpanded && draft ? "Send and complete" : "Complete"} task: ${plainText(p.message)}`}
                onClick={(e) => {
                  e.stopPropagation();
                  complete(p);
                }}
                className="relative z-1 mt-2.5 flex size-6 justify-self-center shrink-0 items-center justify-center rounded-full border border-foreground/30 text-transparent transition-[scale,color,background-color,border-color] duration-(--duration-state) ease-(--easing-state) outline-none after:absolute after:-inset-2.5 hover:border-foreground hover:bg-foreground/5 hover:text-foreground/70 active:scale-[0.97] focus-visible:ring-3 focus-visible:ring-ring/50"
              >
                <Check aria-hidden="true" className="size-3.5 stroke-[2.5]" />
              </button>

              <div className="min-w-0">
              <PostHeader
                name={(repoFilter ? null : p.repo) ?? (fromAgent ? p.agent : "You")}
                status={{ label: "Your task", tone: "neutral" }}
                time={timeAgo(p.createdAt)}
                note={
                  !isExpanded &&
                  (draft ? "not sent yet" : last && last.source !== "human" && `${last.author} replied`)
                }
              />
              <CollapsibleTrigger
                data-toggle=""
                className={cn(
                  postText,
                  "text-left outline-none",
                  isExpanded
                    ? "absolute inset-0 focus-visible:ring-3 focus-visible:ring-ring/50 sm:rounded-lg"
                    : "block w-full min-w-0 after:absolute after:inset-0 focus-visible:after:ring-3 focus-visible:after:ring-ring/50 sm:after:rounded-lg"
                )}
              >
                <span
                  className={isExpanded ? "sr-only" : "line-clamp-2 wrap-anywhere"}
                  title={isExpanded ? undefined : plainText(p.message)}
                >
                  {plainText(p.message)}
                </span>
              </CollapsibleTrigger>
              {/* Open, the same words in full, over the button so their links work */}
              {isExpanded && (
                <Markdown
                  text={p.message}
                  className={cn(postText, "pointer-events-none relative [&_a]:pointer-events-auto [&_pre]:pointer-events-auto")}
                />
              )}

              {isExpanded && meta.some(Boolean) && (
                <div className="pointer-events-none relative flex min-w-0 flex-wrap items-center gap-x-3 text-[13px] leading-5 text-muted-foreground">
                  <Meta parts={meta} />
                </div>
              )}
              </div>
            </div>

            {isExpanded && (
              <span aria-hidden="true" className="pointer-events-none absolute top-13 bottom-3 left-[29px] w-[2px] rounded-full bg-(--thread-line)" />
            )}
            {isExpanded && (
              <CollapsiblePanel>
                <div className="flex flex-col gap-3 pt-1 pr-3 pb-3 pl-15">
                  {p.details && <Markdown text={p.details} className={postText} />}

                  {p.images.length > 0 && (
                    <Gallery images={p.images} bleed="-mr-3 pr-3 scroll-px-3" />
                  )}

                  {p.actionUrl && (
                    <Button
                      variant="outline"
                      size="sm"
                      className="self-start"
                      render={<a href={p.actionUrl} target="_blank" rel="noreferrer" />}
                    >
                      {linkLabel(p.actionUrl)}
                      <ArrowUpRight data-icon="inline-end" className="size-3.5" />
                    </Button>
                  )}

                  <RexTarget target={p} />

                  {replies.map((r) => (
                    <div key={r.id}>
                      <PostHeader name={r.name} time={r.time} />
                      <Markdown text={r.text} className={postText} />
                    </div>
                  ))}

                  {fromAgent && (
                    <AnswerBox
                      choices={p.deferred ? p.choices : []}
                      recommended={p.recommended}
                      multi={p.deferred && p.multiSelect}
                      chosen={picked[p.id]}
                      onToggle={(c) => toggle(p.id, c)}
                      onAnswer={(e, choice) => answer(e, p, choice)}
                      note={p.unreachable && (p.deferred || draft) ? unreachableNote(p.deferred ? "answer" : "reply") : null}
                    >
                      <ReplyForm
                        label={`Reply to ${p.agent}`}
                        placeholder={p.deferred ? "Reply…" : `Reply to ${p.agent}…`}
                        quiet={!p.deferred || p.choices.length > 0}
                        className={cn("pointer-coarse:min-h-11", p.deferred ? "max-w-md pl-4" : replyInThread)}
                        value={drafts[`post:${p.id}`] ?? ""}
                        onChange={(v) => setDraft(`post:${p.id}`, v)}
                        // Words on a question are its answer. A task stays until you say it is done
                        onSend={() => reply(p, Boolean(p.deferred))}
                      />
                    </AnswerBox>
                  )}
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Button size="xs" variant="outline" onClick={() => complete(p)}>
                        <Check data-icon="inline-start" className="size-3.5" />
                        {draft ? "Send and finish" : "Done"}
                      </Button>
                      {canDelegate && (
                        <Button size="xs" variant="ghost" onClick={() => onHandToAgent(p)}>
                          <Send data-icon="inline-start" className="size-3.5" />
                          Hand to agent
                        </Button>
                      )}
                    </div>
                    {p.t3Url && (
                      <Button
                        variant="ghost"
                        size="xs"
                        className="text-muted-foreground"
                        render={<a {...t3LinkProps(p.t3Url)} />}
                      >
                        Open T3
                        <ArrowUpRight data-icon="inline-end" className="size-3.5" />
                      </Button>
                    )}
                  </div>
                </div>
              </CollapsiblePanel>
            )}
          </Collapsible>
          </SwipeCard>
          </div>
        );
      })}
    </section>
  );
}
