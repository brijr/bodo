import { cn } from "cn";
import type { SearchStatus as Status } from "../search";
import { Button } from "./ui/button";

interface SearchStatusProps {
  status: Status;
  query: string;
  /** The project being searched, or null for all of them. */
  repo: string | null;
  /** Nothing has been found, so far or at all. */
  empty: boolean;
  onRetry: () => void;
  onAllProjects: () => void;
  /** On a page that shows only part of what there is, and something else matches: leads to it. */
  onEverything?: () => void;
}

/** What the search is doing, under whatever it has found. */
export function SearchStatus({ status, query, repo, empty, onRetry, onAllProjects, onEverything }: SearchStatusProps) {
  if (status === "idle") return null;
  const text =
    status === "searching"
      ? empty
        ? "Searching…"
        : "Searching older posts…"
      : status === "failed"
        ? "Could not search older posts."
        : !empty
          ? null
          : onEverything
            ? "No matches in activity."
            : repo
              ? `No matches in ${repo}.`
              : `No matches for “${query}”.`;
  const button = { size: "sm", variant: empty ? "outline" : "ghost", className: empty ? "" : "-ml-2.5 text-muted-foreground" } as const;
  return (
    // Under results it lines up with their words, and with nothing found it is the page
    <div data-motion="search-status" className={cn("flex flex-col items-start", empty ? "gap-3" : "gap-1 pt-1 pl-[47px]")}>
      <p role="status" className="text-[15px] text-muted-foreground wrap-anywhere">
        {text}
      </p>
      {status === "failed" && (
        <Button {...button} onClick={onRetry}>
          Retry
        </Button>
      )}
      {status === "done" && empty && onEverything && (
        <Button {...button} onClick={onEverything}>
          Search everything
        </Button>
      )}
      {status === "done" && repo && (
        <Button {...button} onClick={onAllProjects}>
          Search all projects
        </Button>
      )}
    </div>
  );
}
