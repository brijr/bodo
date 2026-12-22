import React, { useState } from "react";
import { ArrowUpRight } from "lucide-react";
import { cn } from "cn";
import { RexTarget } from "./RexTarget";
import { ALWAYS_AUTHOR } from "../../shared/always";
import type { Post } from "../../shared/types";
import { errorText, replyToPost } from "../api";
import { foldIntoDone, groupRepeats, isAutoAnswered } from "../fold";
import { useDrafts } from "../hooks";
import { dayLabel, linkLabel, timeAgo } from "../utils";
import { useAnimateLayout } from "./BoardMotion";
import { Meta } from "./Icons";
import { ClampedMarkdown, Markdown, plainText } from "./Markdown";
import { Gallery } from "./Gallery";
import { ReplyForm } from "./ReplyForm";
import {
  RowAside,
  RowDivider,
  RowLead,
  RowUnder,
  listClass,
  rowClass,
  rowGrid,
  rowMeta,
  rowText,
  rowTime,
  type RowStatus,
} from "./Row";
import { Thread, ThreadPost } from "./Thread";
import { Button } from "./ui/button";
// The bare panel opens at full size; BoardMotion animates what that moves
import { CollapsiblePanel } from "@ui-sdk/react/collapsible";
import { Collapsible, CollapsibleTrigger } from "./ui/collapsible";

interface StreamSectionProps {
  posts: Post[];
  /** Posts whose agent is still shown as working. In progress shows those. */
  activePostIds: ReadonlySet<string>;
  repoFilter: string | null;
  searchQuery?: string;
  hasOtherItems?: boolean;
  seenBefore?: number | null;
  onMarkSeen?: () => void;
  onRefresh: () => void;
}

/** Shown before the full list is asked for. */
const RECENT = 5;
const PAGE = 20;

/** What a post is, in a word. Only a word with color shows before the row is opened. */
function postState(p: Post): RowStatus {
  const plain = (label: string): RowStatus => ({ label, tone: "neutral" });
  if (p.state === "done") return plain("Done");
  if (p.state === "todo" && p.resolvedAt) return plain("Task done");
  if (p.state === "working") return plain("Progress");
  if (p.state === "note") return plain("Note");
  if (p.resolvedAt && p.replies.length === 0) {
    if (p.resolvedBy === "expired") return plain("Expired");
    if (p.resolvedBy?.startsWith("replaced by ")) return plain("Replaced");
  }
  if (p.resolvedAt) {
    if (isAutoAnswered(p)) return plain("Always yes");
    return plain(p.replies.length > 0 ? "Answered" : "Dismissed");
  }
  return p.state === "blocked"
    ? { label: "Blocked", tone: "danger" }
    : { label: "Needs you", tone: "warn" };
}

export function StreamSection({
  posts,
  activePostIds,
  repoFilter,
  searchQuery,
  hasOtherItems = false,
  seenBefore,
  onMarkSeen,
  onRefresh,
}: StreamSectionProps) {
  const animateLayout = useAnimateLayout();
  const [openId, setOpenId] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);
  const [visible, setVisible] = useState(PAGE);
  const [drafts, setDraft] = useDrafts("bodo:drafts:stream");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [filter, setFilter] = useState<"all" | "done" | "answered" | "progress" | "notes">("all");

  // A row you opened or are writing in doesn't disappear under you
  const held = (p: Post) => p.id === openId || Boolean(drafts[p.id]?.trim());
  const folded = foldIntoDone(
    posts.filter((p) => !(p.state === "working" && activePostIds.has(p.id))),
    held
  );
  const { partsBy } = folded;
  const grouped = groupRepeats(folded.rows, held);
  const { earlierBy } = grouped;
  const isDoneRow = (p: Post) => p.state === "done" || (p.state === "todo" && p.resolvedAt !== null);
  const isAnsweredRow = (p: Post) =>
    (p.state === "needs-you" || p.state === "blocked") && p.resolvedAt !== null;
  const isProgressRow = (p: Post) => p.state === "working";
  const isNoteRow = (p: Post) => p.state === "note";

  const doneRows = grouped.rows.filter(isDoneRow);
  const answeredRows = grouped.rows.filter(isAnsweredRow);
  const progressRows = grouped.rows.filter(isProgressRow);
  const noteRows = grouped.rows.filter(isNoteRow);

  const filterOptions: Array<{
    id: "all" | "done" | "answered" | "progress" | "notes";
    label: string;
  }> = [
    { id: "all", label: "All" },
    ...(doneRows.length > 0 && doneRows.length < grouped.rows.length
      ? [{ id: "done" as const, label: "Done" }]
      : []),
    ...(answeredRows.length > 0 && answeredRows.length < grouped.rows.length
      ? [{ id: "answered" as const, label: "Answered" }]
      : []),
    ...(progressRows.length > 0 && progressRows.length < grouped.rows.length
      ? [{ id: "progress" as const, label: "Progress" }]
      : []),
    ...(noteRows.length > 0 && noteRows.length < grouped.rows.length
      ? [{ id: "notes" as const, label: "Notes" }]
      : []),
  ];
  const activeFilter = filterOptions.some((o) => o.id === filter) ? filter : "all";
  // A search looks through everything
  const full = showAll || Boolean(searchQuery?.trim());
  const rows =
    !full
      ? grouped.rows.filter((p) => isDoneRow(p) || isAutoAnswered(p))
      : activeFilter === "done"
      ? doneRows
      : activeFilter === "answered"
        ? answeredRows
        : activeFilter === "progress"
          ? progressRows
          : activeFilter === "notes"
            ? noteRows
            : grouped.rows;

  const isNewPost = (p: Post) => seenBefore != null && Date.parse(p.createdAt) > seenBefore;
  const newCount = rows.filter(isNewPost).length;

  const days: Array<{ label: string; posts: Post[] }> = [];
  for (const p of rows.slice(0, full ? visible : RECENT)) {
    // Five rows need no headings; their ages say enough
    const label = full ? dayLabel(p.createdAt) : "";
    const last = days.at(-1);
    if (last?.label === label) last.posts.push(p);
    else days.push({ label, posts: [p] });
  }

  async function sendReply({ id: postId, state }: Post) {
    const text = (drafts[postId] || "").trim();
    if (!text) return;
    setBusyId(postId);
    setErrors((e) => ({ ...e, [postId]: "" }));
    try {
      // Whatever you add to a question is an answer its agent should get
      await replyToPost(postId, text, state === "needs-you" || state === "blocked");
      setDraft(postId, "");
      setOpenId(null);
      onRefresh();
    } catch (err) {
      setErrors((e) => ({ ...e, [postId]: errorText(err) }));
    } finally {
      setBusyId(null);
    }
  }

  function renderPost(p: Post, highlightNew = false) {
    const state = postState(p);
    const { label } = state;
    const shownState = state.tone === "neutral" ? null : state;
    const project = repoFilter ? null : (p.repo ?? p.agent);
    const hasLead = Boolean(project);
    const open = openId === p.id;
    const isNew = highlightNew && isNewPost(p);
    // The task from its start: what led up to this post, then the post
    const thread = open
      ? [...(partsBy.get(p.id) ?? []), ...(earlierBy.get(p.id) ?? []), p].sort((a, b) =>
          a.createdAt.localeCompare(b.createdAt)
        )
      : [];
    const toggle = (next: boolean) => animateLayout(() => setOpenId(next ? p.id : null));
    const when = new Date(p.createdAt).toLocaleString([], {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    });
    const meta = [
      p.to && `for ${p.to}`,
      p.topic,
      p.branch,
      p.host,
      when,
      p.touches.length > 0 && `changing ${p.touches.join(", ")}`,
    ];

    return (
      <Collapsible
        key={p.id}
        data-motion={`p:${p.id}`}
        data-nav-item=""
        tabIndex={-1}
        open={open}
        onOpenChange={toggle}
        className={rowClass}
      >
        <div className={rowGrid(hasLead)}>
          {/* Covers the row; links, and text once it is open, sit above it */}
          <CollapsibleTrigger
            data-toggle=""
            className="absolute inset-0 rounded-lg outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
          >
            <span className="sr-only">{`${label}: ${p.agent}${p.repo ? `, ${p.repo}` : ""}`}</span>
          </CollapsibleTrigger>
          {project && <RowLead project={project} status={shownState} />}
          {open ? (
            <div className={cn(rowText(hasLead), rowMeta, "pointer-events-none relative")}>
              <Meta parts={[label, ...meta]} />
            </div>
          ) : (
            <p
              className={cn(
                rowText(hasLead),
                "pointer-events-none relative min-w-0 truncate text-[15px] leading-[22px]",
                hasLead || p.state === "working" ? "text-muted-foreground" : "text-foreground"
              )}
            >
              {isAutoAnswered(p) ? `Said yes: ${plainText(p.message)}` : plainText(p.message)}
            </p>
          )}
          <RowAside
            status={shownState}
            time={timeAgo(p.createdAt)}
            isNew={isNew}
            className={cn("pointer-events-none relative", rowTime(hasLead))}
          />
          {!open && !hasLead && shownState && (
            <div className="pointer-events-none relative">
              <RowUnder status={shownState} />
            </div>
          )}
        </div>
        {open && (
          <CollapsiblePanel>
            <Thread className="px-3 pt-1.5 pb-4">
              {thread.flatMap((s) => [
                <ThreadPost key={s.id} name={s.agent} provider={s.provider} time={timeAgo(s.createdAt)}>
                  <ClampedMarkdown
                    text={s.message}
                    details={s.details}
                    open={s === p ? true : undefined}
                    lines={0}
                    label={`from ${s.agent}`}
                    className="text-[15px] leading-[22px] text-foreground text-pretty"
                  />
                  <Gallery images={s.images} className="mt-2" />
                  {s.actionUrl && (
                    <Button
                      variant="outline"
                      size="sm"
                      className="mt-2"
                      render={<a href={s.actionUrl} target="_blank" rel="noreferrer" />}
                    >
                      {linkLabel(s.actionUrl)}
                      <ArrowUpRight data-icon="inline-end" className="size-3.5" />
                    </Button>
                  )}
                  {s === p && p.rexBlock && (
                    <div className="mt-2">
                      <RexTarget target={p} />
                    </div>
                  )}
                </ThreadPost>,
                ...s.replies.map((r) => {
                  const you = r.source === "human";
                  return (
                    <ThreadPost key={r.id} you={you} name={r.author === ALWAYS_AUTHOR ? "You, always yes" : you ? "You" : r.author} time={timeAgo(r.createdAt)}>
                      <Markdown text={r.message} className="text-[15px] leading-[22px] text-foreground text-pretty" />
                    </ThreadPost>
                  );
                }),
              ])}
              <ThreadPost key="reply" you>
                <ReplyForm
                  label={`Reply to ${p.agent}`}
                  placeholder={`Reply to ${p.agent}…`}
                  quiet
                  className="-mt-[7px] -ml-2.5 w-[calc(100%+0.625rem)] pl-2.5"
                  value={drafts[p.id] || ""}
                  onChange={(v) => setDraft(p.id, v)}
                  onSend={() => void sendReply(p)}
                  busy={busyId === p.id}
                  error={errors[p.id]}
                />
              </ThreadPost>
            </Thread>
          </CollapsiblePanel>
        )}
      </Collapsible>
    );
  }

  if (posts.length === 0 && !searchQuery?.trim() && hasOtherItems) return null;

  return (
    <section className="mb-8">
      {posts.length === 0 ? (
        <p data-motion="no-updates" className="text-[15px] text-muted-foreground">
          {searchQuery?.trim()
            ? `No matches for “${searchQuery.trim()}”.`
            : repoFilter
              ? `No activity for ${repoFilter} yet.`
              : "No activity yet."}
        </p>
      ) : (
        <>
          {(full || rows.length > 0) && (
          <div className="mb-0.5 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <h2
                id="updates"
                data-motion="h:done"
                className="scroll-mt-16 text-[13px] font-medium text-muted-foreground"
              >
                {full ? "Activity" : "Finished"}
              </h2>
              {newCount > 0 && onMarkSeen && (
                <Button
                  variant="ghost"
                  size="xs"
                  className="-ml-1 text-muted-foreground"
                  onClick={onMarkSeen}
                >
                  Mark read
                </Button>
              )}
            </div>
            {full && filterOptions.length > 1 && (
              <div
                role="tablist"
                aria-label="Filter activity"
                className="inline-flex items-center rounded-full bg-muted/80 p-0.5 text-[12px] select-none"
              >
                {filterOptions.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    role="tab"
                    aria-selected={activeFilter === opt.id}
                    onClick={() => animateLayout(() => setFilter(opt.id))}
                    className={cn(
                      "cursor-pointer rounded-full px-2 py-0.5 font-medium transition-[background-color,color] duration-(--duration-state) ease-(--easing-state) outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      activeFilter === opt.id
                        ? "bg-card text-foreground shadow-2xs"
                        : "text-muted-foreground hover:text-foreground"
                    )}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            )}
          </div>
          )}
          {full && rows.length === 0 && (
            <p data-motion="no-done" className="text-[15px] text-muted-foreground">
              No activity yet.
            </p>
          )}
          {days.map((day, i) => (
            <div key={day.label} className={cn(i > 0 && "mt-4")}>
              {/* Today goes without saying */}
              {day.label && !(i === 0 && day.label === "Today") && (
                <h3
                  data-motion={`d:${day.label}`}
                  className="mb-0.5 text-[12px] font-medium text-muted-foreground/80"
                >
                  {day.label}
                </h3>
              )}
              <div className={listClass}>
                {day.posts.map((p, idx) => (
                  <React.Fragment key={p.id}>
                    {idx > 0 && <RowDivider />}
                    {renderPost(p, true)}
                  </React.Fragment>
                ))}
              </div>
            </div>
          ))}
          {full && rows.length > visible && (
            <Button
              variant="ghost"
              size="sm"
              data-motion="more-updates"
              className="mt-1 -ml-2.5 flex text-muted-foreground"
              onClick={() => animateLayout(() => setVisible((v) => v + PAGE))}
            >
              Show older
            </Button>
          )}
          {(full ? showAll : grouped.rows.length > Math.min(rows.length, RECENT)) && (
            <Button
              variant="ghost"
              size="sm"
              data-motion="all-updates"
              className="mt-1 -ml-2.5 flex text-muted-foreground"
              onClick={() =>
                animateLayout(() => {
                  setShowAll(!showAll);
                  setVisible(PAGE);
                  setFilter("all");
                })
              }
            >
              {showAll ? "Show fewer" : "Show all activity"}
            </Button>
          )}
        </>
      )}
    </section>
  );
}
