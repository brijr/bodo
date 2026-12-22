import React, { useEffect, useRef } from "react";
import { ChevronLeft } from "lucide-react";
import { Drawer, DrawerClose, DrawerContent, DrawerTitle } from "@ui-sdk/react/drawer";

interface PostPageProps {
  open: boolean;
  onClose: () => void;
  title: string;
  /** Beside the title, such as a link to T3. */
  action?: React.ReactNode;
  /** Stays at the bottom while the post scrolls. */
  reply?: React.ReactNode;
  children: React.ReactNode;
}

/**
 * A post as its own page on a phone. It slides in over the board, which stays where it was
 * scrolled to; a swipe, the back button or the browser's own back closes it.
 */
export function PostPage({ open, onClose, title, action, reply, children }: PostPageProps) {
  const close = useRef(onClose);
  close.current = onClose;

  useEffect(() => {
    if (!open) return;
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

  return (
    <Drawer side="right" open={open} onOpenChange={(next) => !next && onClose()}>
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
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 pt-4 pb-8">{children}</div>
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
