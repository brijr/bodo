import React, { useState } from "react";
import { ArrowUpRight, Check, Send } from "lucide-react";
import { cn } from "cn";
import { RexTarget } from "./RexTarget";
import type { Post } from "../../shared/types";
import { resolvePost } from "../api";
import { linkLabel, t3LinkProps, timeAgo } from "../utils";
import { useAnimateLayout } from "./BoardMotion";
import { Gallery } from "./Gallery";
import { AgentIcon, Meta, ProjectIcon, withIcon } from "./Icons";
import { Markdown, plainText } from "./Markdown";
import { RowDivider, listClass, rowClass } from "./Row";
import { SwipeCard } from "./SwipeCard";
import { Button } from "./ui/button";
import { CollapsiblePanel } from "@ui-sdk/react/collapsible";
import { Collapsible, CollapsibleTrigger } from "./ui/collapsible";

interface TodoSectionProps {
  todos: Post[];
  repoFilter: string | null;
  canDelegate: boolean;
  onHandToAgent: (todo: Post) => void;
  defer: (id: string, label: string, run: () => Promise<void>) => void;
}

export function TodoSection({
  todos,
  repoFilter,
  canDelegate,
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
      <h2
        id="your-tasks"
        data-motion="h:your-tasks"
        className="mb-0.5 scroll-mt-16 text-[13px] font-medium text-muted-foreground"
      >
        Your tasks
      </h2>

      <div className={listClass}>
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
            radiusClassName="rounded-lg"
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
            <div className="relative grid grid-cols-[2rem_minmax(0,1fr)_auto] items-start gap-x-3 px-3 py-2.5">
              <button
                type="button"
                data-done=""
                aria-label={`Complete task: ${plainText(p.message)}`}
                onClick={(e) => {
                  e.stopPropagation();
                  complete(p);
                }}
                className="relative z-1 mt-[2px] flex size-[18px] justify-self-center shrink-0 items-center justify-center rounded-full border border-foreground/30 text-transparent transition-[scale,color,background-color,border-color] duration-(--duration-state) ease-(--easing-state) outline-none after:absolute after:-inset-2.5 hover:border-foreground hover:bg-foreground/5 hover:text-foreground/70 active:scale-[0.97] focus-visible:ring-3 focus-visible:ring-ring/50"
              >
                <Check aria-hidden="true" className="size-3 stroke-[2.5]" />
              </button>

              <CollapsibleTrigger
                data-toggle=""
                className="min-w-0 text-left text-[15px] leading-[22px] font-medium text-foreground outline-none after:absolute after:inset-0 after:rounded-lg focus-visible:after:ring-3 focus-visible:after:ring-ring/50"
              >
                <span
                  className={cn("block", isExpanded ? "wrap-anywhere" : "truncate")}
                  title={isExpanded ? undefined : plainText(p.message)}
                >
                  {plainText(p.message)}
                </span>
              </CollapsibleTrigger>

              <span className="flex items-center gap-3 text-[13px] leading-[22px] text-muted-foreground tabular-nums select-none">
                {!repoFilter && !isExpanded && p.repo && (
                  <span className="max-w-36 truncate max-sm:hidden">{p.repo}</span>
                )}
                <span className="min-w-7 text-right">{timeAgo(p.createdAt)}</span>
              </span>

              {isExpanded
                ? meta.some(Boolean) && (
                    <div className="pointer-events-none relative col-span-2 col-start-2 flex min-w-0 flex-wrap items-center gap-x-3 text-[13px] leading-5 text-muted-foreground">
                      <Meta parts={meta} />
                    </div>
                  )
                : !repoFilter &&
                  p.repo && (
                    <span className="pointer-events-none col-start-2 truncate text-[13px] leading-5 text-muted-foreground sm:hidden">
                      {p.repo}
                    </span>
                  )}
            </div>

            {isExpanded && (
              <span aria-hidden="true" className="pointer-events-none absolute top-9 bottom-3 left-[27px] w-[2px] rounded-full bg-border" />
            )}
            {isExpanded && (
              <CollapsiblePanel>
                <div className="flex flex-col gap-3 pt-1 pr-3 pb-3 pl-14">
                  {hasBody &&
                    // The title already says it, unless it holds links or formatting
                    (p.message.trim() !== plainText(p.message) || p.details) && (
                      <div className="flex flex-col gap-2 text-[15px] leading-[22px] text-foreground text-pretty">
                        {p.message.trim() !== plainText(p.message) && <Markdown text={p.message} />}
                        {p.details && <Markdown text={p.details} />}
                      </div>
                    )}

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
