import { Terminal } from "lucide-react";
import { rexJumpCommand } from "../../shared/rex";
import type { RexContext } from "../../shared/types";
import { CopyButton } from "./ui/copy-button";

export function RexTarget({ target }: { target: RexContext & { host: string } }) {
  const { host, rexBlock, rexSession, rexConnected } = target;
  if (!rexBlock) return null;
  const jump = rexJumpCommand(target);
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-muted-foreground">
      <Terminal aria-hidden="true" className="size-3.5" />
      <span className="min-w-0 wrap-anywhere">Rex · {rexSession || rexBlock} · {host}</span>
      <span className={rexConnected ? "text-success" : undefined}>
        {rexConnected ? "Watcher connected" : "Watcher offline"}
      </span>
      <span className="inline-flex">
        <CopyButton size="xs" value={rexBlock} title={rexBlock}>Block ID</CopyButton>
        {jump && <CopyButton size="xs" value={jump} title={jump}>Jump command</CopyButton>}
      </span>
    </div>
  );
}
