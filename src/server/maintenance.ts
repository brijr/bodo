import { existsSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import type { BoardDb } from "./db";

export interface MaintenanceOptions {
  dbPath: string;
  backupDir?: string;
  keepDailyBackups?: number;
  imageRetentionDays?: number;
  pushLogRetentionDays?: number;
  now?: Date;
}

export interface MaintenanceResult {
  backupCreated: string | null;
  backupsPruned: number;
  /** Pictures copied beside the backups for the first time. */
  imagesBackedUp: number;
  imagesPruned: number;
  pushLogsPruned: number;
}

export interface MaintenanceSchedulerOptions extends Omit<MaintenanceOptions, "now"> {
  initialDelayMs?: number;
  intervalMs?: number;
}

export interface MaintenanceHandle {
  stop: () => void;
}

const DAILY_BACKUP_RE = /^bodo-daily-(\d{8})\.sqlite$/;
const DEFAULT_INITIAL_DELAY_MS = 60_000;
const DEFAULT_INTERVAL_MS = 6 * 3_600_000;

function utcDateStamp(now: Date): string {
  const year = now.getUTCFullYear();
  const month = String(now.getUTCMonth() + 1).padStart(2, "0");
  const day = String(now.getUTCDate()).padStart(2, "0");
  return `${year}${month}${day}`;
}

function isRealDbPath(dbPath: string): boolean {
  const trimmed = dbPath.trim();
  return Boolean(trimmed) && trimmed !== ":memory:";
}

export function runDailyMaintenance(db: BoardDb, opts: MaintenanceOptions): MaintenanceResult {
  const now = opts.now ?? new Date();
  const keepDailyBackups = Math.max(opts.keepDailyBackups ?? 14, 0);
  const imageRetentionDays = opts.imageRetentionDays ?? 30;
  const pushLogRetentionDays = opts.pushLogRetentionDays ?? 14;

  let backupCreated: string | null = null;
  let backupsPruned = 0;
  let imagesBackedUp = 0;

  if (isRealDbPath(opts.dbPath)) {
    const backupDir = opts.backupDir ?? path.join(path.dirname(opts.dbPath), "backups");
    const todayName = `bodo-daily-${utcDateStamp(now)}.sqlite`;
    const todayPath = path.join(backupDir, todayName);

    if (!existsSync(todayPath)) {
      db.backupTo(todayPath);
      backupCreated = todayPath;
    }

    if (existsSync(backupDir)) {
      const dailyFiles = readdirSync(backupDir)
        .filter((name) => DAILY_BACKUP_RE.test(name))
        .sort((a, b) => b.localeCompare(a));

      for (const oldFile of dailyFiles.slice(keepDailyBackups)) {
        rmSync(path.join(backupDir, oldFile), { force: true });
        backupsPruned++;
      }
    }

    // After the database, so every picture it names is here, and before any are pruned
    imagesBackedUp = db.backUpImagesTo(path.join(backupDir, "images"), keepDailyBackups, now);
  }

  const imagesPruned = db.pruneOldImages(imageRetentionDays, 24, now);
  const pushLogsPruned = db.prunePushLogs(pushLogRetentionDays, now);

  return {
    backupCreated,
    backupsPruned,
    imagesBackedUp,
    imagesPruned,
    pushLogsPruned,
  };
}

export function startMaintenanceScheduler(
  db: BoardDb,
  opts: MaintenanceSchedulerOptions
): MaintenanceHandle {
  if (!isRealDbPath(opts.dbPath)) {
    return { stop: () => {} };
  }

  let stopped = false;
  const run = () => {
    if (stopped) return;
    try {
      runDailyMaintenance(db, opts);
    } catch (err) {
      console.error(`Daily maintenance failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const initialTimer = setTimeout(run, opts.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS);
  initialTimer.unref?.();

  const intervalTimer = setInterval(run, opts.intervalMs ?? DEFAULT_INTERVAL_MS);
  intervalTimer.unref?.();

  return {
    stop: () => {
      stopped = true;
      clearTimeout(initialTimer);
      clearInterval(intervalTimer);
    },
  };
}
