import { useEffect, useMemo, useRef, useState } from "react";
import type { PostKind } from "../shared/kinds";
import { searchWords } from "../shared/search";
import { STREAM_LIMIT, type Post } from "../shared/types";
import { parseErrorResponse } from "./utils";

/** Long enough that a word being typed is one search, not one for every letter. */
const PAUSE_MS = 250;
const PAGE = 40;
/** The most the server gives at once. */
const MAX_PAGE = 100;
/** Older posts to hold on to once you are back at the top. */
const KEEP = 200;

export interface FeedFilter {
  words: string[];
  repo: string | null;
  kind: PostKind | null;
}

interface Page {
  posts: Post[];
  /** Where the next one starts, or null when this was the last. */
  next: string | null;
}

/** "more" has another page to load, and "end" has none. */
export type FeedStatus = "more" | "loading" | "failed" | "end";

async function fetchPage({ words, repo, kind }: FeedFilter, cursor: string, limit: number, signal?: AbortSignal): Promise<Page> {
  const params = new URLSearchParams({ cursor, limit: String(limit) });
  if (words.length > 0) params.set("q", words.join(" "));
  if (repo) params.set("repo", repo);
  if (kind) params.set("kind", kind);
  const res = await fetch(`/api/posts?${params}`, { cache: "no-store", signal });
  if (!res.ok) throw new Error(await parseErrorResponse(res, "Could not load older posts"));
  return (await res.json()) as Page;
}

/** Whether everything the new filter lets through was already let through by the old one, as when a word gets longer. */
export function narrows(before: FeedFilter, now: FeedFilter): boolean {
  return (
    (before.repo === null || before.repo.toLowerCase() === now.repo?.toLowerCase()) &&
    (before.kind === null || before.kind === now.kind) &&
    before.words.every((old) => now.words.some((word) => word.includes(old)))
  );
}

/** The board's own posts and older ones, each once and newest first. The first copy given is kept. */
export function withOlder(stream: Post[], ...older: Post[][]): Post[] {
  const byId = new Map(stream.map((p) => [p.id, p]));
  for (const p of older.flat()) if (!byId.has(p.id)) byId.set(p.id, p);
  return byId.size === stream.length ? stream : [...byId.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** A post as Bodo gave it back when you wrote on it, until the feed has caught up. */
export const withReply = (p: Post, back: Post | undefined): Post =>
  back && back.replies.length > p.replies.length ? { ...p, ...back } : p;

/** Just past the board's own posts. It may have only some of those from its last moment, so that is looked at again. */
export const endOf = (stream: Post[]): string | null =>
  stream.length < STREAM_LIMIT ? null : `${stream.at(-1)!.createdAt},~`;

/** What the board had and no longer does, as newer posts take its place. Null when so many came that some may be missing in between. */
export function fellOff(before: Post[], now: Post[]): Post[] | null {
  const last = now.at(-1);
  if (!last || before.length === 0) return [];
  if (before[0]!.createdAt < last.createdAt) return null;
  const here = new Set(now.map((p) => p.id));
  return before.filter((p) => p.createdAt <= last.createdAt && !here.has(p.id));
}

/**
 * The posts from before those the board has, a page at a time as `load` is called. Takes the
 * board's newest posts, or null while they are only the ones saved from last time. `atTop` is
 * whether you are at its first posts, when there is no need to hold on to all the rest.
 */
export function useOlderPosts(query: string, repo: string | null, kind: PostKind | null, stream: Post[] | null, atTop: boolean) {
  const words = searchWords(query);
  const key = JSON.stringify([words, repo?.toLowerCase() ?? null, kind]);
  // The key stands for all three
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const filter = useMemo<FeedFilter>(() => ({ words, repo, kind }), [key]);
  const [older, setOlder] = useState<(Page & { filter: FeedFilter }) | null>(null);
  const [request, setRequest] = useState<{ stop: AbortController; failed?: boolean } | null>(null);

  // While you type, the search is still changing
  const [settled, setSettled] = useState(key);
  useEffect(() => {
    if (words.length === 0) return setSettled(key);
    const timer = setTimeout(() => setSettled(key), PAUSE_MS);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  // Each change picks up where the last one got to, if it can only find fewer
  const known = older && narrows(older.filter, filter) ? older : null;
  const next = known ? known.next : stream && endOf(stream);
  useEffect(() => () => setRequest((r) => (r?.stop.abort(), null)), [key]);

  // The board keeps only its newest posts. What drops off the end stays while you are reading there
  const board = useRef({ stream, dropped: [] as Post[], gap: false });
  if (stream && stream !== board.current.stream) {
    const before = board.current;
    const fell = before.stream && (older || request) ? fellOff(before.stream, stream) : [];
    board.current = { stream, dropped: fell && fell.length > 0 ? [...fell, ...before.dropped] : before.dropped, gap: before.gap || !fell };
  }

  function load() {
    if (!next || key !== settled || (request && !request.failed)) return;
    const stop = new AbortController();
    setRequest({ stop });
    fetchPage(filter, next, PAGE, stop.signal).then(
      (page) => {
        if (stop.signal.aborted) return;
        setOlder((o) => ({ filter, posts: [...(o && narrows(o.filter, filter) ? o.posts : []), ...page.posts], next: page.next }));
        setRequest(null);
      },
      () => !stop.signal.aborted && setRequest({ stop, failed: true })
    );
  }

  const latest = useRef({ known, stream, filter });
  latest.current = { known, stream, filter };
  /** Brings the older posts up to date in place, after somebody wrote on one of them. */
  const refresh = async () => {
    const { stream, filter } = latest.current;
    let cursor = stream && endOf(stream);
    if (!latest.current.known || !cursor) return;
    const posts: Post[] = [];
    try {
      while (cursor) {
        const page: Page = await fetchPage(filter, cursor, MAX_PAGE);
        posts.push(...page.posts);
        cursor = page.next;
        if ((posts.at(-1)?.createdAt ?? "") <= (latest.current.known?.posts.at(-1)?.createdAt ?? "")) break;
      }
    } catch {
      // What is there stays as it was
      return;
    }
    if (latest.current.filter !== filter) return;
    board.current.gap = false;
    setOlder({ filter, posts, next: cursor });
  };

  useEffect(() => {
    if (atTop && !request && (older?.posts.length ?? 0) + board.current.dropped.length > KEEP) {
      board.current = { stream, dropped: [], gap: false };
      setOlder(null);
    } else if (board.current.gap) void refresh();
    // Only as the board changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stream]);

  const status: FeedStatus = request?.failed ? "failed" : request || key !== settled || !stream ? "loading" : next ? "more" : "end";
  return {
    status,
    load,
    refresh,
    /** Changes with what is being looked for. */
    key,
    posts: useMemo(() => [...(known?.posts ?? []), ...board.current.dropped], [known, stream]),
  };
}
