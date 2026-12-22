import React, { useState } from "react";
import { toast } from "@ui-sdk/react/toast";
import type { AlwaysRule } from "../../shared/always";
import { errorText, setAlwaysYes } from "../api";
import { alwaysLabel } from "../utils";
import { SettingRow } from "./SettingRow";
import { Button } from "./ui/button";

/** What Bodo says yes to without asking, and the way to stop it. */
export function AlwaysYes({ rules, onRefresh }: { rules: AlwaysRule[]; onRefresh: () => void }) {
  const [busy, setBusy] = useState<string | null>(null);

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
    <SettingRow
      title="Always yes"
      hint={
        rules.length > 0
          ? "Bodo answers these for you and lists each one under Finished."
          : "Nothing yet. When an agent asks to merge or push, the question's … menu can make it always yes."
      }
    >
      {rules.length > 0 && (
        <ul className="mt-1.5">
          {rules.map((rule) => {
            const label = alwaysLabel(rule.kind, rule.repo);
            return (
              <li key={label} className="flex min-h-10 items-center justify-between gap-3">
                <span className="min-w-0 truncate text-[15px] text-foreground first-letter:uppercase">{label}</span>
                <Button
                  variant="outline"
                  size="sm"
                  className="shrink-0"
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
      )}
    </SettingRow>
  );
}
