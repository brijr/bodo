import type { Post } from "../shared/types";
import type { AlwaysKind } from "../shared/always";
/** "merges in ui": what a standing yes covers. */
export function alwaysLabel(kind: AlwaysKind, repo: string): string {
  return `${kind === "merge" ? "merges" : "pushes"} in ${repo}`;
}

export function timeAgo(iso: string): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return "now";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 365) return `${days}d`;
  return `${Math.floor(days / 365)}y`;
}

export function formatCount(n: number): string {
  return Number.isFinite(n) ? n.toLocaleString() : "0";
}

export async function parseErrorResponse(res: Response, fallback: string): Promise<string> {
  try {
    const text = await res.text();
    if (!text) return fallback;
    try {
      const parsed = JSON.parse(text) as { error?: string };
      if (typeof parsed.error === "string" && parsed.error.trim()) {
        return parsed.error.trim();
      }
    } catch {
      // Plain text error
    }
    return text.slice(0, 180);
  } catch {
    return fallback;
  }
}

export function isActiveT3Status(status: string): boolean {
  return (
    status === "running" ||
    status === "queued" ||
    status === "preparing" ||
    status === "starting" ||
    status === "waiting"
  );
}

export function isFailedT3Status(status: string): boolean {
  return status === "failed" || status === "error" || status === "errored";
}

export function readStored(key: string): string {
  try {
    return localStorage.getItem(key) || "";
  } catch {
    return "";
  }
}

export function writeStored(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Private mode or storage disabled
  }
}

export function ago(iso: string): string {
  const t = timeAgo(iso);
  return !t ? "" : t === "now" ? "just now" : `${t} ago`;
}

/** Where something left for an agent has got to, the status first: a few words in a list, more once it is open. */
export function handoffLabel(p: Pick<Post, "to" | "handoff">, full = false): string | null {
  if (!p.to) return null;
  const who = `for ${p.to}`;
  if (!p.handoff) return who;
  const { status, by, at, wokenAt } = p.handoff;
  if (status === "open") return `open ${who}${full && wokenAt ? `, woken ${ago(wokenAt)}` : ""}`;
  if (!by) return `${status} ${who}`;
  const label = `${status} by ${by}`;
  if (!full) return label;
  return `${by.toLowerCase() === p.to.toLowerCase() ? "" : `${who}, `}${label} ${ago(at)}`;
}

const HOSTED_T3 = "https://app.t3.codes";

// The T3 iPhone and Android apps claim app.t3.codes thread links, so on a phone a tap opens the app
const onPhone = () => matchMedia("(hover: none) and (pointer: coarse)").matches;

/**
 * Where "Open T3" goes. Thread links from the hub end in /<environment>/<thread> on that machine's
 * T3 web app; the same thread opens in the T3 app instead: the phone app through its app.t3.codes
 * links, the desktop app through its t3code:// links.
 */
export function t3Href(t3Url: string): string {
  try {
    const [environmentId, threadId] = new URL(t3Url).pathname.split("/").filter(Boolean).slice(-2);
    if (!environmentId || !threadId) return t3Url;
    const segment = (id: string) =>
      encodeURIComponent(decodeURIComponent(id)).replace(/[.!~*'()]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
    const path = `threads/${segment(environmentId)}/${segment(threadId)}`;
    return onPhone() ? `${HOSTED_T3}/${path}` : `t3code://${path}`;
  } catch {
    return t3Url;
  }
}

/** Props for an "Open T3" link. The desktop app's link opens in place, not in an empty new tab. */
export function t3LinkProps(t3Url: string): { href: string; target?: string; rel?: string } {
  const href = t3Href(t3Url);
  return href.startsWith("t3code:") ? { href } : { href, target: "_blank", rel: "noreferrer" };
}

/** A button's words for a link an agent attached: where it goes. */
export function linkLabel(url: string): string {
  try {
    return `Open ${new URL(url).hostname.replace(/^www\./, "")}`;
  } catch {
    return "Open link";
  }
}

export interface ThreadMessage {
  role: string;
  text: string;
}

/** Pull recent messages out of `t3 thread show --json` output. */
export function extractMessagesFromShow(
  output: unknown,
  options: { maxChars?: number; limit?: number } = {}
): ThreadMessage[] {
  const { maxChars = 600, limit = 5 } = options;
  if (!output || typeof output !== "object") return [];
  const obj = output as Record<string, unknown>;
  const rawList = Array.isArray(obj.messages)
    ? obj.messages
    : Array.isArray(obj.latestMessages)
      ? obj.latestMessages
      : [];
  const mapped = rawList
    .map((m) => {
      if (!m || typeof m !== "object") return null;
      const item = m as Record<string, unknown>;
      const text = String(item.text || item.content || item.message || "").trim();
      if (!text) return null;
      const clipped = maxChars > 0 && text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text;
      return { role: String(item.role || "message"), text: clipped };
    })
    .filter((x): x is ThreadMessage => Boolean(x));
  return limit > 0 ? mapped.slice(-limit) : mapped;
}

/** Latest assistant-authored message in a thread, if any. */
export function latestAssistantMessage(messages: ThreadMessage[]): ThreadMessage | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const role = messages[i]!.role.toLowerCase();
    if (role === "assistant" || role === "model") return messages[i]!;
  }
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]!.role.toLowerCase() !== "user") return messages[i]!;
  }
  return null;
}

export function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** The words on an Undo message for an answer. */
export const answeredLabel = (answer: string, did = "Answered"): string =>
  `${did} “${truncate(answer.replace(/\s+/g, " "), 32)}”`;

/** Which question or task something was for. */
export const aboutWhat = (repo: string | null, message: string): string =>
  `${repo ? `${repo}: ` : ""}${truncate(message, 120)}`;

export const unreachableNote = (what: "answer" | "reply"): string =>
  `Your ${what} can’t wake this agent. It waits here until the agent checks.`;

/**
 * Oldest first, by the time each item had when it came (`cameAt`, from the last call): T3 stamps a
 * waiting thread again on every sync, and that must not move its card. One that left the list and
 * came back is placed afresh.
 */
export function oldestFirst<T extends { id: string; createdAt: string }>(
  items: readonly T[],
  cameAt: ReadonlyMap<string, string> = new Map()
): { sorted: T[]; at: Map<string, string> } {
  const at = new Map(items.map((i) => [i.id, cameAt.get(i.id) ?? i.createdAt]));
  return { sorted: [...items].sort((a, b) => at.get(a.id)!.localeCompare(at.get(b.id)!)), at };
}

export async function copyToClipboard(text: string): Promise<boolean> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to legacy textarea fallback (e.g. non-HTTPS tailnet origin)
    }
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}
