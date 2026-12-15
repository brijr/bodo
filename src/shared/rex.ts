import type { RexContext } from "./types";

export function validRexBlock(block: string): boolean {
  return /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,159}$/.test(block);
}

type Location = RexContext & { host: string };

export function sameRexBlock(a: Location, b: Location): boolean {
  return a.host.toLowerCase() === b.host.toLowerCase() && a.rexBlock === b.rexBlock;
}

export function rexJumpCommand({ host, rexBlock }: Location): string | null {
  if (!rexBlock || !validRexBlock(rexBlock) || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(host)) return null;
  // A full block ID also selects its containing session, even after a tab moves.
  return `rex -S ${host} focus -s ${rexBlock} ${rexBlock}`;
}
