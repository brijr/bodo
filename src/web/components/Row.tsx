import React from "react";
import { cn } from "cn";

/** Rows sit on the page itself; the list reaches past its edges so a hover has room around the text. */
export const listClass = "-mx-3";

export const rowClass =
  "relative scroll-my-4 rounded-lg bg-background transition-colors duration-(--duration-state) ease-(--easing-state) outline-none focus-visible:ring-2 focus-visible:ring-ring data-closed:hover:bg-(--row-hover) data-closed:active:bg-(--row-hover)";

/**
 * Where a row's parts go. The project leads: above the text on a phone, in its own column where
 * there is room. Without one, as when the board shows a single project, the text leads.
 */
export const rowGrid = (hasLead: boolean) =>
  cn(
    "relative grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 px-3 py-2.5",
    hasLead && "sm:grid-cols-[7.5rem_minmax(0,1fr)_auto]"
  );
export const rowText = (hasLead: boolean) =>
  hasLead ? "col-span-2 row-start-2 sm:col-span-1 sm:col-start-2 sm:row-start-1" : "col-start-1 row-start-1";
export const rowTime = (hasLead: boolean) =>
  hasLead ? "col-start-2 row-start-1 sm:col-start-3" : "col-start-2 row-start-1";
/** What an open row says about itself, where its text was. */
export const rowMeta =
  "flex min-w-0 flex-wrap items-center gap-x-3 text-[13px] leading-[22px] text-muted-foreground";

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

export function RowDivider({ inset }: { inset?: boolean }) {
  return (
    <div
      aria-hidden="true"
      className={cn("pointer-events-none mr-3 h-(--border-hairline) bg-border", inset ? "ml-10" : "ml-3")}
    />
  );
}

function StatusAndProject({ status, project }: { status?: RowStatus | null; project?: string | null }) {
  return (
    <>
      {status && <span className={cn("shrink-0", toneClass[status.tone])}>{status.label}</span>}
      {project && <span className="max-w-36 min-w-0 truncate">{project}</span>}
    </>
  );
}

/** The project, with what stands out about the row beside it on a phone. */
export function RowLead({ status, project }: { status?: RowStatus | null; project: string }) {
  return (
    <span className="pointer-events-none col-start-1 row-start-1 flex min-w-0 select-none items-center gap-2 self-start text-[15px] leading-[22px] font-medium text-foreground">
      <span className="min-w-0 truncate">{project}</span>
      {status && (
        <span className={cn("shrink-0 text-[13px] sm:hidden", toneClass[status.tone] || "font-normal text-muted-foreground")}>
          {status.label}
        </span>
      )}
    </span>
  );
}

/** Right of the title: how long ago, with the project beside it where there is room. */
export function RowAside({
  status,
  project,
  time,
  isNew,
  className,
}: {
  status?: RowStatus | null;
  project?: string | null;
  time: string;
  isNew?: boolean;
  className?: string;
}) {
  return (
    <span
      className={cn(
        "flex select-none items-center gap-3 self-start text-[13px] leading-[22px] text-muted-foreground tabular-nums",
        className
      )}
    >
      <span className="flex min-w-0 items-center gap-3 max-sm:hidden">
        <StatusAndProject status={status} project={project} />
      </span>
      {/* Wide enough for any age, so the title never rewraps as it ticks */}
      <span className={cn("min-w-7 text-right", isNew && "font-medium text-foreground")}>
        {isNew && <span className="sr-only">New, </span>}
        {time}
      </span>
    </span>
  );
}

/** Under the title on a phone, where the project does not fit beside it. */
export function RowUnder({ status, project }: { status?: RowStatus | null; project?: string | null }) {
  if (!status && !project) return null;
  return (
    <span className="flex min-w-0 items-center gap-2 text-[13px] leading-5 text-muted-foreground sm:hidden">
      <StatusAndProject status={status} project={project} />
    </span>
  );
}
