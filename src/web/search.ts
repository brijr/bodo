import { useEffect, useState } from "react";
import { searchWords } from "../shared/search";
import type { Post } from "../shared/types";
import { parseErrorResponse } from "./utils";

/** Long enough that a word being typed is one search, not one for every letter. */
const PAUSE_MS = 250;
/** The most the server gives at once. */
const MAX_PAGE = 100;

interface Page {
  posts: Post[];
  next: string | null;
}

interface Found extends Page {
  words: string[];
  repo: string | null;
  more: "idle" | "loading" | "failed";
}

export type SearchStatus = "idle" | "searching" | "done" | "failed";

const NO_POSTS: Post[] = [];
const same = (a: string | null, b: string | null) => a?.toLowerCase() === b?.toLowerCase();

async function fetchPage(
  { words, repo }: Pick<Found, "words" | "repo">,
  opts: { cursor?: string | null; limit?: number; signal?: AbortSignal } = {}
): Promise<Page> {
  const params = new URLSearchParams({ q: words.join(" ") });
  if (repo) params.set("repo", repo);
  if (opts.cursor) params.set("cursor", opts.cursor);
  if (opts.limit) params.set("limit", String(opts.limit));
  const res = await fetch(`/api/search?${params}`, { cache: "no-store", signal: opts.signal });
  if (!res.ok) throw new Error(await parseErrorResponse(res, "Could not search"));
  return (await res.json()) as Page;
}

/** Whether everything the new search can find was already in reach of the old one, as when a word gets longer. */
export function narrows(
  before: { words: string[]; repo: string | null },
  now: { words: string[]; repo: string | null }
): boolean {
  return (
    (before.repo === null || same(before.repo, now.repo)) &&
    before.words.every((old) => now.words.some((word) => word.includes(old)))
  );
}

/** The posts the board has, then older ones a search found. The board's own copy is the live one. */
export function withOlder(stream: Post[], found: Post[]): Post[] {
  if (found.length === 0) return stream;
  const here = new Set(stream.map((p) => p.id));
  const older = found.filter((p) => !here.has(p.id));
  return [...stream, ...older].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/**
 * Looks through every stored post once typing pauses. The board only has the newest, and those are
 * filtered as you type. Runs when the words or the project change, not when the board does.
 */
export function usePostSearch(query: string, repo: string | null) {
  const words = searchWords(query);
  const key = JSON.stringify([words, repo?.toLowerCase() ?? null]);
  const [found, setFound] = useState<(Found & { key: string }) | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (words.length === 0) {
      setFound(null);
      return;
    }
    const stop = new AbortController();
    const timer = setTimeout(() => {
      fetchPage({ words, repo }, { signal: stop.signal }).then(
        (page) => {
          if (!stop.signal.aborted) setFound({ ...page, key, words, repo, more: "idle" });
        },
        () => {
          if (!stop.signal.aborted) setFailed(key);
        }
      );
    }, PAUSE_MS);
    return () => {
      clearTimeout(timer);
      stop.abort();
      setFailed(null);
    };
    // The key stands for the words and the project
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, attempt]);

  const current = found?.key === key ? found : null;
  const update = (change: (f: Found) => Partial<Found>) =>
    setFound((f) => (f?.key === key ? { ...f, ...change(f) } : f));

  function loadMore() {
    if (!current?.next || current.more === "loading") return;
    update(() => ({ more: "loading" }));
    fetchPage(current, { cursor: current.next }).then(
      (page) => update((f) => ({ posts: [...f.posts, ...page.posts], next: page.next, more: "idle" })),
      () => update(() => ({ more: "failed" }))
    );
  }

  /** Brings what was found up to date in place, after somebody replied to one of them. */
  async function refresh() {
    if (!current) return;
    const fresh = new Map<string, Post>();
    let cursor: string | null = null;
    try {
      do {
        const page: Page = await fetchPage(current, { cursor, limit: MAX_PAGE });
        for (const p of page.posts) fresh.set(p.id, p);
        cursor = page.next;
      } while (cursor && fresh.size < current.posts.length);
    } catch {
      // What is there stays as it was
      return;
    }
    update((f) => ({ posts: f.posts.map((p) => fresh.get(p.id) ?? p) }));
  }

  const status: SearchStatus =
    words.length === 0
      ? "idle"
      : failed === key || current?.more === "failed"
        ? "failed"
        : current
          ? "done"
          : "searching";

  return {
    status,
    // While the next search is on its way, what the last one found still counts if it can only get fewer
    posts: current || (found && narrows(found, { words, repo })) ? found!.posts : NO_POSTS,
    /** There are more on the server. */
    more: current?.next && current.more !== "failed" ? { loading: current.more === "loading", load: loadMore } : null,
    retry: () => {
      if (current) loadMore();
      else {
        setFailed(null);
        setAttempt((n) => n + 1);
      }
    },
    refresh,
  };
}
