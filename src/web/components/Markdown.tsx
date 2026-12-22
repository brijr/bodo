import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Check, Copy } from "lucide-react";
import { cn } from "cn";
import { t3LinkProps } from "../utils";
import { useAnimateLayout } from "./BoardMotion";
import { Button } from "./ui/button";

export async function copyToClipboard(text: string): Promise<boolean> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to legacy textarea fallback (e.g. non-HTTPS tailnet origin)
    }
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

export function CopyTextButton({
  text,
  label = "Copy",
  copiedLabel = "Copied",
  ariaLabel,
  className,
  variant = "ghost",
}: {
  text: string;
  label?: string;
  copiedLabel?: string;
  ariaLabel?: string;
  className?: string;
  variant?: "ghost" | "code";
}) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  async function handleCopy(e: React.MouseEvent) {
    e.stopPropagation();
    const ok = await copyToClipboard(text);
    if (!ok) return;
    setCopied(true);
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => setCopied(false), 1800);
  }

  const accessibleLabel = copied ? copiedLabel : (ariaLabel ?? label);

  const iconSize = variant === "code" ? "size-3" : "size-3.5";
  const swapContent = (
    <>
      <span
        aria-hidden="true"
        data-icon={variant === "ghost" ? "inline-start" : undefined}
        className={cn("relative inline-grid shrink-0 place-items-center", iconSize)}
      >
        <Copy
          className={cn(
            "col-start-1 row-start-1 transition-[scale,opacity,filter] duration-(--duration-state) ease-(--easing-state) motion-reduce:blur-none",
            iconSize,
            copied ? "scale-75 opacity-0 blur-[2px]" : "scale-100 opacity-100 blur-none"
          )}
        />
        <Check
          className={cn(
            "col-start-1 row-start-1 transition-[scale,opacity,filter] duration-(--duration-state) ease-(--easing-state) motion-reduce:blur-none",
            iconSize,
            copied ? "scale-100 opacity-100 blur-none" : "scale-75 opacity-0 blur-[2px]"
          )}
        />
      </span>
      <span className="inline-grid items-center justify-items-start">
        <span
          aria-hidden={copied || undefined}
          className={cn(
            "col-start-1 row-start-1 transition-[opacity,filter] duration-(--duration-state) ease-(--easing-state) motion-reduce:blur-none",
            copied ? "opacity-0 blur-[2px]" : "opacity-100 blur-none"
          )}
        >
          {label}
        </span>
        <span
          aria-hidden={!copied || undefined}
          className={cn(
            "col-start-1 row-start-1 transition-[opacity,filter] duration-(--duration-state) ease-(--easing-state) motion-reduce:blur-none",
            copied ? "opacity-100 blur-none" : "opacity-0 blur-[2px]"
          )}
        >
          {copiedLabel}
        </span>
      </span>
    </>
  );

  if (variant === "code") {
    return (
      <button
        type="button"
        aria-label={accessibleLabel}
        onClick={(e) => void handleCopy(e)}
        className={cn(
          "pointer-events-auto absolute top-1.5 right-1.5 inline-flex h-6 items-center gap-1 rounded-sm bg-background/85 px-1.5 text-[11px] font-medium text-foreground/75 ring-1 ring-border/70 backdrop-blur-xs transition-[scale,color,background-color] duration-(--duration-state) ease-(--easing-state) outline-none hover:bg-background hover:text-foreground active:scale-[0.97] focus-visible:ring-3 focus-visible:ring-ring/50 dark:bg-card/90 dark:hover:bg-card pointer-coarse:after:absolute pointer-coarse:after:-inset-2",
          copied && "text-foreground",
          className
        )}
      >
        {swapContent}
      </button>
    );
  }

  return (
    <Button
      type="button"
      variant="ghost"
      size="xs"
      aria-label={accessibleLabel}
      onClick={(e) => void handleCopy(e)}
      className={cn("pointer-events-auto text-muted-foreground", copied && "text-foreground", className)}
    >
      {swapContent}
    </Button>
  );
}

function CodeBlock({ code }: { code: string }) {
  return (
    <div className="relative my-1.5">
      <pre className="subtle-scroll overflow-x-auto rounded-md bg-foreground/6 py-2 pr-18 pl-2.5 font-mono text-xs leading-relaxed whitespace-pre-wrap text-foreground">
        {code}
      </pre>
      <CopyTextButton text={code} variant="code" ariaLabel="Copy code block" />
    </div>
  );
}

/**
 * The small subset of Markdown agents use in status updates: fenced code,
 * inline code, bold, links, bare URLs and lists. Builds React nodes, so
 * message text can never inject HTML.
 */
const INLINE =
  /(`+)([^`\n]+?)\1(?!`)|\*\*([^*\n]+)\*\*|\[([^\]\n]+)\]\(((?:https?:\/\/|t3-thread:\/\/|t3code:\/\/)[^\s)]+)\)|\[([^\]\n]+)\]\((?:file:\/\/\/|\/)[^\s)]+\)|(https?:\/\/[^\s<>"'`]+)/g;

function ExternalLink({ href, children }: { href: string; children: React.ReactNode }) {
  const props =
    href.startsWith("t3-thread://") || href.startsWith("t3code://")
      ? t3LinkProps(href)
      : { href, target: "_blank", rel: "noreferrer" };
  return (
    <a
      {...props}
      className="rounded-xs text-foreground underline decoration-foreground/30 underline-offset-3 transition-colors outline-none hover:decoration-foreground focus-visible:ring-3 focus-visible:ring-ring/50"
    >
      {children}
    </a>
  );
}

function renderInline(text: string): React.ReactNode[] {
  const out: React.ReactNode[] = [];
  let last = 0;
  for (const m of text.matchAll(INLINE)) {
    let end = m.index + m[0].length;
    const key = m.index;
    if (m.index > last) out.push(text.slice(last, m.index));
    if (m[2] !== undefined) {
      out.push(
        <code
          key={key}
          className="rounded-sm bg-foreground/6 px-1 py-px font-mono text-[0.92em] text-foreground box-decoration-clone"
        >
          {m[2]}
        </code>
      );
    } else if (m[3] !== undefined) {
      out.push(
        <strong key={key} className="font-semibold text-foreground">
          {renderInline(m[3])}
        </strong>
      );
    } else if (m[4] !== undefined) {
      out.push(
        <ExternalLink key={key} href={m[5]!}>
          {m[4]}
        </ExternalLink>
      );
    } else if (m[6] !== undefined) {
      // Local filesystem links (`[BOARD.md](/Users/...)`) can't open on phones: show just the clean label.
      out.push(
        <code
          key={key}
          className="rounded-sm bg-foreground/6 px-1 py-px font-mono text-[0.92em] text-foreground box-decoration-clone"
        >
          {m[6]}
        </code>
      );
    } else {
      // Trailing punctuation belongs to the sentence, and ")" only when unbalanced.
      let url = m[7]!.replace(/[.,;:!?*]+$/, "");
      if (url.endsWith(")") && !url.includes("(")) url = url.slice(0, -1);
      end = m.index + url.length;
      out.push(
        <ExternalLink key={key} href={url}>
          {url.replace(/^https?:\/\/(www\.)?/, "")}
        </ExternalLink>
      );
    }
    last = end;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

export function Markdown({ text, className }: { text: string; className?: string }) {
  const blocks = text.trim().split(/^```[^\n]*\n([\s\S]*?)(?:\n```[ \t]*$|$(?![\s\S]))/m);
  return (
    <div className={cn("wrap-anywhere", className)}>
      {blocks.map((block, i) => {
        if (i % 2 === 1) {
          return <CodeBlock key={i} code={block} />;
        }
        const body = block.replace(/^\n+|\n+$/g, "");
        if (!body) return null;
        return (
          <React.Fragment key={i}>
            {body.split("\n").map((line, j) => {
              const item = /^\s*(?:[-*•]|(\d+)[.)])\s+(.*)$/.exec(line);
              if (item) {
                return (
                  <div key={j} className="flex gap-1.5">
                    <span className="shrink-0 tabular-nums">{item[1] ? `${item[1]}.` : "•"}</span>
                    <span className="min-w-0">{renderInline(item[2]!)}</span>
                  </div>
                );
              }
              const heading = /^#{1,4}\s+(.*)$/.exec(line);
              if (heading) {
                return (
                  <div key={j} className="font-semibold text-foreground">
                    {renderInline(heading[1]!)}
                  </div>
                );
              }
              return line.trim() ? (
                <div key={j}>{renderInline(line)}</div>
              ) : (
                <div key={j} className="h-[0.5em]" />
              );
            })}
          </React.Fragment>
        );
      })}
    </div>
  );
}

/** One line of plain text for dense rows: the same message without its markup. */
export function plainText(text: string): string {
  return text
    .replace(/```[^\n]*\n?/g, " ")
    .replace(/!\[[^\]\n]*\](?:\([^\s)]*\))?/g, "")
    .replace(/!\[[^\]\n]*$/g, "")
    .replace(/\[Attached image[^\]]*\]/gi, "")
    .replace(/\[([^\]\n]+)\]\((?:https?|t3-thread|t3code):\/\/[^\s)]+\)/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

interface ClampedMarkdownProps {
  text: string;
  /** Longer text that shows along with the rest. */
  details?: string | null;
  className?: string;
  /** What this is, for a screen reader hearing only "More". */
  label?: string;
  /** Whether the `o` key opens it. */
  hotkey?: boolean;
  /** Set when whatever this sits in opens and closes it, instead of its own button. */
  open?: boolean;
  /** How many lines show while it is closed; 0 for all of them. */
  lines?: number;
}

/** Clamps to three lines and offers the rest only when there is more to see. */
export function ClampedMarkdown({
  text,
  details,
  className,
  label,
  hotkey,
  open,
  lines = 3,
}: ClampedMarkdownProps) {
  const animateLayout = useAnimateLayout();
  const ref = useRef<HTMLDivElement>(null);
  const [opened, setOpened] = useState(false);
  const expanded = open ?? opened;
  const [overflows, setOverflows] = useState(false);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || expanded) return;
    const measure = () => setOverflows(el.scrollHeight > el.clientHeight + 4);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [text, expanded]);

  // One line ends in an ellipsis, which a fade can't do
  if (lines === 1 && !expanded && open !== undefined) {
    return (
      <div className={className}>
        <p className="truncate">{plainText(text)}</p>
      </div>
    );
  }

  return (
    <div className={className}>
      <div ref={ref} style={expanded || !lines ? undefined : { maxHeight: `${lines}lh` }} className={cn(
          !expanded && lines > 0 && "overflow-hidden",
          !expanded &&
            overflows &&
            "mask-[linear-gradient(to_bottom,#000_calc(100%-1lh),transparent)]"
        )}>
        <Markdown text={text} />
      </div>
      {expanded && details && (
        <div
          className={cn(
            "mt-2",
            details.length > 320 &&
              "subtle-scroll max-h-64 overflow-y-auto overscroll-contain rounded-lg bg-background/70 px-3 py-2 ring-1 ring-border/60 dark:bg-card/70"
          )}
        >
          <Markdown text={details} className="text-[14px] leading-normal text-muted-foreground" />
        </div>
      )}
      {((open === undefined && (overflows || expanded || details)) || (expanded && details)) && (
        <div className="mt-0.5 flex items-center gap-2">
          {open === undefined && (overflows || expanded || details) && (
            <button
              type="button"
              aria-expanded={expanded}
              data-toggle={hotkey ? "" : undefined}
              onClick={() => animateLayout(() => setOpened((v) => !v))}
              className="relative rounded-sm text-[13px] font-medium text-foreground/80 transition-[color,scale] duration-(--duration-state) ease-(--easing-state) outline-none hover:text-foreground active:scale-[0.97] focus-visible:ring-3 focus-visible:ring-ring/50 pointer-coarse:after:absolute pointer-coarse:after:-inset-x-2 pointer-coarse:after:-inset-y-3"
            >
              {expanded ? "Less" : "More"}
              {label && <span className="sr-only"> {label}</span>}
            </button>
          )}
          {expanded && details && (
            <CopyTextButton
              text={details}
              label="Copy details"
              ariaLabel={label ? `Copy details ${label}` : "Copy details"}
              className={cn(open !== undefined && "-ml-2")}
            />
          )}
        </div>
      )}
    </div>
  );
}
