import { Activity, House, Search, Settings, type LucideIcon } from "lucide-react";
import { cn } from "cn";
import { haptic } from "../haptics";

export type Tab = "home" | "activity" | "search" | "settings";

const TABS: Array<{ id: Tab; label: string; icon: LucideIcon }> = [
  { id: "home", label: "Home", icon: House },
  { id: "activity", label: "Activity", icon: Activity },
  { id: "search", label: "Search", icon: Search },
  { id: "settings", label: "Settings", icon: Settings },
];

interface TabBarProps {
  current: Tab;
  /** Questions waiting on Home, marked while you are somewhere else. */
  waiting: number;
  onSelect: (tab: Tab) => void;
}

/** Along the bottom of a phone. Wider screens have the same in the header and under the feed. */
export function TabBar({ current, waiting, onSelect }: TabBarProps) {
  return (
    <nav
      aria-label="Bodo"
      className="bodo-tabs fixed inset-x-0 bottom-0 z-30 border-t border-border/70 bg-background/90 pb-[env(safe-area-inset-bottom,0px)] backdrop-blur-xl backdrop-saturate-180 select-none sm:hidden"
    >
      <div className="grid h-(--bodo-tab-bar) grid-cols-4">
        {TABS.map(({ id, label, icon: Icon }) => {
          const active = id === current;
          const marked = id === "home" && !active && waiting > 0;
          return (
            <button
              key={id}
              type="button"
              aria-current={active ? "page" : undefined}
              onClick={() => {
                haptic("light");
                onSelect(id);
              }}
              className={cn(
                "flex items-center justify-center outline-none transition-[scale,color] duration-(--duration-state) ease-(--easing-state) active:scale-90 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset",
                active ? "text-foreground" : "text-foreground/35"
              )}
            >
              <span className="relative">
                <Icon
                  aria-hidden="true"
                  // Home fills in, door and all; the others have no inside to fill
                  className={cn("size-[26px]", active && id === "home" && "fill-current [&>path:first-child]:hidden")}
                  strokeWidth={active ? 2.75 : 2.25}
                />
                {marked && (
                  <span aria-hidden="true" className="absolute -top-0.5 -right-1 size-2 rounded-full bg-warning ring-2 ring-background" />
                )}
              </span>
              <span className="sr-only">
                {label}
                {marked && `, ${waiting} waiting on you`}
              </span>
            </button>
          );
        })}
      </div>
    </nav>
  );
}
