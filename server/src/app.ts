import fs from 'node:fs';
import path from 'node:path';
import Fastify, {
  LogController,
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
} from 'fastify';
import fastifyStatic from '@fastify/static';
import type {
  AdminAuthStatusDto,
  AdminBucketDeleteResponseDto,
  AdminBucketSaveResponseDto,
  AdminBucketsResponseDto,
  AdminBucketTestResponseDto,
  AdminLoginResponseDto,
  AdminSitePasswordStatusDto,
  BrowseResponseDto,
  BucketSummaryDto,
  CleanupResponseDto,
  CreateJobsResponseDto,
  DirectLinkResponseDto,
  FileDto,
  JobDto,
  JobResponseDto,
  MetaStatusDto,
  RuntimeSettingsDto,
  SiteAuthLoginResponseDto,
  SiteAuthStatusDto,
  StatusResponseDto,
} from '../../shared/types.js';
import { SiteAccessService } from './access.js';
import type { AppConfig, CosConfig } from './config.js';
import { AdminService, type AdapterFactory } from './admin.js';
import { createCosAdapter } from './cos/index.js';
import { createMockObjectStream } from './cos/mock.js';
import {
  BucketRegistry,
  bucketLocalDir,
  parseCosConfig,
  type ManagedBucket,
} from './cos/runtime.js';
import { AppDatabase, toJobDto } from './db.js';
import { ActiveDownloadTracker } from './tracker.js';
import { CleanupService } from './cleanup.js';
import { JobService, JobWorker } from './jobs.js';
import { MetadataService } from './metadata.js';
import { RuntimeSettingsStore } from './settings.js';
import type { CosAdapter } from './types.js';
import {
  HttpError,
  buildContentDisposition,
  normalizeBrowsePrefix,
  parseRangeHeader,
  resolveInside,
} from './utils.js';

const RECOVERY_MAX_ATTEMPTS = 3;
const DIRECT_LINK_EXPIRES_SECONDS = 24 * 60 * 60;

export interface BuildAppOptions {
  config: AppConfig;
  adapter?: CosAdapter;
  adapterFactory?: AdapterFactory;
  initialSettings?: Partial<RuntimeSettingsDto>;
  logger?: boolean;
}

export interface AppContext {
  app: FastifyInstance;
  config: AppConfig;
  registry: BucketRegistry;
  settingsStore: RuntimeSettingsStore;
  db: AppDatabase;
  metadata: MetadataService;
  worker: JobWorker;
  jobService: JobService;
  cleanup: CleanupService;
  tracker: ActiveDownloadTracker;
  admin: AdminService;
  siteAccess: SiteAccessService;
  startBackground(): void;
}

function requiresSiteAuth(url: string): boolean {
  const path = url.split('?')[0];
  return (
    path === '/api/browse' ||
    path === '/api/status' ||
    path === '/api/jobs' ||
    path.startsWith('/api/jobs/') ||
    path.startsWith('/api/download/') ||
    path === '/api/direct-link' ||
    path === '/api/direct-mock'
  );
}

function parseId(raw: unknown): number {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
    throw new HttpError(400, '无效的任务 ID');
  }
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new HttpError(400, '无效的任务 ID');
  }
  return id;
}

function parsePositiveInt(raw: unknown, fallback: number, max: number): number {
  if (typeof raw !== 'string' || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new HttpError(400, '分页参数无效');
  }
  return Math.min(value, max);
}

function parseOptionalBucketId(raw: unknown): number | null {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
    throw new HttpError(400, '无效的存储桶 ID');
  }
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new HttpError(400, '无效的存储桶 ID');
  }
  return id;
}

function parseBodyBucketId(raw: unknown): number {
  const text =
    typeof raw === 'number'
      ? String(raw)
      : typeof raw === 'string'
        ? raw.trim()
        : '';
  if (!/^\d+$/.test(text)) {
    throw new HttpError(400, '无效的存储桶 ID');
  }
  const id = Number(text);
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new HttpError(400, '无效的存储桶 ID');
  }
  return id;
}

function readPassword(body: unknown): unknown {
  if (!body || typeof body !== 'object') return undefined;
  return (body as { password?: unknown }).password;
}

function getBearerToken(request: FastifyRequest): string | null {
  const header = request.headers.authorization;
  if (typeof header !== 'string') return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : null;
}

export async function buildApp(options: BuildAppOptions): Promise<AppContext> {
  const { config } = options;
  fs.mkdirSync(config.dataDir, { recursive: true });
  fs.mkdirSync(path.join(config.dataDir, 'files'), { recursive: true });
  fs.mkdirSync(path.join(config.dataDir, 'tmp'), { recursive: true });

  const app = Fastify({
    logger: options.logger === false ? false : { level: config.logLevel },
    logController: new LogController({ disableRequestLogging: true }),
  });

  const db = new AppDatabase(path.join(config.dataDir, 'app.db'));
  const siteAccess = new SiteAccessService({ db, logger: app.log });
  const settingsStore = new RuntimeSettingsStore(db, options.initialSettings);
  const adapterFactory: AdapterFactory =
    options.adapterFactory ?? ((cosConfig: CosConfig) => createCosAdapter(cosConfig));
  const registry = createInitialRegistry(options, db, adapterFactory, app.log, config.dataDir);
  const metadata = new MetadataService(
    db,
    () => registry.list(),
    () => settingsStore.get().metadataIntervalMs,
    app.log,
  );
  const tracker = new ActiveDownloadTracker();

  let jobService!: JobService;
  let worker!: JobWorker;
  worker = new JobWorker({
    db,
    getBucket: (bucketId) => registry.get(bucketId),
    dataDir: config.dataDir,
    getSettings: () => settingsStore.get(),
    recoveryMaxAttempts: RECOVERY_MAX_ATTEMPTS,
    logger: app.log,
  });
  jobService = new JobService(
    db,
    config.dataDir,
    (bucketId) => registry.get(bucketId),
    () => worker.notify(),
  );

  const cleanup = new CleanupService({
    db,
    dataDir: config.dataDir,
    getTtlDays: () => settingsStore.get().cacheTtlDays,
    getIntervalMs: () => settingsStore.get().cleanupIntervalMs,
    logger: app.log,
    tracker,
    isJobActive: (jobId) => worker.isJobActive(jobId),
  });

  const admin = new AdminService({
    config,
    db,
    registry,
    metadata,
    worker,
    cleanup,
    settingsStore,
    logger: app.log,
    adapterFactory,
  });

  const toBucketSummary = (bucket: ManagedBucket): BucketSummaryDto => {
    const record = db.getBucket(bucket.id);
    return {
      id: bucket.id,
      pathName: bucket.pathName,
      mock: bucket.config.mock,
      bucket: bucket.config.bucket,
      region: bucket.config.region,
      prefix: bucket.config.prefix,
      localDir: bucket.localDir,
      objectCount: db.getObjectCount(bucket.id),
      syncedCount: db.getSyncedCount(bucket.id),
      syncing: metadata.isSyncing(bucket.id),
      lastSyncAt: record?.lastSyncAt ?? null,
      lastSyncError: record?.lastSyncError ?? null,
      lastDurationMs: record?.lastDurationMs ?? null,
    };
  };

  const buildBucketSummaries = (): BucketSummaryDto[] =>
    registry.list().map((bucket) => toBucketSummary(bucket));

  const buildMetaStatus = (): MetaStatusDto => {
    const buckets = registry.list();
    const settings = settingsStore.get();
    let lastSyncAt: string | null = null;
    const errors: string[] = [];
    let objectCount = 0;
    let directoryCount = 0;

    for (const bucket of buckets) {
      const record = db.getBucket(bucket.id);
      objectCount += db.getObjectCount(bucket.id);
      directoryCount += db.getDirectoryCount(bucket.id);
      if (record?.lastSyncAt && (!lastSyncAt || record.lastSyncAt > lastSyncAt)) {
        lastSyncAt = record.lastSyncAt;
      }
      if (record?.lastSyncError) {
        errors.push(`${bucket.pathName}: ${record.lastSyncError}`);
      }
    }

    return {
      configured: buckets.length > 0,
      bucketCount: buckets.length,
      intervalMs: settings.metadataIntervalMs,
      syncing: buckets.some((bucket) => metadata.isSyncing(bucket.id)),
      lastSyncAt,
      lastSyncError: errors.length > 0 ? errors.join('；') : null,
      objectCount,
      directoryCount,
      ttlDays: settings.cacheTtlDays,
      syncEnabled: settings.syncEnabled,
    };
  };

  const attachJobs = (
    bucket: ManagedBucket,
    rows: Array<{ key: string; name: string; size: number; etag: string; lastModified: string }>,
  ): FileDto[] => {
    const latest = db.getLatestJobsForKeys(
      bucket.id,
      rows.map((row) => row.key),
    );
    return rows.map((row) => {
      const job = latest.get(row.key);
      return {
        key: row.key,
        name: row.name,
        size: row.size,
        etag: row.etag,
        lastModified: row.lastModified,
        bucketId: bucket.id,
        bucketPathName: bucket.pathName,
        job: job ? toJobDto(job) : null,
      };
    });
  };



  app.setErrorHandler((error, request, reply) => {
    if (error instanceof HttpError) {
      return reply.code(error.statusCode).send({ error: error.message });
    }

    const candidate = error as { statusCode?: unknown; message?: unknown };
    const statusCode =
      typeof candidate.statusCode === 'number' &&
      candidate.statusCode >= 400 &&
      candidate.statusCode < 600
        ? candidate.statusCode
        : 500;
    if (statusCode >= 500) {
      request.log.error({ err: error, url: request.url }, 'request failed');
      return reply.code(500).send({ error: '服务器内部错误' });
    }
    return reply
      .code(statusCode)
      .send({ error: typeof candidate.message === 'string' ? candidate.message : '请求无效' });
  });

  app.addHook('onSend', async (request, reply, payload) => {
    if (request.url.startsWith('/api/')) {
      reply.header('Cache-Control', 'no-store');
    }
    return payload;
  });

  app.addHook('onRequest', async (request, reply) => {
    if (!requiresSiteAuth(request.url)) return;
    if (
      siteAccess.verifyRequest(request) ||
      admin.verifyToken(getBearerToken(request))
    ) {
      return;
    }
    return reply.code(401).send({ error: '请输入主页访问密码' });
  });

  app.get('/api/health', async () => ({ ok: true, serverTime: new Date().toISOString() }));

  app.get(
    '/api/site/auth/status',
    async (request): Promise<SiteAuthStatusDto> => siteAccess.getStatus(request),
  );

  app.post(
    '/api/site/auth/login',
    async (request, reply): Promise<SiteAuthLoginResponseDto> =>
      siteAccess.login(readPassword(request.body), request, reply),
  );

  app.post('/api/site/auth/logout', async (request, reply): Promise<{ ok: boolean }> => {
    siteAccess.logout(request, reply);
    return { ok: true };
  });

  app.get<{
    Querystring: {
      bucketId?: string;
      prefix?: string;
      q?: string;
      page?: string;
      pageSize?: string;
      syncedOnly?: string;
    };
  }>('/api/browse', async (request): Promise<BrowseResponseDto> => {
    const query = request.query;
    const prefix = normalizeBrowsePrefix(query.prefix);
    const searchQuery = typeof query.q === 'string' ? query.q.trim() : '';
    if (searchQuery.length > 200) {
      throw new HttpError(400, '搜索关键字不能超过 200 个字符');
    }

    const bucketId = parseOptionalBucketId(query.bucketId);
    const syncedOnly =
      query.syncedOnly === '1' || query.syncedOnly === 'true' || query.syncedOnly === 'yes';
    const serverTime = new Date().toISOString();
    const summaries = buildBucketSummaries();

    if (syncedOnly) {
      if (bucketId === null) {
        // Root level: keep the bucket-list hierarchy, showing only buckets that
        // currently have synced (ready) files.
        return {
          mode: 'buckets',
          buckets: summaries.filter((bucket) => bucket.syncedCount > 0),
          bucket: null,
          prefix: '',
          query: '',
          directories: [],
          files: [],
          page: 1,
          pageSize: 100,
          totalFiles: 0,
          meta: buildMetaStatus(),
          serverTime,
        };
      }

      const bucket = registry.get(bucketId);
      if (!bucket) {
        throw new HttpError(404, '存储桶不存在或已被删除');
      }
      const bucketSummary = summaries.find((item) => item.id === bucketId) ?? toBucketSummary(bucket);

      if (searchQuery) {
        const result = db.searchSyncedFiles(bucketId, searchQuery, 200);
        return {
          mode: 'synced',
          buckets: summaries,
          bucket: bucketSummary,
          prefix: '',
          query: searchQuery,
          directories: [],
          files: attachJobs(bucket, result.rows),
          page: 1,
          pageSize: 200,
          totalFiles: result.total,
          meta: buildMetaStatus(),
          serverTime,
        };
      }

      const page = parsePositiveInt(query.page, 1, 1_000_000);
      const pageSize = parsePositiveInt(query.pageSize, 100, 500);
      const result = db.listSyncedDirectory(
        bucketId,
        prefix,
        pageSize,
        (page - 1) * pageSize,
      );
      return {
        mode: 'synced',
        buckets: summaries,
        bucket: bucketSummary,
        prefix,
        query: '',
        directories: result.directories,
        files: attachJobs(bucket, result.rows),
        page,
        pageSize,
        totalFiles: result.total,
        meta: buildMetaStatus(),
        serverTime,
      };
    }

    if (bucketId === null) {
      return {
        mode: 'buckets',
        buckets: summaries,
        bucket: null,
        prefix: '',
        query: '',
        directories: [],
        files: [],
        page: 1,
        pageSize: 100,
        totalFiles: 0,
        meta: buildMetaStatus(),
        serverTime,
      };
    }

    const bucket = registry.get(bucketId);
    if (!bucket) {
      throw new HttpError(404, '存储桶不存在或已被删除');
    }
    const bucketSummary = summaries.find((item) => item.id === bucketId) ?? toBucketSummary(bucket);

    if (searchQuery) {
      const result = db.searchFiles(bucketId, searchQuery, 200);
      return {
        mode: 'search',
        buckets: summaries,
        bucket: bucketSummary,
        prefix: '',
        query: searchQuery,
        directories: [],
        files: attachJobs(bucket, result.rows),
        page: 1,
        pageSize: 200,
        totalFiles: result.total,
        meta: buildMetaStatus(),
        serverTime,
      };
    }

    const page = parsePositiveInt(query.page, 1, 1_000_000);
    const pageSize = parsePositiveInt(query.pageSize, 100, 500);
    const parentPath = prefix === '' ? '' : prefix.slice(0, -1);
    const directories = db.listDirectories(bucketId, prefix);
    const result = db.listFiles(bucketId, parentPath, pageSize, (page - 1) * pageSize);

    return {
      mode: 'browse',
      buckets: summaries,
      bucket: bucketSummary,
      prefix,
      query: '',
      directories,
      files: attachJobs(bucket, result.rows),
      page,
      pageSize,
      totalFiles: result.total,
      meta: buildMetaStatus(),
      serverTime,
    };
  });

  app.get('/api/status', async (): Promise<StatusResponseDto> => {
    const counts = db.getJobCounts();
    return {
      meta: buildMetaStatus(),
      cache: db.getCacheSummary(tracker.activeCount),
      activeJobCount: counts.queued + counts.running,
      queuedJobCount: counts.queued,
      runningJobCount: counts.running,
      serverTime: new Date().toISOString(),
    };
  });

  app.post<{ Body: { bucketId?: unknown; keys?: unknown } }>(
    '/api/jobs',
    async (request): Promise<CreateJobsResponseDto> => {
      if (!settingsStore.get().syncEnabled) {
        throw new HttpError(403, '同步功能已在控制台关闭，请直接下载文件');
      }
      const body =
        request.body && typeof request.body === 'object'
          ? request.body
          : ({} as { bucketId?: unknown; keys?: unknown });
      const jobs = jobService.createJobs(body.bucketId, body.keys);
      return { jobs };
    },
  );

  app.post<{ Body: { bucketId?: unknown; key?: unknown } }>(
    '/api/direct-link',
    async (request): Promise<DirectLinkResponseDto> => {
      const body =
        request.body && typeof request.body === 'object'
          ? (request.body as { bucketId?: unknown; key?: unknown })
          : {};
      const bucketId = parseBodyBucketId(body.bucketId);
      const key = typeof body.key === 'string' ? body.key : '';
      if (!key) {
        throw new HttpError(400, '缺少文件路径');
      }
      const bucket = registry.get(bucketId);
      if (!bucket) {
        throw new HttpError(404, '存储桶不存在或已被删除');
      }
      const object = db.getObject(bucketId, key);
      if (!object) {
        throw new HttpError(404, '文件不存在或元数据尚未同步');
      }
      const expiresSeconds = DIRECT_LINK_EXPIRES_SECONDS;
      const url = await bucket.adapter.createDownloadUrl(key, {
        bucketId,
        fileName: object.name,
        expiresSeconds,
      });
      return {
        url,
        expiresAt: new Date(Date.now() + expiresSeconds * 1000).toISOString(),
      };
    },
  );

  app.route<{
    Querystring: { bucketId?: string; key?: string };
  }>({
    method: ['GET', 'HEAD'],
    url: '/api/direct-mock',
    handler: async (request, reply) => {
      const bucketId = parseOptionalBucketId(request.query.bucketId);
      if (bucketId === null) {
        throw new HttpError(400, '缺少存储桶 ID');
      }
      const key = typeof request.query.key === 'string' ? request.query.key : '';
      if (!key) {
        throw new HttpError(400, '缺少文件路径');
      }
      const bucket = registry.get(bucketId);
      if (!bucket || !bucket.adapter.mock) {
        throw new HttpError(404, '接口不存在或不是 Mock 存储桶');
      }
      const object = db.getObject(bucketId, key);
      if (!object) {
        throw new HttpError(404, '文件不存在或元数据尚未同步');
      }

      const size = object.size;
      const rawRange = request.headers.range;
      const range = parseRangeHeader(typeof rawRange === 'string' ? rawRange : undefined, size);
      if (range.kind === 'invalid') {
        return reply
          .code(416)
          .header('Content-Range', `bytes */${size}`)
          .send({ error: '请求的下载范围无效' });
      }

      let statusCode = 200;
      let start = 0;
      let end = Math.max(size - 1, 0);
      const headers: Record<string, string | number> = {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': buildContentDisposition(object.name),
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      };
      if (range.kind === 'range') {
        statusCode = 206;
        start = range.start;
        end = range.end;
        headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
        headers['Content-Length'] = end - start + 1;
      } else {
        headers['Content-Length'] = size;
      }

      reply.hijack();
      const raw = reply.raw;
      if (request.method === 'HEAD' || size === 0) {
        raw.writeHead(statusCode, headers);
        raw.end();
        return reply;
      }

      const stream = createMockObjectStream(key, start, end);
      stream.on('error', (error) => {
        request.log.warn({ err: error, bucketId, key }, 'mock direct stream error');
        raw.destroy();
      });
      raw.on('error', () => stream.destroy());
      raw.on('close', () => stream.destroy());

      raw.writeHead(statusCode, headers);
      stream.pipe(raw);
      return reply;
    },
  });

  app.get<{ Params: { id: string } }>(
    '/api/jobs/:id',
    async (request): Promise<JobResponseDto> => {
      const id = parseId(request.params.id);
      const job = jobService.getJob(id);
      if (!job) throw new HttpError(404, '同步任务不存在');
      return { job };
    },
  );

  const requireAdmin = async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    if (!admin.verifyToken(getBearerToken(request))) {
      await reply.code(401).send({ error: '需要管理员登录或登录已过期' });
    }
  };

  app.get(
    '/api/admin/auth/status',
    async (request): Promise<AdminAuthStatusDto> => admin.getAuthStatus(getBearerToken(request)),
  );

  app.post('/api/admin/auth/setup', async (request): Promise<AdminLoginResponseDto> => {
    return admin.setup(readPassword(request.body));
  });

  app.post('/api/admin/auth/login', async (request): Promise<AdminLoginResponseDto> => {
    return admin.login(readPassword(request.body));
  });

  app.get(
    '/api/admin/buckets',
    { preHandler: requireAdmin },
    async (): Promise<AdminBucketsResponseDto> => admin.listBuckets(),
  );

  app.post(
    '/api/admin/buckets/test',
    { preHandler: requireAdmin },
    async (request): Promise<AdminBucketTestResponseDto> => admin.testBucket(request.body),
  );

  app.post(
    '/api/admin/buckets',
    { preHandler: requireAdmin },
    async (request): Promise<AdminBucketSaveResponseDto> => admin.addBucket(request.body),
  );

  app.put<{ Params: { id: string } }>(
    '/api/admin/buckets/:id',
    { preHandler: requireAdmin },
    async (request): Promise<AdminBucketSaveResponseDto> =>
      admin.updateBucket(request.params.id, request.body),
  );

  app.delete<{ Params: { id: string } }>(
    '/api/admin/buckets/:id',
    { preHandler: requireAdmin },
    async (request): Promise<AdminBucketDeleteResponseDto> =>
      admin.deleteBucket(request.params.id),
  );

  app.post(
    '/api/admin/cleanup',
    { preHandler: requireAdmin },
    async (): Promise<CleanupResponseDto> => cleanup.runOnce(),
  );

  app.get(
    '/api/admin/site-password',
    { preHandler: requireAdmin },
    async (): Promise<AdminSitePasswordStatusDto> => ({ enabled: siteAccess.isEnabled() }),
  );

  app.post(
    '/api/admin/site-password',
    { preHandler: requireAdmin },
    async (request): Promise<AdminSitePasswordStatusDto> => {
      siteAccess.setPassword(readPassword(request.body));
      return { enabled: true };
    },
  );

  app.delete(
    '/api/admin/site-password',
    { preHandler: requireAdmin },
    async (): Promise<AdminSitePasswordStatusDto> => {
      siteAccess.clearPassword();
      return { enabled: false };
    },
  );

  app.get(
    '/api/admin/settings',
    { preHandler: requireAdmin },
    async (): Promise<RuntimeSettingsDto> => admin.getSettings(),
  );

  app.post(
    '/api/admin/settings',
    { preHandler: requireAdmin },
    async (request): Promise<RuntimeSettingsDto> => admin.updateSettings(request.body),
  );

  app.route<{ Params: { id: string } }>({
    method: ['GET', 'HEAD'],
    url: '/api/download/:id',
    handler: async (request, reply) => {
      const id = parseId(request.params.id);
      const job = db.getJob(id);
      if (!job) throw new HttpError(404, '文件不存在或缓存已过期，请重新同步');
      if (job.status !== 'ready') {
        if (job.status === 'failed') throw new HttpError(409, '该文件同步失败，请重试');
        throw new HttpError(409, '文件尚未同步完成');
      }
      if (!job.localPath) {
        throw new HttpError(404, '本地缓存路径缺失，请重新同步');
      }

      const filePath = resolveInside(config.dataDir, job.localPath);
      if (!filePath) {
        throw new HttpError(500, '本地缓存路径无效');
      }

      let stat: fs.Stats;
      try {
        stat = await fs.promises.stat(filePath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          db.deleteJob(job.id);
          throw new HttpError(404, '本地缓存已过期，请重新同步');
        }
        throw error;
      }
      if (!stat.isFile()) {
        throw new HttpError(404, '本地缓存文件无效，请重新同步');
      }

      const size = stat.size;
      const rawRange = request.headers.range;
      const range = parseRangeHeader(typeof rawRange === 'string' ? rawRange : undefined, size);
      if (range.kind === 'invalid') {
        return reply
          .code(416)
          .header('Content-Range', `bytes */${size}`)
          .send({ error: '请求的下载范围无效' });
      }

      let statusCode = 200;
      let start = 0;
      let end = Math.max(size - 1, 0);
      const headers: Record<string, string | number> = {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': buildContentDisposition(job.fileName),
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      };

      if (range.kind === 'range') {
        statusCode = 206;
        start = range.start;
        end = range.end;
        headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
        headers['Content-Length'] = end - start + 1;
      } else {
        headers['Content-Length'] = size;
      }

      reply.hijack();
      const raw = reply.raw;

      if (request.method === 'HEAD') {
        raw.writeHead(statusCode, headers);
        raw.end();
        return reply;
      }

      db.touchJobAccess(job.id, new Date().toISOString());

      if (size === 0) {
        raw.writeHead(statusCode, headers);
        raw.end();
        return reply;
      }

      tracker.begin(job.id);
      let finished = false;
      const finish = (): void => {
        if (finished) return;
        finished = true;
        tracker.end(job.id);
      };

      const stream = fs.createReadStream(filePath, { start, end });
      stream.on('error', (error) => {
        request.log.warn({ err: error, jobId: job.id }, 'download stream error');
        finish();
        raw.destroy();
      });
      raw.on('error', () => {
        finish();
        stream.destroy();
      });
      raw.on('close', () => {
        stream.destroy();
        finish();
      });
      stream.on('close', finish);

      raw.writeHead(statusCode, headers);
      stream.pipe(raw);
      return reply;
    },
  });

  const indexFile = path.join(config.webDistDir, 'index.html');
  const hasFrontend = fs.existsSync(indexFile);

  if (hasFrontend) {
    app.get('/console', async (_request, reply) => {
      return reply.type('text/html; charset=utf-8').send(fs.createReadStream(indexFile));
    });
    await app.register(fastifyStatic, {
      root: config.webDistDir,
      prefix: '/',
      wildcard: true,
      index: ['index.html'],
      cacheControl: false,
    });
  } else {
    app.get('/', async (_request, reply) => {
      return reply
        .type('text/plain; charset=utf-8')
        .send('前端尚未构建。请执行 npm run build，或使用 npm run dev 启动开发服务器。');
    });
  }

  app.setNotFoundHandler((request, reply) => {
    if (request.url.startsWith('/api/')) {
      return reply.code(404).send({ error: '接口不存在' });
    }
    if (hasFrontend) {
      return reply.type('text/html; charset=utf-8').send(fs.createReadStream(indexFile));
    }
    return reply
      .code(404)
      .type('text/plain; charset=utf-8')
      .send('前端尚未构建。请执行 npm run build，或使用 npm run dev 启动开发服务器。');
  });

  app.addHook('onClose', async () => {
    await cleanup.stop();
    await metadata.stop();
    await worker.stop();
    db.close();
  });

  const context: AppContext = {
    app,
    config,
    registry,
    settingsStore,
    db,
    metadata,
    worker,
    jobService,
    cleanup,
    tracker,
    admin,
    siteAccess,
    startBackground(): void {
      metadata.start();
      worker.start();
      cleanup.start();
    },
  };

  return context;
}

function ensureLocalBucketDir(
  dataDir: string,
  pathName: string,
  logger: FastifyInstance['log'],
): void {
  try {
    fs.mkdirSync(path.join(dataDir, 'files', pathName), { recursive: true });
  } catch (error) {
    logger.warn(
      { err: error, pathName },
      'failed to create local bucket cache directory',
    );
  }
}

function createInitialRegistry(
  options: BuildAppOptions,
  db: AppDatabase,
  adapterFactory: AdapterFactory,
  logger: FastifyInstance['log'],
  dataDir: string,
): BucketRegistry {
  const registry = new BucketRegistry();

  if (options.adapter) {
    let record = db.getBucketByPathName('default');
    if (!record) {
      const config: CosConfig = {
        mock: true,
        secretId: '',
        secretKey: '',
        bucket: '',
        region: '',
        prefix: '',
        mockLatencyMs: 0,
      };
      record = db.insertBucket({
        pathName: 'default',
        configJson: JSON.stringify(config),
        now: new Date().toISOString(),
      });
    }
    let config: CosConfig = {
      mock: true,
      secretId: '',
      secretKey: '',
      bucket: '',
      region: '',
      prefix: '',
      mockLatencyMs: 0,
    };
    try {
      config = parseCosConfig(JSON.parse(record.configJson)) ?? config;
    } catch {
      // Use the built-in mock config fallback for test adapters.
    }
    ensureLocalBucketDir(dataDir, record.pathName, logger);
    registry.add({
      id: record.id,
      pathName: record.pathName,
      config,
      adapter: options.adapter,
      localDir: bucketLocalDir(record.pathName),
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    });
    return registry;
  }

  for (const record of db.listBuckets()) {
    let config: CosConfig | null = null;
    try {
      config = parseCosConfig(JSON.parse(record.configJson));
    } catch {
      config = null;
    }
    if (!config) {
      logger.warn(
        { bucketId: record.id, pathName: record.pathName },
        'invalid bucket COS configuration; skipping bucket',
      );
      continue;
    }
    try {
      const adapter = adapterFactory(config);
      ensureLocalBucketDir(dataDir, record.pathName, logger);
      registry.add({
        id: record.id,
        pathName: record.pathName,
        config,
        adapter,
        localDir: bucketLocalDir(record.pathName),
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
      });
    } catch (error) {
      logger.warn(
        { err: error, bucketId: record.id, pathName: record.pathName },
        'failed to initialize bucket adapter; skipping bucket',
      );
    }
  }

  return registry;
}
