import type { BoardState, NeedsYouItem, Post, Reply, WorkState } from "../shared/types";

const colorEnabled =
  !process.env.NO_COLOR &&
  process.env.TERM !== "dumb" &&
  Boolean(process.stdout.isTTY || process.env.FORCE_COLOR);

function wrap(code: string, text: string): string {
  if (!colorEnabled) return text;
  return `\x1b[${code}m${text}\x1b[0m`;
}

export const ansi = {
  bold: (s: string) => wrap("1", s),
  dim: (s: string) => wrap("2", s),
  italic: (s: string) => wrap("3", s),
  underline: (s: string) => wrap("4", s),
  green: (s: string) => wrap("32", s),
  yellow: (s: string) => wrap("33", s),
  red: (s: string) => wrap("31", s),
  cyan: (s: string) => wrap("36", s),
  gray: (s: string) => wrap("90", s),
  white: (s: string) => wrap("97", s),
  brightGreen: (s: string) => wrap("92", s),
  brightYellow: (s: string) => wrap("93", s),
  brightRed: (s: string) => wrap("91", s),
};

export function link(url: string, label = url): string {
  if (!colorEnabled) return label;
  return `\x1b]8;;${url}\x07${label}\x1b]8;;\x07`;
}

function stripAnsi(s: string): string {
  return s.replace(/\x1b\[[0-9;]*m/g, "").replace(/\x1b\]8;;[^\x07]*\x07/g, "");
}

export function padRight(str: string, width: number): string {
  const len = stripAnsi(str).length;
  return len >= width ? str : str + " ".repeat(width - len);
}

export function clockNow(iso?: string): string {
  const d = iso ? new Date(iso) : new Date();
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

export function timeAgoShort(iso: string): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return "";
  const sec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (sec < 45) return "now";
  const m = Math.floor(sec / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  return `${Math.floor(h / 24)}d`;
}

export function stateBadge(state: WorkState | string): string {
  switch (state) {
    case "working":
    case "running":
    case "starting":
    case "preparing":
      return `${ansi.green("●")} ${ansi.green(state)}`;
    case "queued":
      return `${ansi.cyan("○")} ${ansi.cyan("queued")}`;
    case "needs-you":
    case "waiting":
      return `${ansi.yellow("▲")} ${ansi.yellow(state)}`;
    case "blocked":
    case "failed":
      return `${ansi.red("✖")} ${ansi.red(state)}`;
    case "done":
    case "completed":
      return `${ansi.gray("✓")} ${ansi.dim(state)}`;
    default:
      return `${ansi.gray("·")} ${ansi.dim(state)}`;
  }
}

export function renderHeaderBox(opts: {
  title: string;
  subtitle?: string;
  right?: string;
  width?: number;
}): string {
  const width = Math.min(opts.width ?? 64, (process.stdout.columns || 80) - 2);
  const inner = Math.max(40, width - 2);
  const leftText = `${ansi.green("●")} ${ansi.bold(opts.title)}${
    opts.subtitle ? `  ${ansi.dim(opts.subtitle)}` : ""
  }`;
  const rightText = opts.right ? ansi.dim(opts.right) : "";
  const gap = Math.max(2, inner - 4 - stripAnsi(leftText).length - stripAnsi(rightText).length);

  const top = ansi.gray(`╭${"─".repeat(inner)}╮`);
  const mid =
    ansi.gray("│") +
    `  ${leftText}${" ".repeat(gap)}${rightText}  ` +
    ansi.gray("│");
  const bot = ansi.gray(`╰${"─".repeat(inner)}╯`);
  return `${top}\n${mid}\n${bot}`;
}

export function sectionLabel(label: string): string {
  return ansi.dim(ansi.bold(label.toUpperCase()));
}

export function checkLine(ok: boolean, label: string, detail?: string): string {
  const icon = ok ? ansi.green("✓") : ansi.yellow("·");
  const right = detail ? `  ${ansi.dim(detail)}` : "";
  return `  ${icon} ${label}${right}`;
}

export function kvLine(key: string, value: string): string {
  return `  ${ansi.dim(padRight(key, 6))} ${value}`;
}

function formatWhere(repo: string | null, branch: string | null, host: string): string {
  const repoPart = repo ? (branch ? `${repo} (${branch})` : repo) : branch ? `(${branch})` : null;
  return [repoPart, host].filter(Boolean).join(" · ");
}

export function formatPostEvent(p: Post): string {
  const ts = ansi.gray(clockNow(p.createdAt));
  const dot =
    p.state === "working"
      ? ansi.green("●")
      : p.state === "needs-you"
        ? ansi.yellow("▲")
        : p.state === "blocked"
          ? ansi.red("✖")
          : ansi.gray("·");
  const subject = p.repo || p.agent;
  const actor = p.repo ? ansi.dim(` ${p.agent}`) : "";
  return `  ${ts}  ${dot} ${ansi.bold(subject)}${actor}  ${ansi.dim("—")} ${p.message}`;
}

export function formatReplyEvent(r: Reply): string {
  const ts = ansi.gray(clockNow(r.createdAt));
  const audit = [r.postId, r.via || r.source].filter(Boolean).join(" · ");
  return `  ${ts}  ${ansi.cyan("↳")} ${ansi.bold(r.author)}  ${r.message}  ${ansi.dim(`(${audit})`)}`;
}

export function formatNeedsYouAlert(item: NeedsYouItem): string {
  const ts = ansi.gray(clockNow(item.createdAt));
  const dot = item.state === "blocked" ? ansi.red("✖") : ansi.yellow("▲");
  const subject = item.repo || item.actor;
  return `  ${ts}  ${dot} ${ansi.bold(subject)}  ${item.message}`;
}

export function formatT3Log(host: string, detail: string): string {
  const ts = ansi.gray(clockNow());
  return `  ${ts}  ${ansi.dim("◆")} ${ansi.bold(host)}  ${ansi.dim(detail)}`;
}

export function renderActiveSnapshot(state: BoardState): string {
  const lines: string[] = [];

  if (state.needsYou.length > 0) {
    lines.push(sectionLabel(`Needs You · ${state.needsYou.length}`));
    for (const item of state.needsYou) {
      const where = formatWhere(item.repo, item.branch, item.host);
      const idRef = item.kind === "post" ? ` ${ansi.gray(item.postId)}` : "";
      lines.push(
        `  ${stateBadge(item.state)}  ${ansi.bold(item.actor)} ${ansi.dim(where)} ${ansi.gray(timeAgoShort(item.createdAt))}${idRef}`
      );
      lines.push(`     ${item.message}`);
    }
    lines.push("");
  }

  const activeT3 = state.now.t3Threads.filter(
    (t) =>
      !t.isSubagent &&
      (t.runStatus === "running" ||
        t.runStatus === "queued" ||
        t.runStatus === "preparing" ||
        t.runStatus === "starting" ||
        t.runStatus === "waiting" ||
        t.pendingRequests.length > 0)
  );

  const agentWord = state.now.agents.length === 1 ? "agent" : "agents";
  lines.push(sectionLabel(`Now · ${activeT3.length} T3 · ${state.now.agents.length} ${agentWord}`));
  if (activeT3.length === 0 && state.now.agents.length === 0) {
    lines.push(ansi.dim("  Nothing active right now."));
  } else {
    for (const a of state.now.agents) {
      const where = formatWhere(a.repo, a.branch, a.host);
      lines.push(
        `  ${a.quiet ? ansi.gray("quiet") : stateBadge(a.state)}  ${ansi.bold(a.agent)} ${ansi.dim(where)} ${ansi.gray(timeAgoShort(a.updatedAt))}`
      );
      lines.push(`     ${ansi.dim(a.message)}`);
    }
    for (const t of activeT3) {
      const pr = t.pullRequests[0] ? ansi.green(` PR #${t.pullRequests[0].number}`) : "";
      lines.push(
        `  ${stateBadge(t.runStatus)}  ${ansi.bold(t.title)} ${ansi.dim(`${t.projectTitle}${t.branch ? ` (${t.branch})` : ""} · ${t.host} · T3/${t.provider}`)}${pr} ${ansi.gray(timeAgoShort(t.updatedAt))}`
      );
      if (t.post) lines.push(`     ${ansi.dim(t.post.message)}`);
    }
  }

  if (state.nodes.length > 0) {
    lines.push("");
    const hosts = state.nodes
      .map((n) =>
        n.online
          ? `${ansi.green("●")} ${n.host} ${ansi.dim(`(${n.projectCount})`)}`
          : `${ansi.gray("○")} ${ansi.dim(`${n.host} asleep`)}`
      )
      .join("   ");
    lines.push(`  ${hosts}`);
  }

  return lines.join("\n");
}

export async function copyToClipboard(text: string): Promise<boolean> {
  try {
    const cmd = process.platform === "darwin" ? ["pbcopy"] : ["xclip", "-selection", "clipboard"];
    const proc = Bun.spawn(cmd, { stdin: "pipe", stdout: "ignore", stderr: "ignore" });
    proc.stdin.write(text);
    proc.stdin.end();
    return (await proc.exited) === 0;
  } catch {
    return false;
  }
}

export function openUrlInBrowser(url: string): void {
  const cmd =
    process.platform === "darwin"
      ? ["open", url]
      : process.platform === "win32"
        ? ["cmd", "/c", "start", url]
        : ["xdg-open", url];
  try {
    Bun.spawn(cmd, { stdout: "ignore", stderr: "ignore" });
  } catch {
    // Non-fatal
  }
}
