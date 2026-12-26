import { expect, test } from "bun:test";
import { closingAsk, closingSentences, pointsToThread, refersToBodo, splitQuestion, waitingPhrase } from "../src/server/waiting";
import { snippet } from "../src/t3/reader";
import { extractMessagesFromShow, latestAssistantMessage } from "../src/web/utils";

test("waiting language is caught, finished work is not", () => {
  for (const t of [
    "Done — awaiting merge OK on #155",
    "PR #446 ready for review",
    "Your call on the colors.",
    "Want me to enable it?",
    "Should I roll it out to the rest",
    "Docs preview is up at /lab/button. **Look right?**",
    "Let me know if this works",
    "Ready to ship? 🚀",
  ]) expect(waitingPhrase(t)).not.toBeNull();
  for (const t of [
    "Shipped at 3d2ce2a, CI green.",
    "Fixed the 'why?' tooltip copy",
    "Answered the question about retries.",
    "Merged #155–#159.",
  ]) expect(waitingPhrase(t)).toBeNull();
});

test("a long snippet keeps its last sentence, where the question is", () => {
  const long = `${"Built the docs layout and checked every state on the button page. ".repeat(6)}Roll it out to the other pages?`;
  const s = snippet(long);
  expect(s.length).toBeLessThanOrEqual(222);
  expect(s).toEndWith("Roll it out to the other pages?");
  expect(s).toStartWith("Built the docs layout");
  expect(snippet("  short\n text ")).toBe("short text");

  // A closing question longer than half the room is kept whole, and nothing is cut inside a word
  const question =
    "Want me to fix or unblock that deterministic Linux tests/project-resources.test.ts failure first so Linux alpha.35 ships cleanly?";
  const report = snippet(`${"Merged the release branch and reran the macOS and Windows builds, which pass. ".repeat(4)}${question}`);
  expect(report).toEndWith(question);
  expect(report.length).toBeLessThanOrEqual(222);
  expect(report).toMatch(/^Merged the release branch.* … Want me to/);
  // A last sentence too long for any room starts at a word
  expect(snippet(`Intro. ${"word ".repeat(80)}end?`)).toMatch(/ … …word /);
});

test("describing waiting or negating it is not waiting", () => {
  expect(waitingPhrase("Added a hint that flags agents that are waiting on you, and kept snippets.")).toBeNull();
  expect(waitingPhrase("Catches disguised done posts with awaiting language.")).toBeNull();
  expect(waitingPhrase("Nothing needs your input right now.")).toBeNull();
  expect(waitingPhrase("Nothing needs your input on Bodo right now.")).toBeNull();
  expect(waitingPhrase("This does not need your approval.")).toBeNull();
  expect(waitingPhrase("Not awaiting your review anymore.")).toBeNull();
  expect(waitingPhrase("Still waiting on your OK for the deploy.")).not.toBeNull();
  expect(waitingPhrase("Docs are built. Waiting for your review.")).not.toBeNull();
});

test("catches questions followed by option lists or file references without flagging FAQ headers", () => {
  for (const t of [
    "Which option do you want?\n1. Ship now\n2. Hold until Monday",
    "How should we proceed?\n- Merge PR #42\n- Keep as draft",
    "Does this wording look right?\nFiles: /Users/brijr/Projects/app/copy.ts",
    "Please sign in to Milo through Aside so I can continue.",
    "Pick one:\n- Option A\n- Option B",
  ]) {
    expect(waitingPhrase(t)).not.toBeNull();
  }
  for (const t of [
    "### Why did mbp-cag overload?\n- Orphaned Chrome\n- 3 reviews",
    "What changed?\n- Fixed bug A\n- Fixed bug B",
    "What changed?\n- Fixed bug A\n\nAll tests pass and it is live.",
    "You do not need to sign in again.",
  ]) {
    expect(waitingPhrase(t)).toBeNull();
  }
});

test("splitQuestion keeps short asks whole and splits long reports into question + details", () => {
  expect(splitQuestion("PR #446 is green. Want me to merge it?")).toEqual({
    summary: "PR #446 is green. Want me to merge it?",
    details: null,
  });

  const longReport = [
    "All 7 scheduled tasks are healthy and running on time.",
    "",
    "### 1. Cap review loops on UI PRs",
    "- PR #2372 spun through 33 rounds of review.",
    "",
    "### 2. Rotate large append-only ledgers",
    "- monitor-ledger.md is 11 MB and read every 15 minutes.",
    "",
    "Want me to apply any of these (#1 and #2 are quick wins)?",
  ].join("\n");
  const split = splitQuestion(longReport);
  expect(split.summary).toBe("Want me to apply any of these (#1 and #2 are quick wins)?");
  expect(split.details).toContain("### 1. Cap review loops on UI PRs");
  expect(split.details).not.toContain("Want me to apply any of these");

  const withTrailingChoices = [
    "Finished auditing all 5 services and verified each rollout path across mac-studio, mbp-16, and linux-cag with zero pending errors or dirty branches.",
    "Migration notes and smoke receipts are saved under ~/.matteros-ops/audit-20261215 with full logs.",
    "",
    "Which option do you want?",
    "1. Ship now",
    "2. Hold until Monday",
  ].join("\n");
  const choiceSplit = splitQuestion(withTrailingChoices);
  expect(choiceSplit.summary).toBe("Which option do you want?\n1. Ship now\n2. Hold until Monday");
  expect(choiceSplit.details).toContain("Finished auditing all 5 services");
});

const REPORT = [
  "The importer now retries on its own, and the nightly run went through twice without help.",
  "",
  "- **Ready for review:** the exporter change from yesterday, which another team has.",
  "- The staging copy needs your approval step removed, so I removed it.",
  "- The settings page says it is still waiting for approval, which is only old wording.",
  "",
].join("\n");

test("a stopped thread asks something only when its closing words do", () => {
  // The phrases are all in the report, and none in how it ends
  for (const end of [
    "Everything is merged and the site is healthy. The next check is tomorrow morning.",
    "I'll look at the exporter again once its own tests have finished.",
  ]) {
    const full = `${REPORT}\n${end}`;
    expect(waitingPhrase(full)).not.toBeNull();
    expect(closingAsk(full, null)).toBeNull();
  }

  // What the card shows is what counts, so the card is the same as before
  for (const end of [
    "Want me to merge the exporter change too?",
    "Should I turn the old importer off? It has not run since Monday.",
    "Which one first?\n1. The exporter\n2. The settings page",
    "Should I go ahead with the exporter?\n- Yes, merge it\n- No, leave it open",
    "Does the new wording look right?\n[Preview](https://example.com/preview)",
    "Waiting for your review.",
    "The exporter is your call.",
  ]) {
    const full = `${REPORT}\n${end}`;
    expect(closingAsk(full, null)).toEqual({ summary: end, details: REPORT.trim() });
  }
});

test("a stopped thread's question counts however long its own options are", () => {
  const queue = `- **Queue**: ${"keeps everything in order and is simple to run. ".repeat(4).trim()}`;
  const worker = `- **Worker**: ${"finishes sooner but is one more thing to look after. ".repeat(4).trim()}`;
  for (const options of [`${queue}\n${worker}`, `${queue}\n\n${worker}`, `${queue}\n\n  It is what the exporter uses.\n\n${worker}`]) {
    const full = `${REPORT}\nWhich one do you want?\n\n${options}`;
    // The question on the card, the options with the rest of the message
    expect(closingAsk(full, null)).toEqual({ summary: "Which one do you want?", details: full });
    expect(waitingPhrase(`Which one do you want?\n\n${options}`)).not.toBeNull();
  }

  // A list that belongs to a report, and options with something said after them, stay as they were
  for (const end of [
    `What changed?\n\n${queue}\n${worker}`,
    `### Why two of them?\n\n${queue}\n${worker}`,
    `Which one did I use?\n\n${queue}\n${worker}\n\nI went with the queue and it is live.`,
  ]) {
    expect(closingAsk(`${REPORT}\n${end}`, null)).toBeNull();
  }
});

test("a heading that asks for a decision counts with the paragraph right below it", () => {
  const choice = "Keep the old importer for a week, or drop it now. I lean to keeping it.";
  for (const heading of ["## Needs your decision", "**Your call**", "### Decision needed:"]) {
    const card = { summary: choice, details: REPORT.trim() };
    expect(closingAsk(`${REPORT}\n${heading}\n\n${choice}`, null)).toEqual(card);
    expect(closingAsk(`${REPORT}\n${heading}\n${choice}`, null)).toEqual(card);
  }
  const list = "- Keep the old importer for a week\n\n- Drop it now";
  expect(closingAsk(`${REPORT}\n## Needs your decision\n\n${list}`, null)?.summary).toBe(list);

  for (const end of [
    `## Needs your decision\n\n${choice}\n\nUntil then the old importer keeps running.`,
    "## Needs your decision\n\nNothing right now.",
    "## Nothing needs your decision\n\nThe old importer is gone.",
    "## No decisions needed\n\nThe old importer is gone.",
    `## Decisions\n\nThe old importer stays for a week.`,
    `## What happens next\n\nThe old importer stays for a week.`,
  ]) {
    expect(closingAsk(`${REPORT}\n${end}`, null)).toBeNull();
  }
});

test("a stopped thread's closing words are read the same way in one long paragraph and in a cut-down message", () => {
  const work = "I moved the importer to the new queue and checked every step of the nightly run by hand. ".repeat(5);
  const asks = closingAsk(`${work}Waiting for your review.`, null);
  expect(asks?.summary).toEndWith("Waiting for your review.");
  expect(closingAsk(`Ready for your review was the old label. ${work}It is live.`, null)).toBeNull();

  // An older relay sends only the start and the end
  expect(closingAsk(null, "The nightly run is fixed and … Want me to merge it?")?.summary).toBe("…Want me to merge it?");
  expect(closingAsk(null, "Want me to say what changed? It was … Merged, and the site is healthy.")).toBeNull();
  expect(closingAsk(null, "Moved it to the … Waiting for your review.")).not.toBeNull();

  // Short enough to be shown whole, so all of it counts
  expect(closingAsk("Want me to merge it? The checks pass.", null)?.summary).toBe("Want me to merge it? The checks pass.");
  expect(closingAsk(null, null)).toBeNull();

  // One paragraph that fits on the card is shown whole too, with nothing left for More
  const one = `Want me to turn the old importer off on all three machines? (${"It needs one more sign-in on each of them. ".repeat(6).trim()})`;
  expect(one.length).toBeGreaterThan(280);
  expect(closingAsk(one, null)).toEqual({ summary: one, details: null });
});

test("refersToBodo identifies messages that point at a Bodo post", () => {
  for (const t of [
    "Nothing else is affected. Draft PR #106 is still waiting on your answer on Bodo.",
    "Posted to Bodo (`post_d5b73c138ea1`, `needs-you`) — let me know if you want me to merge.",
    "Posted `needs-you` on Bodo (`post_d073f37fb19e`) — tap your call there!",
    "N9 is still waiting on Bridger's Bodo answer.",
    "I've asked on Bodo which you want, with Fly.io as the recommendation.",
  ]) {
    expect(refersToBodo(t)).toBe(true);
  }
  for (const t of [
    "PR #446 is ready. Want me to merge it?",
    "Fixed the bug in Bodo's sidebar. Should I push it?",
    "Updated Bodo settings and tests pass.",
  ]) {
    expect(refersToBodo(t)).toBe(false);
  }
});

test("snippet strips markdown link URLs and closingSentences never glues across a snippet ellipsis", () => {
  const full = [
    "Yep — **Fable hit 100% on both `mbp-16` accounts** overnight, which is why [🎻 mos orchestrator](t3-thread://v2/740cc563-58fe-41e6-abb9-000000000000/thread-1) stalled.",
    "",
    "- Move `mos-orchestrator` onto Sonnet",
    "- Move `shape-orchestrator` onto Codex",
    "",
    "Want me to make those swaps now?",
  ].join("\n");

  const s = snippet(full);
  expect(s).not.toContain("t3-thread://");
  expect(s).not.toContain("[🎻");
  expect(s).toContain("🎻 mos orchestrator");
  expect(s).toEndWith("Want me to make those swaps now?");

  // Legacy relay fallback: closingSentences must not stitch a cut-off `head …` prefix back in front
  const closed = closingSentences(s);
  expect(closed).not.toContain("Yep —");
  expect(closed).toEndWith("Want me to make those swaps now?");
  expect(
    closingSentences(
      "Yep — **Fable hit 100% on both `mbp-16` accounts** overnight, which is why [🎻 mos … Want me to make those swaps now?"
    )
  ).toBe("…Want me to make those swaps now?");
});

test("pointsToThread flags posts that send the human back to T3 or terminal", () => {
  for (const t of [
    "Drafted in the T3 thread — ok to send?",
    "I put the options in the T3 thread.",
    "Full diff is in the thread, let me know.",
    "See the thread for the exact wording.",
    "See thread for the checklist.",
    "Error output is in terminal.",
    "See terminal for stack trace.",
    "Posted in T3, ready for your review.",
    "Check T3 for the drafted email.",
    "Details in T3.",
    "Left the full reply in this thread.",
    "**Drafted** in the `T3` thread.",
    "Back in the T3 thread with the plan.",
    "Check the terminal output before proceeding.",
  ]) {
    expect(pointsToThread(t)).not.toBeNull();
  }

  for (const t of [
    "Open T3 to approve the command.",
    "Pass thread_id when calling bodo_post.",
    "Want me to start this in a new thread?",
    "Fixed the sidebar bug in T3.",
    "Started a worker in T3 for the release.",
    "Replied in the Slack thread.",
    "Left a comment in the PR thread.",
    "Job is now in terminal state.",
    "Should I run this on a background thread?",
    "See T3's docs for the flag name.",
    "Need your OK on this reply:\n\nHi Sam — looks good!",
  ]) {
    expect(pointsToThread(t)).toBeNull();
  }
});

test("extractMessagesFromShow supports custom length limits and latestAssistantMessage picks the last assistant reply", () => {
  const longDraft = "Draft body ".repeat(200).trim();
  const output = {
    messages: [
      { role: "user", text: "Write the email" },
      { role: "assistant", text: longDraft },
      { role: "user", text: "Thanks" },
    ],
  };

  // Default matches NowSection's 600-char preview
  const short = extractMessagesFromShow(output);
  expect(short).toHaveLength(3);
  expect(short[1]!.text.length).toBeLessThanOrEqual(600);

  // Extended limit preserves full draft up to 4000 chars
  const full = extractMessagesFromShow(output, { maxChars: 4000, limit: 0 });
  expect(full[1]!.text).toBe(longDraft);
  expect(latestAssistantMessage(full)?.text).toBe(longDraft);

  // Only user messages -> no assistant message
  expect(latestAssistantMessage([{ role: "user", text: "Hello" }])).toBeNull();
});
