import React, { useLayoutEffect, useRef, useState } from "react";
import { ArrowUpRight, ChevronLeft } from "lucide-react";
import { cn } from "cn";
import { RexTarget } from "./RexTarget";
import { ALWAYS_AUTHOR } from "../../shared/always";
import type { Post } from "../../shared/types";
import { errorText, replyToPost } from "../api";
import { foldIntoDone, groupRepeats, isAutoAnswered } from "../fold";
import { useDrafts, useIsPhone } from "../hooks";
import { dayLabel, linkLabel, timeAgo } from "../utils";
import { useAnimateLayout } from "./BoardMotion";
import { Meta } from "./Icons";
import { ClampedMarkdown, Markdown, plainText } from "./Markdown";
import { Gallery } from "./Gallery";
import { ReplyForm } from "./ReplyForm";
import { FeedRow, RowDivider, galleryBleed, listClass, type RowStatus } from "./Row";
import { PostPage } from "./PostPage";
import { AgentAvatar, Thread, ThreadPost, replyInThread } from "./Thread";
import { Button } from "./ui/button";

interface StreamSectionProps {
  posts: Post[];
  /** Posts whose agent is still shown as working. In progress shows those. */
  activePostIds: ReadonlySet<string>;
  repoFilter: string | null;
  searchQuery?: string;
  /** Everything, on its own page. Otherwise only what finished since you last looked. */
  full?: boolean;
  /** Leaves that page. */
  onBack?: () => void;
  /** Opens that page. */
  onShowAll?: () => void;
  seenBefore: number;
  onMarkSeen?: () => void;
  onRefresh: () => void;
}

/** New ones shown before the rest wait on the activity page. */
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
  full: asked = false,
  onBack,
  onShowAll,
  seenBefore,
  onMarkSeen,
  onRefresh,
}: StreamSectionProps) {
  const animateLayout = useAnimateLayout();
  const phone = useIsPhone();
  const lastOpen = useRef<Post | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [visible, setVisible] = useState(PAGE);
  const [drafts, setDraft] = useDrafts("bodo:drafts:stream");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [sent, setSent] = useState(0);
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
  const full = asked || Boolean(searchQuery?.trim());
  const isNewPost = (p: Post) =>
    Date.parse((isAutoAnswered(p) && p.resolvedAt) || p.createdAt) > seenBefore;
  const rows =
    !full
      ? grouped.rows.filter((p) => ((p.state === "done" || isAutoAnswered(p)) && isNewPost(p)) || p.id === openId)
      : activeFilter === "done"
      ? doneRows
      : activeFilter === "answered"
        ? answeredRows
        : activeFilter === "progress"
          ? progressRows
          : activeFilter === "notes"
            ? noteRows
            : grouped.rows;


  const days: Array<{ label: string; posts: Post[] }> = [];
  for (const p of rows.slice(0, full ? visible : RECENT)) {
    // So few need no headings; their ages say enough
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
      setSent((n) => n + 1);
      onRefresh();
    } catch (err) {
      setErrors((e) => ({ ...e, [postId]: errorText(err) }));
    } finally {
      setBusyId(null);
    }
  }

  function renderPost(p: Post, asPage = false) {
    const state = postState(p);
    const { label } = state;
    const shownState = state.tone === "neutral" ? null : state;
    const name = (repoFilter ? null : p.repo) ?? p.agent;
    const open = openId === p.id;
    // Without the full list everything is new, which goes without saying
    const isNew = asked && isNewPost(p);
    // The task from its start: what led up to this post, then the post
    const thread = open || asPage
      ? [...(partsBy.get(p.id) ?? []), ...(earlierBy.get(p.id) ?? []), p].sort((a, b) =>
          a.createdAt.localeCompare(b.createdAt)
        )
      : [];
    const inPlace = open && !phone;
    const said = [p, ...(partsBy.get(p.id) ?? [])].flatMap((s) => s.replies).findLast((r) => r.source === "human");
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

    const posts = (
      <>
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
            <Gallery images={s.images} bleed={galleryBleed} className="mt-2" />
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
      </>
    );
    const replyForm = (className?: string) => (
      <ReplyForm
        label={`Reply to ${p.agent}`}
        placeholder={`Reply to ${p.agent}…`}
        quiet={!phone}
        className={className}
        value={drafts[p.id] || ""}
        onChange={(v) => setDraft(p.id, v)}
        onSend={() => void sendReply(p)}
        busy={busyId === p.id}
        error={errors[p.id]}
      />
    );

    return {
      posts,
      name,
      meta: <Meta parts={[label, ...meta]} />,
      replyForm,
      row: (
        <FeedRow
          key={p.id}
          motionId={`p:${p.id}`}
          label={`${label}: ${p.agent}${p.repo ? `, ${p.repo}` : ""}`}
          name={name}
          avatar={name === p.agent ? <AgentAvatar agent={p.agent} provider={p.provider} /> : undefined}
          status={shownState}
          time={timeAgo(p.createdAt)}
          isNew={isNew}
          text={plainText(p.message)}
          extra={p.images.length > 0 && <Gallery images={p.images} compact bleed={galleryBleed} className="mt-2" />}
          answer={said ? { text: said.message, always: said.author === ALWAYS_AUTHOR } : null}
          open={inPlace}
          onOpenChange={(next) => (phone ? setOpenId(next ? p.id : null) : animateLayout(() => setOpenId(next ? p.id : null)))}
          meta={<Meta parts={[label, ...meta]} />}
        >
          {inPlace && (
            <Thread>
              {posts}
              <ThreadPost key="reply" you>
                {replyForm(replyInThread)}
              </ThreadPost>
            </Thread>
          )}
        </FeedRow>
      ),
    };
  }

  // What was opened, even if the board has since moved it out of the list
  const openPost = posts.find((p) => p.id === openId);
  if (openPost) lastOpen.current = openPost;
  const page = phone && lastOpen.current ? renderPost(lastOpen.current, true) : null;

  const postPage = page && (
    <PostPage open={openId !== null} onClose={() => setOpenId(null)} title={page.name} reply={page.replyForm()} sent={sent}>
      <div className="mb-4 flex flex-wrap items-center gap-x-3 text-[13px] leading-5 text-muted-foreground">{page.meta}</div>
      <Thread still>{page.posts}</Thread>
    </PostPage>
  );

  if (!asked && rows.length === 0) return postPage;
  const more = full ? 0 : rows.length - RECENT;

  return (
    <section aria-label={asked ? "Activity" : "Finished"} className={asked ? "bodo-view-in mb-8" : "feed-part -mx-3"}>
      {postPage}
      {asked && (
      <div className="mb-0.5 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          {onBack && (
            <Button variant="ghost" size="icon-sm" aria-label="Back to the board" className="-ml-2 max-sm:hidden" onClick={onBack}>
              <ChevronLeft aria-hidden="true" className="size-5" />
            </Button>
          )}
          <h2
            id="updates"
            data-motion="h:done"
            className="scroll-mt-16 text-[17px] leading-8 font-semibold sm:-ml-1"
          >
            Activity
          </h2>
        </div>
        {filterOptions.length > 1 && (
          <FilterTabs
            options={filterOptions}
            value={activeFilter}
            onChange={(id) => animateLayout(() => setFilter(id))}
          />
        )}
      </div>
      )}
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
          {full && rows.length === 0 && (
            <p data-motion="no-done" className="text-[15px] text-muted-foreground">
              No activity yet.
            </p>
          )}
          {days.map((day, i) => (
            <div key={day.label} className={cn(asked && i > 0 && "mt-4")}>
              {/* Today goes without saying */}
              {asked && day.label && !(i === 0 && day.label === "Today") && (
                <h3
                  data-motion={`d:${day.label}`}
                  className="mb-0.5 text-[12px] font-medium text-muted-foreground/80"
                >
                  {day.label}
                </h3>
              )}
              <div className={asked ? listClass : undefined}>
                {day.posts.map((p, idx) => (
                  <React.Fragment key={p.id}>
                    {idx > 0 && <RowDivider />}
                    {renderPost(p).row}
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
          {!full && (
            <div data-motion="all-updates" className="mt-1 ml-11.5 flex items-center gap-1">
              {more > 0 && (
                <Button variant="ghost" size="sm" className="text-muted-foreground" onClick={onShowAll}>
                  {`${more} more`}
                </Button>
              )}
              {onMarkSeen && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="text-muted-foreground"
                  onClick={() => animateLayout(onMarkSeen)}
                >
                  Clear finished
                </Button>
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}

/** The highlight slides to the one you pick. */
function FilterTabs<T extends string>({
  options,
  value,
  onChange,
}: {
  options: Array<{ id: T; label: string }>;
  value: T;
  onChange: (id: T) => void;
}) {
  const list = useRef<HTMLDivElement>(null);
  const [thumb, setThumb] = useState<{ left: number; width: number } | null>(null);
  const labels = options.map((o) => o.label).join();
  useLayoutEffect(() => {
    const tab = list.current?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (tab) setThumb({ left: tab.offsetLeft, width: tab.offsetWidth });
  }, [value, labels]);

  return (
    <div
      ref={list}
      role="tablist"
      aria-label="Filter activity"
      className="relative inline-flex items-center rounded-full bg-muted/80 p-0.5 text-[12px] select-none"
    >
      {thumb && (
        <span
          aria-hidden="true"
          className="absolute inset-y-0.5 left-0 rounded-full bg-card shadow-2xs transition-[translate,width] duration-[260ms] ease-(--easing-enter) motion-reduce:transition-none"
          style={{ translate: `${thumb.left}px`, width: thumb.width }}
        />
      )}
      {options.map((opt) => (
        <button
          key={opt.id}
          type="button"
          role="tab"
          aria-selected={value === opt.id}
          onClick={() => onChange(opt.id)}
          className={cn(
            "relative cursor-pointer rounded-full px-2 py-0.5 font-medium transition-[color] duration-(--duration-state) ease-(--easing-state) outline-none focus-visible:ring-2 focus-visible:ring-ring",
            value === opt.id ? "text-foreground" : "text-muted-foreground hover:text-foreground"
          )}
        >
          {opt.label}
        </button>
      ))}
    </div>
  );
}
