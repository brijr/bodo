import type { Post, Reply } from "./types";

/** What the human can tap on a task whose agent gave no choices. Its agent is told what each one means. */
export const DONE = "Done";
export const YOU_DO_IT = "You do it";
/** Leaves the card open, and can't be sent again until its agent has written back. */
export const STILL_NEEDED = "Still needed?";

/** The human's last word on a post, unless its agent has written back since. */
export function lastWord({ agent, replies }: Pick<Post, "agent" | "replies">): Reply | null {
  const byAgent = (r: Reply) => r.author.toLowerCase() === agent.toLowerCase();
  const last = replies.findLast((r) => r.source === "human" || r.source === "cli" || byAgent(r));
  return last && !byAgent(last) ? last : null;
}
