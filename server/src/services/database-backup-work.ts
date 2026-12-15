import type { createDeliveryWorkCoordinator } from "./delivery-work-coordinator.js";
import { DELIVERY_QUEUES } from "./delivery-work-notifications.js";

/** Delay before a backup that is already due runs after server start. */
export const DATABASE_BACKUP_STARTUP_DELAY_MS = 60_000;

/**
 * First scheduled backup after start. The schedule is anchored to the newest
 * finished backup on disk, so a restart never pushes a due backup out: a
 * restart shortly after the last dump keeps that dump's slot, and a missing or
 * overdue dump runs soon after startup. Without an anchor, the first backup is
 * one interval after start.
 */
export function initialDatabaseBackupAt(
  now: number,
  intervalMs: number,
  newestBackupAt: number | null | undefined,
  startupDelayMs = DATABASE_BACKUP_STARTUP_DELAY_MS,
): number {
  if (newestBackupAt === undefined) return now + intervalMs;
  const earliest = now + Math.max(0, startupDelayMs);
  if (newestBackupAt === null || !Number.isFinite(newestBackupAt)) return earliest;
  // A future mtime (clock skew) must not push the schedule out.
  return Math.max(earliest, Math.min(newestBackupAt, now) + intervalMs);
}

export function registerDatabaseBackupWork(
  coordinator: ReturnType<typeof createDeliveryWorkCoordinator>,
  options: {
    intervalMs: number;
    run: () => Promise<unknown>;
    /** Mtime (ms) of the newest finished backup, or null when none exists. */
    newestBackupAt?: () => number | null;
    startupDelayMs?: number;
  },
) {
  const { intervalMs } = options;
  let newest: number | null | undefined;
  if (options.newestBackupAt) {
    try {
      newest = options.newestBackupAt();
    } catch {
      // Unreadable backup directory: treat as no backup so one runs soon.
      newest = null;
    }
  }
  let nextAt = initialDatabaseBackupAt(Date.now(), intervalMs, newest, options.startupDelayMs);
  return coordinator.register(DELIVERY_QUEUES.databaseBackups, {
    retryMs: intervalMs,
    pausePassiveMaintenance: true,
    hasPending: async () => false,
    nextRunAt: () => nextAt,
    run: async () => {
      if (Date.now() < nextAt) return;
      try {
        await options.run();
      } finally {
        nextAt += Math.max(1, Math.floor((Date.now() - nextAt) / intervalMs) + 1) * intervalMs;
      }
    },
  });
}
