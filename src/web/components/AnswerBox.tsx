import React, { useState } from "react";
import { Check } from "lucide-react";
import { cn } from "cn";
import { DONE, STILL_NEEDED, YOU_DO_IT } from "../../shared/tasks";
import { haptic } from "../haptics";
import { Tap } from "./Tap";
import { Button } from "./ui/button";
import { Kbd } from "./ui/kbd";

/** Choices ticked on questions that take several, by question. */
export function usePicked() {
  const [picked, setPicked] = useState<Record<string, string[]>>({});
  const toggle = (id: string, choice: string) => {
    haptic("light");
    setPicked((p) => {
      const now = p[id] ?? [];
      return { ...p, [id]: now.includes(choice) ? now.filter((c) => c !== choice) : [...now, choice] };
    });
  };
  return [picked, toggle] as const;
}

interface AnswerBoxProps {
  choices: string[];
  recommended?: string | null;
  /** Takes several, sent together. */
  multi?: boolean;
  chosen?: string[];
  onToggle: (choice: string) => void;
  onAnswer: (e: React.MouseEvent, answer: string) => void;
  /** A few quiet words under it all. */
  note?: string | null;
  /** The box for writing an answer. */
  children?: React.ReactNode;
}

/** How a question is answered: a tap on a choice, several of them, or words of your own. */
export function AnswerBox({
  choices,
  recommended,
  multi = false,
  chosen = [],
  onToggle,
  onAnswer,
  note,
  children,
}: AnswerBoxProps) {
  // In the order they were offered, whatever order they were ticked in
  const multiAnswer = choices.filter((c) => chosen.includes(c)).join(", ");

  return (
    <div className="flex flex-col gap-3">
      {choices.length > 0 && (
        <div className="flex max-w-md flex-col gap-1.5">
          {choices.map((c, i) => (
            <Button
              key={c}
              variant={!multi && c === recommended ? "default" : "outline"}
              size="lg"
              data-choice=""
              aria-pressed={multi ? chosen.includes(c) : undefined}
              className={cn(
                "h-auto min-h-10 w-full justify-start rounded-xl py-2 text-left text-[15px] leading-5 font-semibold whitespace-normal max-sm:min-h-11",
                multi &&
                  chosen.includes(c) &&
                  "border-foreground bg-foreground/[0.06] dark:border-foreground dark:bg-foreground/10"
              )}
              onClick={(e) => (multi ? onToggle(c) : onAnswer(e, c))}
            >
              {multi && (
                <span
                  aria-hidden="true"
                  className={cn(
                    "flex size-4 shrink-0 items-center justify-center rounded-[4px] border",
                    chosen.includes(c)
                      ? "border-foreground bg-foreground text-background"
                      : "border-foreground/30"
                  )}
                >
                  {chosen.includes(c) && <Check className="size-3" strokeWidth={3} />}
                </span>
              )}
              {i < 9 && (
                <Kbd
                  aria-hidden="true"
                  className={cn(
                    "pointer-coarse:hidden",
                    !multi && "-ml-1.5",
                    !multi && c === recommended && "bg-background/20 text-background"
                  )}
                >
                  {i + 1}
                </Kbd>
              )}
              <span className="min-w-0 wrap-anywhere">
                {c}{" "}
                {c === recommended && (
                  // The solid button says it for a single answer
                  <span
                    className={
                      multi ? "ml-1 text-[13px] font-normal whitespace-nowrap text-muted-foreground" : "sr-only"
                    }
                  >
                    Recommended
                  </span>
                )}
              </span>
              <Tap inset="-3px -1px" />
            </Button>
          ))}
        </div>
      )}

      {multi && (
        <div className="flex items-center gap-3">
          <Button
            size="lg"
            data-send=""
            className="max-sm:flex-1"
            disabled={chosen.length === 0}
            onClick={(e) => onAnswer(e, multiAnswer)}
          >
            {chosen.length > 0 ? `Send ${chosen.length}` : "Send"}
            <Kbd aria-hidden="true" className="-mr-1 pointer-coarse:hidden">
              ↵
            </Kbd>
            <Tap inset="-3px -1px" />
          </Button>
          <span className="text-[13px] text-muted-foreground">Pick any that apply</span>
        </div>
      )}

      {children}
      {note && <p className="text-[13px] leading-5 text-muted-foreground text-pretty">{note}</p>}
    </div>
  );
}

interface TaskAnswersProps {
  /** You left it for yourself, so there is nobody to ask. */
  own: boolean;
  /** When you asked whether it is still needed, until its agent writes back. */
  asked: string | null;
  onAnswer: (e: React.MouseEvent, answer: typeof DONE | typeof YOU_DO_IT) => void;
  onAsk: () => void;
}

/** One tap for a task that came without choices, on a single row. */
export function TaskAnswers({ own, asked, onAnswer, onAsk }: TaskAnswersProps) {
  const button = (label: string, key: number, props: Partial<React.ComponentProps<typeof Button>>) => (
    <Button
      variant="outline"
      size="lg"
      data-choice=""
      className="min-w-0 rounded-xl px-1 text-[15px] font-semibold max-sm:min-h-11"
      {...props}
    >
      <Kbd aria-hidden="true" className="max-sm:hidden pointer-coarse:hidden">
        {key}
      </Kbd>
      <span className="truncate">{label}</span>
      <Tap inset="-3px -1px" />
    </Button>
  );
  return (
    // Each keeps its width whatever it says
    <div className={cn("grid max-w-md gap-1.5", own ? "grid-cols-3" : "grid-cols-[4fr_5fr_7fr]")}>
      {button(DONE, 1, { onClick: (e) => onAnswer(e, DONE) })}
      {!own && button(YOU_DO_IT, 2, { onClick: (e) => onAnswer(e, YOU_DO_IT) })}
      {!own && button(asked ? `Asked ${asked}` : STILL_NEEDED, 3, { disabled: asked !== null, onClick: onAsk })}
    </div>
  );
}
