import React, { useState } from "react";
import { toast } from "@ui-sdk/react/toast";
import type { AlwaysRule } from "../../shared/always";
import { errorText, setAlwaysYes } from "../api";
import { alwaysLabel } from "../utils";
import { Button } from "./ui/button";

/** What Bodo says yes to without asking, and the way to stop it. */
export function AlwaysYes({ rules, onRefresh }: { rules: AlwaysRule[]; onRefresh: () => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  if (rules.length === 0) return null;

  async function turnOff(rule: AlwaysRule) {
    const label = alwaysLabel(rule.kind, rule.repo);
    setBusy(label);
    try {
      await setAlwaysYes(rule.repo, rule.kind, false);
      toast(`Asking you again about ${label}`);
      onRefresh();
    } catch (err) {
      toast.error("Still on", { description: errorText(err) });
    } finally {
      setBusy(null);
    }
  }

  return (
    <section className="mb-8" aria-labelledby="always-yes">
      <h2 id="always-yes" data-motion="h:always" className="mb-0.5 text-[13px] font-medium text-muted-foreground">
        Always yes
      </h2>
      <ul>
        {rules.map((rule) => {
          const label = alwaysLabel(rule.kind, rule.repo);
          return (
            <li key={label} data-motion={`a:${label}`} className="flex min-h-10 items-center justify-between gap-3">
              <span className="min-w-0 truncate text-[15px] text-foreground first-letter:uppercase">{label}</span>
              <Button
                variant="ghost"
                size="sm"
                className="-mr-2.5 shrink-0 text-muted-foreground"
                aria-label={`Turn off always yes to ${label}`}
                disabled={busy === label}
                onClick={() => void turnOff(rule)}
              >
                Turn off
              </Button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
