import React, { useEffect, useState } from "react";
import { toast } from "@ui-sdk/react/toast";
import { cn } from "cn";
import { setupPrompt } from "../../shared/prompt";
import type { BoardSettings, BoardState, T3NodeSummary } from "../../shared/types";
import { changeSettings, errorText, removeSignIn } from "../api";
import { haptic } from "../haptics";
import { inApp, tellApp } from "../native";
import { readTheme, setTheme, type Theme } from "../theme";
import { ago } from "../utils";
import { AlwaysYes } from "./AlwaysYes";
import { PageTitle } from "./PageTitle";
import { SettingChoice, SettingFold, SettingGroup, SettingRow, SettingSwitch } from "./SettingRow";
import { Button } from "./ui/button";
import { CopyButton } from "./ui/copy-button";
import { Kbd } from "./ui/kbd";
import { Webhooks } from "./Webhooks";

interface SettingsPageProps {
  state: BoardState;
  version: string;
  onBack: () => void;
  onRefresh: () => Promise<unknown>;
  onShortcuts: () => void;
  alertsEnabled: boolean;
  alertsHint: string;
  onToggleAlerts: () => void;
  /** Alerts reach this device while Bodo is closed. */
  pushOn: boolean;
  onTestAlert: () => void;
  showsQuestion: boolean;
  onToggleQuestion: (on: boolean) => void;
}

function CodeSnippet({ title, code }: { title: string; code: string }) {
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[13px] text-muted-foreground">{title}</span>
        <CopyButton value={code} size="xs" aria-label={`Copy ${title}`}>
          Copy
        </CopyButton>
      </div>
      <div className="rounded-lg bg-muted/60 px-3 py-2.5 font-mono text-xs leading-relaxed whitespace-pre-wrap wrap-anywhere text-foreground">
        {code}
      </div>
    </div>
  );
}

const THEMES: Array<{ id: Theme; label: string }> = [
  { id: "system", label: "System" },
  { id: "light", label: "Light" },
  { id: "dark", label: "Dark" },
];

function ThemePicker() {
  const [theme, pick] = useState(readTheme);
  return (
    <div role="radiogroup" aria-label="Appearance" className="flex rounded-[10px] bg-muted p-0.5 select-none">
      {THEMES.map(({ id, label }) => (
        <label
          key={id}
          className={cn(
            "relative flex h-8 cursor-pointer items-center rounded-lg px-3 text-[13px] font-medium transition-colors duration-(--duration-state) has-focus-visible:ring-3 has-focus-visible:ring-ring/50 pointer-coarse:after:absolute pointer-coarse:after:inset-x-0 pointer-coarse:after:-inset-y-1.5",
            theme === id
              ? "bg-background text-foreground shadow-[0_1px_2px_rgb(0_0_0/0.1)] dark:bg-foreground/15"
              : "text-muted-foreground hover:text-foreground"
          )}
        >
          <input
            type="radio"
            name="theme"
            className="sr-only"
            checked={theme === id}
            onChange={() => {
              haptic("light");
              pick(id);
              setTheme(id);
            }}
          />
          {label}
        </label>
      ))}
    </div>
  );
}

function Machine({ node }: { node: T3NodeSummary }) {
  const running = node.activeThreadCount;
  return (
    <li className="flex min-h-11 items-center justify-between gap-3 border-(length:--border-hairline) border-x-0 border-b-0 text-[15px] first:border-t-0">
      <span className={cn("min-w-0 truncate font-medium", node.online ? "text-foreground" : "text-muted-foreground")}>
        {node.host}
      </span>
      <span className="shrink-0 text-[13px] text-muted-foreground tabular-nums">
        {node.online ? (running > 0 ? `${running} running` : "Online") : `Asleep, seen ${ago(node.syncedAt)}`}
      </span>
    </li>
  );
}

/** Whether this is an iPhone that could have the app, on a Bodo that can reach it. */
function useOffersApp(): boolean {
  const [offers, setOffers] = useState(false);
  useEffect(() => {
    if (inApp() || !/iPhone/.test(navigator.userAgent)) return;
    fetch("/api/push", { cache: "no-store" })
      .then((res) => res.json())
      .then(({ app }: { app?: boolean }) => setOffers(app === true))
      .catch(() => {});
  }, []);
  return offers;
}

const day = (iso: string) => new Date(iso).toLocaleDateString([], { month: "long", day: "numeric" });

/** Whether Bodo may reach busy agents on a machine, and a way to change that. */
function Allowed({ node, onRefresh }: { node: T3NodeSummary; onRefresh: () => Promise<unknown> }) {
  const [removing, setRemoving] = useState(false);
  const { state = "none", until } = node.signIn ?? {};
  const live = state === "on" || state === "partly";
  const ranOut = until && Date.parse(until) <= Date.now();
  const text = {
    none: "Answers wait there.",
    off: "Answers wait until you allow it.",
    on: until ? `Allowed until ${day(until)}.` : "Allowed.",
    partly: "Not Full access, so some answers still wait.",
    ended: `${ranOut ? `Ran out on ${day(until)}` : "Turned off in T3"}, so answers wait again.`,
  }[state];

  async function remove() {
    haptic("light");
    setRemoving(true);
    try {
      await removeSignIn(node.host);
      await onRefresh();
    } catch (err) {
      toast.error("Still allowed", { description: errorText(err) });
    } finally {
      setRemoving(false);
    }
  }

  return (
    <li className="flex min-h-14 items-center justify-between gap-4 border-(length:--border-hairline) border-x-0 border-b-0 py-2.5">
      <div className="min-w-0">
        <p className="truncate text-[15px] leading-5 font-medium text-foreground">{node.host}</p>
        <p role="status" className="mt-0.5 text-[13px] leading-[18px] text-pretty text-muted-foreground">
          {text}
        </p>
      </div>
      <div className="flex shrink-0 gap-2">
        {live && (
          <Button variant="outline" size="sm" disabled={removing} onClick={() => void remove()} aria-label={`Remove ${node.host}`}>
            Remove
          </Button>
        )}
        {state !== "none" && state !== "on" && (
          <Button
            variant={state === "partly" ? "outline" : "default"}
            size="sm"
            aria-label={`Allow ${node.host}`}
            render={<a href={`/api/t3/signin?host=${encodeURIComponent(node.host)}`} target="_blank" rel="noreferrer" />}
          >
            {state === "off" ? "Allow" : "Allow again"}
          </Button>
        )}
      </div>
    </li>
  );
}

export function SettingsPage({
  state,
  version,
  onBack,
  onRefresh,
  onShortcuts,
  alertsEnabled,
  alertsHint,
  onToggleAlerts,
  pushOn,
  onTestAlert,
  showsQuestion,
  onToggleQuestion,
}: SettingsPageProps) {
  const boardUrl = (
    state.boardUrl.startsWith("http://127.0.0.1") ? window.location.origin : state.boardUrl
  ).replace(/\/$/, "");
  const prompt = setupPrompt(boardUrl);
  const hooks = state.hooks ?? [];
  const machines = state.nodes.toSorted((a, b) => Number(b.online) - Number(a.online) || a.host.localeCompare(b.host));

  // Moves at once, and back if Bodo didn't take it
  const [picked, setPicked] = useState<Partial<BoardSettings>>({});
  async function change(pick: Partial<BoardSettings>) {
    haptic("light");
    setPicked(pick);
    try {
      await changeSettings(pick);
      await onRefresh();
    } catch (err) {
      toast.error("That didn't change", { description: errorText(err) });
    } finally {
      setPicked({});
    }
  }
  const offersApp = useOffersApp();
  const { agentsWake, whenBusy }: Partial<BoardSettings> = { ...state.settings, ...picked };
  const canAllow = machines.some((n) => n.signIn);
  const anyAllowed = machines.some((n) => n.signIn?.state === "on" || n.signIn?.state === "partly");
  // Also with the other choice, so what you allowed can always be taken back
  const showsAllowed = whenBusy === "now" || machines.some((n) => n.signIn && n.signIn.state !== "off");

  return (
    <div className="bodo-view-in pb-4">
      <PageTitle onBack={onBack}>Settings</PageTitle>

      <SettingGroup title="This device">
        <SettingSwitch
          title="Alerts"
          hint={
            alertsHint ||
            (pushOn
              ? "Questions reach you here, even when Bodo is closed."
              : alertsEnabled
                ? "On while Bodo is open."
                : "Get a notification when an agent needs you.")
          }
          checked={alertsEnabled}
          onChange={() => {
            haptic("light");
            onToggleAlerts();
          }}
        >
          {pushOn && (
            <Button variant="outline" size="sm" className="mt-2.5" onClick={onTestAlert}>
              Send a test
            </Button>
          )}
        </SettingSwitch>
        {alertsEnabled && (
          <SettingSwitch
            title="Show the question in notifications"
            hint={
              showsQuestion
                ? "Anyone who sees your lock screen can read it."
                : "They only say which project and topic it is about."
            }
            checked={showsQuestion}
            onChange={(on) => {
              haptic("light");
              onToggleQuestion(on);
            }}
          />
        )}
        <SettingRow title="Appearance" control={<ThemePicker />} />
        {inApp() && (
          <SettingRow
            title="Address"
            hint={window.location.host}
            control={
              <Button variant="outline" size="sm" onClick={() => tellApp("change-board")}>
                Change
              </Button>
            }
          />
        )}
        {offersApp && (
          <SettingRow
            title="Bodo for iPhone"
            hint="If you have built the app, this opens it on this board."
            control={
              <Button
                variant="outline"
                size="sm"
                render={<a href={`bodo://connect?url=${encodeURIComponent(window.location.origin)}`} />}
              >
                Open
              </Button>
            }
          />
        )}
        <SettingRow
          title="Keyboard shortcuts"
          className="pointer-coarse:hidden"
          control={
            <Button variant="outline" size="sm" onClick={onShortcuts}>
              Show
              <Kbd aria-hidden="true">?</Kbd>
            </Button>
          }
        />
      </SettingGroup>

      <SettingGroup title="Agents">
        <SettingRow
          title="Connect an agent"
          hint="Copies one line to paste into any agent, or into your global CLAUDE.md or AGENTS.md."
          control={
            <CopyButton value={prompt} variant="default" size="sm" aria-label="Copy the setup line">
              Copy
            </CopyButton>
          }
        />
        {agentsWake !== undefined && (
          <SettingSwitch
            title="Agents can wake each other"
            hint={
              agentsWake
                ? "When one hands work to another, that agent starts on it."
                : "Work handed over waits until that agent next reads the board. What you send still wakes it."
            }
            checked={agentsWake}
            onChange={(on) => void change({ agentsWake: on })}
          />
        )}
        {whenBusy && canAllow && (
          <SettingChoice
            title="When an agent is busy"
            hint={
              whenBusy === "wait"
                ? "What you write is the next thing it does."
                : anyAllowed
                  ? "It reads what you write while it works. One that can't gets it when it finishes."
                  : "This starts once you allow a machine below."
            }
            options={[
              { id: "wait", label: "Wait until it finishes" },
              { id: "now", label: "Tell it right away" },
            ]}
            value={whenBusy}
            onChange={(id) => void change({ whenBusy: id })}
          >
            {showsAllowed && (
              <>
                <ul className="mt-3">
                  {machines.map((n) => (
                    <Allowed key={n.host} node={n} onRefresh={onRefresh} />
                  ))}
                </ul>
                <p className="mt-1 text-[13px] leading-[18px] text-pretty text-muted-foreground">
                  This lets Bodo do anything in T3 that you can, and Bodo only uses it for what you write. T3 asks you
                  how much to allow. Pick Full access.
                </p>
              </>
            )}
          </SettingChoice>
        )}
        <AlwaysYes rules={state.alwaysYes ?? []} onRefresh={() => void onRefresh()} />
        <SettingFold
          title="Webhooks"
          hint={
            hooks.length > 0
              ? `Wakes ${hooks.map((h) => h.agent).join(", ")}`
              : "Wake agents that run outside T3, such as Grok Bot."
          }
        >
          <Webhooks hooks={hooks} onRefresh={() => void onRefresh()} />
        </SettingFold>
        <SettingFold title="MCP and commands" hint="For setting up an agent by hand.">
          <div className="flex flex-col gap-3.5">
            <CodeSnippet title="The line for any agent" code={prompt} />
            <CodeSnippet title="MCP URL" code={`${boardUrl}/mcp`} />
            <CodeSnippet title="Claude Code" code={`claude mcp add --transport http bodo ${boardUrl}/mcp`} />
            <CodeSnippet title="Wake a terminal agent" code={`bodo watch --for ops-agent --exec 'your-handler'`} />
          </div>
        </SettingFold>
      </SettingGroup>

      <SettingGroup title="Machines">
        {machines.length > 0 && (
          <ul>
            {machines.map((n) => (
              <Machine key={n.host} node={n} />
            ))}
          </ul>
        )}
        <SettingFold title="Add a machine" hint="Shows its T3 threads here, and lets you answer them.">
          <CodeSnippet title="Run this on that machine" code={`bodo join ${boardUrl}`} />
        </SettingFold>
      </SettingGroup>

      <p className="mt-6 text-[13px] text-muted-foreground">Version {version}</p>
    </div>
  );
}
