import React from "react";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "./ui/dialog";
import { Kbd } from "./ui/kbd";

const SHORTCUTS: Array<[keys: string[], label: string]> = [
  [["j", "k"], "Next / previous item"],
  [["1", "–", "9"], "Pick an answer, or tick one when several can be picked"],
  [["Enter"], "Send the ticked answers"],
  [["r"], "Reply"],
  [["e"], "Dismiss a question or complete a task"],
  [["o"], "Open or close details"],
  [["z"], "Undo last action"],
  [["c"], "New thread or note"],
  [["t"], "New task for you"],
  [["/"], "Filter board"],
  [["Esc"], "Leave a reply or filter field"],
  [["?"], "Show shortcuts"],
];

export function ShortcutsDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="text-left sm:max-w-sm" initialFocus="content">
        <DialogHeader className="px-0 text-left">
          <DialogTitle>Keyboard shortcuts</DialogTitle>
        </DialogHeader>
        <dl className="flex flex-col gap-2.5 text-sm">
          {SHORTCUTS.map(([keys, label]) => (
            <div key={label} className="flex items-center justify-between gap-4">
              <dt className="text-muted-foreground">{label}</dt>
              <dd className="flex items-center gap-1">
                {keys.map((k) => (k === "–" ? <span key={k}>–</span> : <Kbd key={k}>{k}</Kbd>))}
              </dd>
            </div>
          ))}
        </dl>
      </DialogContent>
    </Dialog>
  );
}
