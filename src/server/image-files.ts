import {
  closeSync,
  constants,
  copyFileSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeSync,
} from "node:fs";
import path from "node:path";

const EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
};
const IMAGE_ID = /^img_[a-f0-9]{20}$/;
const IMAGE_FILE = /^img_[a-f0-9]{20}\.(?:png|jpg|gif|webp)$/;

export interface StoredImage {
  id: string;
  mime: string;
}

/** A picture's ID comes from its bytes, so a file can always be checked against its own name. */
export function imageId(bytes: Uint8Array): string {
  return `img_${new Bun.CryptoHasher("sha256").update(bytes).digest("hex").slice(0, 20)}`;
}

function fileName({ id, mime }: StoredImage): string {
  const ext = EXT[mime];
  if (!IMAGE_ID.test(id) || !ext) throw new Error(`Not a stored picture: ${id} (${mime})`);
  return `${id}.${ext}`;
}

function sizeOf(file: string): number | null {
  try {
    return statSync(file).size;
  } catch {
    return null;
  }
}

/** Whether a file is still the picture it is named after. */
function isWhole(file: string): boolean {
  try {
    return path.basename(file).startsWith(`${imageId(readFileSync(file))}.`);
  } catch {
    return false;
  }
}

/** Puts a file in place whole or not at all. */
function putInPlace(file: string, fill: (tmp: string) => void): void {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`);
  try {
    fill(tmp);
    renameSync(tmp, file);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

/** Pictures kept as files in a folder beside the database, which only says what each one is. */
export class ImageFiles {
  constructor(readonly dir: string) {}

  write(image: StoredImage, bytes: Uint8Array): void {
    const file = path.join(this.dir, fileName(image));
    // Named by its contents, so one of the right size is the same picture
    if (sizeOf(file) === bytes.length) return;
    mkdirSync(this.dir, { recursive: true });
    putInPlace(file, (tmp) => {
      const fd = openSync(tmp, "wx");
      try {
        for (let at = 0; at < bytes.length; ) at += writeSync(fd, bytes, at);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    });
  }

  read(image: StoredImage): Uint8Array | null {
    try {
      return readFileSync(path.join(this.dir, fileName(image)));
    } catch {
      return null;
    }
  }

  remove(image: StoredImage): void {
    rmSync(path.join(this.dir, fileName(image)), { force: true });
  }

  /**
   * Keeps a second copy of every picture in `dest`. One the board has since deleted stays for
   * `keepDays` more, because the database backups from those days still point to it. Files that
   * aren't pictures are left alone.
   */
  backUpTo(dest: string, live: StoredImage[], keepDays: number, now = new Date()): number {
    const names = new Set(live.map(fileName));
    let copied = 0;
    if (names.size > 0) mkdirSync(dest, { recursive: true });
    for (const name of names) {
      const from = path.join(this.dir, name);
      const to = path.join(dest, name);
      // A copy is never replaced, and a damaged file is never copied
      if (sizeOf(to) === null && isWhole(from)) {
        // On a Mac this shares the disk space until one of the two changes
        putInPlace(to, (tmp) => copyFileSync(from, tmp, constants.COPYFILE_FICLONE));
        copied++;
      }
      // The date on a copy is the last day the board still had the picture
      if (sizeOf(to) !== null) utimesSync(to, now, now);
    }
    const cutoff = now.getTime() - keepDays * 24 * 3_600_000;
    for (const name of readNames(dest)) {
      if (!IMAGE_FILE.test(name) || names.has(name)) continue;
      const file = path.join(dest, name);
      if (statSync(file).mtimeMs < cutoff) rmSync(file, { force: true });
    }
    return copied;
  }
}

function readNames(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}
