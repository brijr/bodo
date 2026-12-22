import React, { useState } from "react";
import { ArrowUpRight, Check, Send } from "lucide-react";
import { cn } from "cn";
import { RexTarget } from "./RexTarget";
import type { Post } from "../../shared/types";
import { resolvePost } from "../api";
import { linkLabel, t3LinkProps, timeAgo } from "../utils";
import { useAnimateLayout } from "./BoardMotion";
import { Gallery } from "./Gallery";
import { AgentIcon, Meta, withIcon } from "./Icons";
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
    <section className={cn("feed-part", listClass)} aria-label="Your tasks">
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
            <div className="relative grid grid-cols-[2rem_minmax(0,1fr)] items-start gap-x-3 px-3 py-3">
              <button
                type="button"
                data-done=""
                aria-label={`Complete task: ${plainText(p.message)}`}
                onClick={(e) => {
                  e.stopPropagation();
                  complete(p);
                }}
                className="relative z-1 mt-1 flex size-6 justify-self-center shrink-0 items-center justify-center rounded-full border border-foreground/30 text-transparent transition-[scale,color,background-color,border-color] duration-(--duration-state) ease-(--easing-state) outline-none after:absolute after:-inset-2.5 hover:border-foreground hover:bg-foreground/5 hover:text-foreground/70 active:scale-[0.97] focus-visible:ring-3 focus-visible:ring-ring/50"
              >
                <Check aria-hidden="true" className="size-3.5 stroke-[2.5]" />
              </button>

              <div className="min-w-0">
              <div className="flex items-center gap-2 text-[13px] leading-[22px] text-muted-foreground select-none">
                <span className="min-w-0 truncate text-[15px] font-medium text-foreground">
                  {(repoFilter ? null : p.repo) ?? (fromAgent ? p.agent : "You")}
                </span>
                <span className="shrink-0">Your task</span>
                <span className="ml-auto min-w-7 shrink-0 text-right tabular-nums">{timeAgo(p.createdAt)}</span>
              </div>
              <CollapsibleTrigger
                data-toggle=""
                className="block w-full min-w-0 text-left text-[15px] leading-[22px] text-foreground/90 outline-none after:absolute after:inset-0 after:rounded-lg focus-visible:after:ring-3 focus-visible:after:ring-ring/50"
              >
                <span
                  className={cn("block", isExpanded ? "wrap-anywhere" : "line-clamp-2 wrap-anywhere")}
                  title={isExpanded ? undefined : plainText(p.message)}
                >
                  {plainText(p.message)}
                </span>
              </CollapsibleTrigger>

              {isExpanded && meta.some(Boolean) && (
                <div className="pointer-events-none relative flex min-w-0 flex-wrap items-center gap-x-3 text-[13px] leading-5 text-muted-foreground">
                  <Meta parts={meta} />
                </div>
              )}
              </div>
            </div>

            {isExpanded && (
              <span aria-hidden="true" className="pointer-events-none absolute top-11 bottom-3 left-[27px] w-[2px] rounded-full bg-border" />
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
    </section>
  );
}
