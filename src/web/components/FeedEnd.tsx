import { useEffect, useRef } from "react";
import { Loader2 } from "lucide-react";
import type { FeedStatus } from "../feed";
import { Button } from "./ui/button";

interface FeedEndProps {
  status: FeedStatus;
  /** Changes with what is being looked for. */
  view: string;
  onLoad: () => void;
  /** Words being searched for. */
  query: string;
  /** Only one project or one kind of post is showing. */
  narrowed: boolean;
  onEverything: () => void;
  /** Nothing has been found, so far or at all. */
  empty: boolean;
}

/** The bottom of the feed. Loads more before you get there, and says when there is no more. */
export function FeedEnd({ status, view, onLoad, query, narrowed, onEverything, empty }: FeedEndProps) {
  const row = useRef<HTMLDivElement>(null);
  const load = useRef(onLoad);
  load.current = onLoad;
  useEffect(() => {
    if (status !== "more") return;
    // Reports at once if it is already near, so a page that added little is followed by the next
    const observer = new IntersectionObserver(([entry]) => entry!.isIntersecting && load.current(), { rootMargin: "1500px" });
    observer.observe(row.current!);
    return () => observer.disconnect();
  }, [status, view]);

  const text =
    status === "failed"
      ? "Could not load older posts."
      : status === "end"
        ? !empty
          ? "That’s everything."
          : query
            ? `No matches for “${query}”.`
            : "Nothing here yet."
        : null;
  return (
    // As tall while it loads as when it is done, and in line with the words above it
    <div ref={row} data-motion="feed-end" className={empty ? "flex flex-col items-start gap-3 pt-2" : "flex min-h-16 flex-wrap items-center gap-x-3 pl-12"}>
      {text ? (
        <p role="status" className="text-[15px] text-muted-foreground wrap-anywhere">
          {text}
        </p>
      ) : (
        <Loader2 role="status" aria-label={query ? "Searching" : "Loading older posts"} className="size-5 animate-spin text-muted-foreground/60 motion-reduce:animate-none" />
      )}
      {status === "failed" && (
        <Button size="sm" variant="outline" onClick={onLoad}>
          Retry
        </Button>
      )}
      {status === "end" && narrowed && (empty || query) && (
        <Button size="sm" variant="outline" onClick={onEverything}>
          {query ? "Search everything" : "Show everything"}
        </Button>
      )}
    </div>
  );
}
