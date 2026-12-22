import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import { ToastRegion, createToaster } from "@ui-sdk/react/toast";
import { cn } from "cn";
import { haptic } from "../haptics";
import { ProjectAvatar } from "./Icons";
import type { RowStatus } from "./Row";
import { Button } from "./ui/button";

export interface Banner {
  id: string;
  /** The project, or the agent when it has none. */
  name: string;
  status: RowStatus;
  text: string;
  /** Answers short enough to tap right here. */
  choices?: string[];
  recommended?: string | null;
}

const SHOW_MS = 6000;
/** A question takes longer to read, and to decide. */
const ASK_MS = 12_000;
const EXIT_MS = 200;
/** A tap already on its way down when the card landed under it isn't an answer. */
const LANDING_MS = 450;
const MAX_STACKED = 3;

interface ArrivalBannersProps {
  banners: Banner[];
  onOpen: (id: string) => void;
  onAnswer: (id: string, choice: string) => void;
  onDismiss: (id: string) => void;
}

// While a post is open as a page, only a toast shows above it and can be tapped.
// So the whole stack is one toast, there for as long as it has something to show.
const layer = createToaster();

/** Announces arrivals whose row is out of view. One at a time; the rest wait behind it. */
export function ArrivalBanners({ banners, onOpen, onAnswer, onDismiss }: ArrivalBannersProps) {
  const showing = banners.length > 0;
  useLayoutEffect(() => {
    if (!showing) return;
    const id = layer("", { duration: Infinity, dismissible: false });
    return () => layer.dismiss(id);
  }, [showing]);

  return (
    <ToastRegion
      toaster={layer}
      side="top"
      align="center"
      aria-label="New on the board"
      className="pointer-events-none mt-[calc(3.75rem+var(--bodo-header-inset))] w-[min(26rem,calc(100%-1.5rem))] overflow-visible border-0 bg-transparent p-0"
    >
      {() => (
        <li role="status" className="relative block">
          {banners.slice(0, MAX_STACKED).map((b, i) => (
            <BannerCard
              key={b.id}
              banner={b}
              index={i}
              waiting={banners.length - 1}
              onOpen={onOpen}
              onAnswer={onAnswer}
              onDismiss={onDismiss}
            />
          ))}
        </li>
      )}
    </ToastRegion>
  );
}

function BannerCard({
  banner,
  index,
  waiting,
  onOpen,
  onAnswer,
  onDismiss,
}: Omit<ArrivalBannersProps, "banners"> & { banner: Banner; index: number; waiting: number }) {
  const [leaving, setLeaving] = useState(false);
  const [held, setHeld] = useState(false);
  const [focused, setFocused] = useState(false);
  const [dragY, setDragY] = useState<number | null>(null);
  const [pageHidden, setPageHidden] = useState(document.hidden);
  const front = index === 0;
  const remaining = useRef(banner.choices ? ASK_MS : SHOW_MS);
  const landedAt = useRef(0);
  const drag = useRef<{ y: number; at: number; dy: number } | null>(null);
  const swiped = useRef(false);
  const paused = !front || held || focused || dragY !== null || pageHidden;

  useLayoutEffect(() => {
    if (front) landedAt.current = performance.now();
  }, [front]);

  useEffect(() => {
    const onVisibility = () => setPageHidden(document.hidden);
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);

  useEffect(() => {
    if (paused || leaving) return;
    const startedAt = performance.now();
    const timer = setTimeout(() => setLeaving(true), remaining.current);
    return () => {
      clearTimeout(timer);
      remaining.current = Math.max(0, remaining.current - (performance.now() - startedAt));
    };
  }, [paused, leaving]);

  useEffect(() => {
    if (!leaving) return;
    const timer = setTimeout(() => onDismiss(banner.id), EXIT_MS);
    return () => clearTimeout(timer);
  }, [leaving, banner.id, onDismiss]);

  /** detail is 0 for keyboard clicks, which target a known button. */
  const tapped = (e: React.MouseEvent) =>
    !leaving &&
    !swiped.current &&
    (e.detail === 0 || performance.now() - landedAt.current > LANDING_MS);

  function endDrag() {
    const d = drag.current;
    drag.current = null;
    if (!d || dragY === null) return;
    const speed = -d.dy / Math.max(1, performance.now() - d.at);
    if (d.dy < -28 || (d.dy < -10 && speed > 0.11)) {
      haptic("light");
      setLeaving(true);
    }
    setDragY(null);
  }

  return (
    <div
      role="group"
      aria-label={`${banner.name}, ${banner.status.label}`}
      inert={!front || leaving}
      data-index={index}
      data-leaving={leaving || undefined}
      onPointerEnter={(e) => e.pointerType === "mouse" && setHeld(true)}
      onPointerLeave={() => setHeld(false)}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      onPointerDown={(e) => {
        swiped.current = false;
        if (e.pointerType !== "mouse" && e.isPrimary) drag.current = { y: e.clientY, at: performance.now(), dy: 0 };
      }}
      onPointerMove={(e) => {
        const d = drag.current;
        if (!d || !e.isPrimary) return;
        const raw = e.clientY - d.y;
        if (!swiped.current && Math.abs(raw) < 6) return;
        if (!swiped.current) {
          swiped.current = true;
          e.currentTarget.setPointerCapture(e.pointerId);
        }
        // Follows the finger up and off; pulls back the other way
        d.dy = raw < 0 ? raw : Math.min(14, Math.sqrt(raw) * 2);
        setDragY(d.dy);
      }}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      style={{
        zIndex: MAX_STACKED - index,
        ...(dragY !== null && { transform: `translateY(${dragY}px)`, transition: "none" }),
      }}
      className={cn(
        "arrival-banner touch-none overflow-hidden rounded-2xl bg-popover text-popover-foreground shadow-(--elevation-overlay) select-none",
        front ? "relative" : "absolute inset-0",
        front && !leaving ? "pointer-events-auto" : "pointer-events-none"
      )}
    >
      <button
        type="button"
        onClick={(e) => {
          if (!tapped(e)) return;
          setLeaving(true);
          onOpen(banner.id);
        }}
        className="absolute inset-0 rounded-2xl outline-none active:bg-(--row-hover) focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset pointer-fine:hover:bg-(--row-hover)"
      >
        <span className="sr-only">Open</span>
      </button>
      <div
        className={cn(
          "pointer-events-none relative grid grid-cols-[2rem_minmax(0,1fr)] gap-x-3 p-3.5 transition-opacity duration-150",
          !front && "opacity-0"
        )}
      >
        <ProjectAvatar name={banner.name} />
        <div className="min-w-0">
          <div className="flex items-center gap-2 text-[13px] leading-[22px] text-muted-foreground">
            <span className="truncate text-[15px] font-semibold text-foreground">{banner.name}</span>
            <span
              className={cn(
                "shrink-0",
                banner.status.tone === "danger" && "font-medium text-destructive",
                banner.status.tone === "warn" && "font-medium text-warning"
              )}
            >
              {banner.status.label}
            </span>
            {front && waiting > 0 && (
              <span className="ml-auto shrink-0 tabular-nums">{waiting} more</span>
            )}
            <button
              type="button"
              aria-label="Dismiss"
              onClick={() => setLeaving(true)}
              className={cn(
                "pointer-events-auto -mr-1 flex size-6 shrink-0 items-center justify-center rounded-full outline-none hover:bg-muted hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 pointer-coarse:sr-only",
                !(front && waiting > 0) && "ml-auto"
              )}
            >
              <X aria-hidden="true" className="size-3.5" />
            </button>
          </div>
          <p className="line-clamp-3 text-[15px] leading-[22px] text-pretty wrap-anywhere">{banner.text}</p>
          {banner.choices && (
            <div className="mt-2.5 flex gap-2">
              {banner.choices.map((c) => (
                <Button
                  key={c}
                  variant={c === banner.recommended ? "default" : "outline"}
                  className="pointer-events-auto h-9 min-w-0 flex-1 px-2 pointer-coarse:h-10"
                  onClick={(e) => {
                    if (!tapped(e)) return;
                    setLeaving(true);
                    onAnswer(banner.id, c);
                  }}
                >
                  <span className="truncate">{c}</span>
                </Button>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
