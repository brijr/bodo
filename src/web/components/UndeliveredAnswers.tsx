import React, { useState } from "react";
import { cn } from "cn";
import { toast } from "@ui-sdk/react/toast";
import type { Post } from "../../shared/types";
import { errorText, nudge } from "../api";
import { deliveryNote, lastSaid } from "../fold";
import { copyToClipboard, timeAgo } from "../utils";
import { useAnimateLayout } from "./BoardMotion";
import { plainText } from "./Markdown";
import { ProjectAvatar } from "./Icons";
import { PostHeader, avatarColumn, postGrid, postText } from "./Post";
import { RowDivider, listClass } from "./Row";
import { AgentAvatar } from "./Thread";
import { Button } from "./ui/button";

interface UndeliveredAnswersProps {
  posts: Post[];
  onClear: (post: Post) => void;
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
        const answer = lastSaid(p)?.message;
        const note = deliveryNote(p);
        const trying = Boolean(p.delivering || p.retryAt);
        return (
          <React.Fragment key={p.id}>
          {i > 0 && <RowDivider />}
          <div data-motion={`p:${p.id}`} data-nav-item="" tabIndex={-1} className={cn(postGrid, "scroll-mb-20 p-3 outline-none focus-visible:ring-2 focus-visible:ring-ring sm:rounded-lg")}>
            <div className={avatarColumn}>
              {p.repo ? <ProjectAvatar name={p.repo} /> : <AgentAvatar agent={p.agent} provider={p.provider} />}
            </div>
            <div className="min-w-0">
            <PostHeader
              name={p.repo ?? p.agent}
              status={{ label: trying ? "Not picked up yet" : "Not delivered", tone: "warn" }}
              time={timeAgo(p.resolvedAt ?? lastSaid(p)?.createdAt ?? p.createdAt)}
            />
            <p className={cn(postText, "wrap-anywhere")}>
              {`${p.agent} ${trying ? "hasn’t had" : "didn’t get"} your ${p.state === "todo" && !p.deferred ? "reply" : "answer"}${trying ? " yet" : ""}${answer ? `: “${plainText(answer)}”` : ""}`}
            </p>
            <p className={cn(postText, "text-muted-foreground")}>{plainText(p.message)}</p>
            {note && <p role="status" className="mt-1 text-[13px] text-muted-foreground">{note}</p>}
            <div className="mt-2 flex flex-wrap items-center gap-1.5">
              {p.canNudge ? (
                <Button variant="outline" size="sm" disabled={sendingId === p.id || p.delivering} onClick={() => void sendAgain(p)}>
                  {trying ? "Send now" : "Send again"}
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
                onClick={() => animateLayout(() => onClear(p))}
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
