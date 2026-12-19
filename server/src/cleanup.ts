import fs from 'node:fs';
import path from 'node:path';
import type { FastifyBaseLogger } from 'fastify';
import type { CleanupResponseDto } from '../../shared/types.js';
import type { AppDatabase } from './db.js';
import type { ActiveDownloadTracker } from './tracker.js';
import { resolveInside } from './utils.js';

const TEMP_MAX_AGE_MS = 60 * 60 * 1000;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

export interface CleanupServiceOptions {
  db: AppDatabase;
  dataDir: string;
  getTtlDays: () => number;
  getIntervalMs: () => number;
  logger: FastifyBaseLogger;
  tracker: ActiveDownloadTracker;
  isJobActive: (jobId: number) => boolean;
}

export class CleanupService {
  private readonly db: AppDatabase;
  private readonly dataDir: string;
  private readonly getTtlDays: () => number;
  private readonly getIntervalMs: () => number;
  private readonly logger: FastifyBaseLogger;
  private readonly tracker: ActiveDownloadTracker;
  private readonly isJobActive: (jobId: number) => boolean;
  private readonly tmpDir: string;

  private timer: NodeJS.Timeout | null = null;
  private started = false;
  private inFlight: Promise<CleanupResponseDto> | null = null;

  constructor(options: CleanupServiceOptions) {
    this.db = options.db;
    this.dataDir = options.dataDir;
    this.getTtlDays = options.getTtlDays;
    this.getIntervalMs = options.getIntervalMs;
    this.logger = options.logger;
    this.tracker = options.tracker;
    this.isJobActive = options.isJobActive;
    this.tmpDir = path.join(options.dataDir, 'tmp');
  }

  private runScheduled(): void {
    void this.runOnce().catch((error) => {
      this.logger.warn({ err: error }, 'scheduled cache cleanup failed');
    });
  }

  private schedule(): void {
    if (!this.started) return;
    if (this.timer) clearInterval(this.timer);
    this.timer = setInterval(
      () => this.runScheduled(),
      Math.max(100, Math.floor(this.getIntervalMs())),
    );
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.runScheduled();
    this.schedule();
  }

  /** Apply a changed cleanup interval to the timer. */
  reschedule(): void {
    if (!this.started) return;
    this.schedule();
  }

  async stop(): Promise<void> {
    this.started = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.inFlight) {
      await this.inFlight.then(
        () => undefined,
        () => undefined,
      );
    }
  }

  async runOnce(now: Date = new Date()): Promise<CleanupResponseDto> {
    if (this.inFlight) {
      return {
        removedJobs: 0,
        removedFiles: 0,
        removedTempFiles: 0,
        freedBytes: 0,
        ranAt: now.toISOString(),
        skipped: true,
      };
    }

    const run = this.doCleanup(now);
    this.inFlight = run;
    try {
      return await run;
    } finally {
      if (this.inFlight === run) this.inFlight = null;
    }
  }

  private async doCleanup(now: Date): Promise<CleanupResponseDto> {
    let removedJobs = 0;
    let removedFiles = 0;
    let removedTempFiles = 0;
    let freedBytes = 0;

    const ttlDays = Math.max(0, this.getTtlDays());
    const cutoffIso = new Date(now.getTime() - ttlDays * MS_PER_DAY).toISOString();
    const candidates = this.db.getReadyJobsForCleanup(cutoffIso);

    for (const job of candidates) {
      if (this.tracker.isActive(job.id)) continue;

      let fileSize = 0;
      let filePath: string | null = null;

      if (job.localPath) {
        filePath = resolveInside(this.dataDir, job.localPath);
        if (!filePath) {
          this.logger.warn(
            { jobId: job.id, localPath: job.localPath },
            'skip cleanup: local path escapes data directory',
          );
          continue;
        }
      }

      if (filePath) {
        try {
          const stat = await fs.promises.stat(filePath);
          if (this.tracker.isActive(job.id)) continue;
          fileSize = stat.size;
          await fs.promises.unlink(filePath);
          removedFiles += 1;
          freedBytes += fileSize;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code !== 'ENOENT') {
            this.logger.warn({ err: error, jobId: job.id, filePath }, 'failed to delete cached file');
            continue;
          }
        }
      }

      this.db.deleteJob(job.id);
      removedJobs += 1;
    }

    removedTempFiles = await this.cleanupTempFiles(now);

    const ranAt = now.toISOString();
    try {
      this.db.setState('last_cleanup_at', ranAt);
    } catch (error) {
      this.logger.warn({ err: error }, 'failed to persist cleanup timestamp');
    }

    if (removedJobs > 0 || removedTempFiles > 0) {
      this.logger.info(
        { removedJobs, removedFiles, removedTempFiles, freedBytes },
        'cache cleanup completed',
      );
    }

    return {
      removedJobs,
      removedFiles,
      removedTempFiles,
      freedBytes,
      ranAt,
    };
  }

  private async cleanupTempFiles(now: Date): Promise<number> {
    let removed = 0;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(this.tmpDir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.logger.warn({ err: error }, 'failed to read temp directory');
      }
      return 0;
    }

    for (const entry of entries) {
      const fullPath = path.join(this.tmpDir, entry.name);
      const match = /^(\d+)\.part$/.exec(entry.name);
      if (match) {
        const jobId = Number(match[1]);
        if (this.isJobActive(jobId)) continue;
        // Keep partial files for jobs that may still be resumed/retried.
        try {
          const job = this.db.getJob(jobId);
          if (job && job.status !== 'ready') continue;
        } catch {
          // Fall through to age-based cleanup if the database is unavailable.
        }
      }

      try {
        const stat = await fs.promises.stat(fullPath);
        const ageMs = now.getTime() - stat.mtimeMs;
        if (!entry.isFile() || ageMs > TEMP_MAX_AGE_MS) {
          await fs.promises.rm(fullPath, { recursive: true, force: true });
          removed += 1;
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          this.logger.warn({ err: error, fullPath }, 'failed to inspect temp file');
        }
      }
    }
    return removed;
  }
}
