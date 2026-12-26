// Phrases an agent uses when the next step is the human's. Matched against `done` posts and against
// the last message of a T3 thread that stopped without asking on the board.
const WAITING = [
  /(?<!\b(?:not|never|no longer)\s+)\bawaiting (?:your|the human|merge|review|approval|a review|sign-?off|an? (?:ok|okay|answer|decision)|ok|okay)\b/i,
  /(?:^|[.!:;—–-]\s*|\b(?:I'?m|I am|we'?re|we are|still|now|just)\s+)waiting (?:on|for) (?:you|your|the human|approval|review|sign-?off)\b/i,
  /(?<!\b(?:not|never|isn'?t|is not|aren'?t|are not)\s+)\bready for (?:your )?(?:review|approval|a look|merge|sign-?off)\b/i,
  /\b(?:merge|ship|deploy|push) (?:ok|okay|approval)\b/i,
  /\bok(?:ay)? to (?:merge|ship|deploy|push|proceed)\b/i,
  /\byour call\b/i,
  /\b(?:want|would you like) me to\b/i,
  /\b(?:do you want|would you like) to\b/i,
  /\b(?:should|shall) I\b/i,
  /\b(?:pick|choose) (?:one|an option|which)\b/i,
  /\bwhich (?:one|option|approach|way) (?:do you|would you|should)\b/i,
  /(?<!\b(?:not|never|no|don'?t|do not|didn'?t|did not)\s+)\bplease (?:sign in|log in|approve|confirm|reply|pick|choose)\b/i,
  /\blet me know\b/i,
  /(?<!\b(?:nothing|no|not|never|none|doesn'?t|does not|don'?t|do not|won'?t|will not)\s+)\bneeds? your (?:approval|ok|okay|review|sign-?off|input|decision)\b/i,
];

const TRAILING_QUESTION = /\?[\s"')\]}\p{Extended_Pictographic}]*$/u;
const TRAILING_OPTION_OR_REF =
  /^(?:(?:[-*•]|\d+[.)])\s+|(?:files?|links?|see|refs?|paths?)\s*:|\[[^\]]+\]\([^)]+\)$)/i;
const DIRECT_ASK_CUE =
  /\b(?:you|your|want|prefer|which|should|shall|ok|okay|ready|pick|choose|like|merge|ship|push|deploy|apply|keep|hold|proceed|continue|look right|looks? good|sound good|work for)\b/i;

// Messages that explicitly say the open question/decision is already on Bodo (so t3stop
// should not synthesize a duplicate choiceless T3-waiting card for it).
const BODO_REF = [
  /\bpost_[a-f0-9]{8,}\b/i,
  /\b(?:posted|asked|put|sent|dropped|open|waiting|pending)\b[^.!?\n]{0,80}\b(?:on|in|to) bodo\b/i,
  /\b(?:on|in) bodo\b[^.!?\n]{0,40}\b(?:waiting|needs[- ]you|to click|to tap)\b/i,
  /\bbodo (?:answer|reply|decision|question|card|post)\b/i,
];

/** Whether `text` explicitly points at a Bodo post/decision rather than forgetting to use Bodo. */
export function refersToBodo(text: string): boolean {
  const plain = text.replace(/[`*_~]/g, "").trim();
  return BODO_REF.some((re) => re.test(plain));
}

/** The phrase that makes `text` read like it is waiting on the human, or null. */
export function waitingPhrase(text: string): string | null {
  const plain = text.replace(/[`*_~]/g, "").trim();
  for (const re of WAITING) {
    const m = plain.match(re);
    if (m) return m[0];
  }
  // A closing question, ignoring trailing quotes, brackets and emoji.
  if (TRAILING_QUESTION.test(plain)) return "?";
  // A direct question followed only by a short trailing list of choices or file/link references.
  const lines = plain
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  let i = lines.length - 1;
  let skipped = 0;
  while (i > 0 && skipped < 8 && TRAILING_OPTION_OR_REF.test(lines[i]!)) {
    i--;
    skipped++;
  }
  if (skipped > 0) {
    const lead = lines[i]!;
    if (!/^#{1,6}\s+/.test(lead) && TRAILING_QUESTION.test(lead) && DIRECT_ASK_CUE.test(lead)) {
      return "?";
    }
  }
  return null;
}

const COMPACT_CARD_MAX = 280;

/**
 * Splits a long T3 thread reply into a scannable 1–2 line question for the Needs You card
 * (`summary`) and the preceding context (`details`, tucked behind `More`). Short replies
 * stay whole with `details: null`.
 */
export function splitQuestion(text: string): { summary: string; details: string | null } {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length <= COMPACT_CARD_MAX) {
    return { summary: trimmed, details: null };
  }

  const lines = trimmed.split(/\r?\n/);
  // Strip trailing blank lines
  while (lines.length > 0 && !lines.at(-1)!.trim()) lines.pop();

  // Walk back past any short trailing option/reference lines right below the question
  let end = lines.length - 1;
  let trailingLines = 0;
  while (end > 0 && trailingLines < 8 && TRAILING_OPTION_OR_REF.test(lines[end]!.trim())) {
    end--;
    trailingLines++;
  }
  // Skip blank lines between the lead question and a trailing option list
  let leadIdx = end;
  while (leadIdx > 0 && !lines[leadIdx]!.trim()) leadIdx--;

  const lead = lines[leadIdx]?.trim() ?? "";
  const isTrailingListAsk =
    trailingLines > 0 &&
    !/^#{1,6}\s+/.test(lead) &&
    (TRAILING_QUESTION.test(lead) || waitingPhrase(lead) !== null);

  let splitAt: number;
  if (isTrailingListAsk) {
    splitAt = leadIdx;
  } else {
    // Otherwise take the final non-empty paragraph (from the last blank line to the end)
    splitAt = lines.length - 1;
    while (splitAt > 0 && lines[splitAt - 1]!.trim() !== "") splitAt--;
  }

  const candidate = lines.slice(splitAt).join("\n").trim();
  const prefix = lines.slice(0, splitAt).join("\n").trim();

  if (candidate && prefix && candidate.length <= 360) {
    return { summary: candidate, details: prefix };
  }

  // Single long paragraph or oversized closing block: pull closing sentences up front, keep full context in details
  return { summary: closingSentences(trimmed, 220), details: trimmed };
}

/**
 * The card for a thread that stopped, or null when it asks nothing. Only the closing words count, and
 * they are what the card shows: the same phrase earlier in a report is the agent describing its work.
 * `snippet` is the cut-down message older relays send instead of the full one.
 */
export function closingAsk(
  full: string | null | undefined,
  snippet: string | null | undefined
): { summary: string; details: string | null } | null {
  const card = full ? splitQuestion(full) : { summary: closingSentences(snippet ?? ""), details: null };
  // The mark for text cut off in front isn't part of what was said
  return waitingPhrase(card.summary.replace(/^…/, "")) ? card : null;
}

/** The closing sentences of `text`, up to about `max` characters: where an agent puts its question. */
export function closingSentences(text: string, max = 140): string {
  const flat = text.trim().replace(/\s+/g, " ");
  // If `text` is already a mid-elided snippet (`head … last`), keep only the tail after ` … `
  // so we never stitch a half-cut prefix back onto the closing question.
  const elided = flat.lastIndexOf(" … ");
  const source = elided >= 0 ? flat.slice(elided + 3).trim() : flat;
  if (source.length <= max) return elided >= 0 ? `…${source}` : source;
  const sentences = source.split(/(?<=[.!?…:])\s+/);
  let out = sentences.pop() ?? "";
  while (sentences.length > 0 && out.length + sentences.at(-1)!.length < max) out = `${sentences.pop()} ${out}`;
  return `…${out}`;
}

// Phrases where a needs-you / blocked post sends the human back to the T3 thread or terminal
// instead of putting the draft, details, or options right on the Bodo card.
const THREAD_POINTER = [
  /\b(?:(?:drafted|posted|written|left|shared|pasted|printed|shown|put|logged)\s+)?in (?:(?:the|this|that|our|my) (?:t3 )?|t3 )thread\b/i,
  /\b(?:see|check|view|read|look in|back in) (?:the |this |that |our |my )?(?:t3 )?thread\b/i,
  /\b(?:(?:drafted|posted|written|left|shared|pasted|printed|shown|put|logged)\s+)?in (?:the |your )?terminal\b(?!\s+(?:state|mode|status|phase|condition)\b)/i,
  /\b(?:see|check|view|read|look in|back in) (?:the |your )?terminal\b(?!\s+(?:state|mode|status|phase|condition)\b)/i,
  /\b(?:drafted|posted|written|left|shared|pasted|printed|shown|put|logged|details?|draft|output|message|reply|diff|summary|checklist|full (?:text|draft|output|details|message|reply|diff|plan)) in t3\b(?!['’]s\b)/i,
  /\b(?:see|check|look in|back in) t3\b(?!['’]s\b)/i,
];

/** The phrase that makes `text` point the human back to the T3 thread or terminal, or null. */
export function pointsToThread(text: string): string | null {
  const plain = text.replace(/[`*_~]/g, "").trim();
  for (const re of THREAD_POINTER) {
    const m = plain.match(re);
    if (m) return m[0];
  }
  return null;
}
