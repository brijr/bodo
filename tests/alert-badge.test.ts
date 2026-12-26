import { expect, test } from "bun:test";
import { startWorker } from "./service-worker";

test("an alert shows itself and puts the number that wait on the icon", async () => {
  const shown: Array<[string, { body: string; tag: string; data: unknown }]> = [];
  const badge: Array<number | null> = [];
  let refuses = false;
  const send = await startWorker({
    self: { registration: { showNotification: async (...n: never) => void shown.push(n) } },
    navigator: {
      setAppBadge: async (n: number) => {
        if (refuses) throw new Error("not allowed");
        badge.push(n);
      },
      clearAppBadge: async () => void badge.push(null),
    },
  });
  const push = async (message: unknown) =>
    (await send("push", { data: { json: () => message } })).done();

  await push({ title: "shop: claude", body: "Ship it?\nYes / No", item: "post:1", count: 3 });
  expect(shown[0]).toMatchObject(["shop: claude", { body: "Ship it?\nYes / No", tag: "post:1", data: { item: "post:1" } }]);
  expect(badge).toEqual([3]);

  // From a Bodo that doesn't count yet, and the test alert
  await push({ title: "Bodo", body: "Alerts work on this device." });
  expect(badge).toEqual([3]);
  await push({ title: "shop: claude", body: "x", item: "post:2", count: 0 });
  expect(badge).toEqual([3, null]);

  // iPhones ask to see a notification for every push, whatever the icon does
  refuses = true;
  await push({ title: "shop: claude", body: "x", item: "post:3", count: 4 });
  expect(shown).toHaveLength(4);
});
