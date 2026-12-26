import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { ChevronLeft } from "lucide-react";
import { Drawer, DrawerBackdrop, DrawerClose, DrawerContent, DrawerOutlet, DrawerTitle } from "@ui-sdk/react/drawer";
import { keepsHistory, useEdgeOverRows } from "../back";

interface PostPageProps {
  open: boolean;
  onClose: () => void;
  title: string;
  /** Beside the title, such as a link to T3. */
  action?: React.ReactNode;
  /** Stays at the bottom while the post scrolls. */
  reply?: React.ReactNode;
  /** Goes up with each reply sent from here, which is then scrolled to. */
  sent?: number;
  children: React.ReactNode;
}

/** The part of the app a page slides over. */
export const BEHIND_PAGE = "behind-page";

const CLOSE = "bodo:close-post";

/** Closes the post that is open, if there is one, and then does the rest. */
export function closePost(then: () => void): boolean {
  if (!document.querySelector("[data-post-page][data-open]")) return false;
  if (history.state?.post) {
    window.addEventListener("popstate", () => setTimeout(then), { once: true });
    history.back();
  } else {
    flushSync(() => window.dispatchEvent(new Event(CLOSE)));
    setTimeout(then);
  }
  return true;
}

const BACK = matchMedia("(prefers-reduced-motion: reduce)").matches ? undefined : { translate: ["0px", "-28vw"] };

/** Hands the drawer an element that is already on the page, to move in step with the drawer. */
function Behind({ ref }: { ref?: React.Ref<HTMLElement> }) {
  const latest = useRef(ref);
  latest.current = ref;
  useLayoutEffect(() => {
    const set = latest.current;
    const el = document.getElementById(BEHIND_PAGE);
    if (typeof set !== "function" || !el) return;
    const cleanup = set(el);
    return () => (typeof cleanup === "function" ? cleanup() : void set(null));
  }, []);
  return null;
}

/**
 * A post as its own page on a phone. It slides in over the board, which stays where it was
 * scrolled to; a swipe, the back button or the browser's own back closes it.
 */
export function PostPage({ open, onClose, title, action, reply, sent = 0, children }: PostPageProps) {
  const scroller = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  // A drawer that is open from the start is simply there; opened a moment later, it slides in
  const [shown, setShown] = useState(false);
  useLayoutEffect(() => setShown(open), [open]);
  useEdgeOverRows(shown, scroller);

  useEffect(() => {
    if (!open) return;
    if (!keepsHistory()) {
      const onClose = () => close.current();
      window.addEventListener(CLOSE, onClose);
      return () => window.removeEventListener(CLOSE, onClose);
    }
    // The board holds its own scroll position while this covers it
    history.scrollRestoration = "manual";
    history.pushState({ post: true }, "");
    let left = false;
    const onPop = () => {
      left = true;
      history.scrollRestoration = "auto";
      close.current();
    };
    window.addEventListener("popstate", onPop);
    return () => {
      window.removeEventListener("popstate", onPop);
      if (left) return;
      window.addEventListener("popstate", () => (history.scrollRestoration = "auto"), { once: true });
      history.back();
    };
  }, [open]);

  // Your reply lands at the end, once the board has it
  useEffect(() => {
    const el = scroller.current;
    if (!sent || !el?.firstElementChild) return;
    const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
    const toEnd = () => el.scrollTo({ top: el.scrollHeight, behavior: still ? "instant" : "smooth" });
    const observer = new ResizeObserver(toEnd);
    observer.observe(el.firstElementChild);
    const done = setTimeout(() => observer.disconnect(), 4000);
    return () => {
      clearTimeout(done);
      observer.disconnect();
    };
  }, [sent]);

  return (
    <Drawer side="right" open={shown} onOpenChange={(next) => !next && onClose()}>
      <DrawerOutlet keyframes={BACK} render={(props) => <Behind ref={props.ref} />} />
      <DrawerBackdrop className="fixed inset-0 bg-black/25 dark:bg-black/60" />
      <DrawerContent
        data-post-page=""
        // Focusing the reply box would bring the keyboard up over what you came to read
        initialFocus="content"
        className="relative flex h-dvh max-h-none w-full max-w-none flex-col bg-background shadow-(--elevation-overlay) text-foreground outline-none"
      >
        <div
          className="flex shrink-0 items-center gap-1 border-b border-border/70 px-2 select-none"
          style={{ paddingTop: "var(--bodo-header-inset)" }}
        >
          <DrawerClose
            aria-label="Back"
            className="flex size-11 shrink-0 items-center justify-center rounded-lg text-foreground outline-none active:opacity-60 focus-visible:ring-3 focus-visible:ring-ring/50"
          >
            <ChevronLeft aria-hidden="true" className="size-6" />
          </DrawerClose>
          <DrawerTitle className="min-w-0 flex-1 truncate py-3.5 text-[17px] leading-6 font-semibold">{title}</DrawerTitle>
          {action}
        </div>
        <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
          <div className="px-3 pt-4 pb-8">{children}</div>
        </div>
        {reply && (
          <div
            className="shrink-0 border-t border-border/70 bg-background px-3 pt-2"
            style={{ paddingBottom: "calc(0.5rem + max(env(safe-area-inset-bottom, 0px), var(--kb-inset, 0px)))" }}
          >
            {reply}
          </div>
        )}
      </DrawerContent>
    </Drawer>
  );
}
