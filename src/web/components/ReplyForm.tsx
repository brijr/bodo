import React, { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { ArrowUp, Loader2 } from "lucide-react";
import { cn } from "cn";

interface ReplyFormProps {
  label: string;
  placeholder: string;
  value: string;
  onChange: (value: string) => void;
  onSend: (byKey: boolean) => void;
  busy?: boolean;
  error?: string;
  notice?: string;
  className?: string;
  /** Plain text until you write in it, for where one-tap answers come first. */
  quiet?: boolean;
}

/** Auto-growing composer: starts at one line, expands as you type, Enter sends and Shift+Enter adds a newline. */
export function ReplyForm({
  label,
  placeholder,
  value,
  onChange,
  onSend,
  busy = false,
  error,
  notice,
  className,
  quiet = false,
}: ReplyFormProps) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const canSend = value.trim().length > 0;

  const syncHeight = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    if (!el.value) {
      el.style.height = "";
      return;
    }
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, []);

  useLayoutEffect(() => {
    syncHeight();
  }, [value, syncHeight]);

  // Reflow height when the composer width changes (window resize, orientation change)
  useEffect(() => {
    const el = textareaRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let lastWidth = el.clientWidth;
    const ro = new ResizeObserver(() => {
      if (el.clientWidth !== lastWidth) {
        lastWidth = el.clientWidth;
        syncHeight();
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [syncHeight]);

  const submit = (byKey: boolean) => {
    if (canSend && !busy) onSend(byKey);
  };

  return (
    <div>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          submit(false);
        }}
      >
        <div
          onMouseDown={(e) => {
            const target = e.target as Element;
            if (e.defaultPrevented || target.closest("button, textarea")) return;
            e.preventDefault();
            textareaRef.current?.focus();
          }}
          className={cn(
            "relative flex w-full min-w-0 cursor-text items-end gap-1.5 rounded-xl border border-foreground/12 bg-card p-1.5 pl-3.5 shadow-[0_1px_2px_rgb(0_0_0/0.03)] transition-[border-color,box-shadow,background-color,opacity] duration-(--duration-state) ease-(--easing-state)",
            "hover:border-foreground/20 focus-within:border-foreground/30 focus-within:shadow-[0_1px_3px_rgb(0_0_0/0.06)] focus-within:ring-2 focus-within:ring-foreground/[0.06]",
            "dark:border-white/12 dark:shadow-none dark:hover:border-white/20 dark:focus-within:border-white/30 dark:focus-within:shadow-none dark:focus-within:ring-white/[0.07]",
            error &&
              "border-destructive/45 focus-within:border-destructive/70 focus-within:ring-destructive/15 dark:border-destructive/50 dark:focus-within:border-destructive/75 dark:focus-within:ring-destructive/20",
            quiet &&
              !canSend &&
              "border-transparent bg-transparent shadow-none hover:border-transparent dark:border-transparent dark:hover:border-transparent",
            busy && "opacity-75",
            className
          )}
        >
          <textarea
            ref={textareaRef}
            rows={1}
            data-reply=""
            aria-label={label}
            aria-invalid={error ? true : undefined}
            enterKeyHint="send"
            autoComplete="off"
            placeholder={placeholder}
            value={value}
            readOnly={busy}
            onChange={(e) => onChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
              if (e.shiftKey && !e.metaKey && !e.ctrlKey) return;
              e.preventDefault();
              submit(true);
            }}
            className="subtle-scroll max-h-36 min-h-7 w-full min-w-0 flex-1 resize-none overflow-y-auto bg-transparent py-[3px] text-base leading-[22px] text-foreground caret-foreground outline-none placeholder:text-muted-foreground/75 pointer-fine:text-[15px]"
          />
          <button
            type="submit"
            aria-label={busy ? "Sending" : "Send"}
            data-pending={busy || undefined}
            disabled={busy || !canSend}
            className={cn(
              quiet && !canSend && "invisible",
              "relative inline-flex size-7 shrink-0 items-center justify-center rounded-full transition-[background-color,color,scale] duration-(--duration-state) ease-(--easing-state) outline-none select-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring pointer-coarse:after:absolute pointer-coarse:after:-inset-2",
              busy
                ? "cursor-default bg-foreground/75 text-background"
                : canSend
                  ? "cursor-pointer bg-foreground text-background hover:bg-foreground/85 active:scale-[0.93] motion-reduce:active:scale-100"
                  : "cursor-default bg-foreground/[0.07] text-muted-foreground/50 dark:bg-white/[0.08] dark:text-muted-foreground/45"
            )}
          >
            {busy ? (
              <Loader2
                aria-hidden="true"
                className="size-3.5 animate-[spin_700ms_linear_infinite] motion-reduce:animate-none"
              />
            ) : (
              <ArrowUp aria-hidden="true" className="size-3.5" strokeWidth={2.25} />
            )}
          </button>
        </div>
      </form>
      {error && (
        <p className="mt-1.5 text-xs text-destructive" role="alert">
          {error}
        </p>
      )}
      {notice && (
        <p className="mt-1.5 text-xs text-success" role="status">
          {notice}
        </p>
      )}
    </div>
  );
}
