import React, { useRef, useState } from "react";
import { ArrowUpRight } from "lucide-react";
import { cn } from "cn";
import { RexTarget } from "./RexTarget";
import { ALWAYS_AUTHOR } from "../../shared/always";
import { kindOf, type PostKind } from "../../shared/kinds";
import type { Post } from "../../shared/types";
import { errorText, newSendKey, replyToPost } from "../api";
import { withReply } from "../feed";
import { foldIntoDone, groupRepeats, isAutoAnswered, lastSaid } from "../fold";
import { useDrafts, useIsPhone } from "../hooks";
import { handoffLabel, linkLabel, timeAgo } from "../utils";
import { useAnimateLayout } from "./BoardMotion";
import { Meta } from "./Icons";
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
  /** Show only these. */
  kind: PostKind | null;
  repoFilter: string | null;
  onRefresh: () => void;
}

/** What a post is, in a word. Only a word with color shows before the row is opened. */
function postState(p: Post): RowStatus {
  const plain = (label: string): RowStatus => ({ label, tone: "neutral" });
  if (p.state === "done") return plain("Done");
  if (p.state === "working") return plain("Progress");
  if (p.state === "note") return plain("Note");
  if (p.resolvedAt) {
    if (isAutoAnswered(p)) return plain("Always yes");
    if (p.resolvedBy?.toLowerCase() === p.agent.toLowerCase()) return plain("Closed");
    if (lastSaid(p)) return plain("Answered");
    if (p.resolvedBy === "expired") return plain("Expired");
    if (p.resolvedBy?.startsWith("replaced by ")) return plain("Replaced");
    return plain(p.replies.length > 0 ? "Answered" : "Dismissed");
  }
  return p.state === "blocked"
    ? { label: "Blocked", tone: "danger" }
    : { label: "Needs you", tone: "warn" };
}

/** The feed: everything that happened, newest first. */
export function StreamSection({ posts: feed, kind, repoFilter, onRefresh }: StreamSectionProps) {
  const animateLayout = useAnimateLayout();
  const phone = useIsPhone();
  const lastOpen = useRef<Post | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [drafts, setDraft] = useDrafts("bodo:drafts:stream");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [sent, setSent] = useState(0);
  const written = useRef<Record<string, string[]>>({});
  const [given, setGiven] = useState<Record<string, Post>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});

  // The feed takes a moment to have what you just wrote
  const latest = (p: Post) => withReply(p, given[p.id]);
  const posts = feed.map(latest);

  // A row you opened or are writing in doesn't disappear under you
  const held = (p: Post) => p.id === openId || Boolean(drafts[p.id]?.trim());
  // Asking for what is usually folded away unfolds it
  const { rows: unfolded, partsBy } = foldIntoDone(posts, kind && kind !== "done" ? () => true : held);
  const { rows, earlierBy } = groupRepeats(kind ? unfolded.filter((p) => kindOf(p) === kind) : unfolded, held);

  async function sendReply(p: Post) {
    const { id: postId, state } = p;
    const text = (drafts[postId] || "").trim();
    if (!text) return;
    setBusyId(postId);
    setErrors((e) => ({ ...e, [postId]: "" }));
    try {
      const key = newSendKey();
      const earlier = written.current[postId] ?? [];
      // Whatever you add to a question is an answer its agent should get
      const back = await replyToPost(p, text, state === "needs-you" || state === "blocked", key, earlier);
      written.current[postId] = [...earlier, key];
      if (back) setGiven((g) => ({ ...g, [postId]: back }));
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
    // The task from its start: what led up to this post, then the post
    const thread = open || asPage
      ? [...(partsBy.get(p.id) ?? []), ...(earlierBy.get(p.id) ?? []), p].sort((a, b) =>
          a.createdAt.localeCompare(b.createdAt)
        )
      : [];
    const inPlace = open && !phone;
    const onOpenChange = (next: boolean) => {
      const change = () => setOpenId(next ? p.id : null);
      // On a phone it opens as a page, and nothing here moves
      if (phone) change();
      else animateLayout(change);
    };
    const said = [p, ...(partsBy.get(p.id) ?? [])].flatMap((s) => s.replies).findLast((r) => r.source === "human");
    // Only once it is open, since the feed can be long and dates are slow to write
    const meta = (open || asPage) && (
      <Meta
        parts={[
          label,
          handoffLabel(p, true),
          p.topic,
          p.branch,
          p.host,
          new Date(p.createdAt).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }),
          p.touches.length > 0 && `changing ${p.touches.join(", ")}`,
        ]}
      />
    );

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
      meta,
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
          note={handoffLabel(p)}
          text={plainText(p.message)}
          extra={p.images.length > 0 && <Gallery images={p.images} compact bleed={galleryBleed} className="mt-2" />}
          answer={said ? { text: said.message, always: said.author === ALWAYS_AUTHOR } : null}
          open={inPlace}
          onOpenChange={onOpenChange}
          meta={meta}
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
  const page = phone && lastOpen.current ? renderPost(latest(lastOpen.current), true) : null;

  const postPage = page && (
    <PostPage open={openId !== null} onClose={() => setOpenId(null)} title={page.name} reply={page.replyForm()} sent={sent}>
      <div className="mb-4 flex flex-wrap items-center gap-x-3 text-[13px] leading-5 text-muted-foreground">{page.meta}</div>
      <Thread still>{page.posts}</Thread>
    </PostPage>
  );

  return (
    <>
      {postPage}
      {rows.length > 0 && (
        <section aria-label="Activity" className={cn("feed-part", listClass)}>
          {rows.map((p, i) => (
            <React.Fragment key={p.id}>
              {i > 0 && <RowDivider />}
              {renderPost(p).row}
            </React.Fragment>
          ))}
        </section>
      )}
    </>
  );
}
