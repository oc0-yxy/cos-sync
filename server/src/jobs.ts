import fs from 'node:fs';
import path from 'node:path';
import type { FastifyBaseLogger } from 'fastify';
import type { JobDto, RuntimeSettingsDto } from '../../shared/types.js';
import type { AppDatabase, JobPartRecord } from './db.js';
import { toJobDto } from './db.js';
import type { ManagedBucket } from './cos/runtime.js';
import type { JobRecord } from './types.js';
import { FatalDownloadError } from './types.js';
import {
  HttpError,
  errorMessage,
  resolveInside,
} from './utils.js';

const MAX_BATCH_KEYS = 100;
const MB = 1024 * 1024;

function parseBucketId(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw <= 0) {
    throw new HttpError(400, '无效的存储桶 ID');
  }
  return raw;
}

function isFatalJobError(error: unknown): boolean {
  if (error instanceof FatalDownloadError) return true;
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { statusCode?: unknown; code?: unknown; fatal?: unknown };
  if (candidate.fatal === true) return true;
  const statusCode = Number(candidate.statusCode);
  if ([400, 401, 403, 404, 405, 412].includes(statusCode)) return true;
  const code = String(candidate.code ?? '');
  return [
    'NoSuchKey',
    'NoSuchBucket',
    'AccessDenied',
    'InvalidAccessKeyId',
    'SignatureDoesNotMatch',
    'PreconditionFailed',
    'InvalidObjectState',
    'RequestTimeTooSkewed',
  ].includes(code);
}

function planPartRanges(
  totalSize: number,
  thresholdBytes: number,
  partSizeBytes: number,
): Array<{ startByte: number; endByte: number }> {
  const partSize =
    totalSize > thresholdBytes ? Math.max(1, partSizeBytes) : Math.max(1, totalSize);
  const ranges: Array<{ startByte: number; endByte: number }> = [];
  for (let start = 0; start < totalSize; start += partSize) {
    ranges.push({
      startByte: start,
      endByte: Math.min(start + partSize - 1, totalSize - 1),
    });
  }
  return ranges;
}

export class JobService {
  constructor(
    private readonly db: AppDatabase,
    private readonly dataDir: string,
    private readonly getBucket: (bucketId: number) => ManagedBucket | undefined,
    private readonly notifyWorker: () => void,
  ) {}

  createJobs(rawBucketId: unknown, rawKeys: unknown): JobDto[] {
    const bucketId = parseBucketId(rawBucketId);
    const bucket = this.getBucket(bucketId);
    if (!bucket) {
      throw new HttpError(404, '存储桶不存在或已被删除');
    }

    if (!Array.isArray(rawKeys)) {
      throw new HttpError(400, '请求体需要包含 keys 数组');
    }
    if (rawKeys.length === 0) {
      throw new HttpError(400, '请至少选择一个文件');
    }
    if (rawKeys.length > MAX_BATCH_KEYS) {
      throw new HttpError(400, `一次最多同步 ${MAX_BATCH_KEYS} 个文件`);
    }

    const keys: string[] = [];
    for (const raw of rawKeys) {
      if (typeof raw !== 'string' || raw.trim() === '') {
        throw new HttpError(400, 'keys 中包含无效的对象键');
      }
      if (raw.endsWith('/')) {
        throw new HttpError(400, `目录不能直接同步: ${raw}`);
      }
      if (!keys.includes(raw)) keys.push(raw);
    }

    const objects = this.db.getObjects(bucketId, keys);
    const missing = keys.filter((key) => !objects.has(key));
    if (missing.length > 0) {
      const preview = missing.slice(0, 3).join(', ');
      const suffix = missing.length > 3 ? ` 等 ${missing.length} 个` : '';
      throw new HttpError(404, `对象不存在或已被删除: ${preview}${suffix}`);
    }

    const now = new Date().toISOString();
    const jobs: JobDto[] = [];
    let createdAny = false;

    for (const key of keys) {
      const object = objects.get(key);
      if (!object) continue;

      const reusable = this.db.findReusableJob(bucketId, key);
      let skipFailedReuse = false;
      if (reusable) {
        if (reusable.status === 'queued' || reusable.status === 'running') {
          jobs.push(toJobDto(reusable));
          continue;
        }
        // status === 'ready': reuse only while the cached file is still present.
        const resolved = reusable.localPath
          ? resolveInside(this.dataDir, reusable.localPath)
          : null;
        if (resolved && fs.existsSync(resolved)) {
          jobs.push(toJobDto(reusable));
          continue;
        }
        this.db.deleteJob(reusable.id);
        skipFailedReuse = true;
      }

      if (!skipFailedReuse) {
        const latestFailed = this.db.getLatestJobForObjectKey(bucketId, key);
        if (latestFailed && latestFailed.status === 'failed') {
          if (
            latestFailed.etag === object.etag &&
            latestFailed.totalSize === object.size
          ) {
            // Same remote object: reuse the failed job so finished parts and
            // the partial temp file are kept and resumed.
            const doneBytes = this.db.getDoneJobPartBytes(latestFailed.id);
            const requeued = this.db.requeueFailedJob(latestFailed.id, doneBytes, now);
            if (requeued) {
              createdAny = true;
              jobs.push(toJobDto(requeued));
              continue;
            }
          }
          // Object metadata changed: discard stale partial state and create fresh job.
          this.db.deleteJob(latestFailed.id);
          try {
            fs.rmSync(path.join(this.dataDir, 'tmp', `${latestFailed.id}.part`), {
              force: true,
            });
          } catch {
            // Best-effort removal of stale partial file.
          }
        }
      }

      const job = this.db.insertJob({
        bucketId,
        objectKey: key,
        fileName: object.name,
        totalSize: object.size,
        etag: object.etag,
        now,
      });
      createdAny = true;
      jobs.push(toJobDto(job));
    }

    if (createdAny) this.notifyWorker();
    return jobs;
  }

  getJob(id: number): JobDto | null {
    const job = this.db.getJob(id);
    return job ? toJobDto(job) : null;
  }
}

export interface JobWorkerOptions {
  db: AppDatabase;
  getBucket: (bucketId: number) => ManagedBucket | undefined;
  dataDir: string;
  getSettings: () => RuntimeSettingsDto;
  recoveryMaxAttempts: number;
  logger: FastifyBaseLogger;
}

export class JobWorker {
  readonly filesDir: string;
  readonly tmpDir: string;

  private readonly db: AppDatabase;
  private readonly getBucket: (bucketId: number) => ManagedBucket | undefined;
  private readonly dataDir: string;
  private readonly getSettings: () => RuntimeSettingsDto;
  private readonly recoveryMaxAttempts: number;
  private readonly logger: FastifyBaseLogger;

  private readonly active = new Map<number, Promise<void>>();
  private started = false;
  private pollTimer: NodeJS.Timeout | null = null;
  private scheduledTick: NodeJS.Timeout | null = null;

  constructor(options: JobWorkerOptions) {
    this.db = options.db;
    this.getBucket = options.getBucket;
    this.dataDir = options.dataDir;
    this.getSettings = options.getSettings;
    this.recoveryMaxAttempts = Math.max(1, Math.floor(options.recoveryMaxAttempts));
    this.logger = options.logger;
    this.filesDir = path.join(options.dataDir, 'files');
    this.tmpDir = path.join(options.dataDir, 'tmp');
  }

  start(): void {
    if (this.started) return;
    this.started = true;

    fs.mkdirSync(this.filesDir, { recursive: true });
    fs.mkdirSync(this.tmpDir, { recursive: true });

    const now = new Date().toISOString();
    try {
      const recovered = this.db.resetRunningJobsOnStartup(this.recoveryMaxAttempts, now);
      if (recovered.requeued > 0 || recovered.failed > 0) {
        this.logger.warn(recovered, 'recovered interrupted sync jobs after restart');
      }
    } catch (error) {
      this.logger.error({ err: error }, 'failed to recover interrupted sync jobs');
    }

    this.cleanupOrphanTmpFiles();

    this.pollTimer = setInterval(() => this.tick(), 1000);
    this.tick();
  }

  /**
   * Keep partial temp files that belong to resumable jobs (queued/running/failed)
   * and remove orphans or leftovers of completed jobs.
   */
  private cleanupOrphanTmpFiles(): void {
    try {
      for (const entry of fs.readdirSync(this.tmpDir)) {
        const fullPath = path.join(this.tmpDir, entry);
        const match = /^(\d+)\.part$/.exec(entry);
        if (match) {
          const job = this.db.getJob(Number(match[1]));
          if (job && job.status !== 'ready') continue;
        }
        try {
          fs.rmSync(fullPath, { recursive: true, force: true });
        } catch (error) {
          this.logger.warn({ err: error, entry }, 'failed to remove stale temp file');
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.logger.warn({ err: error }, 'failed to clean temp directory on startup');
      }
    }
  }

  notify(): void {
    if (!this.started) return;
    this.scheduleTick();
  }

  private scheduleTick(): void {
    if (!this.started || this.scheduledTick) return;
    this.scheduledTick = setTimeout(() => {
      this.scheduledTick = null;
      this.tick();
    }, 10);
  }

  private tick(): void {
    if (!this.started) return;

    const settings = this.getSettings();
    if (!settings.syncEnabled) return;
    const concurrency = Math.max(1, Math.floor(settings.syncConcurrency));
    while (this.active.size < concurrency) {
      let job: JobRecord | null;
      try {
        job = this.db.claimNextQueuedJob(new Date().toISOString());
      } catch (error) {
        this.logger.error({ err: error }, 'failed to claim queued sync job');
        return;
      }
      if (!job) break;

      const jobId = job.id;
      const running = this.runJob(job)
        .catch((error) => {
          this.logger.error({ err: error, jobId }, 'unexpected sync worker error');
        })
        .finally(() => {
          this.active.delete(jobId);
          if (this.started) this.scheduleTick();
        });
      this.active.set(jobId, running);
    }
  }

  private async runJob(job: JobRecord): Promise<void> {
    const tmpPath = path.join(this.tmpDir, `${job.id}.part`);
    const bucket = this.getBucket(job.bucketId);
    let completedBytes = 0;

    try {
      if (!bucket) {
        throw new FatalDownloadError('存储桶配置不存在或已被删除');
      }

      const bucketDir = path.join(this.filesDir, bucket.pathName);
      const finalPath = path.join(bucketDir, String(job.id));
      const relativeLocalPath = `${bucket.localDir}/${job.id}`;

      await fs.promises.mkdir(bucketDir, { recursive: true });
      await fs.promises.mkdir(this.tmpDir, { recursive: true });
      await fs.promises.mkdir(this.filesDir, { recursive: true });

      if (job.totalSize === 0) {
        const now = new Date().toISOString();
        await fs.promises.writeFile(tmpPath, Buffer.alloc(0));
        await fs.promises.rm(finalPath, { force: true });
        await fs.promises.rename(tmpPath, finalPath);
        this.db.markJobReady(job.id, relativeLocalPath, 0, now);
        this.db.deleteJobParts(job.id);
        this.logger.info(
          { jobId: job.id, bucketId: job.bucketId, pathName: bucket.pathName, key: job.objectKey, bytes: 0 },
          'sync job ready (empty file)',
        );
        return;
      }

      const settings = this.getSettings();
      let parts = this.db.getJobParts(job.id);
      if (parts.length === 0) {
        const ranges = planPartRanges(
          job.totalSize,
          Math.max(1, settings.partThresholdMb) * MB,
          Math.max(1, settings.partSizeMb) * MB,
        );
        parts = this.db.createJobParts(job.id, ranges, new Date().toISOString());
      }

      // Ensure the shared temporary file exists with the expected size. If it was
      // lost or resized, previously completed part markers are no longer trustworthy.
      const tmpStat = await fs.promises.stat(tmpPath).catch(() => null);
      if (!tmpStat || tmpStat.size !== job.totalSize) {
        if (parts.some((part) => part.status === 'done')) {
          this.db.resetJobPartsToPending(job.id, new Date().toISOString());
          parts = parts.map((part) => ({ ...part, status: 'pending' as const }));
        }
        const handle = await fs.promises.open(tmpPath, 'w');
        try {
          await handle.truncate(job.totalSize);
        } finally {
          await handle.close();
        }
      }

      completedBytes = parts
        .filter((part) => part.status === 'done')
        .reduce((sum, part) => sum + (part.endByte - part.startByte + 1), 0);

      let lastProgressPersist = 0;
      let lastProgressReported = -1;
      const activeProgress = new Map<number, number>();
      const reportProgress = (force = false): void => {
        const nowMs = Date.now();
        const activeSum = [...activeProgress.values()].reduce((sum, value) => sum + value, 0);
        const current = Math.max(0, Math.min(job.totalSize, completedBytes + activeSum));
        if (!force && nowMs - lastProgressPersist < 200) return;
        if (current === lastProgressReported) return;
        lastProgressPersist = nowMs;
        lastProgressReported = current;
        try {
          this.db.updateJobProgress(job.id, current, new Date(nowMs).toISOString());
        } catch (error) {
          this.logger.warn({ err: error, jobId: job.id }, 'failed to persist job progress');
        }
      };

      reportProgress(true);

      const pendingParts = parts.filter((part) => part.status !== 'done');
      if (pendingParts.length > 0) {
        const partConcurrency = Math.max(
          1,
          Math.min(settings.partConcurrency, pendingParts.length),
        );
        const abortController = new AbortController();
        let nextIndex = 0;
        let firstError: unknown = null;

        const runPart = async (part: JobPartRecord): Promise<void> => {
          const length = part.endByte - part.startByte + 1;
          let settled = false;
          activeProgress.set(part.partIndex, 0);
          try {
            await bucket.adapter.downloadRange(job.objectKey, tmpPath, {
              start: part.startByte,
              end: part.endByte,
              writeOffset: part.startByte,
              etag: job.etag || undefined,
              signal: abortController.signal,
              onProgress: (loaded) => {
                if (settled) return;
                const bounded = Math.max(0, Math.min(length, Math.floor(loaded)));
                activeProgress.set(part.partIndex, bounded);
                reportProgress();
              },
            });
            settled = true;
            activeProgress.delete(part.partIndex);
            this.db.markJobPartDone(job.id, part.partIndex, new Date().toISOString());
            completedBytes += length;
            reportProgress(true);
          } catch (error) {
            settled = true;
            activeProgress.delete(part.partIndex);
            throw error;
          }
        };

        const loops = Array.from({ length: partConcurrency }, async () => {
          while (!abortController.signal.aborted) {
            const index = nextIndex;
            nextIndex += 1;
            if (index >= pendingParts.length) return;
            const part = pendingParts[index];
            try {
              await runPart(part);
            } catch (error) {
              if (!firstError) firstError = error;
              abortController.abort();
              return;
            }
          }
        });

        await Promise.allSettled(loops);
        if (firstError) throw firstError;
        if (abortController.signal.aborted) {
          throw new Error('分片下载被中止');
        }
      }

      const finalStat = await fs.promises.stat(tmpPath);
      if (finalStat.size !== job.totalSize) {
        throw new FatalDownloadError(
          `文件大小校验失败：期望 ${job.totalSize} 字节，实际 ${finalStat.size} 字节。请等待元数据同步后重试。`,
        );
      }

      await fs.promises.rm(finalPath, { force: true });
      await fs.promises.rename(tmpPath, finalPath);

      const now = new Date().toISOString();
      this.db.markJobReady(job.id, relativeLocalPath, finalStat.size, now);
      try {
        this.db.deleteJobParts(job.id);
      } catch {
        // Best-effort cleanup of completed part rows.
      }
      this.logger.info(
        {
          jobId: job.id,
          bucketId: job.bucketId,
          pathName: bucket.pathName,
          key: job.objectKey,
          bytes: finalStat.size,
          parts: parts.length,
        },
        'sync job ready',
      );
    } catch (error) {
      const fatal = isFatalJobError(error);
      const now = new Date().toISOString();
      try {
        if (fatal) {
          await fs.promises.rm(tmpPath, { force: true }).catch(() => undefined);
          this.db.deleteJobParts(job.id);
          this.db.updateJobProgress(job.id, 0, now);
        } else {
          this.db.updateJobProgress(job.id, completedBytes, now);
        }
      } catch (cleanupError) {
        this.logger.warn(
          { err: cleanupError, jobId: job.id },
          'failed to update partial state after job failure',
        );
      }

      let message = errorMessage(error);
      if (message.length > 1000) message = message.slice(0, 1000);
      try {
        this.db.markJobFailed(job.id, message, now);
      } catch (dbError) {
        this.logger.error({ err: dbError, jobId: job.id }, 'failed to mark sync job as failed');
      }
      this.logger.warn(
        {
          jobId: job.id,
          bucketId: job.bucketId,
          key: job.objectKey,
          fatal,
          partialBytes: fatal ? 0 : completedBytes,
          err: error,
        },
        'sync job failed',
      );
    }
  }

  isJobActive(jobId: number): boolean {
    return this.active.has(jobId);
  }

  get activeJobCount(): number {
    return this.active.size;
  }

  async stop(): Promise<void> {
    this.started = false;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.scheduledTick) {
      clearTimeout(this.scheduledTick);
      this.scheduledTick = null;
    }
    const running = [...this.active.values()];
    if (running.length > 0) {
      await Promise.allSettled(running);
    }
  }
}
