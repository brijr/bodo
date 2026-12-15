import React, { useState } from "react";
import { ArrowUpRight, Check, ChevronRight, Plus, Send } from "lucide-react";
import { cn } from "cn";
import { RexTarget } from "./RexTarget";
import type { Post } from "../../shared/types";
import { resolvePost } from "../api";
import { linkLabel, t3LinkProps, timeAgo } from "../utils";
import { useAnimateLayout } from "./BoardMotion";
import { Gallery } from "./Gallery";
import { AgentIcon, Meta, ProjectIcon, withIcon } from "./Icons";
import { ClampedMarkdown, Markdown, plainText } from "./Markdown";
import { SwipeCard } from "./SwipeCard";
import { Button } from "./ui/button";
import { CollapsiblePanel } from "@ui-sdk/react/collapsible";
import { Collapsible, CollapsibleTrigger } from "./ui/collapsible";

interface TodoSectionProps {
  todos: Post[];
  repoFilter: string | null;
  canDelegate: boolean;
  onAdd: () => void;
  onHandToAgent: (todo: Post) => void;
  defer: (id: string, label: string, run: () => Promise<void>) => void;
}

export function TodoSection({
  todos,
  repoFilter,
  canDelegate,
  onAdd,
  onHandToAgent,
  defer,
}: TodoSectionProps) {
  const animateLayout = useAnimateLayout();
  const [expandedId, setExpandedId] = useState<string | null>(null);

  if (todos.length === 0) return null;

  function complete(p: Post) {
    defer(`todo:${p.id}`, "Task done", () => resolvePost(p.id));
  }

  return (
    <section className="mb-8" aria-labelledby="your-tasks">
      <div className="mb-2 flex items-center justify-between gap-2">
        <h2
          id="your-tasks"
          data-motion="h:your-tasks"
          className="scroll-mt-16 text-[13px] font-medium text-muted-foreground"
        >
          Your tasks
        </h2>
        <Button
          variant="ghost"
          size="xs"
          className="-mr-2 text-muted-foreground"
          onClick={onAdd}
        >
          <Plus data-icon="inline-start" className="size-3.5" />
          Add
        </Button>
      </div>

      <div className="overflow-hidden rounded-2xl bg-card shadow-(--elevation-card)">
      {todos.map((p, idx) => {
        const isExpanded = expandedId === p.id;
        const fromAgent = p.agent.toLowerCase() !== "you";
        const hasBody =
          Boolean(p.details) ||
          p.images.length > 0 ||
          Boolean(p.actionUrl) ||
          Boolean(p.rexBlock) ||
          Boolean(p.t3Url) ||
          p.message.length > 90 ||
          p.message.includes("\n");
        const meta: Array<React.ReactNode | null | undefined | false> = [
          !repoFilter && p.repo && withIcon(<ProjectIcon name={p.repo} />, p.repo),
          fromAgent &&
            withIcon(<AgentIcon agent={p.agent} provider={p.provider} />, `from ${p.agent}`),
          p.topic && p.topic !== p.repo && p.topic,
          !isExpanded && p.details && "details",
        ];

        return (
          <div key={p.id} className="relative">
            {idx > 0 && (
              <div
                aria-hidden="true"
                className="pointer-events-none ml-10 h-(--border-hairline) bg-border/75"
              />
            )}
          <SwipeCard
            direction="right"
            enabled={!isExpanded}
            actionLabel="Done"
            actionIcon={<Check className="size-4 stroke-[2.5]" />}
            actionClassName="bg-success/15 text-success"
            radiusClassName="rounded-none"
            onTrigger={() => complete(p)}
          >
          <Collapsible
            data-motion={`todo:${p.id}`}
            data-nav-item=""
            tabIndex={-1}
            open={isExpanded}
            onOpenChange={(next) => animateLayout(() => setExpandedId(next ? p.id : null))}
            className="scroll-my-4 bg-card transition-colors duration-(--duration-state) ease-(--easing-state) outline-none focus-visible:ring-2 focus-visible:ring-ring data-closed:hover:bg-muted/50 data-closed:active:bg-muted/75"
          >
            <div className="relative grid grid-cols-[1.125rem_minmax(0,1fr)_auto] items-start gap-x-2.5 px-3 py-2.5">
              <button
                type="button"
                data-done=""
                aria-label={`Complete task: ${plainText(p.message)}`}
                onClick={(e) => {
                  e.stopPropagation();
                  complete(p);
                }}
                className="relative z-1 mt-[2px] flex size-[18px] shrink-0 items-center justify-center rounded-full border border-foreground/30 text-transparent transition-[scale,color,background-color,border-color] duration-(--duration-state) ease-(--easing-state) outline-none after:absolute after:-inset-2.5 hover:border-foreground hover:bg-foreground/5 hover:text-foreground/70 active:scale-[0.97] focus-visible:ring-3 focus-visible:ring-ring/50"
              >
                <Check aria-hidden="true" className="size-3 stroke-[2.5]" />
              </button>

              <CollapsibleTrigger
                data-toggle=""
                className="min-w-0 text-left text-[15px] leading-[22px] font-medium text-foreground outline-none after:absolute after:inset-0 after:rounded-xl focus-visible:after:ring-3 focus-visible:after:ring-ring/50"
              >
                <span
                  className={cn("block", isExpanded ? "wrap-anywhere" : "truncate")}
                  title={isExpanded ? undefined : plainText(p.message)}
                >
                  {plainText(p.message)}
                </span>
              </CollapsibleTrigger>

              <span className="flex select-none items-center gap-1.5 self-start font-mono text-[12px] leading-[22px] text-muted-foreground tabular-nums">
                <span className="min-w-7 text-right">{timeAgo(p.createdAt)}</span>
                <ChevronRight
                  aria-hidden="true"
                  className={cn(
                    "size-4 shrink-0 transition-transform duration-(--duration-state)",
                    isExpanded && "rotate-90"
                  )}
                />
              </span>

              {(meta.some(Boolean) || (!isExpanded && p.actionUrl)) && (
                <div className="pointer-events-none relative col-span-2 col-start-2 flex min-w-0 items-center justify-between gap-3 text-[13px] leading-5 text-muted-foreground">
                  <span className="flex min-w-0 items-center">
                    {meta.some(Boolean) && <Meta parts={meta} />}
                  </span>
                  {!isExpanded && p.actionUrl && (
                    <a
                      href={p.actionUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="pointer-events-auto relative -my-0.5 -mr-1 inline-flex shrink-0 items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[12px] font-medium text-foreground/80 transition-[scale,color,background-color] duration-(--duration-state) ease-(--easing-state) outline-none hover:bg-muted hover:text-foreground active:scale-[0.97] focus-visible:ring-3 focus-visible:ring-ring/50 pointer-coarse:after:absolute pointer-coarse:after:-inset-2"
                    >
                      <span className="max-w-36 truncate">{linkLabel(p.actionUrl)}</span>
                      <ArrowUpRight aria-hidden="true" className="size-3 shrink-0" />
                    </a>
                  )}
                </div>
              )}
            </div>

            {isExpanded && (
              <CollapsiblePanel>
                <div className="flex flex-col gap-3 pt-1 pr-3 pb-3 pl-10">
                  {hasBody &&
                    (p.details ? (
                      <ClampedMarkdown
                        text={p.message}
                        details={p.details}
                        open
                        className="text-[15px] leading-normal text-foreground text-pretty"
                      />
                    ) : (
                      <Markdown
                        text={p.message}
                        className="text-[15px] leading-normal text-foreground text-pretty"
                      />
                    ))}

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
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Button size="xs" variant="outline" onClick={() => complete(p)}>
                        <Check data-icon="inline-start" className="size-3.5" />
                        Done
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
      </div>
    </section>
  );
}
