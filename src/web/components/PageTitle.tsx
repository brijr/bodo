import React from "react";
import { ChevronLeft } from "lucide-react";
import { Button } from "./ui/button";

interface PageTitleProps extends React.ComponentProps<"h1"> {
  /** Leaves the page. Phones have the tab bar for that. */
  onBack?: () => void;
}

/** The name of a page that takes the board's place. */
export function PageTitle({ onBack, children, ...props }: PageTitleProps) {
  return (
    <div className="flex items-center gap-2">
      {onBack && (
        <Button variant="ghost" size="icon-sm" aria-label="Back to the board" className="-ml-2 max-sm:hidden" onClick={onBack}>
          <ChevronLeft aria-hidden="true" className="size-5" />
        </Button>
      )}
      <h1 className="scroll-mt-16 text-[24px] leading-8 font-bold tracking-[-0.02em] sm:-ml-1" {...props}>
        {children}
      </h1>
    </div>
  );
}
