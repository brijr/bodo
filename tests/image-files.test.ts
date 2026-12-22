import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { startBoardServer } from "../src/server";
import { BoardDb } from "../src/server/db";
import { sniffImage } from "../src/server/images";
import { runDailyMaintenance } from "../src/server/maintenance";
import { png } from "./png";

let dir: string;
let dbPath: string;
let images: string;
let copies: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "bodo-images-"));
  dbPath = path.join(dir, "bodo.sqlite");
  images = path.join(dir, "images");
  copies = path.join(dir, "backups", "images");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const save = (db: BoardDb, bytes: Uint8Array, scope?: string) => db.saveImage(bytes, sniffImage(bytes)!, scope).id;
const inDatabase = (db: BoardDb) =>
  (db.db.query(`SELECT count(*) AS n FROM images WHERE length(data) > 0`).get() as { n: number }).n;
const files = (at: string) => (existsSync(at) ? readdirSync(at).sort() : []);
/** A picture as an earlier version stored it: inside the database. */
const saveOldWay = (db: BoardDb, bytes: Uint8Array) => {
  const id = save(db, bytes);
  rmSync(path.join(images, `${id}.png`));
  db.db.query(`UPDATE images SET data = ?1 WHERE id = ?2`).run(bytes, id);
  return id;
};
/** Big enough that the database notices. */
const big = (width: number) => {
  const head = png(width, 100);
  const bytes = new Uint8Array(200_000).fill(width % 251);
  bytes.set(head);
  return bytes;
};

test("a new picture is a file beside the database, once however often it is sent", () => {
  const db = new BoardDb(dbPath);
  try {
    const bytes = png(640, 480);
    const id = save(db, bytes);
    expect(save(db, bytes)).toBe(id);
    expect(files(images)).toEqual([`${id}.png`]);
    expect(inDatabase(db)).toBe(0);
    expect(Buffer.from(db.getImage(id)!.data)).toEqual(Buffer.from(bytes));
    expect(db.getImage(id)!.mime).toBe("image/png");
    expect(db.getImage("img_00000000000000000000")).toBeNull();
    expect(db.getImage("../../bodo")).toBeNull();

    // Lost from disk: missing until the same picture is sent again
    rmSync(path.join(images, `${id}.png`));
    expect(db.getImage(id)).toBeNull();
    save(db, bytes);
    expect(db.getImage(id)).not.toBeNull();
  } finally {
    db.close();
  }
});

test("a board in memory keeps its pictures and writes no files", () => {
  const db = new BoardDb(":memory:");
  try {
    const id = save(db, png(10, 10));
    expect(db.getImage(id)!.data.length).toBeGreaterThan(0);
    expect(db.moveImagesToFiles()).toEqual({ moved: 0, stayed: [] });
    expect(db.backUpImagesTo(copies, 14)).toBe(0);
    expect(db.getImage(id)).not.toBeNull();
    expect(files(dir)).toEqual([]);
  } finally {
    db.close();
  }
});

test("starting the board moves old pictures out of the database, and every one still opens", async () => {
  const old = new BoardDb(dbPath);
  const pictures = [1, 2, 3, 4, 5].map((n) => big(n * 100));
  const ids = pictures.map((p) => saveOldWay(old, p));
  const { id: postId } = old.createPost({ agent: "claude", message: "Look", images: ids.slice(0, 2) }, "studio");
  expect(inDatabase(old)).toBe(5);
  old.close();
  const before = statSync(dbPath).size;

  const board = startBoardServer({ port: 0, dbPath, hubHost: "studio", maintenance: false });
  try {
    expect(inDatabase(board.db)).toBe(0);
    expect(files(images)).toEqual(ids.map((id) => `${id}.png`).sort());
    expect(before).toBeGreaterThan(1_000_000);
    expect(statSync(dbPath).size).toBeLessThan(400_000);
    for (const [i, id] of ids.entries()) {
      const res = await fetch(`http://127.0.0.1:${board.server.port}/api/images/${id}`);
      expect(res.headers.get("content-type")).toBe("image/png");
      expect(Buffer.from(await res.arrayBuffer())).toEqual(Buffer.from(pictures[i]!));
    }
    expect(board.db.getPost(postId)!.images.map((i) => i.id)).toEqual(ids.slice(0, 2));
  } finally {
    board.stop();
  }
});

test("a picture that can't be moved safely stays in the database", () => {
  const db = new BoardDb(dbPath);
  try {
    const good = saveOldWay(db, big(100));
    const blocked = saveOldWay(db, big(200));
    // Not the picture its ID says it is
    const wrong = saveOldWay(db, big(300));
    db.db.query(`UPDATE images SET data = ?1 WHERE id = ?2`).run(big(301), wrong);
    // Something is in the way of its file
    mkdirSync(path.join(images, `${blocked}.png`, "in-the-way"), { recursive: true });

    const first = db.moveImagesToFiles();
    expect(first.moved).toBe(1);
    expect(first.stayed.sort()).toEqual([blocked, wrong].sort());
    for (const id of [good, blocked, wrong]) expect(db.getImage(id)!.data.length).toBe(200_000);
    expect(files(images).filter((f) => f.endsWith(".tmp"))).toEqual([]);

    // Carries on from where it stopped
    rmSync(path.join(images, `${blocked}.png`), { recursive: true });
    expect(db.moveImagesToFiles()).toEqual({ moved: 1, stayed: [wrong] });
    expect(inDatabase(db)).toBe(1);
  } finally {
    db.close();
  }
});

test("backups hold a second copy of each picture, for as long as a database backup needs it", () => {
  const db = new BoardDb(dbPath);
  const daily = (now: string) => runDailyMaintenance(db, { dbPath, keepDailyBackups: 3, now: new Date(now) });
  try {
    const kept = save(db, png(100, 100));
    const orphan = save(db, png(200, 100));
    db.createPost({ agent: "claude", message: "Look", images: [kept] }, "studio");
    db.db.query(`UPDATE images SET created_at = '2026-12-01T00:00:00.000Z'`).run();
    mkdirSync(copies, { recursive: true });
    writeFileSync(path.join(copies, "mine.txt"), "not a picture");

    // The day it is pruned from the board, that day's backup still names it
    expect(daily("2026-12-10T12:00:00Z")).toMatchObject({ imagesBackedUp: 2, imagesPruned: 1 });
    expect(files(images)).toEqual([`${kept}.png`]);
    expect(files(copies)).toEqual([`${kept}.png`, `${orphan}.png`, "mine.txt"].sort());
    const restored = new BoardDb(path.join(dir, "backups", "bodo-daily-20261210.sqlite"));
    expect(restored.getImage(kept)).not.toBeNull();
    expect(restored.getImage(orphan)).not.toBeNull();
    restored.close();

    expect(daily("2026-12-12T12:00:00Z")).toMatchObject({ imagesBackedUp: 0, imagesPruned: 0 });
    expect(files(copies)).toContain(`${orphan}.png`);
    daily("2026-12-14T12:00:00Z");
    expect(files(copies)).toEqual([`${kept}.png`, "mine.txt"].sort());
  } finally {
    db.close();
  }
});

test("a damaged picture never replaces its good copy", () => {
  const db = new BoardDb(dbPath);
  try {
    const bytes = png(100, 100);
    const id = save(db, bytes);
    const spoiled = save(db, png(300, 100));
    db.backUpImagesTo(copies, 14);
    writeFileSync(path.join(images, `${id}.png`), "damaged");
    rmSync(path.join(copies, `${spoiled}.png`));
    writeFileSync(path.join(images, `${spoiled}.png`), "damaged");
    expect(db.backUpImagesTo(copies, 14)).toBe(0);
    expect(files(copies)).toEqual([`${id}.png`]);
    expect(readFileSync(path.join(copies, `${id}.png`))).toEqual(Buffer.from(bytes));
  } finally {
    db.close();
  }
});

test("a scoped board still can't open a picture from outside its scope", async () => {
  const board = startBoardServer({
    port: 0, dbPath, hubHost: "studio", maintenance: false,
    scopedListeners: [{ name: "work", port: 0, hosts: ["laptop"], repos: ["os"] }],
  });
  const get = async (port: number | undefined, id: string) => (await fetch(`http://127.0.0.1:${port}/api/images/${id}`)).status;
  try {
    const mine = save(board.db, png(100, 100));
    const theirs = save(board.db, png(200, 100), "work");
    const scoped = board.scoped[0]!.server.port;
    expect(await get(board.server.port, mine)).toBe(200);
    expect(await get(scoped, mine)).toBe(404);
    expect(await get(scoped, theirs)).toBe(200);
  } finally {
    board.stop();
  }
});
