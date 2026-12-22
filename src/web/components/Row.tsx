import React from "react";
import { cn } from "cn";
import { ProjectAvatar } from "./Icons";
import { plainText } from "./Markdown";
import { PostHeader, avatarColumn, postGrid, postText, type RowStatus } from "./Post";
// The bare panel opens at full size; BoardMotion animates what that moves
import { CollapsiblePanel } from "@ui-sdk/react/collapsible";
import { Collapsible, CollapsibleTrigger } from "./ui/collapsible";

/** Rows sit on the page itself and reach past its text: to the edges of a phone, a little way out on wider screens. */
export const listClass = "-mx-3";

export const rowClass =
  "relative scroll-my-4 bg-background sm:rounded-lg transition-colors duration-(--duration-state) ease-(--easing-state) outline-none focus-visible:ring-2 focus-visible:ring-ring data-closed:hover:bg-(--row-hover) data-closed:active:bg-(--row-hover)";

/**
 * As wide as the page: edge to edge on a phone. It takes a whole pixel however thin it is drawn,
 * since half a pixel puts the next row off the grid and over the line after it.
 */
export function RowDivider() {
  return <div aria-hidden="true" className="pointer-events-none h-px border-t-(length:--border-hairline) sm:mx-3" />;
}

/** The line down the left that joins a post to what follows it. */
export const ThreadLine = ({ className }: { className?: string }) => (
  <span aria-hidden="true" className={cn("w-[2px] flex-1 rounded-full bg-(--thread-line)", className)} />
);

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
  /** A few quiet words after the time. */
  note?: string | null;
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
  note,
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
      <div className={cn(postGrid, "relative px-3 pt-3")}>
        {/* Covers the row; links and pictures sit above it */}
        <CollapsibleTrigger
          data-toggle=""
          className="absolute inset-0 outline-none sm:rounded-lg focus-visible:ring-3 focus-visible:ring-ring/50"
        >
          <span className="sr-only">{label}</span>
        </CollapsibleTrigger>
        <div className={cn(avatarColumn, "pointer-events-none relative")}>
          {avatar ?? <ProjectAvatar name={name} />}
          {(open || said) && <ThreadLine className={cn("mt-1.5", said && "rounded-b-none")} />}
        </div>
        <div className={cn("pointer-events-none relative min-w-0", open ? "pb-4" : said ? "pb-2" : "pb-3")}>
          <PostHeader name={name} status={status} time={time} isNew={isNew} note={!open && note} />
          {open ? (
            <div className="flex min-w-0 flex-wrap items-center gap-x-3 text-[13px] leading-5 text-muted-foreground">
              {meta}
            </div>
          ) : (
            <>
              <p className={cn(postText, "wrap-anywhere", lines === 2 ? "line-clamp-2" : "line-clamp-3")}>{text}</p>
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
