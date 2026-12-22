import React, { createContext, useContext } from "react";
import { Bot } from "lucide-react";
import { cn } from "cn";
import type { T3Project } from "../../shared/types";

type ProjectIconSpec = NonNullable<T3Project["icon"]>;

/** Project icons picked in T3, by lowercased project title. */
export const ProjectIconsContext = createContext<ReadonlyMap<string, ProjectIconSpec>>(new Map());

// Tailwind's 500 shades, the names T3 stores with a project icon
const COLORS: Record<string, string> = {
  gray: "oklch(0.551 0.027 264.4)",
  slate: "oklch(0.554 0.046 257.4)",
  zinc: "oklch(0.552 0.016 285.9)",
  stone: "oklch(0.553 0.013 58.1)",
  red: "oklch(0.637 0.237 25.3)",
  orange: "oklch(0.705 0.213 47.6)",
  amber: "oklch(0.769 0.188 70.1)",
  yellow: "oklch(0.795 0.184 86)",
  lime: "oklch(0.768 0.233 130.8)",
  green: "oklch(0.723 0.219 149.6)",
  emerald: "oklch(0.696 0.17 162.5)",
  teal: "oklch(0.704 0.14 182.5)",
  cyan: "oklch(0.715 0.143 215.2)",
  sky: "oklch(0.685 0.169 237.3)",
  blue: "oklch(0.623 0.214 259.8)",
  indigo: "oklch(0.585 0.233 277.1)",
  violet: "oklch(0.606 0.25 292.7)",
  purple: "oklch(0.627 0.265 303.9)",
  fuchsia: "oklch(0.667 0.295 322.2)",
  pink: "oklch(0.656 0.241 354.3)",
  rose: "oklch(0.645 0.246 16.4)",
};
// For projects with no icon: one per name, so the same project always looks the same
const TILE_COLORS = ["sky", "violet", "emerald", "orange", "rose", "cyan", "indigo", "teal", "pink", "amber"];

function hash(text: string): number {
  let h = 0;
  for (const ch of text) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return h;
}

/** First visible grapheme cluster so emoji / ZWJ sequences never split surrogate pairs. */
function firstGrapheme(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return "?";
  if (typeof Intl !== "undefined" && "Segmenter" in Intl) {
    const seg = new Intl.Segmenter(undefined, { granularity: "grapheme" });
    const first = seg.segment(trimmed)[Symbol.iterator]().next().value;
    if (first?.segment) return first.segment;
  }
  return Array.from(trimmed)[0] ?? "?";
}

const box = "inline-block size-3.5 shrink-0";

export function ProjectIcon({ name, className }: { name: string; className?: string }) {
  const icon = useContext(ProjectIconsContext).get(name.toLowerCase());
  if (icon) {
    const url = `/api/icons/${icon.name}.svg`;
    return (
      <span
        aria-hidden="true"
        className={cn(box, className)}
        style={{
          backgroundColor: COLORS[icon.color] ?? "currentColor",
          mask: `url(${url}) center / contain no-repeat`,
          WebkitMask: `url(${url}) center / contain no-repeat`,
        }}
      />
    );
  }
  const color = COLORS[TILE_COLORS[hash(name.toLowerCase()) % TILE_COLORS.length]!]!;
  return (
    <span
      aria-hidden="true"
      className={cn(box, "inline-flex! items-center justify-center rounded-[4px] text-[9px] leading-none font-semibold uppercase", className)}
      style={{ color, backgroundColor: `color-mix(in oklab, ${color} 18%, transparent)` }}
    >
      {firstGrapheme(name)}
    </span>
  );
}

/** A project as the picture beside a post. Only an icon picked in T3 brings its own color. */
export function ProjectAvatar({ name }: { name: string }) {
  const icon = useContext(ProjectIconsContext).get(name.toLowerCase());
  return (
    <span
      aria-hidden="true"
      className="flex size-8 shrink-0 items-center justify-center rounded-full bg-foreground/[0.07] text-[14px] leading-none font-semibold text-foreground/70 uppercase select-none"
    >
      {icon ? <ProjectIcon name={name} className="size-4" /> : firstGrapheme(name)}
    </span>
  );
}

// Logo paths from Simple Icons (CC0)
const CLAUDE =
  "m4.7144 15.9555 4.7174-2.6471.079-.2307-.079-.1275h-.2307l-.7893-.0486-2.6956-.0729-2.3375-.0971-2.2646-.1214-.5707-.1215-.5343-.7042.0546-.3522.4797-.3218.686.0608 1.5179.1032 2.2767.1578 1.6514.0972 2.4468.255h.3886l.0546-.1579-.1336-.0971-.1032-.0972L6.973 9.8356l-2.55-1.6879-1.3356-.9714-.7225-.4918-.3643-.4614-.1578-1.0078.6557-.7225.8803.0607.2246.0607.8925.686 1.9064 1.4754 2.4893 1.8336.3643.3035.1457-.1032.0182-.0728-.164-.2733-1.3539-2.4467-1.445-2.4893-.6435-1.032-.17-.6194c-.0607-.255-.1032-.4674-.1032-.7285L6.287.1335 6.6997 0l.9957.1336.419.3642.6192 1.4147 1.0018 2.2282 1.5543 3.0296.4553.8985.2429.8318.091.255h.1579v-.1457l.1275-1.706.2368-2.0947.2307-2.6957.0789-.7589.3764-.9107.7468-.4918.5828.2793.4797.686-.0668.4433-.2853 1.8517-.5586 2.9021-.3643 1.9429h.2125l.2429-.2429.9835-1.3053 1.6514-2.0643.7286-.8196.85-.9046.5464-.4311h1.0321l.759 1.1293-.34 1.1657-1.0625 1.3478-.8804 1.1414-1.2628 1.7-.7893 1.36.0729.1093.1882-.0183 2.8535-.607 1.5421-.2794 1.8396-.3157.8318.3886.091.3946-.3278.8075-1.967.4857-2.3072.4614-3.4364.8136-.0425.0304.0486.0607 1.5482.1457.6618.0364h1.621l3.0175.2247.7892.522.4736.6376-.079.4857-1.2142.6193-1.6393-.3886-3.825-.9107-1.3113-.3279h-.1822v.1093l1.0929 1.0686 2.0035 1.8092 2.5075 2.3314.1275.5768-.3218.4554-.34-.0486-2.2039-1.6575-.85-.7468-1.9246-1.621h-.1275v.17l.4432.6496 2.3436 3.5214.1214 1.0807-.17.3521-.6071.2125-.6679-.1214-1.3721-1.9246L14.38 17.959l-1.1414-1.9428-.1397.079-.674 7.2552-.3156.3703-.7286.2793-.6071-.4614-.3218-.7468.3218-1.4753.3886-1.9246.3157-1.53.2853-1.9004.17-.6314-.0121-.0425-.1397.0182-1.4328 1.9672-2.1796 2.9446-1.7243 1.8456-.4128.164-.7164-.3704.0667-.6618.4008-.5889 2.386-3.0357 1.4389-1.882.929-1.0868-.0062-.1579h-.0546l-6.3385 4.1164-1.1293.1457-.4857-.4554.0608-.7467.2307-.2429 1.9064-1.3114Z";
const OPENAI =
  "M22.2819 9.8211a5.9847 5.9847 0 0 0-.5157-4.9108 6.0462 6.0462 0 0 0-6.5098-2.9A6.0651 6.0651 0 0 0 4.9807 4.1818a5.9847 5.9847 0 0 0-3.9977 2.9 6.0462 6.0462 0 0 0 .7427 7.0966 5.98 5.98 0 0 0 .511 4.9107 6.051 6.051 0 0 0 6.5146 2.9001A5.9847 5.9847 0 0 0 13.2599 24a6.0557 6.0557 0 0 0 5.7718-4.2058 5.9894 5.9894 0 0 0 3.9977-2.9001 6.0557 6.0557 0 0 0-.7475-7.0729zm-9.022 12.6081a4.4755 4.4755 0 0 1-2.8764-1.0408l.1419-.0804 4.7783-2.7582a.7948.7948 0 0 0 .3927-.6813v-6.7369l2.02 1.1686a.071.071 0 0 1 .038.052v5.5826a4.504 4.504 0 0 1-4.4945 4.4944zm-9.6607-4.1254a4.4708 4.4708 0 0 1-.5346-3.0137l.142.0852 4.783 2.7582a.7712.7712 0 0 0 .7806 0l5.8428-3.3685v2.3324a.0804.0804 0 0 1-.0332.0615L9.74 19.9502a4.4992 4.4992 0 0 1-6.1408-1.6464zM2.3408 7.8956a4.485 4.485 0 0 1 2.3655-1.9728V11.6a.7664.7664 0 0 0 .3879.6765l5.8144 3.3543-2.0201 1.1685a.0757.0757 0 0 1-.071 0l-4.8303-2.7865A4.504 4.504 0 0 1 2.3408 7.872zm16.5963 3.8558L13.1038 8.364 15.1192 7.2a.0757.0757 0 0 1 .071 0l4.8303 2.7913a4.4944 4.4944 0 0 1-.6765 8.1042v-5.6772a.79.79 0 0 0-.407-.667zm2.0107-3.0231l-.142-.0852-4.7735-2.7818a.7759.7759 0 0 0-.7854 0L9.409 9.2297V6.8974a.0662.0662 0 0 1 .0284-.0615l4.8303-2.7866a4.4992 4.4992 0 0 1 6.6802 4.66zM8.3065 12.863l-2.02-1.1638a.0804.0804 0 0 1-.038-.0567V6.0742a4.4992 4.4992 0 0 1 7.3757-3.4537l-.142.0805L8.704 5.459a.7948.7948 0 0 0-.3927.6813zm1.0976-2.3654l2.602-1.4998 2.6069 1.4998v2.9994l-2.5974 1.4997-2.6067-1.4997Z";
const GEMINI =
  "M11.04 19.32Q12 21.51 12 24q0-2.49.93-4.68.96-2.19 2.58-3.81t3.81-2.55Q21.51 12 24 12q-2.49 0-4.68-.93a12.3 12.3 0 0 1-3.81-2.58 12.3 12.3 0 0 1-2.58-3.81Q12 2.49 12 0q0 2.49-.96 4.68-.93 2.19-2.55 3.81a12.3 12.3 0 0 1-3.81 2.58Q2.49 12 0 12q2.49 0 4.68.96 2.19.93 3.81 2.55t2.55 3.81";

type Brand = { path: string; color: string; label: string };
const BRANDS: Record<string, Brand> = {
  claude: { path: CLAUDE, color: "#D97757", label: "Claude" },
  openai: { path: OPENAI, color: "currentColor", label: "Codex" },
  gemini: { path: GEMINI, color: "#8E75B2", label: "Gemini" },
};

/** Which model family is behind an agent: its T3 provider if known, else its name. */
function brandOf(agent: string, provider?: string): Brand | null {
  for (const name of [provider, agent]) {
    const n = name?.toLowerCase() ?? "";
    if (n.includes("claude")) return BRANDS.claude!;
    if (n.includes("codex") || n.includes("openai") || n.includes("gpt")) return BRANDS.openai!;
    if (n.includes("gemini") || n.includes("antigravity")) return BRANDS.gemini!;
  }
  return null;
}

export function AgentIcon({ agent, provider, className }: { agent: string; provider?: string; className?: string }) {
  const brand = brandOf(agent, provider);
  if (!brand) return <Bot aria-hidden="true" className={cn(box, "text-muted-foreground", className)} />;
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" width={14} height={14} className={cn(box, className)} style={{ color: brand.color }}>
      <path d={brand.path} fill="currentColor" />
    </svg>
  );
}

/** What an open row says about itself: each part may carry an icon, with space between them. */
export function Meta({ parts }: { parts: Array<React.ReactNode | null | undefined | false> }) {
  return (
    <>
      {parts.filter(Boolean).map((p, i) => (
        <span key={i} className="max-w-full min-w-0 wrap-anywhere">
          {p}
        </span>
      ))}
    </>
  );
}

/** An icon and its label, centered on the line as one piece. */
export const withIcon = (icon: React.ReactNode, label: string) => (
  <span className="inline-flex h-5 max-w-full min-w-0 items-center gap-1 align-top whitespace-nowrap">
    {icon}
    <span className="min-w-0 truncate">{label}</span>
  </span>
);
