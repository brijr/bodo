import React from "react";
import { cn } from "cn";
import { ProjectAvatar } from "./Icons";
import { plainText } from "./Markdown";
// The bare panel opens at full size; BoardMotion animates what that moves
import { CollapsiblePanel } from "@ui-sdk/react/collapsible";
import { Collapsible, CollapsibleTrigger } from "./ui/collapsible";

/** Rows sit on the page itself; the list reaches past its edges so a hover has room around the text. */
export const listClass = "-mx-3";

export const rowClass =
  "relative scroll-my-4 rounded-lg bg-background transition-colors duration-(--duration-state) ease-(--easing-state) outline-none focus-visible:ring-2 focus-visible:ring-ring data-closed:hover:bg-(--row-hover) data-closed:active:bg-(--row-hover)";

/** A word on a closed row. Color is kept for what needs the human. */
export interface RowStatus {
  label: string;
  tone: "neutral" | "warn" | "danger";
}

const toneClass: Record<RowStatus["tone"], string> = {
  neutral: "",
  warn: "font-medium text-warning",
  danger: "font-medium text-destructive",
};

/** Under the names, clear of the pictures on the left; the whole width of a phone. */
export function RowDivider() {
  return <div aria-hidden="true" className="pointer-events-none mr-3 ml-14 max-sm:-mx-2 h-(--border-hairline) bg-border" />;
}

/** The line down the left that joins a post to what follows it. */
export const ThreadLine = ({ className }: { className?: string }) => (
  <span aria-hidden="true" className={cn("w-[2px] flex-1 rounded-full bg-border", className)} />
);

/** Lets a row of pictures run from under the avatar out to the edge, past the text it lines up with. */
export const galleryBleed = "-ml-14 pl-14 scroll-pl-14 -mr-3 pr-3 max-sm:-ml-16 max-sm:pl-16 max-sm:scroll-pl-16 max-sm:-mr-5 max-sm:pr-5";

interface FeedRowProps {
  motionId: string;
  /** What the row is, for a screen reader hearing its button. */
  label: string;
  /** The project, or the agent when it has none. */
  name: string;
  avatar?: React.ReactNode;
  status?: RowStatus | null;
  time: string;
  isNew?: boolean;
  text: string;
  /** Lines of text before it is cut short. */
  lines?: 2 | 3;
  /** Under the text while closed: pictures, what you answered. */
  extra?: React.ReactNode;
  /** The human's last word on it, joined to the post by the line. */
  answer?: { text: string; always: boolean } | null;
  /** Tints when it arrives. */
  highlight?: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Where the text was, once open. */
  meta?: React.ReactNode;
  /** The thread, once open. */
  children?: React.ReactNode;
}

/** A post in a list: who on the left, what they said beside it. */
export function FeedRow({
  motionId,
  label,
  name,
  avatar,
  status,
  time,
  isNew,
  text,
  lines = 3,
  extra,
  answer,
  highlight,
  open,
  onOpenChange,
  meta,
  children,
}: FeedRowProps) {
  const said = !open && answer ? answer : null;
  return (
    <Collapsible
      data-motion={motionId}
      data-highlight={highlight ? "" : undefined}
      data-nav-item=""
      tabIndex={-1}
      open={open}
      onOpenChange={onOpenChange}
      className={rowClass}
    >
      <div className="relative grid grid-cols-[2rem_minmax(0,1fr)] gap-x-3 px-3 pt-3">
        {/* Covers the row; links and pictures sit above it */}
        <CollapsibleTrigger
          data-toggle=""
          className="absolute inset-0 rounded-lg outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
        >
          <span className="sr-only">{label}</span>
        </CollapsibleTrigger>
        <div className="pointer-events-none relative flex flex-col items-center">
          {avatar ?? <ProjectAvatar name={name} />}
          {(open || said) && <ThreadLine className={cn("mt-1.5", said && "rounded-b-none")} />}
        </div>
        <div className={cn("pointer-events-none relative min-w-0", open ? "pb-4" : said ? "pb-2" : "pb-3")}>
          <div className="flex items-center gap-2 text-[13px] leading-[22px] text-muted-foreground select-none">
            <span className="min-w-0 truncate text-[15px] font-medium text-foreground">{name}</span>
            {status && <span className={cn("shrink-0", toneClass[status.tone])}>{status.label}</span>}
            {/* Wide enough for any age, so nothing moves as it ticks */}
            <span className={cn("ml-auto min-w-7 shrink-0 text-right tabular-nums", isNew && "font-medium text-foreground")}>
              {isNew && <span className="sr-only">New, </span>}
              {time}
            </span>
          </div>
          {open ? (
            <div className="flex min-w-0 flex-wrap items-center gap-x-3 text-[13px] leading-5 text-muted-foreground">
              {meta}
            </div>
          ) : (
            <>
              <p
                className={cn(
                  "text-[15px] leading-[22px] wrap-anywhere text-foreground/90 text-pretty",
                  lines === 2 ? "line-clamp-2" : "line-clamp-3"
                )}
              >
                {text}
              </p>
              {extra}
            </>
          )}
        </div>
        {said && (
          <>
            <span className="pointer-events-none relative flex flex-col items-center">
              <ThreadLine className="h-1.5 flex-none rounded-t-none" />
              <span className="mt-1.5 size-1.5 rounded-full bg-foreground/40" />
            </span>
            <p className="pointer-events-none relative min-w-0 truncate pb-3 text-[13px] leading-5 text-muted-foreground">
              {said.always ? "Always yes: " : "You said "}
              <span className="text-foreground">{said.always ? said.text : `“${plainText(said.text)}”`}</span>
            </p>
          </>
        )}
      </div>
      {open && (
        <CollapsiblePanel>
          <div className="px-3 pb-4">{children}</div>
        </CollapsiblePanel>
      )}
    </Collapsible>
  );
}
