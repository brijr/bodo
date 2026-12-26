import { ChevronDown, X } from "lucide-react";
import { cn } from "cn";
import type { PostKind } from "../../shared/kinds";
import { formatCount } from "../utils";
import { ProjectIcon } from "./Icons";
import { Button } from "./ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu";

/** What a project has going on. */
export interface Pulse {
  waiting: number;
  running: number;
  failed: number;
}

const KINDS: Array<{ id: PostKind; label: string }> = [
  { id: "done", label: "Finished" },
  { id: "answered", label: "Answered" },
  { id: "progress", label: "Progress" },
  { id: "notes", label: "Notes" },
];

// The menu tells rows apart by value alone, across both lists, and a project can be called "notes"
const inProjects = (repo: string | null) => `project:${repo ?? ""}`;
const inKinds = (kind: PostKind | null) => `kind:${kind ?? ""}`;
const picked = (value: string) => value.slice(value.indexOf(":") + 1) || null;

interface FeedMenuProps {
  repos: string[];
  pulse: ReadonlyMap<string, Pulse>;
  repo: string | null;
  onRepo: (repo: string | null) => void;
  kind: PostKind | null;
  onKind: (kind: PostKind | null) => void;
  onEverything: () => void;
  onCompose: () => void;
}

/** What the page shows: one project or all of them, and one kind of post or all of them. */
export function FeedMenu({ repos, pulse, repo, onRepo, kind, onKind, onEverything, onCompose }: FeedMenuProps) {
  const narrowed = repo !== null || kind !== null;
  const label = [repo, KINDS.find((k) => k.id === kind)?.label].filter(Boolean).join(", ");
  return (
    <div className={cn("flex min-w-0 items-center rounded-lg", narrowed && "bg-muted")}>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              variant="ghost"
              size="sm"
              aria-label={`Showing ${label || "everything"}`}
              className={cn("max-w-52 min-w-0 gap-1.5", narrowed ? "pr-1 text-foreground" : "text-muted-foreground")}
            />
          }
        >
          <span className="truncate">{label || (repos.length > 1 ? "All projects" : "All posts")}</span>
          <ChevronDown aria-hidden="true" className="size-3.5 opacity-50" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-56 open:flex open:flex-col">
          {repos.length > 1 && (
            <>
              {/* Scrolls by itself, so the kinds stay in sight under a long list */}
              <DropdownMenuRadioGroup
                value={inProjects(repo)}
                onValueChange={(v) => onRepo(picked(v))}
                aria-label="Project"
                className="min-h-28 overflow-y-auto overscroll-contain"
              >
                <DropdownMenuRadioItem closeOnSelect value={inProjects(null)}>
                  All projects
                </DropdownMenuRadioItem>
                {repos.map((r) => {
                  const { waiting = 0, failed = 0, running = 0 } = pulse.get(r.toLowerCase()) ?? {};
                  return (
                    <DropdownMenuRadioItem key={r} closeOnSelect value={inProjects(r)}>
                      <ProjectIcon name={r} />
                      <span className="truncate">{r}</span>
                      {waiting + failed + running > 0 && (
                        <span
                          className={cn(
                            "ml-auto pl-2 text-[12px] whitespace-nowrap tabular-nums",
                            waiting > 0 ? "text-warning" : failed > 0 ? "text-destructive" : "text-muted-foreground"
                          )}
                        >
                          {waiting > 0
                            ? `${formatCount(waiting)} waiting`
                            : failed > 0
                              ? `${formatCount(failed)} failed`
                              : `${formatCount(running)} running`}
                        </span>
                      )}
                    </DropdownMenuRadioItem>
                  );
                })}
              </DropdownMenuRadioGroup>
              <DropdownMenuSeparator className="shrink-0" />
            </>
          )}
          <DropdownMenuRadioGroup
            value={inKinds(kind)}
            onValueChange={(v) => onKind(picked(v) as PostKind | null)}
            aria-label="Posts"
            className="shrink-0"
          >
            <DropdownMenuRadioItem closeOnSelect value={inKinds(null)}>
              All posts
            </DropdownMenuRadioItem>
            {KINDS.map(({ id, label }) => (
              <DropdownMenuRadioItem key={id} closeOnSelect value={inKinds(id)}>
                {label}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
          {/* On a phone the header has no button for this */}
          <DropdownMenuSeparator className="shrink-0 sm:hidden" />
          <DropdownMenuItem inset className="shrink-0 sm:hidden" onClick={onCompose}>
            New thread or note
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {narrowed && (
        <Button variant="ghost" size="icon-sm" aria-label="Show everything" className="text-muted-foreground" onClick={onEverything}>
          <X aria-hidden="true" className="size-3.5" />
        </Button>
      )}
    </div>
  );
}
