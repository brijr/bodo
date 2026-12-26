import React, { useRef, useState } from "react";
import { ArrowUpRight } from "lucide-react";
import { cn } from "cn";
import { RexTarget } from "./RexTarget";
import { ALWAYS_AUTHOR } from "../../shared/always";
import type { Post } from "../../shared/types";
import { errorText, postTarget, sendAnswer } from "../api";
import { foldIntoDone, groupRepeats, isAutoAnswered } from "../fold";
import { useDrafts, useIsPhone, useLooking, type News } from "../hooks";
import { isFinished } from "../seen";
import { dayLabel, handoffLabel, linkLabel, timeAgo } from "../utils";
import { useAnimateLayout } from "./BoardMotion";
import { Meta } from "./Icons";
import { PageTitle } from "./PageTitle";
import { ClampedMarkdown, Markdown, plainText } from "./Markdown";
import { Gallery } from "./Gallery";
import { ReplyForm } from "./ReplyForm";
import { galleryBleed, postText, type RowStatus } from "./Post";
import { FeedRow, RowDivider, listClass } from "./Row";
import { PostPage } from "./PostPage";
import { AgentAvatar, Thread, ThreadPost, replyInThread } from "./Thread";
import { Button } from "./ui/button";

interface StreamSectionProps {
  posts: Post[];
  /** Posts whose agent is still shown as working. In progress shows those. */
  activePostIds: ReadonlySet<string>;
  repoFilter: string | null;
  searchQuery?: string;
  /** Everything, on its own page. Otherwise only what finished and you have not seen. */
  full?: boolean;
  /** Leaves that page. */
  onBack?: () => void;
  news: News;
  onRefresh: () => void;
  /** A search has more on the server than are in `posts`. */
  older?: { loading: boolean; load: () => void } | null;
}

/** New ones shown before the rest wait behind a button. */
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
  news,
  onRefresh,
  older,
}: StreamSectionProps) {
  const animateLayout = useAnimateLayout();
  const phone = useIsPhone();
  const lastOpen = useRef<Post | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [visible, setVisible] = useState(PAGE);
  /** The look at the board in which you asked for all of them. */
  const [allFor, setAllFor] = useState<number | null>(null);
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
  const searching = Boolean(searchQuery?.trim());
  const full = asked || searching;
  // A row with repeats folded into it is as new as the newest of them
  const inRow = (p: Post) => [p, ...(earlierBy.get(p.id) ?? [])];
  const isNewRow = (p: Post) => inRow(p).some(news.isNew);
  const markRow = (p: Post) => news.markSeen([...inRow(p), ...(partsBy.get(p.id) ?? [])]);
  const rows =
    !full
      ? grouped.rows.filter((p) => (isFinished(p) && isNewRow(p)) || p.id === openId)
      : activeFilter === "done"
      ? doneRows
      : activeFilter === "answered"
        ? answeredRows
        : activeFilter === "progress"
          ? progressRows
          : activeFilter === "notes"
            ? noteRows
            : grouped.rows;

  // A search folds together posts that have rows of their own on Home, so there only the one you can read counts
  const readable = (p: Post) => (searching ? [p] : inRow(p));

  const shown = rows.slice(0, full ? visible : allFor === news.look ? undefined : RECENT);
  const list = useRef<HTMLElement>(null);
  useLooking(
    list,
    new Map(shown.filter((p) => readable(p).some(news.isUnseen)).map((p) => [`p:${p.id}`, p])),
    (seen) => (searching ? news.markSeen(seen) : seen.forEach(markRow))
  );

  const days: Array<{ label: string; posts: Post[] }> = [];
  for (const p of shown) {
    // Only the activity page has headings for them; elsewhere the ages say enough
    const label = asked ? dayLabel(p.createdAt) : "";
    const last = days.at(-1);
    if (last?.label === label) last.posts.push(p);
    else days.push({ label, posts: [p] });
  }

  async function sendReply(p: Post) {
    const { id: postId, state } = p;
    const text = (drafts[postId] || "").trim();
    if (!text) return;
    setBusyId(postId);
    setErrors((e) => ({ ...e, [postId]: "" }));
    try {
      // Whatever you add to a question is an answer its agent should get
      await sendAnswer(postTarget(p, state === "needs-you" || state === "blocked"), text);
      setDraft(postId, "");
      setSent((n) => n + 1);
      onRefresh();
    } catch (err) {
      setErrors((e) => ({ ...e, [postId]: `Not sent. ${errorText(err)}` }));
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
    const isNew = asked && isNewRow(p);
    // The task from its start: what led up to this post, then the post
    const thread = open || asPage
      ? [...(partsBy.get(p.id) ?? []), ...(earlierBy.get(p.id) ?? []), p].sort((a, b) =>
          a.createdAt.localeCompare(b.createdAt)
        )
      : [];
    const inPlace = open && !phone;
    const onOpenChange = (next: boolean) => {
      if (next) markRow(p);
      const change = () => setOpenId(next ? p.id : null);
      // On a phone it opens as a page, and nothing here moves
      if (phone) change();
      else animateLayout(change);
    };
    const said = [p, ...(partsBy.get(p.id) ?? [])].flatMap((s) => s.replies).findLast((r) => r.source === "human");
    const when = new Date(p.createdAt).toLocaleString([], {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    });
    const meta = [
      handoffLabel(p, true),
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
              className={postText}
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
                <Markdown text={r.message} className={postText} />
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
          note={handoffLabel(p)}
          text={plainText(p.message)}
          extra={p.images.length > 0 && <Gallery images={p.images} compact bleed={galleryBleed} className="mt-2" />}
          answer={said ? { text: said.message, always: said.author === ALWAYS_AUTHOR } : null}
          open={inPlace}
          onOpenChange={onOpenChange}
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
  const more = rows.length - shown.length;

  return (
    <section ref={list} aria-label={asked ? "Activity" : "Finished"} className={asked ? cn("bodo-view-in", !searching && "mb-8") : "feed-part -mx-3"}>
      {postPage}
      {asked && (
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <PageTitle id="updates" data-motion="h:done" onBack={onBack}>
          Activity
        </PageTitle>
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
        // The status under a search says that it found nothing
        !searching && (
          <p data-motion="no-updates" className="text-[15px] text-muted-foreground">
            {repoFilter ? `No activity for ${repoFilter} yet.` : "No activity yet."}
          </p>
        )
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
                <h2
                  data-motion={`d:${day.label}`}
                  className="mb-0.5 text-[13px] font-semibold text-muted-foreground"
                >
                  {day.label}
                </h2>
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
          {full && (rows.length > visible || older) && (
            <Button
              variant="ghost"
              size="sm"
              data-motion="more-updates"
              className={cn("mt-1 flex text-muted-foreground", !asked ? "ml-[49px]" : searching ? "ml-[37px]" : "-ml-2.5")}
              disabled={older?.loading}
              onClick={() => {
                if (rows.length < visible + PAGE) older?.load();
                animateLayout(() => setVisible((v) => v + PAGE));
              }}
            >
              {older?.loading ? "Loading…" : "Show older"}
            </Button>
          )}
          {!full && (
            <div data-motion="all-updates" className="mt-1 ml-[49px] flex items-center gap-1">
              {more > 0 && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="text-muted-foreground"
                  onClick={() => animateLayout(() => setAllFor(news.look))}
                >
                  {`Show ${more} more`}
                </Button>
              )}
              <Button
                variant="ghost"
                size="sm"
                className="text-muted-foreground"
                onClick={() => animateLayout(() => news.clear(posts))}
              >
                Clear finished
              </Button>
            </div>
          )}
        </>
      )}
    </section>
  );
}

/** One row that scrolls sideways when it doesn't fit, out to the edges of a phone. */
function FilterTabs<T extends string>({
  options,
  value,
  onChange,
}: {
  options: Array<{ id: T; label: string }>;
  value: T;
  onChange: (id: T) => void;
}) {
  return (
    <div
      role="tablist"
      aria-label="Filter activity"
      className="flex gap-1.5 overflow-x-auto overscroll-x-contain select-none [scrollbar-width:none] max-sm:-mx-3 max-sm:w-screen max-sm:px-3 [&::-webkit-scrollbar]:hidden"
    >
      {options.map((opt) => (
        <button
          key={opt.id}
          type="button"
          role="tab"
          aria-selected={value === opt.id}
          onClick={(e) => {
            e.currentTarget.scrollIntoView({ block: "nearest", inline: "nearest" });
            onChange(opt.id);
          }}
          className={cn(
            "h-9 shrink-0 cursor-pointer rounded-[10px] border px-4 text-[15px] font-semibold transition-[color,background-color,border-color,scale] duration-(--duration-state) ease-(--easing-state) outline-none active:scale-[0.97] focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset sm:h-8 sm:px-3 sm:text-[13px]",
            value === opt.id
              ? "border-transparent bg-foreground text-background"
              : "border-border text-foreground pointer-fine:hover:bg-muted"
          )}
        >
          {opt.label}
        </button>
      ))}
    </div>
  );
}
