import { ChevronRight } from "lucide-react";
import { cn } from "cn";
import React, { useEffect, useId, useMemo, useState } from "react";
import type { AgentHookSummary, Post, T3NodeSummary, WorkState } from "../../shared/types";
import { errorText, resolvePost, t3Action } from "../api";
import { parseErrorResponse, readStored, writeStored } from "../utils";
import { Button } from "./ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "./ui/collapsible";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./ui/dialog";
import { Field, FieldDescription, FieldLabel } from "./ui/field";
import { Input } from "./ui/input";
import { Kbd } from "./ui/kbd";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "./ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "./ui/tabs";
import { Textarea } from "./ui/textarea";

export type ComposerMode = "t3" | "task" | "note";

interface ComposerModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  nodes: T3NodeSummary[];
  hooks?: AgentHookSummary[];
  repos: string[];
  hubHost: string;
  initialMode?: ComposerMode;
  defaultRepo?: string | null;
  handoff?: Post | null;
  onCreated: () => void;
}

const NOTE_TYPES: Array<{ value: WorkState; label: string }> = [
  { value: "note", label: "Note" },
  { value: "working", label: "Working" },
  { value: "done", label: "Done" },
];

const MODE_KEY = "bodo:composer:mode";
const HOST_KEY = "bodo:composer:host";
const projectKey = (host: string) => `bodo:composer:project:${host}`;

function lastProject(node: T3NodeSummary | undefined): string {
  if (!node) return "";
  const last = readStored(projectKey(node.host));
  return node.projects.some((p) => p.id === last) ? last : node.projects[0]?.id || "";
}

const isMac = typeof navigator !== "undefined" && /Mac|iP(hone|ad|od)/.test(navigator.platform);

function SubmitHint() {
  return (
    <span className="mr-auto hidden items-center gap-1 text-xs text-muted-foreground sm:flex pointer-coarse:hidden">
      <Kbd>{isMac ? "⌘" : "Ctrl"}</Kbd>
      <Kbd>↵</Kbd>
      to send
    </span>
  );
}

export function ComposerModal({
  open,
  onOpenChange,
  nodes,
  hooks = [],
  repos,
  hubHost,
  initialMode,
  defaultRepo,
  handoff,
  onCreated,
}: ComposerModalProps) {
  const onlineNodes = useMemo(() => nodes.filter((n) => n.online), [nodes]);
  const [mode, setMode] = useState<ComposerMode>(
    initialMode ?? (onlineNodes.length > 0 && readStored(MODE_KEY) !== "note" ? "t3" : "task")
  );
  const repoListId = useId();
  const taskRepoListId = useId();
  const toListId = useId();

  const [host, setHost] = useState(() => {
    const last = readStored(HOST_KEY);
    return onlineNodes.some((n) => n.host === last) ? last : onlineNodes[0]?.host || hubHost;
  });
  const selectedNode = onlineNodes.find((n) => n.host === host) || onlineNodes[0];
  const [project, setProject] = useState(() => lastProject(selectedNode));
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [worktree, setWorktree] = useState("");
  const [prompt, setPrompt] = useState("");

  const [taskMessage, setTaskMessage] = useState("");
  const [taskDetails, setTaskDetails] = useState("");
  const [taskRepo, setTaskRepo] = useState("");

  const [noteRepo, setNoteRepo] = useState("");
  const [noteTo, setNoteTo] = useState("");
  const [noteState, setNoteState] = useState<WorkState>("note");
  const [noteMessage, setNoteMessage] = useState("");

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!open) return;
    setError("");
    if (handoff) {
      setMode(onlineNodes.length > 0 ? "t3" : "note");
      const text = handoff.details ? `${handoff.message}\n\n${handoff.details}` : handoff.message;
      setPrompt(text);
      if (handoff.repo) {
        const matchNode = onlineNodes.find((n) =>
          n.projects.some((p) => p.title.toLowerCase() === handoff.repo!.toLowerCase())
        );
        if (matchNode) {
          setHost(matchNode.host);
          const matchProj = matchNode.projects.find(
            (p) => p.title.toLowerCase() === handoff.repo!.toLowerCase()
          );
          if (matchProj) setProject(matchProj.id);
        }
      }
      return;
    }
    if (initialMode) {
      setMode(initialMode === "t3" && onlineNodes.length === 0 ? "task" : initialMode);
    }
    if (defaultRepo) {
      setTaskRepo(defaultRepo);
      setNoteRepo(defaultRepo);
    }
  }, [open, initialMode, handoff, defaultRepo, onlineNodes]);

  useEffect(() => {
    if (onlineNodes.length === 0 && mode === "t3") setMode("task");
  }, [onlineNodes.length, mode]);

  useEffect(() => {
    const projects = selectedNode?.projects || [];
    if (projects.length > 0 && !projects.some((p) => p.id === project)) {
      setProject(lastProject(selectedNode));
    }
  }, [selectedNode, project]);

  const hostItems = useMemo(
    () => onlineNodes.map((n) => ({ value: n.host, label: n.host })),
    [onlineNodes]
  );

  const projectItems = useMemo(
    () => (selectedNode?.projects || []).map((p) => ({ value: p.id, label: p.title })),
    [selectedNode]
  );

  function handleHostChange(nextHost: string | null) {
    if (!nextHost) return;
    setHost(nextHost);
    setProject(lastProject(nodes.find((n) => n.host === nextHost)));
  }

  async function submitT3() {
    if (!project || !prompt.trim() || busy) return;
    setBusy(true);
    setError("");
    try {
      const targetHost = selectedNode?.host || host;
      await t3Action(
        {
          host: targetHost,
          action: "start",
          project,
          message: prompt.trim(),
          worktree: worktree.trim() || undefined,
        },
        "Could not start T3 thread"
      );
      writeStored(HOST_KEY, targetHost);
      writeStored(projectKey(targetHost), project);
      writeStored(MODE_KEY, "t3");
      if (handoff) {
        await resolvePost(handoff.id).catch(() => {});
      }
      setPrompt("");
      setWorktree("");
      onCreated();
      onOpenChange(false);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function submitTask() {
    if (!taskMessage.trim() || busy) return;
    setBusy(true);
    setError("");
    try {
      const res = await fetch("/api/posts", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          agent: "you",
          source: "human",
          host: hubHost,
          repo: taskRepo.trim() || null,
          state: "todo",
          message: taskMessage.trim(),
          details: taskDetails.trim() || null,
        }),
      });
      if (!res.ok) throw new Error(await parseErrorResponse(res, "Could not add task"));
      setTaskMessage("");
      setTaskDetails("");
      onCreated();
      onOpenChange(false);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function submitNote() {
    if (!noteMessage.trim() || busy) return;
    setBusy(true);
    setError("");
    try {
      const res = await fetch("/api/posts", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          agent: "you",
          source: "human",
          host: hubHost,
          repo: noteRepo.trim() || null,
          to: noteTo.trim() || null,
          state: noteState,
          message: noteMessage.trim(),
        }),
      });
      if (!res.ok) throw new Error(await parseErrorResponse(res, "Could not post note"));
      writeStored(MODE_KEY, "note");
      setNoteMessage("");
      setNoteTo("");
      onCreated();
      onOpenChange(false);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="text-left"
        initialFocus={() =>
          window.matchMedia("(pointer: coarse)").matches
            ? null
            : document.querySelector<HTMLElement>("[data-composer-focus]")
        }
      >
        <DialogHeader className="px-0 text-left">
          <DialogTitle>{handoff ? "Hand task to agent" : "New"}</DialogTitle>
        </DialogHeader>

        <Tabs<ComposerMode>
          value={mode}
          onValueChange={(v) => {
            if (v) {
              setMode(v);
              setError("");
            }
          }}
        >
          <TabsList className="mb-2">
            {onlineNodes.length > 0 && <TabsTrigger value="t3">T3 thread</TabsTrigger>}
            <TabsTrigger value="task">Task</TabsTrigger>
            <TabsTrigger value="note">Note</TabsTrigger>
          </TabsList>

          <TabsContent value="t3">
            <form
              className="flex flex-col gap-4"
              onSubmit={(e) => {
                e.preventDefault();
                void submitT3();
              }}
            >
              <Field>
                <FieldLabel>Prompt</FieldLabel>
                <Textarea
                  data-composer-focus=""
                  rows={4}
                  placeholder="What should the agent work on?"
                  value={prompt}
                  onChange={(e) => setPrompt(e.target.value)}
                  onKeyDown={(e) => {
                    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                      e.preventDefault();
                      void submitT3();
                    }
                  }}
                />
              </Field>

              <div className={onlineNodes.length > 1 ? "grid grid-cols-1 gap-3 sm:grid-cols-2" : ""}>
                {onlineNodes.length > 1 && (
                  <Field>
                    <FieldLabel>Host</FieldLabel>
                    <Select items={hostItems} value={selectedNode?.host || host} onValueChange={handleHostChange}>
                      <SelectTrigger className="w-full">
                        <SelectValue placeholder="Choose host" />
                      </SelectTrigger>
                      <SelectContent>
                        {hostItems.map((h) => (
                          <SelectItem key={h.value} value={h.value}>
                            {h.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </Field>
                )}

                <Field>
                  <FieldLabel>Project</FieldLabel>
                  <Select
                    items={projectItems}
                    value={project}
                    onValueChange={(v) => v && setProject(v)}
                  >
                    <SelectTrigger className="w-full">
                      <SelectValue placeholder="Choose project" />
                    </SelectTrigger>
                    <SelectContent>
                      {projectItems.map((p) => (
                        <SelectItem key={p.value} value={p.value}>
                          {p.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </Field>
              </div>

              <Collapsible open={optionsOpen} onOpenChange={setOptionsOpen}>
                <CollapsibleTrigger className="relative inline-flex items-center gap-1 rounded-sm text-xs text-muted-foreground transition-colors outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 pointer-coarse:after:absolute pointer-coarse:after:inset-x-0 pointer-coarse:after:-inset-y-3.5">
                  <ChevronRight
                    aria-hidden="true"
                    className={cn(
                      "size-3.5 transition-transform duration-(--duration-state)",
                      optionsOpen && "rotate-90"
                    )}
                  />
                  {worktree.trim() && !optionsOpen ? `Worktree from ${worktree.trim()}` : "Options"}
                </CollapsibleTrigger>
                <CollapsibleContent>
                  <div className="p-1 pt-3">
                    <Field>
                      <FieldLabel>Worktree base</FieldLabel>
                      <Input
                        placeholder="main"
                        autoCapitalize="none"
                        spellCheck={false}
                        value={worktree}
                        onChange={(e) => setWorktree(e.target.value)}
                      />
                      <FieldDescription>
                        Enter a branch to work in an isolated worktree. Leave blank to use the main checkout.
                      </FieldDescription>
                    </Field>
                  </div>
                </CollapsibleContent>
              </Collapsible>

              {error && (
                <p className="text-xs text-destructive" role="alert">
                  {error}
                </p>
              )}

              <DialogFooter className="items-center max-sm:items-stretch">
                <SubmitHint />
                <Button
                  type="submit"
                  data-pending={busy || undefined}
                  disabled={busy || !project || !prompt.trim()}
                >
                  <span data-show="idle">Start thread</span>
                  <span data-show="pending">Starting…</span>
                </Button>
              </DialogFooter>
            </form>
          </TabsContent>

          <TabsContent value="task">
            <form
              className="flex flex-col gap-4"
              onSubmit={(e) => {
                e.preventDefault();
                void submitTask();
              }}
            >
              <Field>
                <FieldLabel>Task</FieldLabel>
                <Input
                  data-composer-focus=""
                  placeholder="What do you need to do?"
                  value={taskMessage}
                  onChange={(e) => setTaskMessage(e.target.value)}
                />
              </Field>

              <Field>
                <FieldLabel>Details (optional)</FieldLabel>
                <Textarea
                  rows={3}
                  placeholder="Notes, links, or text to copy later…"
                  value={taskDetails}
                  onChange={(e) => setTaskDetails(e.target.value)}
                  onKeyDown={(e) => {
                    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                      e.preventDefault();
                      void submitTask();
                    }
                  }}
                />
              </Field>

              <Field>
                <FieldLabel>Repo (optional)</FieldLabel>
                <Input
                  list={taskRepoListId}
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  placeholder="web, api, docs…"
                  value={taskRepo}
                  onChange={(e) => setTaskRepo(e.target.value)}
                />
                <datalist id={taskRepoListId}>
                  {repos.map((r) => (
                    <option key={r} value={r} />
                  ))}
                </datalist>
              </Field>

              {error && (
                <p className="text-xs text-destructive" role="alert">
                  {error}
                </p>
              )}

              <DialogFooter className="items-center max-sm:items-stretch">
                <SubmitHint />
                <Button
                  type="submit"
                  data-pending={busy || undefined}
                  disabled={busy || !taskMessage.trim()}
                >
                  <span data-show="idle">Add task</span>
                  <span data-show="pending">Adding…</span>
                </Button>
              </DialogFooter>
            </form>
          </TabsContent>

          <TabsContent value="note">
            <form
              className="flex flex-col gap-4"
              onSubmit={(e) => {
                e.preventDefault();
                void submitNote();
              }}
            >
              <Field>
                <FieldLabel>Message</FieldLabel>
                <Textarea
                  data-composer-focus=""
                  rows={3}
                  placeholder="Leave a note or handoff for agents…"
                  value={noteMessage}
                  onChange={(e) => setNoteMessage(e.target.value)}
                  onKeyDown={(e) => {
                    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                      e.preventDefault();
                      void submitNote();
                    }
                  }}
                />
              </Field>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <Field>
                  <FieldLabel>Repo (optional)</FieldLabel>
                  <Input
                    list={repoListId}
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    placeholder="my-repo"
                    value={noteRepo}
                    onChange={(e) => setNoteRepo(e.target.value)}
                  />
                  <datalist id={repoListId}>
                    {repos.map((r) => (
                      <option key={r} value={r} />
                    ))}
                  </datalist>
                </Field>

                <Field>
                  <FieldLabel>Direct to (optional)</FieldLabel>
                  <Input
                    list={hooks.length > 0 ? toListId : undefined}
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    placeholder={hooks[0]?.agent ? `${hooks[0].agent}, codex…` : "codex, claude…"}
                    value={noteTo}
                    onChange={(e) => setNoteTo(e.target.value)}
                  />
                  {hooks.length > 0 && (
                    <datalist id={toListId}>
                      {hooks.map((h) => (
                        <option key={h.agent} value={h.agent} />
                      ))}
                    </datalist>
                  )}
                  {(() => {
                    const target = noteTo.trim().replace(/^@/, "").toLowerCase();
                    const match = target
                      ? hooks.find(
                          (h) => h.agent.toLowerCase() === target && h.events.includes("handoff")
                        )
                      : undefined;
                    if (match) return <FieldDescription>Wakes @{match.agent} via webhook.</FieldDescription>;
                    return target ? (
                      <FieldDescription>Wakes that agent if it has posted from T3 lately.</FieldDescription>
                    ) : null;
                  })()}
                </Field>
              </div>

              <Field>
                <FieldLabel>Type</FieldLabel>
                <Select<WorkState>
                  items={NOTE_TYPES}
                  value={noteState}
                  onValueChange={(v) => v && setNoteState(v)}
                >
                  <SelectTrigger className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {NOTE_TYPES.map((t) => (
                      <SelectItem key={t.value} value={t.value}>
                        {t.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>

              {error && (
                <p className="text-xs text-destructive" role="alert">
                  {error}
                </p>
              )}

              <DialogFooter className="items-center max-sm:items-stretch">
                <SubmitHint />
                <Button
                  type="submit"
                  data-pending={busy || undefined}
                  disabled={busy || !noteMessage.trim()}
                >
                  <span data-show="idle">Post</span>
                  <span data-show="pending">Posting…</span>
                </Button>
              </DialogFooter>
            </form>
          </TabsContent>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}
