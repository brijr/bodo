import { createHash } from "node:crypto";

/**
 * What a ticket is good for. Anyone on the tailnet can call a joined machine, so before it does
 * something only the human may ask for, it checks with its hub that this very request came from there.
 */
export function ticketFor(host: string, request: object): string {
  const parts = Object.entries(request).filter(([, value]) => value !== undefined).sort(([a], [b]) => (a < b ? -1 : 1));
  return createHash("sha256").update(JSON.stringify([host, parts])).digest("hex");
}
