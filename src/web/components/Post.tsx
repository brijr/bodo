import React from "react";
import { cn } from "cn";

/** A picture on the left, everything the post says beside it. */
export const postGrid = "grid grid-cols-[2.25rem_minmax(0,1fr)] gap-x-3";

/** What a post says, wherever it is said. */
export const postText = "text-[15px] leading-[21px] text-foreground text-pretty";

/** The picture itself. */
export const avatarClass = "flex size-9 shrink-0 items-center justify-center rounded-full";

/** Holds the picture, a little down so its top meets the top of the name's letters. */
export const avatarColumn = "flex flex-col items-center pt-1";

/** Lets a row of pictures run from under the avatar to the end of the divider lines: the screen's edge on a phone, the text's on wider ones. */
export const galleryBleed = "-ml-15 pl-15 scroll-pl-15 sm:-ml-12 sm:pl-12 sm:scroll-pl-12 max-sm:-mr-3 max-sm:pr-3";

/** The same on a card of its own, whose edge cuts it off on both sides. */
export const cardGalleryBleed = "-ml-15 pl-15 scroll-pl-15 -mr-3 pr-3";

/** A word beside the name. Color is kept for what needs the human. */
export interface RowStatus {
  label: string;
  tone: "neutral" | "warn" | "danger";
}

const toneClass: Record<RowStatus["tone"], string> = {
  neutral: "",
  warn: "text-warning",
  danger: "text-destructive",
};

interface PostHeaderProps {
  name: string;
  status?: RowStatus | null;
  time?: string;
  /** A few quiet words after the time. */
  note?: string | false | null;
  className?: string;
  /** At the far end, such as a menu. */
  children?: React.ReactNode;
}

/** Who, what it is, and how long ago, read as one line from the left. */
export function PostHeader({ name, status, time, note, className, children }: PostHeaderProps) {
  return (
    <div className={cn("mb-1 flex items-center gap-1.5 text-[15px] leading-[21px] text-muted-foreground select-none", className)}>
      <span className="min-w-0 truncate font-semibold text-foreground">{name === "you" ? "You" : name}</span>
      {status && <span className={cn("shrink-0", toneClass[status.tone])}>{status.label}</span>}
      {time && <span className="shrink-0 tabular-nums">{time}</span>}
      {/* The name is cut short last */}
      {note && <span className="min-w-12 shrink-[20] truncate">{note}</span>}
      {children && <span className="ml-auto flex shrink-0 items-center gap-2">{children}</span>}
    </div>
  );
}
