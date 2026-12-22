import type { Post } from "./types";

/** The kinds of question the human can hand over for a project. Each is one plain act. */
export const ALWAYS_KINDS = ["merge", "push"] as const;
export type AlwaysKind = (typeof ALWAYS_KINDS)[number];

/** A standing yes the human gave: this kind of question, in this project. */
export interface AlwaysRule {
  repo: string;
  kind: AlwaysKind;
  createdAt: string;
}

/** Who an answer given by a standing yes is from, so it never passes for a tap. */
export const ALWAYS_AUTHOR = "always yes";

const COUNT = "(?: (?:it|this|both|all|them|now))?(?: (?:two|three|four|five|six|\\d+))?(?: prs?)?";
const KIND_PATTERNS: Record<AlwaysKind, RegExp> = {
  merge: new RegExp(`^merge${COUNT}(?: (?:in)?to main)?$`),
  push: new RegExp(`^(?:commit (?:and|&) )?push${COUNT}(?: to main)?$`),
};

/** The whole answer has to be the act: "Merge and deploy" is a different question. */
export function alwaysKind(answer: string | null | undefined): AlwaysKind | null {
  const text = answer?.trim().toLowerCase().replace(/[.!]+$/, "").replace(/\s+/g, " ");
  if (!text) return null;
  return ALWAYS_KINDS.find((k) => KIND_PATTERNS[k].test(text)) ?? null;
}

/** Looked for in everything the agent wrote. */
const ANYWHERE: Array<[RegExp, string]> = [
  [
    /[$€£]\s?\d|\b(?:pay(?:s|ing|ments?)?|paid|buy(?:s|ing)?|purchas\w*|spend(?:s|ing)?|invoic\w*|billing|billed|subscriptions?)\b/i,
    "it mentions money",
  ],
  [/\b(?:clients?|customers?|patients?)\b/i, "it mentions a client"],
  [/\b(?:e-?mails?|dms?|sends?|sending|sent|newsletters?)\b/i, "it mentions sending something"],
  [
    /\b(?:deploys|deployed|(?:auto|will|and|then|also)[- ]?deploy|go(?:es|ing)? live|publish(?:es|ed|ing)?)\b|\b(?:to|in|on|into) prod(?:uction)?\b/i,
    "it would go live",
  ],
];

/** Looked for in the question and its choices. Details often say what was *not* touched. */
const IN_QUESTION: Array<[RegExp, string]> = [
  [/\b(?:deploy\w*|prod|production|live|releas\w*|launch\w*|roll(?:s|ed|ing)?[- ]?out|ships?|shipping)\b/i, "it would go live"],
  [
    /\b(?:delet\w*|wip(?:e|es|ed|ing)|migrat\w*|forc(?:e|es|ed|ing)|bypass\w*|overrid\w*|fail(?:s|ed|ing|ures?)?|broken|skip\w*|conflicts?|revert\w*|secrets?|passwords?|credentials?)\b/i,
    "it sounds risky",
  ],
];

/** The pull request itself, which every merge question links to. A preview is something to look at. */
const PULL_REQUEST = /^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+/;

type Asked = Pick<Post, "message" | "details" | "topic" | "choices"> & { images: readonly unknown[]; actionUrl: string | null };

/** Why the human should still see this one, whatever they said yes to. */
export function mustAsk(post: Asked): string | null {
  if (post.images.length > 0) return "it has pictures to look at";
  if (post.actionUrl && !PULL_REQUEST.test(post.actionUrl)) return "it has a page to look at";
  const question = [post.message, post.topic, ...post.choices].filter(Boolean).join("\n");
  const everything = `${question}\n${post.details ?? ""}`;
  return (
    ANYWHERE.find(([pattern]) => pattern.test(everything))?.[1] ??
    IN_QUESTION.find(([pattern]) => pattern.test(question))?.[1] ??
    null
  );
}
