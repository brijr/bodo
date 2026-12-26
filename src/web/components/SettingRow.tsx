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
      <h2 id={id} className="text-[13px] font-medium text-muted-foreground">
        {title}
      </h2>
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

interface SettingChoiceProps<T extends string> extends Pick<SettingRowProps, "title" | "hint" | "children"> {
  options: { id: T; label: string }[];
  value: T;
  onChange: (id: T) => void;
}

/** A setting with a few ways to go, too long to sit beside its title. */
export function SettingChoice<T extends string>({ title, hint, options, value, onChange, children }: SettingChoiceProps<T>) {
  const name = useId();
  return (
    <SettingRow title={title} hint={<span role="status">{hint}</span>}>
      <div role="radiogroup" aria-label={title} className="mt-2.5 flex rounded-[10px] bg-muted p-0.5 select-none sm:w-fit">
        {options.map(({ id, label }) => (
          <label
            key={id}
            className={cn(
              "relative flex min-h-8 flex-1 cursor-pointer items-center justify-center rounded-lg px-3 text-center text-[13px] font-medium whitespace-nowrap transition-colors duration-(--duration-state) has-focus-visible:ring-3 has-focus-visible:ring-ring/50 pointer-coarse:after:absolute pointer-coarse:after:inset-x-0 pointer-coarse:after:-inset-y-1.5",
              value === id
                ? "bg-background text-foreground shadow-[0_1px_2px_rgb(0_0_0/0.1)] dark:bg-foreground/15"
                : "text-muted-foreground hover:text-foreground"
            )}
          >
            <input type="radio" name={name} className="sr-only" checked={value === id} onChange={() => onChange(id)} />
            {label}
          </label>
        ))}
      </div>
      {children}
    </SettingRow>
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
