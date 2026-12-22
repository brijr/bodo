import React, { useId, useState } from "react";
import { ChevronRight } from "lucide-react";
import { cn } from "cn";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "./ui/collapsible";
import { Switch } from "./ui/switch";

const line = "border-(length:--border-hairline) border-x-0 border-b-0 first:border-t-0";
const titleClass = "text-[15px] leading-5 font-medium text-foreground";
const hintClass = "mt-0.5 text-[13px] leading-[18px] text-muted-foreground text-pretty wrap-anywhere";

/** Settings that belong together, with a hairline between them. */
export function SettingGroup({ title, children }: { title: string; children: React.ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="mt-7">
      <h3 id={id} className="text-[13px] font-medium text-muted-foreground">
        {title}
      </h3>
      <div>{children}</div>
    </section>
  );
}

interface SettingRowProps {
  title: string;
  hint?: React.ReactNode;
  /** What you change it with, on the right. */
  control?: React.ReactNode;
  /** Under both. */
  children?: React.ReactNode;
  className?: string;
}

export function SettingRow({ title, hint, control, children, className }: SettingRowProps) {
  return (
    <div className={cn(line, "py-3", className)}>
      <div className="flex min-h-8 items-center justify-between gap-4">
        <div className="min-w-0">
          <p className={titleClass}>{title}</p>
          {hint && <p className={hintClass}>{hint}</p>}
        </div>
        {control && <div className="shrink-0">{control}</div>}
      </div>
      {children}
    </div>
  );
}

interface SettingSwitchProps extends Omit<SettingRowProps, "control"> {
  checked: boolean;
  onChange: (on: boolean) => void;
}

/** A setting that is on or off. Tapping its words works too. */
export function SettingSwitch({ title, hint, checked, onChange, children }: SettingSwitchProps) {
  const id = useId();
  return (
    <div className={cn(line, "py-3")}>
      <div className="flex min-h-8 items-center justify-between gap-4">
        <label htmlFor={id} className="min-w-0 flex-1 cursor-pointer select-none">
          <span className={cn(titleClass, "block")}>{title}</span>
          {hint && (
            <span id={`${id}-hint`} role="status" className={cn(hintClass, "block")}>
              {hint}
            </span>
          )}
        </label>
        <Switch id={id} aria-describedby={hint ? `${id}-hint` : undefined} checked={checked} onCheckedChange={onChange} />
      </div>
      {children}
    </div>
  );
}

/** A setting you seldom need, folded away. */
export function SettingFold({ title, hint, children }: Pick<SettingRowProps, "title" | "hint" | "children">) {
  const [open, setOpen] = useState(false);
  return (
    <Collapsible open={open} onOpenChange={setOpen} className={line}>
      <CollapsibleTrigger className="flex min-h-14 w-full cursor-pointer items-center justify-between gap-4 rounded-md py-3 text-left outline-none focus-visible:ring-3 focus-visible:ring-ring/50">
        <span className="min-w-0">
          <span className={cn(titleClass, "block")}>{title}</span>
          {hint && <span className={cn(hintClass, "block")}>{hint}</span>}
        </span>
        <ChevronRight
          aria-hidden="true"
          className={cn(
            "size-4 shrink-0 text-muted-foreground transition-transform duration-(--duration-state) ease-(--easing-state)",
            open && "rotate-90"
          )}
        />
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="p-px pb-4">{children}</div>
      </CollapsibleContent>
    </Collapsible>
  );
}
