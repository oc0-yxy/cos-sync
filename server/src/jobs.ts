import fs from 'node:fs';
import path from 'node:path';
import type { FastifyBaseLogger } from 'fastify';
import type { JobDto } from '../../shared/types.js';
import type { AppDatabase } from './db.js';
import { toJobDto } from './db.js';
import type { ManagedBucket } from './cos/runtime.js';
import type { JobRecord } from './types.js';
import {
  HttpError,
  errorMessage,
  resolveInside,
} from './utils.js';

const MAX_BATCH_KEYS = 100;

function parseBucketId(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw <= 0) {
    throw new HttpError(400, '无效的存储桶 ID');
  }
  return raw;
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
  getConcurrency: () => number;
  recoveryMaxAttempts: number;
  logger: FastifyBaseLogger;
}

export class JobWorker {
  readonly filesDir: string;
  readonly tmpDir: string;

  private readonly db: AppDatabase;
  private readonly getBucket: (bucketId: number) => ManagedBucket | undefined;
  private readonly dataDir: string;
  private readonly getConcurrency: () => number;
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
    this.getConcurrency = options.getConcurrency;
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

    this.clearTmpDirectory();

    this.pollTimer = setInterval(() => this.tick(), 1000);
    this.tick();
  }

  private clearTmpDirectory(): void {
    try {
      for (const entry of fs.readdirSync(this.tmpDir)) {
        fs.rmSync(path.join(this.tmpDir, entry), { recursive: true, force: true });
      }
    } catch (error) {
      this.logger.warn({ err: error }, 'failed to clean temp directory on startup');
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

    const concurrency = Math.max(1, Math.floor(this.getConcurrency()));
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
    const bucket = this.getBucket(job.bucketId);
    const bucketDir = bucket ? path.join(this.filesDir, bucket.pathName) : '';
    const tmpPath = path.join(this.tmpDir, `${job.id}.part`);
    const finalPath = bucketDir ? path.join(bucketDir, String(job.id)) : '';
    const relativeLocalPath = bucket ? `${bucket.localDir}/${job.id}` : '';

    let lastProgressPersist = 0;
    let lastProgressValue = -1;

    const persistProgress = (loaded: number): void => {
      const now = Date.now();
      const bounded = Math.max(0, Math.min(Math.floor(loaded), job.totalSize));
      const shouldPersist = now - lastProgressPersist >= 200 || bounded >= job.totalSize;
      if (!shouldPersist || bounded === lastProgressValue) return;
      lastProgressPersist = now;
      lastProgressValue = bounded;
      try {
        this.db.updateJobProgress(job.id, bounded, new Date(now).toISOString());
      } catch (error) {
        this.logger.warn({ err: error, jobId: job.id }, 'failed to persist job progress');
      }
    };

    try {
      if (!bucket) {
        throw new Error('存储桶配置不存在或已被删除');
      }
      await fs.promises.mkdir(bucketDir, { recursive: true });
      await fs.promises.mkdir(this.tmpDir, { recursive: true });
      await fs.promises.rm(tmpPath, { force: true });

      await bucket.adapter.downloadObject(
        job.objectKey,
        tmpPath,
        (loaded) => persistProgress(loaded),
        { expectedSize: job.totalSize },
      );

      const stat = await fs.promises.stat(tmpPath);
      if (stat.size !== job.totalSize) {
        throw new Error(
          `文件大小校验失败：期望 ${job.totalSize} 字节，实际 ${stat.size} 字节。请等待元数据同步更新后重试。`,
        );
      }

      await fs.promises.rm(finalPath, { force: true });
      await fs.promises.rename(tmpPath, finalPath);

      const now = new Date().toISOString();
      this.db.markJobReady(job.id, relativeLocalPath, stat.size, now);
      this.logger.info(
        {
          jobId: job.id,
          bucketId: job.bucketId,
          pathName: bucket.pathName,
          key: job.objectKey,
          bytes: stat.size,
        },
        'sync job ready',
      );
    } catch (error) {
      await fs.promises.rm(tmpPath, { force: true }).catch(() => undefined);
      let message = errorMessage(error);
      if (message.length > 1000) message = message.slice(0, 1000);
      try {
        this.db.markJobFailed(job.id, message, new Date().toISOString());
      } catch (dbError) {
        this.logger.error({ err: dbError, jobId: job.id }, 'failed to mark sync job as failed');
      }
      this.logger.warn(
        { jobId: job.id, bucketId: job.bucketId, key: job.objectKey, err: error },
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
