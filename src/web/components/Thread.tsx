import React, { createContext, useContext, useEffect, useRef, useState } from "react";
import { Ellipsis, User } from "lucide-react";
import { cn } from "cn";
import { useAnimateLayout } from "./BoardMotion";
import { AgentIcon } from "./Icons";

const avatarClass = "flex size-8 shrink-0 items-center justify-center rounded-full";

/** Lines a quiet reply box up with the avatar beside it. */
export const replyInThread = "-mt-[5px] -ml-2.5 w-[calc(100%+0.625rem)] pl-2.5";

export function AgentAvatar({ agent, provider }: { agent: string; provider?: string }) {
  return (
    <span className={cn(avatarClass, "bg-foreground/[0.07] text-foreground")}>
      <AgentIcon agent={agent} provider={provider} className="size-4" />
    </span>
  );
}

/** Each post on its own, out of any fragments they came in. */
function flatten(children: React.ReactNode): React.ReactNode[] {
  return React.Children.toArray(children).flatMap((c) =>
    React.isValidElement<{ children?: React.ReactNode }>(c) && c.type === React.Fragment ? flatten(c.props.children) : [c]
  );
}

/** How a post comes in: with the thread, one after the other, or on its own into a thread already open. */
type Entrance = "still" | "cascade" | "arrive";
const EntranceContext = createContext<() => Entrance>(() => "still");

/** Posts one under the other, oldest first, joined by a line down the left. */
export function Thread({
  children,
  max = 5,
  still = false,
  className,
}: {
  children: React.ReactNode;
  /** With more posts than this, the oldest wait behind a button. */
  max?: number;
  /** Already there when it shows, as on a page that slides in. */
  still?: boolean;
  className?: string;
}) {
  const animateLayout = useAnimateLayout();
  const [showAll, setShowAll] = useState(false);
  const shown = useRef(false);
  useEffect(() => {
    shown.current = true;
  }, []);
  const [entrance] = useState(() => () => (shown.current ? "arrive" : still ? "still" : "cascade") as Entrance);
  const posts = flatten(children);
  // A button in place of a single post saves nothing
  const hidden = showAll || posts.length <= max + 1 ? 0 : posts.length - max;

  return (
    <EntranceContext.Provider value={entrance}>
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
            className="relative mt-[5px] rounded-sm text-[13px] leading-[22px] text-muted-foreground outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 pointer-coarse:after:absolute pointer-coarse:after:-inset-3"
          >
            {`Show ${hidden} earlier`}
          </button>
        </Entry>
      )}
      {posts.slice(hidden)}
    </div>
    </EntranceContext.Provider>
  );
}

function Entry({ avatar, children }: { avatar: React.ReactNode; children: React.ReactNode }) {
  const entrance = useContext(EntranceContext);
  const [enters] = useState(entrance);
  return (
    <div data-enters={enters} className="bodo-post group/post grid grid-cols-[2rem_minmax(0,1fr)] gap-x-3">
      <div className="flex flex-col items-center">
        {avatar}
        <span aria-hidden="true" className="bodo-thread-line my-1.5 w-[2px] flex-1 rounded-full bg-border group-last/post:hidden" />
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
          <AgentAvatar agent={name ?? ""} provider={provider} />
        )
      }
    >
      {name && (
        <div className="flex items-center gap-2 text-[13px] leading-[22px] text-muted-foreground">
          <span className="min-w-0 truncate text-[15px] font-medium text-foreground">{name}</span>
          {time && <span className="shrink-0 tabular-nums">{time}</span>}
          {note && <span className="min-w-0 truncate">{note}</span>}
        </div>
      )}
      {children}
    </Entry>
  );
}
