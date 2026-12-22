import React, { useState } from "react";
import { cn } from "cn";
import { toast } from "@ui-sdk/react/toast";
import type { Post } from "../../shared/types";
import { errorText, nudge } from "../api";
import { timeAgo } from "../utils";
import { useAnimateLayout } from "./BoardMotion";
import { copyToClipboard, plainText } from "./Markdown";
import { ProjectAvatar } from "./Icons";
import { RowDivider, listClass } from "./Row";
import { AgentAvatar } from "./Thread";
import { Button } from "./ui/button";

interface UndeliveredAnswersProps {
  posts: Post[];
  onClear: (postId: string) => void;
  onRefresh: () => void;
}

/** Answers that never reached their agent. They sit by the questions, since that work is stopped too. */
export function UndeliveredAnswers({ posts, onClear, onRefresh }: UndeliveredAnswersProps) {
  const animateLayout = useAnimateLayout();
  const [sendingId, setSendingId] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});

  if (posts.length === 0) return null;

  async function sendAgain(p: Post) {
    setSendingId(p.id);
    setErrors((e) => ({ ...e, [p.id]: "" }));
    try {
      await nudge(p.id);
      toast("Answer sent");
      onRefresh();
    } catch (err) {
      setErrors((e) => ({ ...e, [p.id]: errorText(err) }));
    } finally {
      setSendingId(null);
    }
  }

  return (
    <section className={cn("feed-part", listClass)} aria-label="Answers not delivered">
      {posts.map((p, i) => {
        const answer = p.replies.findLast((r) => r.source === "human")?.message;
        return (
          <React.Fragment key={p.id}>
          {i > 0 && <RowDivider />}
          <div data-motion={`p:${p.id}`} data-nav-item="" tabIndex={-1} className="grid scroll-mb-20 grid-cols-[2rem_minmax(0,1fr)] gap-x-3 rounded-lg p-3 outline-none focus-visible:ring-2 focus-visible:ring-ring">
            {p.repo ? <ProjectAvatar name={p.repo} /> : <AgentAvatar agent={p.agent} provider={p.provider} />}
            <div className="min-w-0">
            <div className="flex items-center gap-2 text-[13px] leading-[22px] text-muted-foreground">
              <span className="min-w-0 truncate text-[15px] font-medium text-foreground">{p.repo ?? p.agent}</span>
              <span className="shrink-0 font-medium text-warning">Not delivered</span>
              <span className="ml-auto shrink-0 tabular-nums">{timeAgo(p.resolvedAt ?? p.createdAt)}</span>
            </div>
            <p className="text-[15px] leading-[22px] text-foreground wrap-anywhere">
              {`${p.agent} didn’t get your answer${answer ? `: “${plainText(answer)}”` : ""}`}
            </p>
            <p className="text-[15px] leading-[22px] text-muted-foreground text-pretty">{plainText(p.message)}</p>
            <div className="mt-2 flex flex-wrap items-center gap-1.5">
              {p.canNudge ? (
                <Button variant="outline" size="sm" disabled={sendingId === p.id} onClick={() => void sendAgain(p)}>
                  Send again
                </Button>
              ) : (
                answer && (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={async () => toast((await copyToClipboard(answer)) ? "Answer copied" : "Could not copy")}
                  >
                    Copy answer
                  </Button>
                )
              )}
              <Button
                variant="ghost"
                size="sm"
                data-done=""
                className="text-muted-foreground"
                onClick={() => animateLayout(() => onClear(p.id))}
              >
                Clear
              </Button>
            </div>
            {errors[p.id] && (
              <p role="alert" className="mt-1 text-[13px] text-destructive">
                {errors[p.id]}
              </p>
            )}
            </div>
          </div>
          </React.Fragment>
        );
      })}
    </section>
  );
}
