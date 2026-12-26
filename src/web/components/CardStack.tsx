import React, { useEffect, useLayoutEffect, useRef } from "react";
import { cn } from "cn";
import type { Card } from "../cards";
import { FADE_EASING } from "./BoardMotion";

/** How the next card gets to the top: moved on to or back to, brought there, up from under one that left, or at once. */
export type Move = 1 | -1 | "show" | "leave" | "still";

interface CardStackProps {
  top: Card;
  /** The next one first. */
  under: Card[];
  /** Moved past, the last one last. */
  passed: Card[];
  /** What the next change of the top card is. Goes back to "leave", as nobody announces that. */
  move: React.RefObject<Move>;
  onTurn: (by: 1 | -1) => void;
  onSpread: () => void;
  children: (item: Card) => React.ReactNode;
}

/** Cards rendered under the top one: two edges, and a third to take the place of the second. */
const UNDER = 3;
/** Rendered past it: the last one, and one more while it is still on its way out. */
const PASSED = 2;
/** How quick the cards settle, per second. All but there in a quarter of one. */
const SPRING = 24;
/** Part of the way over at which letting go turns the card. */
const TURN_AT = 0.35;
/** How much further it counts as for the speed it has, in seconds. */
const CARRY = 0.1;
/** Faster than this it turns from anywhere, in cards per second. */
const FLICK = 2;
/** A drag that starts this close to a side of the screen is for iOS, which goes back and forward with it. */
const SCREEN_EDGE = 24;
const LEAVE_MS = 200;
const RISE = 20;

const reducedMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Follows less the further you pull, where there is no card to turn to. */
const resist = (pull: number) => (pull * 0.3) / (1 + Math.abs(pull));

/** Whether a drag from here is for the thing it starts in: a text box, or something that scrolls sideways itself. */
function hasOwnDrag(target: Element, root: Element): boolean {
  if (target.closest("input, textarea, select")) return true;
  for (let el: Element | null = target; el && el !== root; el = el.parentElement) {
    if (el.scrollWidth > el.clientWidth + 1 && /auto|scroll/.test(getComputedStyle(el).overflowX)) return true;
  }
  return false;
}

/** Leaves the answered card fading for a moment as it lifts off. */
function liftOff(card: HTMLElement, stack: HTMLElement) {
  for (const el of [card, ...card.querySelectorAll<HTMLElement>("[data-choice], [data-reply]")]) {
    for (const name of ["data-nav-item", "data-choice", "data-reply"]) el.removeAttribute(name);
  }
  card.inert = true;
  card.setAttribute("aria-hidden", "true");
  card.dataset.ghost = "";
  Object.assign(card.style, { position: "absolute", inset: "0 0 auto", zIndex: "20", pointerEvents: "none" });
  card.style.setProperty("--stack-grow", "0px");
  stack.append(card);
  const from = Number(card.style.opacity || 1);
  const to = reducedMotion() ? "none" : `translateY(-${RISE}px)`;
  card
    .animate([{ opacity: from }, { opacity: 0, transform: to }], { duration: LEAVE_MS, easing: FADE_EASING, fill: "forwards" })
    .finished.finally(() => card.remove());
}

/** The cards on top of each other. Swiping looks through them and answers nothing. */
export function CardStack({ top, under, passed, move, onTurn, onSpread, children }: CardStackProps) {
  const root = useRef<HTMLDivElement>(null);
  const els = useRef(new Map<string, HTMLDivElement>());
  const last = useRef<{ id: string; el: HTMLElement } | null>(null);
  /** Where the cards are, in cards: 1 is a whole card further on than at rest, -1 one back. */
  const at = useRef(0);
  const speed = useRef(0);
  const frame = useRef(0);
  /** A card lifts off, or drops back in from above. Moving on and back goes sideways. */
  const lifting = useRef<"off" | "back" | null>(null);
  /** How far a card goes to be out of the way. */
  const way = useRef({ by: 1, fades: false });
  const swipedAt = useRef(-Infinity);
  const letGo = useRef<(() => void) | null>(null);

  const past = passed.slice(-PASSED);
  const cards = [...past, top, ...under.slice(0, UNDER)];
  const latest = useRef({ cards, first: past.length, onTurn });
  latest.current = { cards, first: past.length, onTurn };

  /** Off a phone's screen, or its own width and fading where there is room beside it. */
  function measure() {
    const { left, right, width } = root.current!.getBoundingClientRect();
    way.current = left > 40 ? { by: width, fades: true } : { by: right + 8, fades: false };
  }

  function place() {
    const { cards, first } = latest.current;
    const { by, fades } = way.current;
    cards.forEach((card, i) => {
      const el = els.current.get(card.id);
      if (!el) return;
      let depth = i - first - at.current;
      let x = Math.min(0, depth) * by;
      // Nothing before it to come in over it, so it gives a little
      if (i === 0 && first === 0 && depth > 0 && !lifting.current) [x, depth] = [depth * by, 0];
      const over = Math.max(0, -depth);
      const drops = lifting.current === "back" && i === first && over > 0;
      depth = Math.max(0, depth);
      const { style } = el;
      style.zIndex = String(10 - i);
      style.display = (over >= 1 && !drops) || (lifting.current && i < first) ? "none" : "";
      style.visibility = depth >= UNDER ? "hidden" : "";
      style.transform = drops ? `translateY(${-RISE * over}px)` : x ? `translateX(${x}px)` : "";
      style.opacity = drops ? String(1 - over) : fades && over > 0.5 ? String(2 - 2 * over) : "";
      // The ones to the side keep their own height
      style.setProperty("--stack-grow", i < first ? "0px" : "");
      const [surface, body] = el.children as unknown as [HTMLElement, HTMLElement | undefined];
      surface.style.setProperty("--depth", String(Math.min(depth, 2)));
      if (!body) return;
      body.style.setProperty("--depth", String(depth));
      body.style.visibility = depth >= 1 ? "hidden" : "";
      // Shows as soon as the one over it moves aside, but waits for one that fades as it lifts off
      const shown = Math.max(0, 1 - depth);
      body.style.opacity = shown < 1 ? String(lifting.current ? shown ** 3 : Math.min(1, shown * 8)) : "";
    });
  }

  /** Brings the cards to rest from wherever they are, at the speed they have. */
  function settle() {
    cancelAnimationFrame(frame.current);
    measure();
    const from = at.current;
    const push = speed.current + SPRING * from;
    const rest = () => {
      at.current = speed.current = 0;
      lifting.current = null;
      place();
    };
    if (reducedMotion() || document.hidden || (from === 0 && speed.current === 0)) return rest();
    let began = 0;
    const step = (now: number) => {
      began ||= now - 8;
      const t = (now - began) / 1000;
      const decay = Math.exp(-SPRING * t);
      const next = (from + push * t) * decay;
      if (Math.abs(next) < 0.002 || next * from < 0) return rest();
      at.current = next;
      speed.current = (push - SPRING * (from + push * t)) * decay;
      place();
      frame.current = requestAnimationFrame(step);
    };
    place();
    frame.current = requestAnimationFrame(step);
  }

  useLayoutEffect(() => {
    const was = last.current;
    const how = move.current;
    move.current = "leave";
    const el = els.current.get(top.id)!;
    last.current = { id: top.id, el };
    if (!was || was.id === top.id) return place();

    // A finger still down held on to the card that was there
    if (typeof how !== "number") letGo.current?.();
    if (how === "still") {
      at.current = speed.current = 0;
      return settle();
    }
    // The same picture, seen from the card that is on top now
    at.current -= how === "show" ? -1 : how === "leave" ? 1 : how;
    lifting.current = how === "show" ? "back" : how === "leave" ? "off" : null;
    if (how === "leave" && !was.el.isConnected) liftOff(was.el, root.current!);
    if (how === "show" && reducedMotion()) el.animate([{ opacity: 0 }, { opacity: 1 }], LEAVE_MS);
    settle();
  });
  useEffect(() => () => (cancelAnimationFrame(frame.current), letGo.current?.()), []);
  useEffect(() => {
    addEventListener("resize", place);
    return () => removeEventListener("resize", place);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const onTouchStart = (e: React.TouchEvent) => {
    letGo.current?.();
    swipedAt.current = -Infinity;
    const target = e.target as HTMLElement;
    if (e.touches.length !== 1 || hasOwnDrag(target, root.current!)) return;
    const { clientX: startX, clientY: startY } = e.touches[0]!;
    if (startX < SCREEN_EDGE || startX > innerWidth - SCREEN_EDGE) return;
    let held: { x: number; at: number } | null = null;
    let trail: Array<{ x: number; t: number }> = [];

    const onMove = (ev: TouchEvent) => {
      if (ev.touches.length !== 1) return stop();
      const { clientX: x, clientY: y } = ev.touches[0]!;
      if (!held) {
        const [dx, dy] = [Math.abs(x - startX), Math.abs(y - startY)];
        if (dx < 8 && dy < 8) return;
        if (dx < dy * 1.5) return stop();
        // From here it follows the finger, also if it was still moving
        cancelAnimationFrame(frame.current);
        measure();
        lifting.current = null;
        held = { x, at: at.current };
      }
      trail = [...trail.filter((p) => ev.timeStamp - p.t < 80), { x, t: ev.timeStamp }];
      const { cards, first } = latest.current;
      const pull = held.at - (x - held.x) / way.current.by;
      const free = pull > 0 ? cards.length > first + 1 : first > 0;
      at.current = free ? Math.max(Math.min(-1, held.at), Math.min(1, pull)) : resist(pull);
      place();
    };
    const stop = (ev?: TouchEvent) => {
      letGo.current = null;
      target.removeEventListener("touchmove", onMove);
      target.removeEventListener("touchend", stop);
      target.removeEventListener("touchcancel", stop);
      if (!held) return;
      swipedAt.current = performance.now();
      const oldest = trail[0];
      const newest = trail.at(-1);
      const moving = ev?.type === "touchend" && oldest && newest && ev.timeStamp - newest.t < 80 && newest.t > oldest.t;
      speed.current = moving ? (-1000 * (newest.x - oldest.x)) / (newest.t - oldest.t) / way.current.by : 0;
      const lands = at.current + speed.current * CARRY;
      const goes = Math.abs(speed.current) > FLICK ? speed.current : Math.abs(lands) > TURN_AT ? lands : 0;
      const by = goes > 0 ? 1 : -1;
      const { cards, first, onTurn } = latest.current;
      // Not for a flick that takes back the drag it came at the end of
      if (goes && ev?.type === "touchend" && cards[first + by] && (at.current - held.at) * by > 0) onTurn(by);
      else settle();
    };
    // On what was touched, since it hears the end of it even if its card goes meanwhile
    target.addEventListener("touchmove", onMove, { passive: true });
    target.addEventListener("touchend", stop);
    target.addEventListener("touchcancel", stop);
    letGo.current = () => stop();
  };

  return (
    <div
      ref={root}
      data-motion={`n:${top.id}`}
      data-stack=""
      onTouchStart={onTouchStart}
      onClickCapture={(e) => {
        // The end of a swipe is not a tap on where it ended
        if (e.timeStamp - swipedAt.current > 400) return;
        e.preventDefault();
        e.stopPropagation();
      }}
      className={cn("relative isolate sm:-mx-3", under.length + passed.length > 0 ? "mb-9" : "mb-5")}
    >
      {cards.map((item, i) => {
        const place = i - past.length;
        const onTop = place === 0;
        return (
          <div
            // One left for later lifts off like an answered one, and is under the others from then on
            key={`${item.id} ${item.state === "todo"}`}
            ref={(el) => void (el ? els.current.set(item.id, el) : els.current.delete(item.id))}
            {...(onTop ? { "data-nav-item": "", tabIndex: -1 } : { inert: true, "aria-hidden": true })}
            className={cn(
              "rounded-2xl outline-none focus-visible:ring-2 focus-visible:ring-ring",
              onTop ? "relative" : place > 0 ? "absolute inset-0" : "absolute inset-x-0 top-0"
            )}
          >
            <div className="stack-surface" />
            {place <= 1 && (
              <div className={cn("stack-body overflow-clip rounded-2xl p-3", place > 0 && "h-full")}>{children(item)}</div>
            )}
          </div>
        );
      })}
      {under.length > 0 && (
        // For a finger or a mouse. The button above does the same
        <button
          type="button"
          tabIndex={-1}
          aria-hidden="true"
          onClick={onSpread}
          className="absolute inset-x-0 top-full h-8 cursor-pointer"
        />
      )}
    </div>
  );
}
