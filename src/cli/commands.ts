import { validRexBlock } from "../shared/rex";
import type { RexDelivery, AgentEvent, BoardState, NeedsYouItem, Post, PostAnswer, Reply, WorkState } from "../shared/types";
import { getLocalHostname, getTailscaleInfo } from "../shared/tailscale";
import { inferGitContext, loadConfig, resolveHubUrl, saveConfig } from "./config";
import {
  ansi,
  clockNow,
  formatNeedsYouAlert,
  formatPostEvent,
  formatReplyEvent,
  formatT3Log,
  renderActiveSnapshot,
  renderHeaderBox,
  sectionLabel,
  stateBadge,
  timeAgoShort,
} from "./ui";

async function safeFetch(url: string, init?: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch (err) {
    console.error(
      `Could not reach Bodo at ${url}: ${err instanceof Error ? err.message : String(err)}`
    );
    process.exit(1);
  }
}

/** Uploads a picture to the hub and returns its ID. */
async function uploadImage(hubUrl: string, file: string): Promise<string> {
  const blob = Bun.file(file);
  if (!(await blob.exists())) {
    console.error(`No such image: ${file}`);
    process.exit(1);
  }
  const res = await safeFetch(`${hubUrl}/api/images`, { method: "POST", body: blob });
  if (!res.ok) {
    console.error(`Could not upload ${file} (${res.status}): ${await res.text()}`);
    process.exit(1);
  }
  return ((await res.json()) as { id: string }).id;
}

export async function runPost(opts: {
  message: string;
  details?: string;
  state: WorkState;
  agent?: string;
  host?: string;
  repo?: string;
  branch?: string;
  topic?: string;
  rexBlock?: string;
  rexSession?: string;
  to?: string;
  choices?: string[];
  multiSelect?: boolean;
  recommended?: string;
  images?: string[];
  url?: string;
}): Promise<void> {
  const hubUrl = resolveHubUrl(opts.url);
  const [git, ts] = await Promise.all([inferGitContext(), getTailscaleInfo()]);
  const images: string[] = [];
  for (const file of opts.images ?? []) images.push(await uploadImage(hubUrl, file));

  const payload = {
    message: opts.message,
    details: opts.details,
    state: opts.state,
    agent: opts.agent || process.env.BODO_AGENT || process.env.USER || "cli",
    source: "cli" as const,
    host: opts.host || ts.hostName || getLocalHostname(),
    repo: opts.repo ?? git.repo,
    branch: opts.branch ?? git.branch,
    topic: opts.topic ?? null,
    to: opts.to ?? null,
    choices: opts.choices,
    multiSelect: opts.multiSelect || undefined,
    recommended: opts.recommended,
    images: images.length > 0 ? images : undefined,
    // Background processes can serve multiple panes. Only inherit the pane in a terminal.
    threadId: opts.rexBlock ? undefined : process.env.T3CODE_THREAD_ID || undefined,
    rexBlock: opts.rexBlock || (!process.env.T3CODE_THREAD_ID && process.stdin.isTTY ? process.env.REX_BLOCK : undefined),
    rexSession: opts.rexSession,
  };

  const res = await safeFetch(`${hubUrl}/api/posts`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    console.error(`Failed to post (${res.status}): ${await res.text()}`);
    process.exit(1);
  }

  const created = (await res.json()) as Post & { answers?: PostAnswer[] };
  console.log(
    `${stateBadge(created.state)}  ${ansi.dim(created.id)}  ${ansi.bold(created.agent)}${
      created.repo ? ansi.dim(` · ${created.repo}`) : ""
    }`
  );
  for (const a of created.answers ?? []) {
    console.log(`\nYou asked: ${a.question}`);
    for (const r of a.replies) console.log(`${ansi.cyan("↳")} ${ansi.dim(r.author)} ${r.message}`);
    if (a.replies.length === 0) console.log(ansi.dim("Closed without a reply."));
  }
}

export async function runActive(opts: {
  repo?: string;
  host?: string;
  url?: string;
  json?: boolean;
}): Promise<void> {
  const hubUrl = resolveHubUrl(opts.url);
  const params = new URLSearchParams();
  if (opts.repo) params.set("repo", opts.repo);
  if (opts.host) params.set("host", opts.host);
  const qs = params.toString() ? `?${params.toString()}` : "";

  const res = await safeFetch(`${hubUrl}/api/state${qs}`);
  if (!res.ok) {
    console.error(`Failed to reach board at ${hubUrl} (${res.status})`);
    process.exit(1);
  }
  const state = (await res.json()) as BoardState;

  if (opts.json) {
    console.log(JSON.stringify(state, null, 2));
    return;
  }

  console.log("");
  console.log(renderActiveSnapshot(state));
  console.log("");
}

export async function runTail(opts: {
  limit: number;
  repo?: string;
  host?: string;
  url?: string;
}): Promise<void> {
  const hubUrl = resolveHubUrl(opts.url);
  const params = new URLSearchParams({ limit: String(opts.limit) });
  if (opts.repo) params.set("repo", opts.repo);
  if (opts.host) params.set("host", opts.host);

  const res = await safeFetch(`${hubUrl}/api/state?${params.toString()}`);
  if (!res.ok) {
    console.error(`Failed to reach board at ${hubUrl} (${res.status})`);
    process.exit(1);
  }
  const state = (await res.json()) as BoardState;
  if (state.stream.length === 0) {
    console.log(ansi.dim("No posts yet."));
    return;
  }

  console.log("");
  console.log(sectionLabel(`Stream · ${state.stream.length}`));
  for (const p of state.stream) {
    const repoPart = p.repo
      ? p.branch
        ? `${p.repo} (${p.branch})`
        : p.repo
      : p.branch
        ? `(${p.branch})`
        : null;
    const where = [repoPart, p.host].filter(Boolean).join(" · ");
    const toTag = p.to ? ` → @${p.to}` : "";
    console.log(
      `  ${stateBadge(p.state)}  ${ansi.bold(p.agent)}${ansi.dim(toTag)} ${ansi.dim(where)} ${ansi.gray(
        `${timeAgoShort(p.createdAt)} · ${p.id}`
      )}`
    );
    console.log(`     ${p.message}`);
    for (const r of p.replies) {
      console.log(`     ${ansi.cyan("↳")} ${ansi.bold(r.author)} ${r.message}`);
    }
  }
  console.log("");
}

export async function runWatch(opts: {
  url?: string;
  forAgent?: string;
  rexBlock?: string;
  host?: string;
  exec?: string;
  json?: boolean;
}): Promise<void> {
  const hubUrl = resolveHubUrl(opts.url);

  if (opts.rexBlock && (!validRexBlock(opts.rexBlock) || !opts.forAgent || opts.exec !== undefined)) {
    console.error("Use --rex-block <full-id> with --for <agent> and without --exec.");
    process.exit(1);
  }
  if (opts.forAgent) {
    await runAgentWatch({
      hubUrl,
      agent: opts.forAgent.trim().replace(/^@/, ""),
      exec: opts.exec,
      rexBlock: opts.rexBlock,
      host: opts.rexBlock ? opts.host || (await getTailscaleInfo()).hostName : undefined,
      json: Boolean(opts.json),
    });
    return;
  }

  console.log("");
  console.log(
    renderHeaderBox({
      title: "BODO WATCH",
      subtitle: "live stream",
      right: hubUrl.replace(/^https?:\/\//, ""),
    })
  );
  console.log("");

  const stateRes = await safeFetch(`${hubUrl}/api/state`);
  if (!stateRes.ok) {
    console.error(`Could not connect to ${hubUrl} (${stateRes.status})`);
    process.exit(1);
  }
  const initial = (await stateRes.json()) as BoardState;
  console.log(renderActiveSnapshot(initial));
  console.log("");
  console.log(sectionLabel("Live Activity"));

  const handleEvent = (ev: string, raw: string) => {
    try {
      const parsed = JSON.parse(raw);
      if (ev === "post") console.log(formatPostEvent(parsed as Post));
      else if (ev === "reply") console.log(formatReplyEvent(parsed as Reply));
      else if (ev === "needs_you") {
        const item = parsed as NeedsYouItem;
        if (item.kind !== "post") console.log(formatNeedsYouAlert(item));
      } else if (ev === "t3_sync") {
        const info = parsed as { host: string; projectCount: number; activeCount: number };
        console.log(
          formatT3Log(info.host, `${info.activeCount} active · ${info.projectCount} projects`)
        );
      }
    } catch {
      // Ignore malformed SSE payload
    }
  };

  let stopping = false;
  process.on("SIGINT", () => {
    stopping = true;
    console.log(`\n${ansi.gray(clockNow())}  ${ansi.dim("Stopped watching.")}`);
    process.exit(0);
  });

  while (!stopping) {
    try {
      const res = await fetch(`${hubUrl}/api/events`, {
        headers: { accept: "text/event-stream" },
      });
      if (!res.ok || !res.body) {
        await Bun.sleep(2500);
        continue;
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let eventName = "";
      let dataBuf = "";

      while (!stopping) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let nl = buffer.indexOf("\n");
        while (nl !== -1) {
          const line = buffer.slice(0, nl).replace(/\r$/, "");
          buffer = buffer.slice(nl + 1);
          if (line === "") {
            if (eventName && dataBuf) {
              handleEvent(eventName, dataBuf);
            }
            eventName = "";
            dataBuf = "";
          } else if (line.startsWith("event:")) {
            eventName = line.slice(6).trim();
          } else if (line.startsWith("data:")) {
            dataBuf += (dataBuf ? "\n" : "") + line.slice(5).trim();
          }
          nl = buffer.indexOf("\n");
        }
      }
    } catch {
      // Transient drop; retry quietly
    }
    if (!stopping) {
      await Bun.sleep(2500);
    }
  }
}

/** Send only to the pane enrolled locally, never a destination supplied by an event. */
export async function submitRex(block: string, text: string, executable = "rex"): Promise<boolean> {
  // Reject terminal controls, including escape sequences that could end a paste.
  if (!validRexBlock(block) || !text || /[\x00-\x08\x0b-\x1f\x7f]/.test(text)) return false;
  try {
    const proc = Bun.spawn([executable, "send", "--autostart=false", "--submit", "-s", block, "-b", block], {
      stdin: new Response(text),
      stdout: "ignore",
      stderr: "inherit",
      timeout: 10_000,
    });
    return (await proc.exited) === 0;
  } catch {
    return false;
  }
}

async function runAgentWatch(opts: {
  rexBlock?: string;
  host?: string;
  hubUrl: string;
  agent: string;
  exec?: string;
  json: boolean;
}): Promise<void> {
  if (!opts.json) {
    console.log("");
    console.log(
      renderHeaderBox({
        title: "BODO WATCH",
        subtitle: `@${opts.agent}`,
        right: opts.hubUrl.replace(/^https?:\/\//, ""),
      })
    );
    if (opts.rexBlock) console.log(ansi.dim(`  Rex: ${opts.host} / ${opts.rexBlock} · dedicated agent pane only`));
    if (opts.exec) {
      console.log(ansi.dim(`  exec: ${opts.exec}`));
    }
    console.log("");
  }

  let stopping = false;
  let lastEventId = "";
  process.on("SIGINT", () => {
    stopping = true;
    if (!opts.json) {
      console.log(`\n${ansi.gray(clockNow())}  ${ansi.dim("Stopped watching.")}`);
    }
    process.exit(0);
  });

  const query = new URLSearchParams({ for: opts.agent });
  if (opts.rexBlock && opts.host) {
    query.set("rexBlock", opts.rexBlock);
    query.set("host", opts.host);
  }
  // A lost acknowledgement can lead to a manual retry with a new claim.
  const submitted = new Set<string>();
  const handleRexDelivery = async (raw: string, block: string) => {
    const { postId, replyId, claim, text } = JSON.parse(raw) as RexDelivery;
    const ok = submitted.has(replyId) || (await submitRex(block, text));
    if (ok) {
      submitted.add(replyId);
      if (submitted.size > 200) submitted.delete(submitted.values().next().value!);
    }
    const ack = await fetch(`${opts.hubUrl}/api/posts/${encodeURIComponent(postId)}/delivery-ack`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ replyId, claim, ok }),
      signal: AbortSignal.timeout(4_000),
    }).catch(() => null);
    if (!ack?.ok) console.error(`Could not confirm Rex delivery for ${postId}.`);
    else if (opts.json) console.log(JSON.stringify({ postId, replyId, ok }));
    else console.log(`Rex ${ok ? "submitted" : "failed"} · ${postId}`);
  };

  const handleAgentEvent = async (raw: string) => {
    let ev: AgentEvent;
    try {
      ev = JSON.parse(raw) as AgentEvent;
    } catch {
      return;
    }
    if (opts.json) {
      console.log(raw);
    } else {
      const label =
        ev.event === "reply"
          ? ansi.cyan("REPLY")
          : ev.event === "handoff"
            ? ansi.bold("HANDOFF")
            : ansi.green("TODO DONE");
      const preview =
        ev.event === "reply" && ev.reply
          ? `${ev.reply.author}: ${ev.reply.message}`
          : `${ev.post.agent}: ${ev.post.message}`;
      console.log(`${ansi.gray(clockNow())}  ${label}  ${ansi.dim(ev.post.id)}  ${preview}`);
    }

    if (opts.exec) {
      try {
        const proc = Bun.spawn(["sh", "-c", opts.exec], {
          stdin: new Response(raw),
          stdout: "inherit",
          stderr: "inherit",
          env: {
            ...process.env,
            BODO_EVENT: ev.event,
            BODO_AGENT: ev.agent,
            BODO_POST_ID: ev.post.id,
            BODO_TEXT: ev.text,
          },
        });
        const code = await proc.exited;
        if (code !== 0) {
          console.error(`${ansi.gray(clockNow())}  exec exited with code ${code}`);
        }
      } catch (err) {
        console.error(
          `${ansi.gray(clockNow())}  exec failed: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
  };

  while (!stopping) {
    try {
      const headers: Record<string, string> = { accept: "text/event-stream" };
      if (lastEventId) headers["last-event-id"] = lastEventId;
      const res = await fetch(
        `${opts.hubUrl}/api/events/agent?${query}`,
        { headers }
      );
      if (!res.ok || !res.body) {
        await Bun.sleep(2500);
        continue;
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let eventId = "";
      let eventName = "";
      let dataBuf = "";

      while (!stopping) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let nl = buffer.indexOf("\n");
        while (nl !== -1) {
          const line = buffer.slice(0, nl).replace(/\r$/, "");
          buffer = buffer.slice(nl + 1);
          if (line === "") {
            if (eventName && dataBuf) {
              if (eventId) lastEventId = eventId;
              if (opts.rexBlock) {
                if (eventName === "rex_delivery") await handleRexDelivery(dataBuf, opts.rexBlock);
              } else if (eventName !== "rex_delivery") {
                await handleAgentEvent(dataBuf);
              }
            }
            eventId = "";
            eventName = "";
            dataBuf = "";
          } else if (line.startsWith("id:")) {
            eventId = line.slice(3).trim();
          } else if (line.startsWith("event:")) {
            eventName = line.slice(6).trim();
          } else if (line.startsWith("data:")) {
            dataBuf += (dataBuf ? "\n" : "") + line.slice(5).trim();
          }
          nl = buffer.indexOf("\n");
        }
      }
    } catch {
      // Transient drop; retry quietly
    }
    if (!stopping) {
      await Bun.sleep(2500);
    }
  }
}

export async function runReply(opts: {
  postId: string;
  message: string;
  author?: string;
  keepOpen?: boolean;
  url?: string;
}): Promise<void> {
  const hubUrl = resolveHubUrl(opts.url);
  const res = await safeFetch(`${hubUrl}/api/posts/${encodeURIComponent(opts.postId)}/replies`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      message: opts.message,
      author: opts.author || process.env.USER || "cli",
      source: "cli",
      // Left out, it closes a question but not a handoff
      resolve: opts.keepOpen ? false : undefined,
    }),
  });
  if (!res.ok) {
    console.error(`Failed to reply (${res.status}): ${await res.text()}`);
    process.exit(1);
  }
  console.log(`${ansi.cyan("↳")} Replied to ${ansi.dim(opts.postId)}`);
}

export async function runTake(opts: { postId: string; author?: string; url?: string }): Promise<void> {
  const hubUrl = resolveHubUrl(opts.url);
  const res = await safeFetch(`${hubUrl}/api/posts/${encodeURIComponent(opts.postId)}/take`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ author: opts.author || process.env.USER || "cli" }),
  });
  if (!res.ok) {
    const { error } = (await res.json().catch(() => ({}))) as { error?: string };
    console.error(error ?? `Failed to take it (${res.status})`);
    process.exit(1);
  }
  console.log(`${ansi.green("✓")} Took ${ansi.dim(opts.postId)}`);
}

export async function runResolve(opts: { postId: string; author?: string; url?: string }): Promise<void> {
  const hubUrl = resolveHubUrl(opts.url);
  const res = await safeFetch(`${hubUrl}/api/posts/${encodeURIComponent(opts.postId)}/resolve`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ author: opts.author }),
  });
  if (!res.ok) {
    console.error(`Failed to resolve (${res.status}): ${await res.text()}`);
    process.exit(1);
  }
  console.log(`${ansi.green("✓")} Resolved ${ansi.dim(opts.postId)}`);
}

export function runSetUrl(url: string): void {
  const clean = url.replace(/\/$/, "");
  saveConfig({ ...loadConfig(), url: clean });
  console.log(`${ansi.green("✓")} Default Bodo URL set to ${ansi.bold(clean)}`);
}
