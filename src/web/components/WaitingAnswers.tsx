import React from "react";
import { answeredLabel } from "../utils";
import type { Outgoing } from "../drafts";
import { useAnimateLayout } from "./BoardMotion";
import { Button } from "./ui/button";

interface WaitingAnswersProps {
  answers: Outgoing[];
  connected: boolean;
  onUndo: (key: string) => void;
}

/** Answers you gave without a connection. They go out by themselves, so this only says so and lets you take one back. */
export function WaitingAnswers({ answers, connected, onUndo }: WaitingAnswersProps) {
  const animateLayout = useAnimateLayout();
  if (answers.length === 0) return null;
  return (
    <section
      data-motion="waiting-answers"
      aria-label="Answers waiting to be sent"
      className="mb-3 rounded-xl bg-muted/60 py-2.5 pr-2 pl-3"
    >
      <p role="status" className="text-[13px] leading-5 text-muted-foreground">
        {connected
          ? "Sending…"
          : answers.length === 1
            ? "Sends when you’re back online"
            : `${answers.length} answers send when you’re back online`}
      </p>
      <ul>
        {answers.map(({ key, text, about }) => (
          <li key={key} className="flex min-h-9 items-center gap-2 pointer-coarse:min-h-11">
            <p className="min-w-0 flex-1 truncate text-[15px] text-foreground">
              {answeredLabel(text, "").trim()}
              {about && <span className="text-muted-foreground">{` to ${about}`}</span>}
            </p>
            <Button
              variant="ghost"
              size="sm"
              className="relative shrink-0 text-muted-foreground pointer-coarse:after:absolute pointer-coarse:after:-inset-y-2 pointer-coarse:after:inset-x-0"
              aria-label={`Undo ${answeredLabel(text, "").trim()}`}
              onClick={() => animateLayout(() => onUndo(key))}
            >
              Undo
            </Button>
          </li>
        ))}
      </ul>
    </section>
  );
}
