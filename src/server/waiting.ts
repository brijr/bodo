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
const OPTION_OR_REF = /^(?:(?:[-*•]|\d+[.)])\s+|(?:files?|links?|see|refs?|paths?)\s*:|\[[^\]]+\]\([^)]+\)$)/i;
const DIRECT_ASK_CUE =
  /\b(?:you|your|want|prefer|which|should|shall|ok|okay|ready|pick|choose|like|merge|ship|push|deploy|apply|keep|hold|proceed|continue|look right|looks? good|sound good|work for)\b/i;
const DECISION_HEADING =
  /\bneeds? your (?:decision|call|ok|okay|approval|input|sign-?off|answer)\b|^your (?:call|decision)\b|\bdecisions? (?:needed|for you)\b/i;
const NOTHING = /^(?:[-•]\s+)?(?:none|nothing|no decisions?)\b/i;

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

const bare = (text: string) => text.replace(/[`*_~]/g, "").trim();

/** The line above the list of options or links that `lines` ends in, however long it is, or -1 when they don't. */
function aboveClosingList(lines: string[]): number {
  let list = false;
  let i = lines.length - 1;
  for (; i >= 0; i--) {
    const line = lines[i]!;
    if (OPTION_OR_REF.test(line.trim())) list = true;
    // Blank lines, and the indented rest of an option, are part of the list
    else if (line.trim() && !/^\s{2}/.test(line)) break;
  }
  return list ? i : -1;
}

/** Whether a line asks for a pick from the list below it, rather than introducing a part of a report. */
function asksForPick(line: string): boolean {
  const plain = bare(line);
  if (/^#{1,6}\s/.test(plain)) return false;
  return WAITING.some((re) => re.test(plain)) || (TRAILING_QUESTION.test(plain) && DIRECT_ASK_CUE.test(plain));
}

/** Whether a line is a heading that asks for a decision, such as "Needs your decision". */
function isDecisionHeading(line: string): boolean {
  const heading = line.trim().match(/^(?:#{1,6}\s+(.+)|\*\*([^*]+)\*\*:?)$/);
  const plain = bare(heading?.[1] ?? heading?.[2] ?? "");
  return DECISION_HEADING.test(plain) && !NOTHING.test(plain);
}

/** The phrase that makes `text` read like it is waiting on the human, or null. */
export function waitingPhrase(text: string): string | null {
  const plain = bare(text);
  for (const re of WAITING) {
    const m = plain.match(re);
    if (m) return m[0];
  }
  // A closing question, ignoring trailing quotes, brackets and emoji.
  if (TRAILING_QUESTION.test(plain)) return "?";
  // A direct question followed only by its choices or by file/link references.
  const lines = text.trim().split(/\r?\n/);
  return asksForPick(lines[aboveClosingList(lines)] ?? "") ? "?" : null;
}

const COMPACT_CARD_MAX = 280;

interface Card {
  summary: string;
  details: string | null;
}

/** The card for a message, and whether the words it closes with ask the human for something. */
function closingCard(text: string): Card & { asks: boolean } {
  const card = (summary: string, details: string | null, asks = waitingPhrase(summary) !== null) => ({
    summary,
    details,
    asks,
  });
  const trimmed = text.trim();
  if (trimmed.length <= COMPACT_CARD_MAX) return card(trimmed, null);

  const lines = trimmed.split(/\r?\n/);
  const above = aboveClosingList(lines);
  const lead = lines[above]?.trim() ?? "";
  const leadAsks = !/^#{1,6}\s/.test(lead) && waitingPhrase(lead) !== null;
  const headsList = !leadAsks && isDecisionHeading(lead);

  // The closing words are the ask and the list below it, the whole list under a heading that asks for a
  // decision, or else the final paragraph
  let start = headsList ? above + 1 : above;
  if (!leadAsks && !headsList) {
    start = lines.length - 1;
    while (start > 0 && lines[start - 1]!.trim() && !isDecisionHeading(lines[start - 1]!)) start--;
  }
  const closing = lines.slice(start).join("\n").trim();
  let head = start - 1;
  while (head > 0 && !lines[head]!.trim()) head--;
  const headed = !leadAsks && isDecisionHeading(lines[head] ?? "") && !NOTHING.test(bare(closing));
  const before = lines.slice(0, headed ? head : start).join("\n").trim();

  if (closing.length <= 360) return card(closing, before || null, headed || undefined);
  // Too long to show whole: only the ask, with the full message under More
  if (asksForPick(lead)) return card(closingSentences(lead, 220), trimmed, true);
  if (headed) return card(headsList ? bare(lead).replace(/^#+\s*/, "") : closingSentences(closing, 220), trimmed, true);
  return card(closingSentences(trimmed, 220), trimmed);
}

/**
 * Splits a long T3 thread reply into a scannable 1–2 line question for the Needs You card
 * (`summary`) and the rest (`details`, tucked behind `More`). Short replies stay whole with
 * `details: null`.
 */
export function splitQuestion(text: string): Card {
  const { summary, details } = closingCard(text);
  return { summary, details };
}

/**
 * The card for a thread that stopped, or null when it asks nothing. Only the closing words count, and
 * they are what the card shows: the same phrase earlier in a report is the agent describing its work.
 * `snippet` is the cut-down message older relays send instead of the full one.
 */
export function closingAsk(full: string | null | undefined, snippet: string | null | undefined): Card | null {
  if (full) {
    const { summary, details, asks } = closingCard(full);
    return asks ? { summary, details } : null;
  }
  const summary = closingSentences(snippet ?? "");
  // The mark for text cut off in front isn't part of what was said
  return waitingPhrase(summary.replace(/^…/, "")) ? { summary, details: null } : null;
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
