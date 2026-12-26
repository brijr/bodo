import React, { createContext, useContext } from "react";
import { flushSync } from "react-dom";

/** Data ids mapped to the element that shows them. A changed id is a new arrival. */
export type Arrivals = ReadonlyMap<string, string>;

interface BoardMotionProps {
  /** Everything on the board worth noticing, whether or not it has a row right now. */
  known: Arrivals;
  /** Changing what is being looked at is not an arrival. */
  scope: string;
  /** Called with arrivals that landed where they can't be seen. */
  onMissed: (ids: string[]) => void;
  children: React.ReactNode;
}

interface Box {
  el: HTMLElement;
  top: number;
  left: number;
  width: number;
  height: number;
  opacity: number;
  /** How an open row looked, since closing it empties the element itself. */
  copy?: HTMLElement;
  /** The stack of cards, which is one row whichever card is on top. */
  stack: boolean;
}

interface Snapshot {
  boxes: Map<string, Box>;
  anchor: string[];
}

const MOVE_MS = 380;
const EXIT_MS = 160;
export const FADE_EASING = "cubic-bezier(0.23, 1, 0.32, 1)";
// A spring with no bounce: it eases off the mark as well as into place
const EASING = CSS.supports("transition-timing-function", "linear(0, 1)")
  ? `linear(${Array.from({ length: 33 }, (_, i) => {
      const t = (i / 32) * 9;
      return i === 32 ? 1 : (1 - (1 + t) * Math.exp(-t)).toFixed(4);
    }).join(", ")})`
  : "cubic-bezier(0.4, 0, 0.1, 1)";
const HIGHLIGHT_MS = 5000;
const NONE: ReadonlySet<string> = new Set();

const reducedMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

const LayoutContext = createContext({
  animate: (change: () => void) => change(),
  followStack: (_still?: boolean) => {},
});

/** Runs a state change and glides whatever it moves, instead of letting it jump. */
export const useAnimateLayout = () => useContext(LayoutContext).animate;

/**
 * Call before the board changes the card on top of the stack for you, to see the next one from its start.
 * With true nothing glides, which is for a key.
 */
export const useFollowStack = () => useContext(LayoutContext).followStack;

/** Where layout puts an element in the viewport, leaving out motion already in flight. */
function measure(el: HTMLElement): Box {
  const rect = el.getBoundingClientRect();
  const style = getComputedStyle(el);
  const flight = style.transform === "none" ? 0 : new DOMMatrixReadOnly(style.transform).m42;
  return {
    el,
    top: rect.top - flight,
    left: rect.left,
    width: rect.width,
    height: rect.height,
    opacity: Number(style.opacity),
    copy: el.hasAttribute("data-open") ? (el.cloneNode(true) as HTMLElement) : undefined,
    stack: el.hasAttribute("data-stack"),
  };
}

/** The boxes from before, with the stack under the name it has now, and whether another card is on top of it. */
function sameStack(before: Map<string, Box>, after: Map<string, Box>): { before: Map<string, Box>; turned: boolean } {
  const [was, now] = [before, after].map((boxes) => [...boxes].find(([, b]) => b.stack)?.[0]);
  if (!was || !now || was === now) return { before, turned: false };
  return { before: new Map([...before].map(([id, b]) => [id === was ? now : id, b])), turned: true };
}

/** Scrolls up to where the stack starts, if that is out of sight. */
export function showStackStart(behavior: ScrollBehavior = "instant") {
  const el = document.querySelector<HTMLElement>("[data-stack]");
  if (!el) return;
  const above = measure(el).top - parseFloat(getComputedStyle(el).scrollMarginTop);
  if (above < 0) window.scrollBy({ top: above, behavior });
}

/** Whether the stack is what you were looking at. After something you did yourself, any of it is enough. */
const inSight = (before: Map<string, Box>, yours: boolean) =>
  [...before.values()].some(({ stack, top, height }) => {
    const [from, to] = yours ? [0, innerHeight] : [innerHeight / 2, innerHeight / 2];
    return stack && top < to && top + height > from;
  });

const onScreen = (top: number, height: number) => top + height > -80 && top < innerHeight + 80;

/** Where the page stops being readable: a phone's tab bar covers the end of it. */
export const pageBottom = () =>
  innerHeight - (document.querySelector(".bodo-tabs")?.getBoundingClientRect().height ?? 0);

/** The rows that kept their order. The rest would cross them, so they fade across instead. */
function keptOrder(before: string[], after: string[]): Set<string> {
  const rank = new Map(after.map((id, i) => [id, i]));
  const ids = before.filter((id) => rank.has(id));
  const best: number[] = [];
  const prev: number[] = [];
  let last = -1;
  ids.forEach((id, i) => {
    best[i] = 1;
    prev[i] = -1;
    for (let j = 0; j < i; j++) {
      if (rank.get(ids[j]!)! < rank.get(id)! && best[j]! + 1 > best[i]!) {
        best[i] = best[j]! + 1;
        prev[i] = j;
      }
    }
    if (last < 0 || best[i]! > best[last]!) last = i;
  });
  const kept = new Set<string>();
  for (let i = last; i >= 0; i = prev[i]!) kept.add(ids[i]!);
  return kept;
}

/**
 * Moves the board as one piece: a new row slides in together with everything it
 * pushes down, and a removed row fades while the rest closes the gap. Rows opt
 * in with data-motion and must not be nested. A class because only
 * getSnapshotBeforeUpdate sees the page as it was just before React changes it.
 */
export class BoardMotion extends React.Component<BoardMotionProps> {
  private root = React.createRef<HTMLDivElement>();
  private unseen = new Set<string>();
  private following = false;
  private still = false;

  private measureAll(): Map<string, Box> {
    const out = new Map<string, Box>();
    for (const el of this.root.current?.querySelectorAll<HTMLElement>("[data-motion]") ?? []) {
      // Nothing in the tab that isn't showing
      if (el.offsetParent) out.set(el.dataset.motion!, measure(el));
    }
    return out;
  }

  override componentDidMount() {
    document.addEventListener("visibilitychange", this.onVisibility);
  }

  override componentWillUnmount() {
    document.removeEventListener("visibilitychange", this.onVisibility);
  }

  private onVisibility = () => {
    if (document.hidden) return;
    const els = this.measureAll();
    for (const id of this.unseen) highlight(els.get(id)?.el);
    this.unseen.clear();
  };

  private animateLayout = (change: () => void) => {
    const boxes = this.measureAll();
    flushSync(change);
    const { before, turned } = sameStack(boxes, this.measureAll());
    if (turned && inSight(before, true)) showStackStart();
    this.play(before, this.measureAll(), NONE);
  };

  private motion = {
    animate: this.animateLayout,
    followStack: (still = false) => {
      this.following = true;
      this.still = still;
    },
  };

  override getSnapshotBeforeUpdate(): Snapshot {
    const boxes = this.measureAll();
    // Hold the page still around a field being typed in, or wherever it is scrolled to
    const active = document.activeElement;
    const typingIn =
      active instanceof HTMLElement && /^(INPUT|TEXTAREA)$/.test(active.tagName)
        ? active.closest<HTMLElement>("[data-motion]")?.dataset.motion
        : undefined;
    const anchor = typingIn
      ? [typingIn]
      : scrollY > 8
        ? [...boxes].filter(([, b]) => b.top >= 0 && b.top < innerHeight).map(([id]) => id)
        : [];
    return { boxes, anchor };
  }

  override componentDidUpdate(prev: BoardMotionProps, _state: unknown, { boxes, anchor: anchors }: Snapshot) {
    const { following, still } = this;
    this.following = this.still = false;
    if (prev.scope !== this.props.scope) return;

    let after = this.measureAll();
    const { before, turned } = sameStack(boxes, after);
    const arrived = new Set<string>();
    if (prev.known !== this.props.known) {
      for (const [key, id] of this.props.known) if (!prev.known.has(key)) arrived.add(id);
    }

    // The first row that is still above the one that followed it didn't change
    // places itself, so any shift came from something above it.
    const held = anchors.filter((id) => after.has(id));
    const anchor = held.find(
      (id, i) => i === held.length - 1 || after.get(id)!.top < after.get(held[i + 1]!)!.top
    );
    if (turned && inSight(before, following)) {
      showStackStart();
      after = this.measureAll();
    } else if (anchor) {
      const shift = after.get(anchor)!.top - before.get(anchor)!.top;
      if (Math.abs(shift) > 0.1) {
        window.scrollBy({ top: shift, behavior: "instant" });
        after = this.measureAll();
      }
    }

    if (!still) this.play(before, after, arrived);

    // A post open as a page hides the board, wherever its rows are
    const covered = document.querySelector("[data-post-page]") !== null;
    const missed: string[] = [];
    for (const id of arrived) {
      const box = after.get(id);
      if (document.hidden) this.unseen.add(id);
      else highlight(box?.el);
      const visible = !covered && box && box.top >= -4 && box.top + Math.min(box.height, 48) <= pageBottom();
      if (!visible) missed.push(id);
    }
    if (missed.length > 0) this.props.onMissed(missed);
  }

  private play(
    before: Map<string, Box>,
    after: Map<string, Box>,
    arrived: ReadonlySet<string>
  ) {
    const still = reducedMotion();
    const order = [...after.keys()];
    const kept = keptOrder([...before.keys()], order);

    // Bottom up, so an entering row knows how far the row below it is travelling
    let travel = 0;
    for (const id of order.reverse()) {
      const { el, top, height, stack } = after.get(id)!;
      const was = before.get(id);

      if (was && kept.has(id)) {
        travel = was.top - top;
        const grew = height - was.height;
        if (stack) {
          // Its edges come along, and it moves its own cards
          if (was.stack && Math.abs(grew) > 1 && !still) {
            glide(el, { "--stack-grow": `${grew}px` }, { "--stack-grow": "0px" });
          }
        } else if (grew > 1 && !still && onScreen(top, height)) {
          // Uncover the new part as the rows below make way
          glide(el, { "--clip-bottom": `${grew}px` }, { "--clip-bottom": "0px" });
        } else if (grew < -24 && was.copy) {
          fadeOut({ ...was, el: was.copy }, height);
        }
        if (Math.abs(travel) < 0.1 || still) continue;
        if (!onScreen(top, height) && !onScreen(was.top, was.height)) continue;
        glide(el, { transform: `translateY(${travel}px)` }, { transform: "translateY(0)" });
        continue;
      }

      if (was) fadeOut(was);
      if (!onScreen(top, height)) continue;
      // Anything that isn't sliding in rises into place once the space is mostly clear
      const slides = arrived.has(id) && !still && travel < 0;
      if (slides || still) el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 180, easing: FADE_EASING });
      else {
        el.animate(
          [
            { opacity: 0, transform: "translateY(10px)" },
            { opacity: 1, transform: "translateY(0)" },
          ],
          { duration: 260, delay: 110, easing: FADE_EASING, fill: "backwards" }
        );
      }
      if (slides) {
        // Out from under whatever is above, in step with the rows below
        glide(
          el,
          { transform: `translateY(${travel}px)`, "--clip-top": `${-travel}px` },
          { transform: "translateY(0)", "--clip-top": "0px" }
        );
      }
    }

    for (const [id, box] of before) if (!after.has(id)) fadeOut(box, 0, still ? 0 : -8);
  }

  override render() {
    return (
      <LayoutContext.Provider value={this.motion}>
        <div ref={this.root}>{this.props.children}</div>
      </LayoutContext.Provider>
    );
  }
}

/** Additive, so a change mid-glide adds to the one under way instead of restarting it. */
function glide(el: HTMLElement, from: Keyframe, to: Keyframe) {
  el.animate([from, to], { duration: MOVE_MS, easing: EASING, composite: "add" });
}

/** Leaves a fading copy where a row was. Fixed, so it can't affect the page's layout. */
function fadeOut({ el, top, left, width, height, opacity }: Box, from = 0, rise = 0) {
  if (!onScreen(top, height) || opacity === 0) return;
  const ghost = el.cloneNode(true) as HTMLElement;
  for (const node of [ghost, ...ghost.querySelectorAll<HTMLElement>("*")]) {
    node.removeAttribute("id");
    node.removeAttribute("data-motion");
    node.removeAttribute("data-nav-item");
  }
  ghost.dataset.ghost = "";
  ghost.inert = true;
  ghost.setAttribute("aria-hidden", "true");
  Object.assign(ghost.style, {
    position: "fixed",
    top: `${top}px`,
    left: `${left}px`,
    width: `${width}px`,
    height: `${height}px`,
    margin: "0",
    pointerEvents: "none",
    clipPath: from ? `inset(${from}px 0 0)` : "",
  });
  document.body.append(ghost);
  ghost
    .animate([{ opacity, transform: "translateY(0)" }, { opacity: 0, transform: `translateY(${rise}px)` }], { duration: EXIT_MS, easing: FADE_EASING, fill: "forwards" })
    .finished.finally(() => ghost.remove());
}

function highlight(el: HTMLElement | undefined) {
  if (!el?.hasAttribute("data-highlight")) return;
  const tint = "color-mix(in oklab, var(--success) 14%, transparent)";
  el.animate(
    [{ backgroundColor: tint }, { backgroundColor: tint, offset: 0.6 }, {}],
    { duration: HIGHLIGHT_MS, easing: FADE_EASING }
  );
}
