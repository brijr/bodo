import { validRexBlock } from "../shared/rex";
import type { SeenCard, SeenPost } from "../shared/types";

/**
 * Checks agent input and says what is allowed when it is wrong. Silently
 * ignoring a misspelled field looks like success to an agent.
 */
type FieldType = "string" | "number" | "boolean" | "string[]" | "object";

interface Field {
  type: FieldType;
  description?: string;
  required?: boolean;
  enum?: readonly string[];
  /** Name of a string[] field that must contain this value. */
  oneOf?: string;
}

export type Spec = Record<string, Field>;

const STATES = ["working", "blocked", "needs-you", "todo", "done", "note"] as const;

const rexBlock: Field = { type: "string", description: "Full Rex block ID on this host. Use an explicit ID in shared processes." };
const rexSession: Field = { type: "string", description: "Optional Rex session label for display." };

export const readArgs: Spec = {
  rex_block: rexBlock,
  for: { type: "string", description: "Agent name (answers & handoffs)." },
  decisions: { type: "boolean", description: "List human's past answers newest first." },
  agent: { type: "string", description: "Filter `decisions` by agent." },
  repo: { type: "string" },
  host: { type: "string" },
  since: { type: "string", description: "ISO timestamp cutoff." },
  limit: { type: "number", description: "Max stream posts (5/8, 25 if `full`)." },
  full: { type: "boolean", description: "Full stream (25), recent threads, hosts, thread IDs." },
};

const postFields: Spec = {
  message: { type: "string", required: true, description: "Plain-English 1–2 line outcome or decision (name what shipped; put SHAs, test counts, and plumbing in `details`)." },
  details: { type: "string", description: "Plumbing (SHAs, test counts, logs) plus self-contained draft, command, context, or links for phone review." },
  agent: { type: "string", required: true, description: "Stable role/project agent name (e.g. bodo-orchestrator, mos-captain; avoid generic claude/codex)." },
  state: {
    type: "string",
    enum: STATES,
    description:
      "working (live progress; follow with done when finished), needs-you (decision/question, alerts phone), blocked (urgent stop, alerts phone), todo (for the human, no rush), done (finished outcome), note (FYI, default).",
  },
  host: { type: "string" },
  repo: { type: "string" },
  branch: { type: "string" },
  topic: { type: "string", description: "Task label; scopes `done`." },
  to: { type: "string", description: "Agent to leave this for. A note becomes a handoff: it wakes them, and shows as open, taken or done." },
  choices: { type: "string[]", description: "Up to 8 short tap answers that say what happens (e.g. 'Merge and deploy it', 'Leave it open')." },
  images: { type: "string[]", description: "Up to 8 screenshot IDs from POST /api/images (attach on visual/UI ships)." },
  touches: { type: "string[]", description: "PRs ('#447') / paths ('src/**') on working." },
  supersedes: { type: "string", description: "Open post ID this replaces." },
  recommended: { type: "string", oneOf: "choices", description: "Exact pick from `choices`." },
};

export const postArgs: Spec = {
  ...postFields,
  action_url: { type: "string", description: "Live URL, PR, or preview button (attach on web/visual ships)." },
  expires_in_minutes: { type: "number", description: "Auto-expire after N min." },
  replace_key: { type: "string", description: "Replaces prior unanswered post." },
  multi_select: { type: "boolean", description: "Allow multiple picks." },
  thread_id: { type: "string", description: "$T3CODE_THREAD_ID if set." },
  rex_block: rexBlock,
  rex_session: rexSession,
  callback_url: { type: "string", description: "Optional webhook URL to notify when answered." },
  callback_secret: { type: "string", description: "Optional Standard Webhooks signing secret (whsec_...)." },
};

export const askArgs: Spec = {
  question: {
    type: "string",
    required: true,
    description: "One short plain-English question for the human's phone (1–2 lines, <=140 chars).",
  },
  choices: {
    type: "string[]",
    required: true,
    description: "2–5 short one-tap answers that say what happens (e.g. ['Merge and deploy it', 'Leave it open'], not bare 'Hold').",
  },
  recommended: {
    type: "string",
    oneOf: "choices",
    description: "Your suggested pick from `choices` (exact string).",
  },
  context: {
    type: "string",
    description: "Optional brief self-contained context tucked behind More (bullets, draft, or links).",
  },
  agent: {
    type: "string",
    description: "Stable role/project agent name (e.g. mos-orchestrator). Auto-inferred if omitted.",
  },
  host: { type: "string", description: "Optional host (auto-detected from caller)." },
  repo: { type: "string", description: "Optional repo/project name (auto-inferred from thread)." },
  branch: { type: "string" },
  topic: { type: "string" },
  thread_id: { type: "string", description: "$T3CODE_THREAD_ID if set so the answer can wake you." },
  rex_block: rexBlock,
  rex_session: rexSession,
  multi_select: { type: "boolean", description: "Allow picking several choices." },
  action_url: { type: "string", description: "Optional one-tap PR, preview, or sign-in link." },
  images: { type: "string[]", description: "Optional screenshot IDs from POST /api/images." },
  urgent: { type: "boolean", description: "Set true only when completely blocked ('blocked' state)." },
};

export const postInput: Spec = {
  ...postFields,
  multiSelect: { type: "boolean" },
  actionUrl: { type: "string" },
  expiresInMinutes: { type: "number" },
  replaceKey: { type: "string" },
  threadId: { type: "string" },
  rexBlock,
  rexSession,
  callbackUrl: { type: "string" },
  callbackSecret: { type: "string" },
  source: { type: "string", enum: ["mcp", "cli", "t3", "human", "http"] },
};

export const hookInput: Spec = {
  agent: { type: "string", required: true },
  url: { type: "string", required: true },
  secret: { type: "string" },
  events: { type: "string[]" },
};

export const replyArgs: Spec = {
  post_id: { type: "string", required: true, description: "e.g. post_abc123." },
  action: {
    type: "string",
    enum: ["read", "reply", "take", "resolve"],
    description: "'reply' if `message`, else 'read'. 'take' a handoff before starting on it, 'resolve' it when finished.",
  },
  message: { type: "string" },
  author: { type: "string", description: "Your agent name (for reply, take, resolve)." },
  resolve: { type: "boolean", description: "Also close the question, task or handoff." },
  wait_seconds: { type: "number", description: "Block up to 55s for reply/close." },
  after_reply_count: { type: "number", description: "Wait past N replies." },
};

/** Who is taking or closing a post, over HTTP. */
export const authorInput: Spec = {
  author: { type: "string", required: true },
};

export const replyInput: Spec = {
  message: { type: "string", required: true },
  author: { type: "string", required: true },
  source: { type: "string", enum: ["mcp", "cli", "t3", "human", "http"] },
  resolve: { type: "boolean" },
};

/** The board's own reply form also names each reply, so one that is sent twice is kept once, and says what it answers. */
export const browserReplyInput: Spec = { ...replyInput, key: { type: "string" }, seen: { type: "object" } };

const knowsReplies = (seen: { replies?: unknown }) =>
  Array.isArray(seen.replies) && seen.replies.every((id) => typeof id === "string");
export const isSeenPost = (seen: Partial<SeenPost>): seen is SeenPost => knowsReplies(seen) && typeof seen.open === "boolean";
export const isSeenCard = (seen: Partial<SeenCard> | null | undefined): seen is SeenCard =>
  Boolean(seen) && knowsReplies(seen!) && typeof seen!.card === "string";

export const t3Args: Spec = {
  action: { type: "string", required: true, enum: ["list_projects", "start", "send", "signal", "show"] },
  host: { type: "string", description: "Default hub." },
  project: { type: "string", description: "ID/path (start)." },
  thread_id: { type: "string", description: "send, show." },
  message: { type: "string", description: "start, send." },
  title: { type: "string", description: "start." },
  worktree: { type: "string", description: "Base ref (start)." },
  branch: { type: "string", description: "Worktree branch." },
  run_id: { type: "string", description: "signal." },
  wait_name: { type: "string", description: "signal." },
  value: { type: "object", description: "signal payload." },
};

export function toInputSchema(spec: Spec) {
  const required = Object.keys(spec).filter((k) => spec[k]!.required);
  return {
    type: "object",
    properties: Object.fromEntries(
      Object.entries(spec).map(([key, f]) => [
        key,
        {
          ...(f.type === "string[]" ? { type: "array", items: { type: "string" } } : { type: f.type }),
          ...(f.enum ? { enum: f.enum } : {}),
          ...(f.description ? { description: f.description } : {}),
        },
      ])
    ),
    ...(required.length > 0 ? { required } : {}),
    additionalProperties: false,
  };
}

type Result = { ok: true; value: Record<string, unknown> } | { ok: false; error: string };

export function validate(input: unknown, spec: Spec, where: string): Result {
  const err = (error: string): Result => ({ ok: false, error: `${where}: ${error}` });
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return err("expected a JSON object.");
  }

  const value: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(input)) {
    const field = Object.hasOwn(spec, key) ? spec[key] : undefined;
    if (!field) {
      if (key === "remind_at" || key === "remindAt") {
        return err("questions can't be scheduled any more. Post it when you need the answer, not ahead of time.");
      }
      return err(`unknown field \`${key}\`. Allowed: ${Object.keys(spec).join(", ")}.`);
    }
    if (raw === null || raw === undefined) continue;

    let v: unknown = raw;
    // Models often send numbers and booleans as strings; those are unambiguous
    if (field.type === "number" && typeof v === "string" && v.trim() && Number.isFinite(Number(v))) {
      v = Number(v);
    }
    if (field.type === "boolean" && (v === "true" || v === "false")) v = v === "true";
    if (field.type === "string" && typeof v === "string") v = v.trim();

    const fits =
      field.type === "string[]"
        ? Array.isArray(v) && v.every((x) => typeof x === "string")
        : field.type === "object"
          ? typeof v === "object"
          : typeof v === field.type && !Number.isNaN(v);
    if (!fits) {
      return err(
        `\`${key}\` must be ${field.type === "string[]" ? 'an array of strings, e.g. ["Yes","No"]' : `a ${field.type}`}.`
      );
    }
    if (field === rexBlock && !validRexBlock(String(v))) return err("Expected a full Rex block ID.");
    if (field === rexSession && (String(v).length > 120 || /[\x00-\x1f]/.test(String(v)))) {
      return err("Expected a short Rex session label.");
    }
    if (v === "") continue;
    if (field.enum && !field.enum.includes(v as string)) {
      return err(`\`${key}\` must be one of: ${field.enum.join(", ")} (got "${String(v)}").`);
    }
    value[key] = v;
  }

  for (const [key, field] of Object.entries(spec)) {
    if (field.required && value[key] === undefined) return err(`\`${key}\` is required.`);
    if (field.oneOf && value[key] !== undefined) {
      const options = ((value[field.oneOf] as string[] | undefined) ?? [])
        .map((o) => o.trim())
        .filter(Boolean)
        .slice(0, 8);
      const match =
        options.find((o) => o === value[key]) ??
        options.find((o) => o.toLowerCase() === String(value[key]).toLowerCase());
      if (!match) {
        return err(
          options.length > 0
            ? `\`${key}\` must be one of \`${field.oneOf}\`: ${options.join(", ")} (got "${String(value[key])}").`
            : `\`${key}\` needs \`${field.oneOf}\` to pick from.`
        );
      }
      value[key] = match;
    }
  }
  if (value.rexBlock || value.rex_block) {
    if (value.threadId || value.thread_id) return err("Choose a Rex block or a T3 thread, not both.");
  } else if (value.rexSession || value.rex_session) {
    return err("A Rex session requires a Rex block.");
  }
  return { ok: true, value };
}
