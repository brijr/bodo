import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, XIcon } from "lucide-react";
import { Dialog, DialogContent, DialogOverlay, DialogTitle } from "./ui/dialog";
import { cn } from "cn";
import type { PostImage } from "../../shared/types";
import { haptic } from "../haptics";

const src = (image: PostImage) => `/api/images/${image.id}`;

// Screenshots are often far taller or wider than a card; past these they are cropped, from the top
const fit = (image: PostImage, min: number, max: number) =>
  Math.min(max, Math.max(min, image.width / image.height));

const frame =
  "relative block shrink-0 overflow-hidden rounded-lg bg-muted outline-none transition-transform duration-(--duration-state) ease-(--easing-state) active:scale-[0.98] focus-visible:ring-3 focus-visible:ring-ring/50 " +
  // A hairline inside the edge, so a white screenshot doesn't melt into a white card
  "after:pointer-events-none after:absolute after:inset-0 after:rounded-[inherit] after:ring-1 after:ring-black/10 after:ring-inset dark:after:ring-white/10";

/**
 * Pictures on a post. One shows at its own shape; several sit in a row you swipe through, like a
 * thread. Tapping one opens them full screen.
 */
export function Gallery({
  images,
  className,
  bleed,
  compact = false,
}: {
  images: PostImage[];
  className?: string;
  /** Classes that let a row of several run out to the card's edges, e.g. `-mx-4 px-4 scroll-px-4`. */
  bleed?: string;
  /** Smaller, for a post in a list. */
  compact?: boolean;
}) {
  const [viewing, setViewing] = useState<number | null>(null);
  const strip = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ start: true, end: true });

  const measure = useCallback(() => {
    const el = strip.current;
    if (!el) return;
    setEdges({ start: el.scrollLeft < 4, end: el.scrollLeft + el.clientWidth > el.scrollWidth - 4 });
  }, []);
  useLayoutEffect(measure, [measure, images.length]);
  useEffect(() => {
    const el = strip.current;
    if (!el) return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [measure]);

  if (images.length === 0) return null;
  const open = (i: number) => (e: React.MouseEvent) => {
    e.stopPropagation();
    setViewing(i);
  };
  const page = (dir: 1 | -1) => {
    const el = strip.current;
    if (!el) return;
    const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
    el.scrollBy({ left: dir * el.clientWidth * 0.8, behavior: reduced ? "instant" : "smooth" });
  };

  const lone = images.length === 1 ? images[0]! : null;

  return (
    <div
      data-gallery=""
      // Inside an opened card, a tap elsewhere closes it; a tap here never does
      className={cn("group/gallery pointer-events-auto relative", className)}
    >
      {lone ? (
        <button
          type="button"
          aria-label="Open image"
          onClick={open(0)}
          className={frame}
          style={{
            aspectRatio: fit(lone, 0.6, 2.4),
            width: `min(100%, ${Math.round(Math.min(lone.width, (compact ? 200 : 360) * fit(lone, 0.6, 2.4)))}px)`,
          }}
        >
          <img
            src={src(lone)}
            alt=""
            width={lone.width}
            height={lone.height}
            loading="lazy"
            decoding="async"
            className="size-full object-cover object-top"
          />
        </button>
      ) : (
        <>
          <div
            ref={strip}
            onScroll={measure}
            className={cn(
              "flex gap-2 overflow-x-auto overscroll-x-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
              bleed
            )}
          >
            {images.map((image, i) => (
              <button
                key={image.id}
                type="button"
                aria-label={`Open image ${i + 1} of ${images.length}`}
                onClick={open(i)}
                className={cn(frame, compact ? "h-36 sm:h-40" : "h-44 sm:h-60")}
                style={{ aspectRatio: fit(image, 0.56, 1.8) }}
              >
                <img
                  src={src(image)}
                  alt=""
                  width={image.width}
                  height={image.height}
                  loading="lazy"
                  decoding="async"
                  className="size-full object-cover object-top"
                />
              </button>
            ))}
          </div>
          {/* Phones swipe; a mouse gets arrows */}
          {(["start", "end"] as const).map((side) =>
            edges[side] ? null : (
              <button
                key={side}
                type="button"
                tabIndex={-1}
                aria-hidden="true"
                onClick={(e) => {
                  e.stopPropagation();
                  page(side === "start" ? -1 : 1);
                }}
                className={cn(
                  "absolute top-1/2 hidden size-8 -translate-y-1/2 items-center justify-center rounded-full bg-background/90 text-foreground opacity-0 ring-1 ring-border backdrop-blur-sm transition-[scale,opacity] duration-(--duration-state) ease-(--easing-state) active:scale-[0.95] group-hover/gallery:opacity-100 pointer-fine:flex",
                  side === "start" ? "left-2" : "right-2"
                )}
              >
                {side === "start" ? <ChevronLeft className="size-4" /> : <ChevronRight className="size-4" />}
              </button>
            )
          )}
        </>
      )}
      <Viewer images={images} start={viewing} onClose={() => setViewing(null)} />
    </div>
  );
}

/** The pictures full screen: swipe or use the arrow keys between them. */
function Viewer({ images, start, onClose }: { images: PostImage[]; start: number | null; onClose: () => void }) {
  const track = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState(0);
  const [dragY, setDragY] = useState(0);
  const drag = useRef({ active: false, locked: false, startX: 0, startY: 0, lastY: 0, lockTime: 0 });

  // Open on the one that was tapped, without sliding there
  const placed = useCallback(
    (el: HTMLDivElement | null) => {
      track.current = el;
      if (el && start !== null) {
        el.scrollLeft = start * el.clientWidth;
        setAt(start);
      }
    },
    [start]
  );

  const go = (i: number, instant = false) => {
    const el = track.current;
    if (!el) return;
    const next = Math.max(0, Math.min(images.length - 1, i));
    const reduced = instant || matchMedia("(prefers-reduced-motion: reduce)").matches;
    el.scrollTo({ left: next * el.clientWidth, behavior: reduced ? "instant" : "smooth" });
  };

  const onTouchStart = (e: React.TouchEvent) => {
    if (e.touches.length !== 1) return;
    const t = e.touches[0]!;
    drag.current = { active: true, locked: false, startX: t.clientX, startY: t.clientY, lastY: 0, lockTime: 0 };
  };

  const onTouchMove = (e: React.TouchEvent) => {
    const st = drag.current;
    if (!st.active) return;
    if (e.touches.length !== 1) {
      st.active = false;
      st.locked = false;
      st.lastY = 0;
      setDragY(0);
      return;
    }
    const t = e.touches[0]!;
    const dx = t.clientX - st.startX;
    const dy = t.clientY - st.startY;
    if (!st.locked) {
      if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
      if (dy <= 0 || dy < Math.abs(dx) * 1.4) {
        st.active = false;
        return;
      }
      st.locked = true;
      st.lockTime = performance.now();
    }
    const nextY = dy >= 0 ? dy : -Math.min(18, Math.sqrt(-dy) * 2.2);
    st.lastY = nextY;
    setDragY(nextY);
  };

  const finishDrag = () => {
    const st = drag.current;
    if (!st.active) return;
    const elapsed = Math.max(1, performance.now() - st.lockTime);
    const velocity = st.locked ? st.lastY / elapsed : 0;
    const shouldClose = st.locked && (st.lastY >= 90 || (st.lastY >= 32 && velocity > 0.11));
    st.active = false;
    st.locked = false;
    st.lastY = 0;
    setDragY(0);
    if (shouldClose) {
      haptic("light");
      onClose();
    }
  };

  const many = images.length > 1;
  const control =
    "flex size-10 items-center justify-center rounded-full bg-white/10 text-white outline-none backdrop-blur-sm transition-[scale,background-color,opacity] duration-(--duration-state) ease-(--easing-state) hover:bg-white/20 active:scale-[0.97] focus-visible:ring-3 focus-visible:ring-white/50";
  const backdropOpacity = dragY > 0 ? Math.max(0.25, 1 - dragY / 320) : 1;

  return (
    <Dialog open={start !== null} onOpenChange={(next) => !next && onClose()}>
      <DialogContent
        showCloseButton={false}
        mobileSheet={false}
        overlay={
          <DialogOverlay
            className="bg-black/95"
            style={dragY > 0 ? { opacity: backdropOpacity, transition: "none" } : undefined}
          />
        }
        onKeyDown={(e) => {
          if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
            e.preventDefault();
            go(at + (e.key === "ArrowRight" ? 1 : -1), true);
          }
        }}
        className="top-0 left-0 block size-full max-h-none max-w-none translate-x-0 translate-y-0 overflow-hidden rounded-none bg-transparent p-0 text-white shadow-none sm:max-w-none"
      >
        <DialogTitle className="sr-only">{many ? `Image ${at + 1} of ${images.length}` : "Image"}</DialogTitle>
        <div
          ref={placed}
          onTouchStart={onTouchStart}
          onTouchMove={onTouchMove}
          onTouchEnd={finishDrag}
          onTouchCancel={finishDrag}
          onScroll={(e) => {
            const el = e.currentTarget;
            setAt(Math.round(el.scrollLeft / el.clientWidth));
          }}
          style={
            dragY !== 0
              ? {
                  transform: `translate3d(0, ${dragY}px, 0) scale(${dragY > 0 ? Math.max(0.88, 1 - dragY / 1200) : 1})`,
                }
              : undefined
          }
          className={cn(
            "flex size-full snap-x snap-mandatory overflow-x-auto overscroll-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
            dragY === 0 && "transition-transform duration-(--duration-overlay) ease-(--easing-enter) motion-reduce:transition-none"
          )}
        >
          {images.map((image, i) => (
            <div
              key={image.id}
              // A tap beside the picture closes it
              onClick={(e) => e.target === e.currentTarget && onClose()}
              className="flex size-full shrink-0 snap-center items-center justify-center pt-16 pr-[max(0.5rem,env(safe-area-inset-right))] pb-[max(4rem,env(safe-area-inset-bottom))] pl-[max(0.5rem,env(safe-area-inset-left))] sm:px-16"
            >
              <img
                src={src(image)}
                alt={many ? `Image ${i + 1} of ${images.length}` : "Image"}
                width={image.width}
                height={image.height}
                decoding="async"
                className="max-h-full w-auto max-w-full rounded-md object-contain -outline-offset-1 outline-1 outline-white/12"
              />
            </div>
          ))}
        </div>
        <div className="pointer-events-none absolute inset-x-0 top-0 flex items-center justify-between p-3 pt-[max(0.75rem,env(safe-area-inset-top))]">
          <span className="pl-2 text-[15px] tabular-nums text-white/80">{many && `${at + 1} / ${images.length}`}</span>
          <button type="button" aria-label="Close" onClick={onClose} className={cn(control, "pointer-events-auto")}>
            <XIcon className="size-5" />
          </button>
        </div>
        {many && (
          <>
            <button
              type="button"
              aria-label="Previous image"
              disabled={at === 0}
              onClick={() => go(at - 1)}
              className={cn(control, "absolute top-1/2 left-3 hidden -translate-y-1/2 disabled:opacity-0 pointer-fine:flex")}
            >
              <ChevronLeft className="size-5" />
            </button>
            <button
              type="button"
              aria-label="Next image"
              disabled={at === images.length - 1}
              onClick={() => go(at + 1)}
              className={cn(control, "absolute top-1/2 right-3 hidden -translate-y-1/2 disabled:opacity-0 pointer-fine:flex")}
            >
              <ChevronRight className="size-5" />
            </button>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
