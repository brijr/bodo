import React, { useState } from "react";
import { cn } from "cn";
import type { AgentHookSummary } from "../../shared/types";
import { deleteAgentHook, errorText, saveAgentHook, testAgentHook } from "../api";
import { StatusDot } from "./StatusDot";
import { Button } from "./ui/button";
import { Field, FieldDescription, FieldLabel } from "./ui/field";
import { Input } from "./ui/input";

function hostOf(rawUrl: string): string {
  try {
    return new URL(rawUrl).host;
  } catch {
    return rawUrl;
  }
}

/** The agents Bodo wakes by calling a URL, because they don't run in T3. */
export function Webhooks({ hooks, onRefresh }: { hooks: AgentHookSummary[]; onRefresh: () => void }) {
  const [hookFormOpen, setHookFormOpen] = useState(false);
  const [editingAgent, setEditingAgent] = useState<string | null>(null);
  const [hookAgent, setHookAgent] = useState("");
  const [hookUrl, setHookUrl] = useState("");
  const [hookSecret, setHookSecret] = useState("");
  const [hookBusy, setHookBusy] = useState(false);
  const [testingAgent, setTestingAgent] = useState<string | null>(null);
  const [removingAgent, setRemovingAgent] = useState<string | null>(null);
  const [hookStatus, setHookStatus] = useState<{ tone: "ok" | "error"; text: string } | null>(null);

  function openNewHook() {
    setEditingAgent(null);
    setHookAgent("");
    setHookUrl("");
    setHookSecret("");
    setHookStatus(null);
    setHookFormOpen(true);
  }

  function openEditHook(hook: AgentHookSummary) {
    setEditingAgent(hook.agent);
    setHookAgent(hook.agent);
    setHookUrl(hook.url);
    setHookSecret("");
    setHookStatus(null);
    setHookFormOpen(true);
  }

  async function handleSaveHook(e: React.FormEvent) {
    e.preventDefault();
    if (!hookAgent.trim() || !hookUrl.trim() || hookBusy) return;
    setHookBusy(true);
    setHookStatus(null);
    try {
      const trimmedSecret = hookSecret.trim();
      await saveAgentHook({
        agent: hookAgent.trim(),
        url: hookUrl.trim(),
        ...(trimmedSecret ? { secret: trimmedSecret } : editingAgent ? {} : {}),
      });
      setHookFormOpen(false);
      setEditingAgent(null);
      setHookAgent("");
      setHookUrl("");
      setHookSecret("");
      setHookStatus({ tone: "ok", text: `Saved webhook for ${hookAgent.trim()}.` });
      onRefresh();
    } catch (err) {
      setHookStatus({ tone: "error", text: errorText(err) });
    } finally {
      setHookBusy(false);
    }
  }

  async function handleTestHook(agent: string) {
    if (testingAgent) return;
    setTestingAgent(agent);
    setHookStatus(null);
    try {
      const res = await testAgentHook(agent);
      setHookStatus({
        tone: "ok",
        text: `Test delivered to ${agent}${res.status ? ` (HTTP ${res.status})` : ""}.`,
      });
      onRefresh();
    } catch (err) {
      setHookStatus({ tone: "error", text: `${agent}: ${errorText(err)}` });
      onRefresh();
    } finally {
      setTestingAgent(null);
    }
  }

  async function handleRemoveHook(agent: string) {
    if (removingAgent) return;
    setRemovingAgent(agent);
    setHookStatus(null);
    try {
      await deleteAgentHook(agent);
      if (editingAgent?.toLowerCase() === agent.toLowerCase()) {
        setHookFormOpen(false);
        setEditingAgent(null);
      }
      setHookStatus({ tone: "ok", text: `Removed webhook for ${agent}.` });
      onRefresh();
    } catch (err) {
      setHookStatus({ tone: "error", text: errorText(err) });
    } finally {
      setRemovingAgent(null);
    }
  }

  return (
    <div className="flex flex-col gap-2.5">
      {hooks.length > 0 && (
        <div className="flex flex-col gap-1.5">
          {hooks.map((h) => {
            const healthy = !h.lastError && h.lastStatus !== null && h.lastStatus >= 200 && h.lastStatus < 300;
            const dotTone = h.lastError ? "danger" : "neutral";
            const dotLabel = h.lastError
              ? `Last delivery failed: ${h.lastError}`
              : healthy
                ? `Last delivery HTTP ${h.lastStatus}`
                : "Not tested yet";
            return (
              <div
                key={h.agent}
                className="flex flex-col gap-1 rounded-lg bg-muted/45 px-3 py-2 ring-1 ring-border/70"
              >
                <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5">
                  <div className="flex min-w-0 flex-1 items-start gap-2">
                    <StatusDot tone={dotTone} label={dotLabel} className="mt-0.5" />
                    <div className="min-w-0 flex-1">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span className="truncate text-sm font-medium text-foreground" title={h.agent}>
                          {h.agent}
                        </span>
                        {h.hasSecret && (
                          <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                            signed
                          </span>
                        )}
                      </div>
                      <div className="truncate font-mono text-[11px] text-muted-foreground" title={h.url}>
                        {hostOf(h.url)}
                      </div>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-0.5">
                    <Button
                      variant="ghost"
                      size="xs"
                      data-pending={testingAgent === h.agent || undefined}
                      disabled={testingAgent === h.agent}
                      onClick={() => void handleTestHook(h.agent)}
                    >
                      <span data-show="idle">Test</span>
                      <span data-show="pending">Testing…</span>
                    </Button>
                    <Button variant="ghost" size="xs" onClick={() => openEditHook(h)}>
                      Edit
                    </Button>
                    <Button
                      variant="ghost"
                      size="xs"
                      className="text-muted-foreground hover:text-destructive"
                      disabled={removingAgent === h.agent}
                      onClick={() => void handleRemoveHook(h.agent)}
                    >
                      Remove
                    </Button>
                  </div>
                </div>
                {h.lastError && (
                  <p className="pl-4 text-xs text-destructive break-words">{h.lastError}</p>
                )}
              </div>
            );
          })}
        </div>
      )}

      {hookFormOpen && (
        <form
          className="flex flex-col gap-3 rounded-lg bg-muted/45 p-3 ring-1 ring-border"
          onSubmit={(e) => void handleSaveHook(e)}
        >
          <Field>
            <FieldLabel>Agent name</FieldLabel>
            <Input
              placeholder="ops-agent"
              autoCapitalize="none"
              autoCorrect="off"
              autoComplete="off"
              spellCheck={false}
              enterKeyHint="next"
              value={hookAgent}
              disabled={Boolean(editingAgent)}
              onChange={(e) => setHookAgent(e.target.value)}
              required
            />
          </Field>
          <Field>
            <FieldLabel>Webhook URL</FieldLabel>
            <Input
              type="url"
              inputMode="url"
              autoCapitalize="none"
              autoCorrect="off"
              autoComplete="off"
              spellCheck={false}
              enterKeyHint="next"
              placeholder="https://…"
              value={hookUrl}
              onChange={(e) => setHookUrl(e.target.value)}
              required
            />
          </Field>
          <Field>
            <FieldLabel>Signing secret (optional)</FieldLabel>
            <Input
              type="password"
              autoCapitalize="none"
              autoCorrect="off"
              autoComplete="off"
              spellCheck={false}
              enterKeyHint="done"
              placeholder={editingAgent ? "Leave blank to keep saved secret" : "whsec_…"}
              value={hookSecret}
              onChange={(e) => setHookSecret(e.target.value)}
            />
            <FieldDescription>
              Signs requests with Standard Webhooks (<code>whsec_</code>), compatible with Grok Bot Webhook triggers.
            </FieldDescription>
          </Field>
          <div className="flex items-center justify-end gap-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => {
                setHookFormOpen(false);
                setEditingAgent(null);
              }}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              size="sm"
              data-pending={hookBusy || undefined}
              disabled={hookBusy || !hookAgent.trim() || !hookUrl.trim()}
            >
              <span data-show="idle">{editingAgent ? "Update" : "Save webhook"}</span>
              <span data-show="pending">Saving…</span>
            </Button>
          </div>
        </form>
      )}

      {hookStatus && (
        <p
          className={cn(
            "text-xs",
            hookStatus.tone === "error" ? "text-destructive" : "text-muted-foreground"
          )}
          role="status"
        >
          {hookStatus.text}
        </p>
      )}
      {!hookFormOpen && (
        <Button variant="outline" size="sm" className="self-start" onClick={openNewHook}>
          Add a webhook
        </Button>
      )}
    </div>
  );
}
