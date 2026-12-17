import type { FastifyBaseLogger } from 'fastify';
import type { ManagedBucket } from './cos/runtime.js';
import type { AppDatabase } from './db.js';
import { errorMessage } from './utils.js';

export interface MetaSyncResult {
  bucketId: number;
  skipped?: boolean;
  ok: boolean;
  added: number;
  updated: number;
  removed: number;
  total: number;
  durationMs: number;
  error?: string;
}

/**
 * Periodically snapshots metadata for every configured storage bucket into
 * SQLite. Each bucket is synced independently so one failing bucket does not
 * block the others.
 */
export class MetadataService {
  private timer: NodeJS.Timeout | null = null;
  private started = false;
  private readonly syncingIds = new Set<number>();
  private readonly bucketSyncs = new Map<number, Promise<MetaSyncResult>>();

  constructor(
    private readonly db: AppDatabase,
    private readonly getBuckets: () => ManagedBucket[],
    private readonly getIntervalMs: () => number,
    private readonly logger: FastifyBaseLogger,
  ) {}

  isSyncing(bucketId?: number): boolean {
    if (bucketId === undefined) return this.syncingIds.size > 0;
    return this.syncingIds.has(bucketId);
  }

  async syncBucket(bucket: ManagedBucket): Promise<MetaSyncResult> {
    const existing = this.bucketSyncs.get(bucket.id);
    if (existing) return existing;

    const run = this.runBucketSync(bucket);
    this.bucketSyncs.set(bucket.id, run);
    try {
      return await run;
    } finally {
      if (this.bucketSyncs.get(bucket.id) === run) {
        this.bucketSyncs.delete(bucket.id);
      }
    }
  }

  async syncBucketById(bucketId: number): Promise<MetaSyncResult | null> {
    const bucket = this.getBuckets().find((item) => item.id === bucketId);
    if (!bucket) return null;
    return this.syncBucket(bucket);
  }

  /** Sync every bucket sequentially; used by the scheduler and tests. */
  async syncOnce(): Promise<MetaSyncResult[]> {
    const results: MetaSyncResult[] = [];
    for (const bucket of this.getBuckets()) {
      results.push(await this.syncBucket(bucket));
    }
    return results;
  }

  private async runBucketSync(bucket: ManagedBucket): Promise<MetaSyncResult> {
    if (this.syncingIds.has(bucket.id)) {
      return {
        bucketId: bucket.id,
        skipped: true,
        ok: true,
        added: 0,
        updated: 0,
        removed: 0,
        total: this.db.getObjectCount(bucket.id),
        durationMs: 0,
      };
    }

    this.syncingIds.add(bucket.id);
    const startedAt = Date.now();
    try {
      const objects = await bucket.adapter.listObjects();
      const finishedAt = new Date().toISOString();
      const result = this.db.applySnapshot(bucket.id, objects, finishedAt);
      const durationMs = Date.now() - startedAt;

      this.db.recordBucketSyncSuccess(bucket.id, finishedAt, durationMs);

      if (result.added > 0 || result.updated > 0 || result.removed > 0 || result.total === 0) {
        this.logger.info(
          {
            bucketId: bucket.id,
            pathName: bucket.pathName,
            added: result.added,
            updated: result.updated,
            removed: result.removed,
            total: result.total,
            durationMs,
          },
          'bucket metadata snapshot updated',
        );
      }

      return { bucketId: bucket.id, ok: true, ...result, durationMs };
    } catch (error) {
      const durationMs = Date.now() - startedAt;
      const message = errorMessage(error);
      try {
        this.db.recordBucketSyncError(bucket.id, message, durationMs);
      } catch {
        // The database may already be closing during shutdown.
      }
      this.logger.warn(
        { err: error, bucketId: bucket.id, pathName: bucket.pathName },
        'bucket metadata sync failed',
      );
      return {
        bucketId: bucket.id,
        ok: false,
        added: 0,
        updated: 0,
        removed: 0,
        total: this.db.getObjectCount(bucket.id),
        durationMs,
        error: message,
      };
    } finally {
      this.syncingIds.delete(bucket.id);
    }
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    void this.tick();
  }

  private scheduleNext(): void {
    if (!this.started) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.tick();
    }, Math.max(10, Math.floor(this.getIntervalMs())));
  }

  private async tick(): Promise<void> {
    if (!this.started) return;
    for (const bucket of this.getBuckets()) {
      if (!this.started) break;
      await this.syncBucket(bucket);
    }
    if (!this.started || this.timer) return;
    this.scheduleNext();
  }

  /** Apply a new sync interval immediately without waiting for the old timer. */
  reschedule(): void {
    if (!this.started || this.timer === null) return;
    clearTimeout(this.timer);
    this.timer = null;
    this.scheduleNext();
  }

  async stop(): Promise<void> {
    this.started = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const running = [...this.bucketSyncs.values()];
    if (running.length > 0) {
      await Promise.allSettled(running);
    }
  }
}
