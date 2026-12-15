import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { submitRex } from "../src/cli/commands";
import { RexWatchers } from "../src/server/rex";
import { rexJumpCommand } from "../src/shared/rex";

const target = { host: "studio", agent: "shop-lead", rexBlock: "block-A" };

test("Rex routing is exact and disconnects, timeouts and duplicate receipts cannot confirm delivery", async () => {
  const watchers = new RexWatchers(() => {}, 15);
  const delivery = { postId: "post", replyId: "reply", claim: "one", text: "Answer" };
  const received: string[] = [];
  const disconnect = watchers.register(target, (d) => received.push(d.claim));
  for (const other of [{ agent: "other" }, { host: "other" }, { rexBlock: "block-B" }]) {
    expect(await watchers.deliver({ ...target, ...other }, delivery)).toBe(false);
  }
  expect(received).toEqual([]);
  const pending = watchers.deliver(target, delivery);
  const replacement = watchers.register(target, (d) => received.push(d.claim));
  disconnect();
  expect(await pending).toBe(false);
  expect(watchers.connected(target)).toBe(true);
  expect(await watchers.deliver(target, { ...delivery, claim: "two" })).toBe(false);
  expect(watchers.acknowledge("post", "reply", "two", true)).toBe(false);
  expect(received).toEqual(["one", "two"]);
  replacement();
  expect(watchers.connected(target)).toBe(false);
});

test("Rex jump commands use the block's current session and a safe host label", () => {
  expect(rexJumpCommand(target)).toBe("rex -S studio focus -s block-A block-A");
  expect(rexJumpCommand({ ...target, host: "studio; echo" })).toBeNull();
  expect(rexJumpCommand({ ...target, rexBlock: "-x" })).toBeNull();
});

test("Rex submit passes the exact pane as arguments and literal text on stdin, and checks exit status", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bodo-rex-"));
  const fake = join(dir, "rex");
  const output = join(dir, "received.json");
  try {
    writeFileSync(fake, `#!${process.execPath}
      const text = await Bun.stdin.text();
      await Bun.write(${JSON.stringify(output)}, JSON.stringify({ args: process.argv.slice(2), text }));
      process.exit(text === "failed" ? 1 : 0);
    `);
    chmodSync(fake, 0o700);
    const text = "Answer: '$(echo literal)'\nSecond line";
    expect(await submitRex(target.rexBlock, text, fake)).toBe(true);
    expect(await Bun.file(output).json()).toEqual({
      args: ["send", "--autostart=false", "--submit", "-s", "block-A", "-b", "block-A"],
      text,
    });
    expect(await submitRex(target.rexBlock, "failed", fake)).toBe(false);
    expect(await submitRex(target.rexBlock, "bad\x1b[201~", fake)).toBe(false);
    expect(await submitRex("--help", "no", fake)).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
