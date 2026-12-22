import React, { useState } from "react";
import { Ellipsis, User } from "lucide-react";
import { cn } from "cn";
import { useAnimateLayout } from "./BoardMotion";
import { AgentIcon } from "./Icons";

const avatarClass = "flex size-7 shrink-0 items-center justify-center rounded-full";

/** Posts one under the other, oldest first, joined by a line down the left. */
export function Thread({
  children,
  max = 5,
  className,
}: {
  children: React.ReactNode;
  /** With more posts than this, the oldest wait behind a button. */
  max?: number;
  className?: string;
}) {
  const animateLayout = useAnimateLayout();
  const [showAll, setShowAll] = useState(false);
  const posts = React.Children.toArray(children);
  // A button in place of a single post saves nothing
  const hidden = showAll || posts.length <= max + 1 ? 0 : posts.length - max;

  return (
    <div className={cn("flex flex-col", className)}>
      {hidden > 0 && (
        <Entry
          avatar={
            <span className={cn(avatarClass, "text-muted-foreground")}>
              <Ellipsis aria-hidden="true" className="size-4" />
            </span>
          }
        >
          <button
            type="button"
            onClick={() => animateLayout(() => setShowAll(true))}
            className="relative mt-[3px] rounded-sm text-[13px] leading-[22px] text-muted-foreground outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 pointer-coarse:after:absolute pointer-coarse:after:-inset-3"
          >
            {`Show ${hidden} earlier`}
          </button>
        </Entry>
      )}
      {posts.slice(hidden)}
    </div>
  );
}

function Entry({ avatar, children }: { avatar: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="group/post grid grid-cols-[1.75rem_minmax(0,1fr)] gap-x-3">
      <div className="flex flex-col items-center">
        {avatar}
        <span aria-hidden="true" className="my-1.5 w-[2px] flex-1 rounded-full bg-border group-last/post:hidden" />
      </div>
      <div className="min-w-0 pb-5 group-last/post:pb-0">{children}</div>
    </div>
  );
}

/** One post in a thread. Leave out `name` for the reply box at its end. */
export function ThreadPost({
  you = false,
  name,
  provider,
  time,
  note,
  children,
}: {
  you?: boolean;
  name?: string;
  provider?: string;
  time?: string;
  /** A few quiet words after the name. */
  note?: string | false | null;
  children: React.ReactNode;
}) {
  return (
    <Entry
      avatar={
        you ? (
          <span className={cn(avatarClass, "bg-foreground text-background")}>
            <User aria-hidden="true" className="size-4" />
          </span>
        ) : (
          <span className={cn(avatarClass, "bg-foreground/[0.07] text-foreground")}>
            <AgentIcon agent={name ?? ""} provider={provider} className="size-4" />
          </span>
        )
      }
    >
      {name && (
        <div className="flex min-h-7 items-center gap-2 text-[13px] text-muted-foreground">
          <span className="min-w-0 truncate text-[15px] font-medium text-foreground">{name}</span>
          {time && <span className="shrink-0 tabular-nums">{time}</span>}
          {note && <span className="min-w-0 truncate">{note}</span>}
        </div>
      )}
      {children}
    </Entry>
  );
}
