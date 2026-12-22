import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import type {
  AdminAuthStatusDto,
  AdminBucketDto,
  AdminBucketSaveResponseDto,
  AdminBucketsResponseDto,
  AdminBucketTestResponseDto,
  AdminLoginResponseDto,
  AdminSitePasswordStatusDto,
  BrowseResponseDto,
  CleanupResponseDto,
  CreateJobsResponseDto,
  DirectLinkResponseDto,
  JobDto,
  JobResponseDto,
  RuntimeSettingsDto,
  SiteAuthLoginResponseDto,
  SiteAuthStatusDto,
  StatusResponseDto,
} from '../shared/types.js';
import type { AppConfig, CosConfig } from '../server/src/config.js';
import type { AppContext } from '../server/src/app.js';
import { buildApp } from '../server/src/app.js';
import { MockCosAdapter } from '../server/src/cos/mock.js';
import { FatalDownloadError } from '../server/src/types.js';
import type {
  CosAdapter,
  DirectDownloadUrlOptions,
  RangeDownloadOptions,
  RemoteObject,
} from '../server/src/types.js';

interface FakeFile {
  content: Buffer;
  etag: string;
  lastModified: string;
}

class TestAdapter implements CosAdapter {
  readonly mock = true;
  readonly prefix = '';
  readonly sourceLabel = 'Test Bucket';
  readonly files = new Map<string, FakeFile>();
  readonly downloads = new Map<string, number>();
  readonly failKeys = new Set<string>();
  readonly rangeRequests: Array<{ key: string; start: number; end: number }> = [];
  failRangePredicate: ((key: string, start: number, end: number) => boolean) | null = null;
  rangeDelayMs = 0;
  activeRangeDownloads = 0;
  maxConcurrentRangeDownloads = 0;

  add(key: string, content: Buffer | string, lastModified = '2026-12-01T00:00:00.000Z'): void {
    const buffer = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    this.files.set(key, {
      content: buffer,
      etag: crypto.createHash('md5').update(buffer).digest('hex'),
      lastModified,
    });
  }

  remove(key: string): void {
    this.files.delete(key);
  }

  async listObjects(): Promise<RemoteObject[]> {
    return [...this.files.entries()].map(([key, file]) => ({
      key,
      size: file.content.length,
      etag: file.etag,
      lastModified: file.lastModified,
    }));
  }

  async probe(): Promise<{ message: string }> {
    return { message: '测试适配器连接成功' };
  }

  async createDownloadUrl(key: string, options: DirectDownloadUrlOptions): Promise<string> {
    if (!this.files.has(key)) {
      throw new FatalDownloadError(`对象不存在: ${key}`);
    }
    return `https://cos.example.test/${encodeURIComponent(key)}?bucket=${options.bucketId}&expires=${options.expiresSeconds}`;
  }

  async downloadRange(
    key: string,
    destPath: string,
    options: RangeDownloadOptions,
  ): Promise<void> {
    if (options.signal?.aborted) throw new Error('下载已取消');
    const file = this.files.get(key);
    if (!file) throw new FatalDownloadError(`对象不存在: ${key}`);
    if (options.etag && options.etag !== file.etag) {
      throw new FatalDownloadError('对象内容已变化（ETag 不匹配）');
    }

    const length = options.end - options.start + 1;
    const slice = file.content.subarray(options.start, options.end + 1);
    if (slice.length !== length) {
      throw new FatalDownloadError(`对象大小不匹配: 期望 ${length}，实际 ${slice.length}`);
    }
    const writeOffset = options.writeOffset ?? 0;

    this.rangeRequests.push({ key, start: options.start, end: options.end });
    this.activeRangeDownloads += 1;
    this.maxConcurrentRangeDownloads = Math.max(
      this.maxConcurrentRangeDownloads,
      this.activeRangeDownloads,
    );

    let handle: Awaited<ReturnType<typeof fs.promises.open>> | null = null;
    try {
      try {
        handle = await fs.promises.open(destPath, 'r+');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          handle = await fs.promises.open(destPath, 'w+');
        } else {
          throw error;
        }
      }

      const shouldFail =
        this.failKeys.has(key) ||
        Boolean(this.failRangePredicate?.(key, options.start, options.end));
      if (shouldFail) {
        const half = Math.floor(length / 2);
        if (half > 0) {
          await handle.write(slice.subarray(0, half), 0, half, writeOffset);
          options.onProgress?.(half);
        }
        throw new Error('模拟分片下载失败');
      }

      if (this.rangeDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, this.rangeDelayMs));
      }
      if (options.signal?.aborted) throw new Error('下载已取消');

      this.downloads.set(key, (this.downloads.get(key) ?? 0) + 1);
      await handle.write(slice, 0, slice.length, writeOffset);
      options.onProgress?.(slice.length);
    } finally {
      this.activeRangeDownloads -= 1;
      if (handle) await handle.close();
    }
  }
}

function makeConfig(dataDir: string, overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    host: '127.0.0.1',
    port: 0,
    dataDir,
    webDistDir: path.join(dataDir, 'no-web-build'),
    adminPassword: '',
    logLevel: 'silent',
    ...overrides,
  };
}

async function setup(
  t: TestContext,
  adapter: CosAdapter,
  configOverrides: Partial<AppConfig> = {},
  initialSettings?: Partial<RuntimeSettingsDto>,
): Promise<{ ctx: AppContext; dataDir: string; bucketId: number }> {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cos-gateway-api-'));
  const ctx = await buildApp({
    config: makeConfig(dataDir, configOverrides),
    adapter,
    initialSettings,
    logger: false,
  });
  t.after(async () => {
    await ctx.app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const firstBucket = ctx.registry.list()[0];
  assert.ok(firstBucket, 'expected a default test bucket');
  return { ctx, dataDir, bucketId: firstBucket.id };
}

async function waitFor<T>(
  fn: () => Promise<T | null | undefined | false>,
  timeoutMs = 3000,
  intervalMs = 20,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error('waitFor timed out');
}

async function waitForJob(
  ctx: AppContext,
  jobId: number,
  expected: JobDto['status'] = 'ready',
): Promise<JobDto> {
  return waitFor(async () => {
    const response = await ctx.app.inject({ method: 'GET', url: `/api/jobs/${jobId}` });
    if (response.statusCode !== 200) return null;
    const job = response.json<JobResponseDto>().job;
    if (job.status === expected) return job;
    if (expected === 'ready' && job.status === 'failed') {
      throw new Error(`job failed unexpectedly: ${job.error}`);
    }
    return null;
  }, 3000);
}

async function getJson<T>(ctx: AppContext, url: string): Promise<T> {
  const response = await ctx.app.inject({ method: 'GET', url });
  assert.equal(response.statusCode, 200, `GET ${url} -> ${response.statusCode}: ${response.body}`);
  return response.json<T>() as T;
}

async function postJson<T>(ctx: AppContext, url: string, payload: unknown): Promise<T> {
  const response = await ctx.app.inject({ method: 'POST', url, payload: payload as object });
  assert.equal(
    response.statusCode,
    200,
    `POST ${url} -> ${response.statusCode}: ${response.body}`,
  );
  return response.json<T>() as T;
}

async function setupAdminToken(ctx: AppContext): Promise<string> {
  const response = await ctx.app.inject({
    method: 'POST',
    url: '/api/admin/auth/setup',
    payload: { password: 'test-admin-password' },
  });
  assert.equal(response.statusCode, 200, response.body);
  return response.json<AdminLoginResponseDto>().token;
}

async function adminRequest<T>(
  ctx: AppContext,
  token: string,
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  url: string,
  payload?: unknown,
): Promise<{ statusCode: number; body: T }> {
  const response = await ctx.app.inject({
    method,
    url,
    headers: { authorization: `Bearer ${token}` },
    ...(payload !== undefined ? { payload: payload as object } : {}),
  });
  return { statusCode: response.statusCode, body: response.json<T>() as T };
}

async function adminPost<T>(
  ctx: AppContext,
  token: string,
  url: string,
  payload: unknown,
): Promise<{ statusCode: number; body: T }> {
  return adminRequest<T>(ctx, token, 'POST', url, payload);
}

async function fetchAdminBuckets(
  ctx: AppContext,
  token: string,
): Promise<AdminBucketDto[]> {
  const response = await adminRequest<AdminBucketsResponseDto>(
    ctx,
    token,
    'GET',
    '/api/admin/buckets',
  );
  assert.equal(response.statusCode, 200);
  return response.body.buckets;
}

function addSampleFiles(adapter: TestAdapter): void {
  adapter.add('docs/readme.txt', 'hello');
  adapter.add('docs/子目录/说明.txt', '中文内容测试');
  adapter.add('installers/app.bin', Buffer.from(Array.from({ length: 300 }, (_, i) => i % 256)));
  adapter.add('root.txt', 'root');
}

test('metadata snapshot feeds bucket list, browsing, folder navigation and search', async (t) => {
  const adapter = new TestAdapter();
  addSampleFiles(adapter);
  const { ctx, bucketId } = await setup(t, adapter);

  const syncResults = await ctx.metadata.syncOnce();
  assert.equal(syncResults.length, 1);
  assert.equal(syncResults[0].bucketId, bucketId);
  assert.equal(syncResults[0].ok, true);
  assert.equal(syncResults[0].added, 4);
  assert.equal(syncResults[0].total, 4);

  const home = await getJson<BrowseResponseDto>(ctx, '/api/browse');
  assert.equal(home.mode, 'buckets');
  assert.equal(home.buckets.length, 1);
  assert.equal(home.bucket, null);
  assert.equal(home.buckets[0].id, bucketId);
  assert.equal(home.buckets[0].pathName, 'default');
  assert.equal(home.buckets[0].localDir, 'files/default');
  assert.equal(home.buckets[0].mock, true);
  assert.equal(home.buckets[0].objectCount, 4);
  assert.ok(home.buckets[0].lastSyncAt);
  assert.equal(home.files.length, 0);
  assert.equal(home.meta.configured, true);
  assert.equal(home.meta.bucketCount, 1);
  assert.equal(home.meta.intervalMs, 15_000);
  assert.equal(home.meta.ttlDays, 7);
  assert.equal(home.meta.objectCount, 4);

  const root = await getJson<BrowseResponseDto>(ctx, `/api/browse?bucketId=${bucketId}`);
  assert.equal(root.mode, 'browse');
  assert.equal(root.bucket?.id, bucketId);
  assert.deepEqual(
    root.directories.map((dir) => dir.path),
    ['docs/', 'installers/'],
  );
  assert.deepEqual(
    root.files.map((file) => file.key),
    ['root.txt'],
  );
  assert.equal(root.totalFiles, 1);
  assert.equal(root.files[0].job, null);

  const docs = await getJson<BrowseResponseDto>(
    ctx,
    `/api/browse?bucketId=${bucketId}&prefix=docs/`,
  );
  assert.deepEqual(
    docs.directories.map((dir) => dir.path),
    ['docs/子目录/'],
  );
  assert.deepEqual(
    docs.files.map((file) => file.key),
    ['docs/readme.txt'],
  );

  const sub = await getJson<BrowseResponseDto>(
    ctx,
    `/api/browse?bucketId=${bucketId}&prefix=${encodeURIComponent('docs/子目录/')}`,
  );
  assert.equal(sub.files.length, 1);
  assert.equal(sub.files[0].name, '说明.txt');
  assert.equal(sub.files[0].size, Buffer.byteLength('中文内容测试', 'utf8'));

  const search = await getJson<BrowseResponseDto>(
    ctx,
    `/api/browse?bucketId=${bucketId}&q=${encodeURIComponent('说明')}`,
  );
  assert.equal(search.mode, 'search');
  assert.equal(search.query, '说明');
  assert.equal(search.totalFiles, 1);
  assert.equal(search.files[0].key, 'docs/子目录/说明.txt');

  const missingBucket = await ctx.app.inject({ method: 'GET', url: '/api/browse?bucketId=9999' });
  assert.equal(missingBucket.statusCode, 404);
  const invalidBucket = await ctx.app.inject({ method: 'GET', url: '/api/browse?bucketId=abc' });
  assert.equal(invalidBucket.statusCode, 400);

  const status = await getJson<StatusResponseDto>(ctx, '/api/status');
  assert.equal(status.meta.configured, true);
  assert.equal(status.meta.bucketCount, 1);
  assert.equal(status.meta.objectCount, 4);
  assert.equal(status.cache.readyJobs, 0);
  assert.equal(status.activeJobCount, 0);

  const health = await ctx.app.inject({ method: 'GET', url: '/api/health' });
  assert.equal(health.statusCode, 200);
  assert.equal(health.json<{ ok: boolean }>().ok, true);
});

test('async jobs dedupe, report progress and serve ranged downloads', async (t) => {
  const adapter = new TestAdapter();
  addSampleFiles(adapter);
  const { ctx, dataDir, bucketId } = await setup(t, adapter);
  await ctx.metadata.syncOnce();

  const firstPost = await postJson<CreateJobsResponseDto>(ctx, '/api/jobs', {
    bucketId,
    keys: ['installers/app.bin'],
  });
  assert.equal(firstPost.jobs.length, 1);
  const binJob = firstPost.jobs[0];
  assert.equal(binJob.bucketId, bucketId);
  assert.equal(binJob.status, 'queued');
  assert.equal(binJob.totalSize, 300);

  // A repeated request while queued reuses the same job instead of creating a duplicate.
  const secondPost = await postJson<CreateJobsResponseDto>(ctx, '/api/jobs', {
    bucketId,
    keys: ['installers/app.bin', 'docs/子目录/说明.txt'],
  });
  assert.equal(secondPost.jobs[0].id, binJob.id);
  assert.equal(secondPost.jobs[0].status, 'queued');
  const chineseJob = secondPost.jobs[1];
  assert.notEqual(chineseJob.id, binJob.id);
  assert.equal(chineseJob.fileName, '说明.txt');

  ctx.worker.start();
  const readyBin = await waitForJob(ctx, binJob.id);
  const readyChinese = await waitForJob(ctx, chineseJob.id);
  assert.equal(readyBin.bytesDone, 300);
  assert.equal(readyChinese.totalSize, Buffer.byteLength('中文内容测试', 'utf8'));
  assert.equal(adapter.downloads.get('installers/app.bin'), 1);
  assert.equal(adapter.downloads.get('docs/子目录/说明.txt'), 1);

  // A ready job is reused and no second COS download happens.
  const thirdPost = await postJson<CreateJobsResponseDto>(ctx, '/api/jobs', {
    bucketId,
    keys: ['installers/app.bin'],
  });
  assert.equal(thirdPost.jobs[0].id, binJob.id);
  assert.equal(thirdPost.jobs[0].status, 'ready');
  assert.equal(adapter.downloads.get('installers/app.bin'), 1);

  const docs = await getJson<BrowseResponseDto>(
    ctx,
    `/api/browse?bucketId=${bucketId}&prefix=${encodeURIComponent('docs/子目录/')}`,
  );
  assert.equal(docs.files[0].job?.status, 'ready');
  assert.equal(docs.files[0].job?.id, chineseJob.id);

  const expectedBin = adapter.files.get('installers/app.bin')!.content;

  const full = await ctx.app.inject({ method: 'GET', url: `/api/download/${binJob.id}` });
  assert.equal(full.statusCode, 200);
  assert.equal(full.headers['content-type'], 'application/octet-stream');
  assert.equal(full.headers['accept-ranges'], 'bytes');
  assert.equal(full.headers['content-length'], '300');
  assert.match(String(full.headers['content-disposition']), /filename="app\.bin"/);
  assert.ok(full.rawPayload.equals(expectedBin));

  const partial = await ctx.app.inject({
    method: 'GET',
    url: `/api/download/${binJob.id}`,
    headers: { range: 'bytes=10-19' },
  });
  assert.equal(partial.statusCode, 206);
  assert.equal(partial.headers['content-range'], 'bytes 10-19/300');
  assert.equal(partial.headers['content-length'], '10');
  assert.ok(partial.rawPayload.equals(expectedBin.subarray(10, 20)));

  const suffix = await ctx.app.inject({
    method: 'GET',
    url: `/api/download/${binJob.id}`,
    headers: { range: 'bytes=-5' },
  });
  assert.equal(suffix.statusCode, 206);
  assert.equal(suffix.headers['content-range'], 'bytes 295-299/300');
  assert.ok(suffix.rawPayload.equals(expectedBin.subarray(295, 300)));

  const badRange = await ctx.app.inject({
    method: 'GET',
    url: `/api/download/${binJob.id}`,
    headers: { range: 'bytes=999-1000' },
  });
  assert.equal(badRange.statusCode, 416);
  assert.equal(badRange.headers['content-range'], 'bytes */300');
  assert.equal(typeof badRange.json<{ error: string }>().error, 'string');

  const head = await ctx.app.inject({ method: 'HEAD', url: `/api/download/${binJob.id}` });
  assert.equal(head.statusCode, 200);
  assert.equal(head.headers['content-length'], '300');
  assert.equal(head.headers['accept-ranges'], 'bytes');
  assert.equal(head.rawPayload.length, 0);

  const chineseDownload = await ctx.app.inject({
    method: 'GET',
    url: `/api/download/${chineseJob.id}`,
  });
  assert.equal(chineseDownload.statusCode, 200);
  assert.match(
    String(chineseDownload.headers['content-disposition']),
    /filename\*=UTF-8''%E8%AF%B4%E6%98%8E\.txt/,
  );
  assert.equal(chineseDownload.rawPayload.toString('utf8'), '中文内容测试');

  const jobResponse = await getJson<JobResponseDto>(ctx, `/api/jobs/${binJob.id}`);
  assert.equal(jobResponse.job.status, 'ready');
  assert.ok(jobResponse.job.finishedAt);

  // Cached file is stored under the bucket path-name folder.
  assert.ok(fs.existsSync(path.join(dataDir, 'files', 'default', String(binJob.id))));

  const invalidKeys = await ctx.app.inject({
    method: 'POST',
    url: '/api/jobs',
    payload: { bucketId, keys: ['missing.txt'] },
  });
  assert.equal(invalidKeys.statusCode, 404);
  assert.match(invalidKeys.json<{ error: string }>().error, /对象不存在/);

  const missingBucket = await ctx.app.inject({
    method: 'POST',
    url: '/api/jobs',
    payload: { bucketId: 9999, keys: ['root.txt'] },
  });
  assert.equal(missingBucket.statusCode, 404);

  const missingBucketId = await ctx.app.inject({
    method: 'POST',
    url: '/api/jobs',
    payload: { keys: ['root.txt'] },
  });
  assert.equal(missingBucketId.statusCode, 400);

  const emptyKeys = await ctx.app.inject({
    method: 'POST',
    url: '/api/jobs',
    payload: { bucketId, keys: [] },
  });
  assert.equal(emptyKeys.statusCode, 400);

  const badBody = await ctx.app.inject({
    method: 'POST',
    url: '/api/jobs',
    payload: { bucketId, keys: [123] },
  });
  assert.equal(badBody.statusCode, 400);
});

test('failed jobs surface errors and can be retried after metadata refresh', async (t) => {
  const adapter = new TestAdapter();
  adapter.add('bad.txt', 'will fail');
  adapter.add('changed.txt', '12345');
  const { ctx, dataDir, bucketId } = await setup(t, adapter);
  await ctx.metadata.syncOnce();
  ctx.worker.start();

  adapter.failKeys.add('bad.txt');
  const created = await postJson<CreateJobsResponseDto>(ctx, '/api/jobs', {
    bucketId,
    keys: ['bad.txt'],
  });
  const failedJob = await waitForJob(ctx, created.jobs[0].id, 'failed');
  assert.match(failedJob.error ?? '', /模拟分片下载失败/);

  const failedDownload = await ctx.app.inject({
    method: 'GET',
    url: `/api/download/${failedJob.id}`,
  });
  assert.equal(failedDownload.statusCode, 409);
  assert.match(failedDownload.json<{ error: string }>().error, /同步失败/);

  const rootAfterFail = await getJson<BrowseResponseDto>(ctx, `/api/browse?bucketId=${bucketId}`);
  assert.equal(rootAfterFail.files.find((file) => file.key === 'bad.txt')?.job?.status, 'failed');

  // Transient failures keep the partial temp file and part state for resume.
  const tmpAfterFail = fs.readdirSync(path.join(dataDir, 'tmp'));
  assert.deepEqual(tmpAfterFail, [`${failedJob.id}.part`]);
  const failedParts = ctx.db.getJobParts(failedJob.id);
  assert.equal(failedParts.length, 1);
  assert.equal(failedParts[0].status, 'pending');

  // Worker restart must keep partial temp files for resumable jobs.
  await ctx.worker.stop();
  ctx.worker.start();
  assert.ok(fs.existsSync(path.join(dataDir, 'tmp', `${failedJob.id}.part`)));

  adapter.failKeys.delete('bad.txt');
  const retried = await postJson<CreateJobsResponseDto>(ctx, '/api/jobs', {
    bucketId,
    keys: ['bad.txt'],
  });
  assert.equal(retried.jobs[0].id, failedJob.id);
  const readyJob = await waitForJob(ctx, retried.jobs[0].id);
  assert.equal(readyJob.status, 'ready');
  assert.equal(adapter.downloads.get('bad.txt'), 1);
  assert.equal((await getJson<JobResponseDto>(ctx, `/api/jobs/${failedJob.id}`)).job.status, 'ready');
  assert.equal(ctx.db.getJobParts(failedJob.id).length, 0);

  // Object content changed after the last metadata snapshot: ETag mismatch is fatal.
  const changedCreate = await postJson<CreateJobsResponseDto>(ctx, '/api/jobs', {
    bucketId,
    keys: ['changed.txt'],
  });
  adapter.add('changed.txt', '123456789');
  const mismatchJob = await waitForJob(ctx, changedCreate.jobs[0].id, 'failed');
  assert.match(mismatchJob.error ?? '', /ETag|内容已变化/);
  assert.equal(ctx.db.getJobParts(mismatchJob.id).length, 0);
  assert.equal(fs.existsSync(path.join(dataDir, 'tmp', `${mismatchJob.id}.part`)), false);

  await ctx.metadata.syncOnce();
  const retryAfterRefresh = await postJson<CreateJobsResponseDto>(ctx, '/api/jobs', {
    bucketId,
    keys: ['changed.txt'],
  });
  assert.notEqual(retryAfterRefresh.jobs[0].id, mismatchJob.id);
  assert.equal(retryAfterRefresh.jobs[0].totalSize, 9);
  const refreshedJob = await waitForJob(ctx, retryAfterRefresh.jobs[0].id);
  assert.equal(refreshedJob.totalSize, 9);
  const download = await ctx.app.inject({
    method: 'GET',
    url: `/api/download/${refreshedJob.id}`,
  });
  assert.equal(download.rawPayload.toString('utf8'), '123456789');
});

test('multipart download runs parts concurrently and resumes pending parts after failure', async (t) => {
  const adapter = new TestAdapter();
  addSampleFiles(adapter);
  const bigSize = 3.5 * 1024 * 1024;
  const bigContent = Buffer.alloc(bigSize);
  for (let index = 0; index < bigContent.length; index += 1) {
    bigContent[index] = (index * 31 + Math.floor(index / 1024)) % 251;
  }
  adapter.add('big.bin', bigContent);
  adapter.rangeDelayMs = 25;

  const { ctx, dataDir, bucketId } = await setup(t, adapter, {}, {
    syncConcurrency: 1,
    partThresholdMb: 1,
    partSizeMb: 1,
    partConcurrency: 2,
  });
  await ctx.metadata.syncOnce();
  ctx.worker.start();

  let failedPart = false;
  adapter.failRangePredicate = (key, start) => {
    if (key === 'big.bin' && start === 2 * 1024 * 1024 && !failedPart) {
      failedPart = true;
      return true;
    }
    return false;
  };

  const created = await postJson<CreateJobsResponseDto>(ctx, '/api/jobs', {
    bucketId,
    keys: ['big.bin'],
  });
  const failedJob = await waitForJob(ctx, created.jobs[0].id, 'failed');
  assert.match(failedJob.error ?? '', /模拟分片下载失败/);

  const parts = ctx.db.getJobParts(failedJob.id);
  assert.equal(parts.length, 4);
  assert.equal(parts[0].status, 'done');
  assert.equal(parts[1].status, 'done');
  assert.equal(parts[2].status, 'pending');
  assert.equal(parts[3].status, 'pending');
  assert.ok(adapter.maxConcurrentRangeDownloads >= 2);

  const doneBytes = parts
    .filter((part) => part.status === 'done')
    .reduce((sum, part) => sum + (part.endByte - part.startByte + 1), 0);
  assert.equal(doneBytes, 2 * 1024 * 1024);
  assert.equal(ctx.db.getJob(failedJob.id)?.bytesDone, doneBytes);
  assert.equal(ctx.db.getJob(failedJob.id)?.status, 'failed');

  const tmpPath = path.join(dataDir, 'tmp', `${failedJob.id}.part`);
  assert.ok(fs.existsSync(tmpPath));
  assert.equal(fs.statSync(tmpPath).size, bigContent.length);
  // Completed part bytes remain in the shared temp file for resume.
  const firstPartSlice = bigContent.subarray(0, 1024 * 1024);
  const tempHandle = await fs.promises.open(tmpPath, 'r');
  try {
    const buffer = Buffer.alloc(firstPartSlice.length);
    await tempHandle.read(buffer, 0, buffer.length, 0);
    assert.ok(buffer.equals(firstPartSlice));
  } finally {
    await tempHandle.close();
  }

  const rangeCount = (start: number): number =>
    adapter.rangeRequests.filter((request) => request.key === 'big.bin' && request.start === start)
      .length;
  assert.equal(rangeCount(0), 1);
  assert.equal(rangeCount(1024 * 1024), 1);

  // Retry reuses the same failed job and only downloads unfinished parts.
  const retried = await postJson<CreateJobsResponseDto>(ctx, '/api/jobs', {
    bucketId,
    keys: ['big.bin'],
  });
  assert.equal(retried.jobs[0].id, failedJob.id);
  const readyJob = await waitForJob(ctx, retried.jobs[0].id);
  assert.equal(readyJob.status, 'ready');
  assert.equal(readyJob.totalSize, bigContent.length);
  assert.equal(ctx.db.getJobParts(failedJob.id).length, 0);
  assert.equal(fs.existsSync(tmpPath), false);

  // Parts that already completed before the failure were not requested again.
  assert.equal(rangeCount(0), 1);
  assert.equal(rangeCount(1024 * 1024), 1);
  assert.equal(rangeCount(2 * 1024 * 1024), 2);
  assert.ok(rangeCount(3 * 1024 * 1024) >= 1 && rangeCount(3 * 1024 * 1024) <= 2);

  const finalPath = path.join(dataDir, 'files', 'default', String(readyJob.id));
  assert.ok(fs.existsSync(finalPath));
  assert.equal(fs.statSync(finalPath).size, bigContent.length);
  assert.ok((await fs.promises.readFile(finalPath)).equals(bigContent));

  const download = await ctx.app.inject({
    method: 'GET',
    url: `/api/download/${readyJob.id}`,
    headers: { range: `bytes=${bigContent.length - 10}-${bigContent.length - 1}` },
  });
  assert.equal(download.statusCode, 206);
  assert.ok(download.rawPayload.equals(bigContent.subarray(bigContent.length - 10)));
});

test('cleanup removes expired cache, protects active downloads and clears temp files', async (t) => {
  const adapter = new TestAdapter();
  adapter.add('docs/a.txt', 'abc');
  const { ctx, dataDir, bucketId } = await setup(t, adapter);
  await ctx.metadata.syncOnce();
  ctx.worker.start();

  const created = await postJson<CreateJobsResponseDto>(ctx, '/api/jobs', {
    bucketId,
    keys: ['docs/a.txt'],
  });
  const job = await waitForJob(ctx, created.jobs[0].id);
  const cachedFile = path.join(dataDir, 'files', 'default', String(job.id));
  assert.ok(fs.existsSync(cachedFile));

  const token = await setupAdminToken(ctx);

  const publicCleanup = await ctx.app.inject({
    method: 'POST',
    url: '/api/cleanup',
    payload: {},
  });
  assert.equal(publicCleanup.statusCode, 404);

  const unauthorizedCleanup = await ctx.app.inject({
    method: 'POST',
    url: '/api/admin/cleanup',
    payload: {},
  });
  assert.equal(unauthorizedCleanup.statusCode, 401);

  const cleanupEndpoint = await ctx.app.inject({
    method: 'POST',
    url: '/api/admin/cleanup',
    payload: {},
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(cleanupEndpoint.statusCode, 200);
  const immediate = cleanupEndpoint.json<CleanupResponseDto>();
  assert.equal(immediate.removedJobs, 0);

  const future = new Date(Date.now() + 8 * 24 * 60 * 60 * 1000);

  // Active download protection: the same job is protected while a download is being served.
  ctx.tracker.begin(job.id);
  const protectedRun = await ctx.cleanup.runOnce(future);
  assert.equal(protectedRun.removedJobs, 0);
  assert.equal(ctx.db.getJob(job.id)?.status, 'ready');
  assert.ok(fs.existsSync(cachedFile));
  ctx.tracker.end(job.id);

  const tempFile = path.join(dataDir, 'tmp', '9999.part');
  fs.writeFileSync(tempFile, 'stale partial data');
  const past = new Date(Date.now() - 2 * 60 * 60 * 1000);
  fs.utimesSync(tempFile, past, past);

  const expiredRun = await ctx.cleanup.runOnce(future);
  assert.equal(expiredRun.removedJobs, 1);
  assert.equal(expiredRun.removedFiles, 1);
  assert.equal(expiredRun.removedTempFiles, 1);
  assert.equal(expiredRun.freedBytes, 3);
  assert.equal(ctx.db.getJob(job.id), null);
  assert.equal(fs.existsSync(cachedFile), false);
  assert.equal(fs.existsSync(tempFile), false);

  const goneJob = await ctx.app.inject({ method: 'GET', url: `/api/jobs/${job.id}` });
  assert.equal(goneJob.statusCode, 404);
  const goneDownload = await ctx.app.inject({ method: 'GET', url: `/api/download/${job.id}` });
  assert.equal(goneDownload.statusCode, 404);

  const docs = await getJson<BrowseResponseDto>(ctx, `/api/browse?bucketId=${bucketId}&prefix=docs/`);
  assert.equal(docs.files[0].job, null);

  const status = await getJson<StatusResponseDto>(ctx, '/api/status');
  assert.equal(status.cache.readyJobs, 0);
  assert.equal(status.cache.readyBytes, 0);
  assert.ok(status.cache.lastCleanupAt);
});

test('background metadata sync refreshes the snapshot automatically', async (t) => {
  const adapter = new TestAdapter();
  adapter.add('a.txt', 'a');
  const { ctx, bucketId } = await setup(t, adapter, {}, {
    metadataIntervalMs: 60,
    cleanupIntervalMs: 60_000,
    syncConcurrency: 1,
  });

  ctx.startBackground();
  await waitFor(async () => (ctx.db.getObject(bucketId, 'a.txt') ? true : null), 2000);

  adapter.add('b.txt', 'b');
  await waitFor(async () => (ctx.db.getObject(bucketId, 'b.txt') ? true : null), 2000);

  adapter.remove('a.txt');
  await waitFor(async () => (ctx.db.getObject(bucketId, 'a.txt') === null ? true : null), 2000);

  const root = await getJson<BrowseResponseDto>(ctx, `/api/browse?bucketId=${bucketId}`);
  assert.deepEqual(
    root.files.map((file) => file.key),
    ['b.txt'],
  );
  assert.equal(root.bucket?.lastSyncError, null);

  const status = await getJson<StatusResponseDto>(ctx, '/api/status');
  assert.equal(status.meta.objectCount, 1);
});

test('admin auth supports first-run setup, env password and protects admin APIs', async (t) => {
  const adapter = new TestAdapter();
  addSampleFiles(adapter);
  const { ctx, bucketId } = await setup(t, adapter);

  const initialStatus = await ctx.app.inject({ method: 'GET', url: '/api/admin/auth/status' });
  assert.equal(initialStatus.statusCode, 200);
  assert.deepEqual(initialStatus.json<AdminAuthStatusDto>(), {
    initialized: false,
    authenticated: false,
  });

  const protectedRequests: Array<[string, string]> = [
    ['GET', '/api/admin/buckets'],
    ['POST', '/api/admin/buckets/test'],
    ['POST', '/api/admin/buckets'],
    ['PUT', `/api/admin/buckets/${bucketId}`],
    ['DELETE', `/api/admin/buckets/${bucketId}`],
    ['POST', '/api/admin/cleanup'],
    ['GET', '/api/admin/settings'],
    ['POST', '/api/admin/settings'],
  ];
  for (const [method, url] of protectedRequests) {
    const response = await ctx.app.inject({
      method: method as 'GET' | 'POST' | 'PUT' | 'DELETE',
      url,
      ...(method === 'POST' || method === 'PUT' ? { payload: {} } : {}),
    });
    assert.equal(response.statusCode, 401, `${method} ${url}`);
  }

  const loginBeforeSetup = await ctx.app.inject({
    method: 'POST',
    url: '/api/admin/auth/login',
    payload: { password: 'anything' },
  });
  assert.equal(loginBeforeSetup.statusCode, 409);

  const shortSetup = await ctx.app.inject({
    method: 'POST',
    url: '/api/admin/auth/setup',
    payload: { password: 'short' },
  });
  assert.equal(shortSetup.statusCode, 400);

  const setupResponse = await ctx.app.inject({
    method: 'POST',
    url: '/api/admin/auth/setup',
    payload: { password: 'test-admin-password' },
  });
  assert.equal(setupResponse.statusCode, 200);
  const token = setupResponse.json<AdminLoginResponseDto>().token;
  assert.match(token, /^[^.]+\.[^.]+$/);

  const secondSetup = await ctx.app.inject({
    method: 'POST',
    url: '/api/admin/auth/setup',
    payload: { password: 'another-admin-password' },
  });
  assert.equal(secondSetup.statusCode, 409);

  const authedStatus = await ctx.app.inject({
    method: 'GET',
    url: '/api/admin/auth/status',
    headers: { authorization: `Bearer ${token}` },
  });
  assert.deepEqual(authedStatus.json<AdminAuthStatusDto>(), {
    initialized: true,
    authenticated: true,
  });

  const wrongLogin = await ctx.app.inject({
    method: 'POST',
    url: '/api/admin/auth/login',
    payload: { password: 'wrong-password' },
  });
  assert.equal(wrongLogin.statusCode, 401);

  const loginResponse = await ctx.app.inject({
    method: 'POST',
    url: '/api/admin/auth/login',
    payload: { password: 'test-admin-password' },
  });
  assert.equal(loginResponse.statusCode, 200);
  assert.ok(loginResponse.json<AdminLoginResponseDto>().token);

  const forged = await ctx.app.inject({
    method: 'GET',
    url: '/api/admin/buckets',
    headers: { authorization: 'Bearer invalid.token' },
  });
  assert.equal(forged.statusCode, 401);

  const valid = await ctx.app.inject({
    method: 'GET',
    url: '/api/admin/buckets',
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(valid.statusCode, 200);

  // ADMIN_PASSWORD env mode is initialized out of the box and cannot be replaced by setup.
  const envAdapter = new TestAdapter();
  addSampleFiles(envAdapter);
  const envSetup = await setup(t, envAdapter, { adminPassword: 'env-admin-password' });
  const envStatus = await envSetup.ctx.app.inject({
    method: 'GET',
    url: '/api/admin/auth/status',
  });
  assert.deepEqual(envStatus.json<AdminAuthStatusDto>(), {
    initialized: true,
    authenticated: false,
  });
  const envSetupAttempt = await envSetup.ctx.app.inject({
    method: 'POST',
    url: '/api/admin/auth/setup',
    payload: { password: 'some-other-password' },
  });
  assert.equal(envSetupAttempt.statusCode, 409);
  const envLogin = await envSetup.ctx.app.inject({
    method: 'POST',
    url: '/api/admin/auth/login',
    payload: { password: 'env-admin-password' },
  });
  assert.equal(envLogin.statusCode, 200);
});

test('admin console manages multiple buckets, renames local folders and clears cache on source change', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cos-gateway-admin-'));
  const createdAdapters: TestAdapter[] = [];
  const adapterFactory = (_config: CosConfig): CosAdapter => {
    const adapter = new TestAdapter();
    addSampleFiles(adapter);
    createdAdapters.push(adapter);
    return adapter;
  };

  const ctx = await buildApp({ config: makeConfig(dataDir), adapterFactory, logger: false });
  t.after(async () => {
    await ctx.app.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const initialStatus = await getJson<StatusResponseDto>(ctx, '/api/status');
  assert.equal(initialStatus.meta.configured, false);
  assert.equal(initialStatus.meta.bucketCount, 0);
  const initialBrowse = await getJson<BrowseResponseDto>(ctx, '/api/browse');
  assert.equal(initialBrowse.mode, 'buckets');
  assert.deepEqual(initialBrowse.buckets, []);

  ctx.startBackground();
  const token = await setupAdminToken(ctx);

  const initialBuckets = await fetchAdminBuckets(ctx, token);
  assert.deepEqual(initialBuckets, []);

  const initialSettingsResponse = await adminRequest<RuntimeSettingsDto>(
    ctx,
    token,
    'GET',
    '/api/admin/settings',
  );
  assert.equal(initialSettingsResponse.statusCode, 200);
  assert.deepEqual(initialSettingsResponse.body, {
    syncEnabled: true,
    metadataIntervalMs: 15_000,
    syncConcurrency: 3,
    cacheTtlDays: 7,
    cleanupIntervalMs: 3_600_000,
    partThresholdMb: 64,
    partSizeMb: 32,
    partConcurrency: 8,
  });

  const invalidSettings = await adminPost<{ error?: string }>(
    ctx,
    token,
    '/api/admin/settings',
    {
      syncEnabled: true,
      metadataIntervalMs: 1_000,
      syncConcurrency: 3,
      cacheTtlDays: 7,
      cleanupIntervalMs: 3_600_000,
      partThresholdMb: 64,
      partSizeMb: 32,
      partConcurrency: 2,
    },
  );
  assert.equal(invalidSettings.statusCode, 400);
  assert.match(invalidSettings.body.error ?? '', /元数据同步间隔/);

  const savedSettings = await adminPost<RuntimeSettingsDto>(ctx, token, '/api/admin/settings', {
    syncEnabled: true,
    metadataIntervalMs: 10_000,
    syncConcurrency: 5,
    cacheTtlDays: 3,
    cleanupIntervalMs: 1_800_000,
    partThresholdMb: 128,
    partSizeMb: 16,
    partConcurrency: 4,
  });
  assert.equal(savedSettings.statusCode, 200);
  assert.deepEqual(savedSettings.body, {
    syncEnabled: true,
    metadataIntervalMs: 10_000,
    syncConcurrency: 5,
    cacheTtlDays: 3,
    cleanupIntervalMs: 1_800_000,
    partThresholdMb: 128,
    partSizeMb: 16,
    partConcurrency: 4,
  });
  const statusAfterSettings = await getJson<StatusResponseDto>(ctx, '/api/status');
  assert.equal(statusAfterSettings.meta.intervalMs, 10_000);
  assert.equal(statusAfterSettings.meta.ttlDays, 3);

  // Validation and connection test.
  const missingTest = await adminPost<AdminBucketTestResponseDto>(
    ctx,
    token,
    '/api/admin/buckets/test',
    { pathName: 'release', mock: false, bucket: '', region: '', prefix: '', mockLatencyMs: 0 },
  );
  assert.equal(missingTest.statusCode, 200);
  assert.equal(missingTest.body.ok, false);
  assert.match(missingTest.body.message, /SecretId/);

  const badPathName = await adminPost<{ error?: string }>(ctx, token, '/api/admin/buckets', {
    pathName: 'bad/name',
    mock: true,
    bucket: '',
    region: '',
    prefix: '',
    mockLatencyMs: 0,
  });
  assert.equal(badPathName.statusCode, 400);
  assert.match(badPathName.body.error ?? '', /路径名称/);

  const mockTest = await adminPost<AdminBucketTestResponseDto>(
    ctx,
    token,
    '/api/admin/buckets/test',
    { pathName: 'release', mock: true, bucket: '', region: '', prefix: '', mockLatencyMs: 10 },
  );
  assert.equal(mockTest.statusCode, 200);
  assert.equal(mockTest.body.ok, true);
  assert.match(mockTest.body.message, /测试适配器连接成功/);

  // Add first (mock) bucket: local folder is created and metadata sync starts.
  const createRelease = await adminPost<AdminBucketSaveResponseDto>(
    ctx,
    token,
    '/api/admin/buckets',
    { pathName: 'release', mock: true, bucket: '', region: '', prefix: '', mockLatencyMs: 0 },
  );
  assert.equal(createRelease.statusCode, 200, JSON.stringify(createRelease.body));
  const releaseId = createRelease.body.bucket.id;
  assert.equal(createRelease.body.bucket.pathName, 'release');
  assert.equal(createRelease.body.bucket.localDir, 'files/release');
  assert.equal(createRelease.body.bucket.mock, true);
  assert.equal(fs.existsSync(path.join(dataDir, 'files', 'release')), true);

  // Duplicate path name is rejected.
  const duplicate = await adminPost<{ error?: string }>(ctx, token, '/api/admin/buckets', {
    pathName: 'release',
    mock: true,
    bucket: '',
    region: '',
    prefix: '',
    mockLatencyMs: 0,
  });
  assert.equal(duplicate.statusCode, 409);
  assert.match(duplicate.body.error ?? '', /已被使用/);

  // Add a second bucket to verify multi-bucket support.
  const createSecond = await adminPost<AdminBucketSaveResponseDto>(
    ctx,
    token,
    '/api/admin/buckets',
    { pathName: 'mock-2', mock: true, bucket: '', region: '', prefix: '', mockLatencyMs: 0 },
  );
  assert.equal(createSecond.statusCode, 200, JSON.stringify(createSecond.body));
  const secondId = createSecond.body.bucket.id;
  assert.notEqual(secondId, releaseId);
  assert.equal(fs.existsSync(path.join(dataDir, 'files', 'mock-2')), true);

  await waitFor(async () => {
    const buckets = await fetchAdminBuckets(ctx, token);
    const release = buckets.find((bucket) => bucket.id === releaseId);
    const second = buckets.find((bucket) => bucket.id === secondId);
    return release?.objectCount === 4 && second?.objectCount === 4 ? true : null;
  }, 2500);

  const publicHome = await getJson<BrowseResponseDto>(ctx, '/api/browse');
  assert.equal(publicHome.mode, 'buckets');
  assert.equal(publicHome.buckets.length, 2);
  assert.deepEqual(
    publicHome.buckets.map((bucket) => bucket.pathName).sort(),
    ['mock-2', 'release'],
  );
  const publicStatus = await getJson<StatusResponseDto>(ctx, '/api/status');
  assert.equal(publicStatus.meta.objectCount, 8);
  assert.equal(publicStatus.meta.bucketCount, 2);

  // Sync a file inside the release bucket: cache lives under files/release.
  const jobs = await postJson<CreateJobsResponseDto>(ctx, '/api/jobs', {
    bucketId: releaseId,
    keys: ['docs/readme.txt'],
  });
  const readyJob = await waitForJob(ctx, jobs.jobs[0].id);
  const cachedFile = path.join(dataDir, 'files', 'release', String(readyJob.id));
  assert.ok(fs.existsSync(cachedFile));

  // syncedOnly keeps the bucket/folder hierarchy and filters to ready files.
  const syncedBuckets = await getJson<BrowseResponseDto>(ctx, '/api/browse?syncedOnly=1');
  assert.equal(syncedBuckets.mode, 'buckets');
  assert.equal(syncedBuckets.buckets.length, 1);
  assert.equal(syncedBuckets.buckets[0].id, releaseId);
  assert.equal(syncedBuckets.buckets[0].syncedCount, 1);
  assert.equal(syncedBuckets.files.length, 0);

  const releaseRootSynced = await getJson<BrowseResponseDto>(
    ctx,
    `/api/browse?bucketId=${releaseId}&syncedOnly=1`,
  );
  assert.equal(releaseRootSynced.mode, 'synced');
  assert.equal(releaseRootSynced.bucket?.id, releaseId);
  assert.deepEqual(
    releaseRootSynced.directories.map((dir) => dir.path),
    ['docs/'],
  );
  assert.equal(releaseRootSynced.files.length, 0);
  assert.equal(releaseRootSynced.totalFiles, 0);

  const releaseDocsSynced = await getJson<BrowseResponseDto>(
    ctx,
    `/api/browse?bucketId=${releaseId}&prefix=docs/&syncedOnly=1`,
  );
  assert.equal(releaseDocsSynced.mode, 'synced');
  assert.deepEqual(releaseDocsSynced.directories, []);
  assert.equal(releaseDocsSynced.files.length, 1);
  assert.equal(releaseDocsSynced.files[0].key, 'docs/readme.txt');
  assert.equal(releaseDocsSynced.files[0].job?.status, 'ready');
  assert.equal(releaseDocsSynced.totalFiles, 1);

  const emptyDirSynced = await getJson<BrowseResponseDto>(
    ctx,
    `/api/browse?bucketId=${releaseId}&prefix=installers/&syncedOnly=1`,
  );
  assert.equal(emptyDirSynced.files.length, 0);
  assert.deepEqual(emptyDirSynced.directories, []);

  const secondSynced = await getJson<BrowseResponseDto>(
    ctx,
    `/api/browse?bucketId=${secondId}&syncedOnly=1`,
  );
  assert.equal(secondSynced.mode, 'synced');
  assert.equal(secondSynced.bucket?.id, secondId);
  assert.equal(secondSynced.files.length, 0);
  assert.deepEqual(secondSynced.directories, []);
  assert.equal(secondSynced.totalFiles, 0);

  const filteredSynced = await getJson<BrowseResponseDto>(
    ctx,
    `/api/browse?bucketId=${releaseId}&syncedOnly=1&q=readme`,
  );
  assert.equal(filteredSynced.query, 'readme');
  assert.equal(filteredSynced.files.length, 1);
  assert.equal(filteredSynced.files[0].key, 'docs/readme.txt');
  const emptyFilteredSynced = await getJson<BrowseResponseDto>(
    ctx,
    `/api/browse?bucketId=${releaseId}&syncedOnly=1&q=nomatch`,
  );
  assert.equal(emptyFilteredSynced.files.length, 0);
  assert.equal(emptyFilteredSynced.totalFiles, 0);

  // Rename path name: local folder and job local paths follow the new name, cache is kept.
  const rename = await adminRequest<AdminBucketSaveResponseDto>(
    ctx,
    token,
    'PUT',
    `/api/admin/buckets/${releaseId}`,
    { pathName: 'release-v2', mock: true, bucket: '', region: '', prefix: '', mockLatencyMs: 0 },
  );
  assert.equal(rename.statusCode, 200, JSON.stringify(rename.body));
  assert.equal(rename.body.bucket.pathName, 'release-v2');
  assert.equal(rename.body.bucket.localDir, 'files/release-v2');
  assert.equal(rename.body.cacheCleared, false);
  assert.match(rename.body.message, /本地目录/);
  assert.equal(fs.existsSync(path.join(dataDir, 'files', 'release')), false);
  const renamedFile = path.join(dataDir, 'files', 'release-v2', String(readyJob.id));
  assert.ok(fs.existsSync(renamedFile));
  assert.equal(ctx.db.getJob(readyJob.id)?.localPath, `files/release-v2/${readyJob.id}`);
  const renamedDownload = await ctx.app.inject({ method: 'GET', url: `/api/download/${readyJob.id}` });
  assert.equal(renamedDownload.statusCode, 200);
  assert.equal(renamedDownload.rawPayload.toString('utf8'), 'hello');

  // Change source (mock -> real COS): old metadata/files/jobs are cleared, secrets are masked.
  const saveReal = await adminRequest<AdminBucketSaveResponseDto>(
    ctx,
    token,
    'PUT',
    `/api/admin/buckets/${releaseId}`,
    {
      pathName: 'release-v2',
      mock: false,
      secretId: 'AKID-test-secret-id-123456',
      secretKey: 'test-secret-key',
      bucket: 'bucket-new-1250000000',
      region: 'ap-guangzhou',
      prefix: 'public',
      mockLatencyMs: 0,
    },
  );
  assert.equal(saveReal.statusCode, 200, JSON.stringify(saveReal.body));
  assert.equal(saveReal.body.bucket.mock, false);
  assert.equal(saveReal.body.bucket.bucket, 'bucket-new-1250000000');
  assert.equal(saveReal.body.bucket.region, 'ap-guangzhou');
  assert.equal(saveReal.body.bucket.prefix, 'public/');
  assert.equal(saveReal.body.bucket.secretIdSet, true);
  assert.equal(saveReal.body.bucket.secretKeySet, true);
  assert.ok(saveReal.body.bucket.secretIdHint.includes('****'));
  assert.ok(!JSON.stringify(saveReal.body.bucket).includes('test-secret-key'));
  assert.equal(saveReal.body.cacheCleared, true);
  assert.match(saveReal.body.message, /清空/);

  assert.equal(fs.existsSync(renamedFile), false);
  assert.equal(ctx.db.getJob(readyJob.id), null);
  const syncedAfterSourceChange = await getJson<BrowseResponseDto>(
    ctx,
    '/api/browse?syncedOnly=1',
  );
  assert.equal(syncedAfterSourceChange.mode, 'buckets');
  assert.equal(syncedAfterSourceChange.buckets.length, 0);

  await waitFor(async () => {
    const buckets = await fetchAdminBuckets(ctx, token);
    const release = buckets.find((bucket) => bucket.id === releaseId);
    return release &&
      release.objectCount === 4 &&
      !release.syncing &&
      release.lastSyncError === null
      ? true
      : null;
  }, 3000);

  // Editing with blank secrets reuses the saved credentials for connection tests.
  const testWithSavedSecrets = await adminPost<AdminBucketTestResponseDto>(
    ctx,
    token,
    '/api/admin/buckets/test',
    {
      id: releaseId,
      pathName: 'release-v2',
      mock: false,
      bucket: 'bucket-new-1250000000',
      region: 'ap-guangzhou',
      prefix: 'public',
      mockLatencyMs: 0,
    },
  );
  assert.equal(testWithSavedSecrets.statusCode, 200);
  assert.equal(testWithSavedSecrets.body.ok, true);
  assert.ok(createdAdapters.length >= 3);

  // Delete second bucket: list, metadata and local folder are removed.
  const deleted = await adminRequest<{ message: string }>(
    ctx,
    token,
    'DELETE',
    `/api/admin/buckets/${secondId}`,
  );
  assert.equal(deleted.statusCode, 200, JSON.stringify(deleted.body));
  assert.match(deleted.body.message, /已删除/);
  assert.equal(fs.existsSync(path.join(dataDir, 'files', 'mock-2')), false);
  const bucketsAfterDelete = await fetchAdminBuckets(ctx, token);
  assert.equal(bucketsAfterDelete.length, 1);
  assert.equal(ctx.db.getObjectCount(secondId), 0);
  const publicStatusAfterDelete = await getJson<StatusResponseDto>(ctx, '/api/status');
  assert.equal(publicStatusAfterDelete.meta.bucketCount, 1);
  assert.equal(publicStatusAfterDelete.meta.objectCount, 4);
});

test('homepage access password protects public APIs with an HttpOnly session cookie', async (t) => {
  const adapter = new TestAdapter();
  addSampleFiles(adapter);
  const { ctx, bucketId } = await setup(t, adapter);
  await ctx.metadata.syncOnce();
  const token = await setupAdminToken(ctx);

  const initialSiteStatus = await getJson<SiteAuthStatusDto>(ctx, '/api/site/auth/status');
  assert.deepEqual(initialSiteStatus, { enabled: false, authenticated: true });
  await getJson<StatusResponseDto>(ctx, '/api/status');

  const shortPassword = await ctx.app.inject({
    method: 'POST',
    url: '/api/admin/site-password',
    headers: { authorization: `Bearer ${token}` },
    payload: { password: '12345' },
  });
  assert.equal(shortPassword.statusCode, 400);
  assert.match(shortPassword.json<{ error?: string }>().error ?? '', /至少需要 6 位/);

  const saved = await adminPost<AdminSitePasswordStatusDto>(
    ctx,
    token,
    '/api/admin/site-password',
    { password: 'home-access-1' },
  );
  assert.equal(saved.statusCode, 200);
  assert.equal(saved.body.enabled, true);
  const passwordStatus = await adminRequest<AdminSitePasswordStatusDto>(
    ctx,
    token,
    'GET',
    '/api/admin/site-password',
  );
  assert.equal(passwordStatus.body.enabled, true);

  const anonymousStatus = await ctx.app.inject({ method: 'GET', url: '/api/site/auth/status' });
  assert.equal(anonymousStatus.statusCode, 200);
  assert.deepEqual(anonymousStatus.json<SiteAuthStatusDto>(), {
    enabled: true,
    authenticated: false,
  });
  assert.equal((await ctx.app.inject({ method: 'GET', url: '/api/health' })).statusCode, 200);
  assert.equal(
    (await adminRequest<RuntimeSettingsDto>(ctx, token, 'GET', '/api/admin/settings')).statusCode,
    200,
  );
  const adminStatus = await ctx.app.inject({
    method: 'GET',
    url: '/api/status',
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(adminStatus.statusCode, 200);

  const blockedRequests = [
    ctx.app.inject({ method: 'GET', url: '/api/status' }),
    ctx.app.inject({ method: 'GET', url: '/api/browse' }),
    ctx.app.inject({
      method: 'POST',
      url: '/api/jobs',
      payload: { bucketId, keys: ['docs/readme.txt'] },
    }),
    ctx.app.inject({
      method: 'POST',
      url: '/api/direct-link',
      payload: { bucketId, key: 'docs/readme.txt' },
    }),
    ctx.app.inject({
      method: 'GET',
      url: `/api/direct-mock?bucketId=${bucketId}&key=docs%2Freadme.txt`,
    }),
    ctx.app.inject({ method: 'GET', url: '/api/download/1' }),
  ];
  for (const response of await Promise.all(blockedRequests)) {
    assert.equal(response.statusCode, 401, response.body);
    assert.match(response.json<{ error?: string }>().error ?? '', /访问密码/);
  }

  const wrongLogin = await ctx.app.inject({
    method: 'POST',
    url: '/api/site/auth/login',
    payload: { password: 'wrong-password' },
  });
  assert.equal(wrongLogin.statusCode, 401);
  assert.match(wrongLogin.json<{ error?: string }>().error ?? '', /访问密码错误/);

  const login = await ctx.app.inject({
    method: 'POST',
    url: '/api/site/auth/login',
    payload: { password: 'home-access-1' },
  });
  assert.equal(login.statusCode, 200);
  const loginBody = login.json<SiteAuthLoginResponseDto>();
  assert.equal(loginBody.authenticated, true);
  assert.ok(Date.parse(loginBody.expiresAt) > Date.now());
  const loginSetCookie = login.headers['set-cookie'];
  const rawSetCookie = Array.isArray(loginSetCookie) ? loginSetCookie[0] : loginSetCookie;
  assert.ok(rawSetCookie);
  assert.match(rawSetCookie, /^cos_site_session=/);
  assert.match(rawSetCookie, /HttpOnly/);
  assert.match(rawSetCookie, /SameSite=Lax/);
  assert.match(rawSetCookie, /Max-Age=604800/);
  const cookie = rawSetCookie.split(';')[0];

  const authedStatus = await ctx.app.inject({
    method: 'GET',
    url: '/api/status',
    headers: { cookie },
  });
  assert.equal(authedStatus.statusCode, 200);
  const authedBrowse = await ctx.app.inject({
    method: 'GET',
    url: '/api/browse',
    headers: { cookie },
  });
  assert.equal(authedBrowse.statusCode, 200);
  const authedLink = await ctx.app.inject({
    method: 'POST',
    url: '/api/direct-link',
    headers: { cookie },
    payload: { bucketId, key: 'docs/readme.txt' },
  });
  assert.equal(authedLink.statusCode, 200);
  assert.match(authedLink.json<DirectLinkResponseDto>().url, /^https:\/\/cos\.example\.test\//);
  const authedSiteStatus = await ctx.app.inject({
    method: 'GET',
    url: '/api/site/auth/status',
    headers: { cookie },
  });
  assert.deepEqual(authedSiteStatus.json<SiteAuthStatusDto>(), {
    enabled: true,
    authenticated: true,
  });

  // Changing the password invalidates existing homepage sessions.
  const changed = await adminPost<AdminSitePasswordStatusDto>(
    ctx,
    token,
    '/api/admin/site-password',
    { password: 'new-access-2' },
  );
  assert.equal(changed.statusCode, 200);
  const oldCookieStatus = await ctx.app.inject({
    method: 'GET',
    url: '/api/status',
    headers: { cookie },
  });
  assert.equal(oldCookieStatus.statusCode, 401);
  const oldPasswordLogin = await ctx.app.inject({
    method: 'POST',
    url: '/api/site/auth/login',
    payload: { password: 'home-access-1' },
  });
  assert.equal(oldPasswordLogin.statusCode, 401);

  const newLogin = await ctx.app.inject({
    method: 'POST',
    url: '/api/site/auth/login',
    payload: { password: 'new-access-2' },
  });
  assert.equal(newLogin.statusCode, 200);
  const newSetCookie = newLogin.headers['set-cookie'];
  const newRawCookie = Array.isArray(newSetCookie) ? newSetCookie[0] : newSetCookie;
  assert.ok(newRawCookie);
  const newCookie = newRawCookie.split(';')[0];

  const logout = await ctx.app.inject({
    method: 'POST',
    url: '/api/site/auth/logout',
    headers: { cookie: newCookie },
    payload: {},
  });
  assert.equal(logout.statusCode, 200);
  const logoutCookie = logout.headers['set-cookie'];
  const logoutRaw = Array.isArray(logoutCookie) ? logoutCookie[0] : logoutCookie;
  assert.match(logoutRaw ?? '', /Max-Age=0/);
  assert.equal((await ctx.app.inject({ method: 'GET', url: '/api/status' })).statusCode, 401);

  const disabled = await adminRequest<AdminSitePasswordStatusDto>(
    ctx,
    token,
    'DELETE',
    '/api/admin/site-password',
  );
  assert.equal(disabled.statusCode, 200);
  assert.equal(disabled.body.enabled, false);
  assert.equal((await ctx.app.inject({ method: 'GET', url: '/api/status' })).statusCode, 200);
  assert.deepEqual(
    (await ctx.app.inject({ method: 'GET', url: '/api/site/auth/status' })).json<SiteAuthStatusDto>(),
    { enabled: false, authenticated: true },
  );
});

test('mock bucket direct links stream object content without caching', async (t) => {
  const adapter = new MockCosAdapter({
    objects: [{ key: 'docs/demo.bin', size: 1024, lastModified: '2026-12-01T00:00:00.000Z' }],
  });
  const { ctx, bucketId } = await setup(t, adapter);
  await ctx.metadata.syncOnce();

  const link = await postJson<DirectLinkResponseDto>(ctx, '/api/direct-link', {
    bucketId,
    key: 'docs/demo.bin',
  });
  assert.equal(link.url, `/api/direct-mock?bucketId=${bucketId}&key=docs%2Fdemo.bin`);
  assert.ok(Date.parse(link.expiresAt) > Date.now());

  const full = await ctx.app.inject({ method: 'GET', url: link.url });
  assert.equal(full.statusCode, 200);
  assert.equal(full.headers['content-length'], '1024');
  assert.match(String(full.headers['content-disposition']), /attachment; filename="demo\.bin"/);
  assert.equal(full.rawPayload.length, 1024);

  const partial = await ctx.app.inject({
    method: 'GET',
    url: link.url,
    headers: { range: 'bytes=10-25' },
  });
  assert.equal(partial.statusCode, 206);
  assert.equal(partial.headers['content-range'], 'bytes 10-25/1024');
  assert.equal(partial.rawPayload.length, 16);
  assert.deepEqual(partial.rawPayload, full.rawPayload.subarray(10, 26));
});

test('direct COS links work and sync can be disabled from admin settings', async (t) => {
  const adapter = new TestAdapter();
  addSampleFiles(adapter);
  const { ctx, dataDir, bucketId } = await setup(t, adapter);
  await ctx.metadata.syncOnce();

  const direct = await postJson<DirectLinkResponseDto>(ctx, '/api/direct-link', {
    bucketId,
    key: 'docs/readme.txt',
  });
  assert.match(direct.url, /^https:\/\/cos\.example\.test\/docs%2Freadme\.txt\?/);
  assert.ok(Date.parse(direct.expiresAt) > Date.now());

  const missingFile = await ctx.app.inject({
    method: 'POST',
    url: '/api/direct-link',
    payload: { bucketId, key: 'missing.txt' },
  });
  assert.equal(missingFile.statusCode, 404);
  assert.match(missingFile.json<{ error?: string }>().error ?? '', /文件不存在/);

  const missingBucket = await ctx.app.inject({
    method: 'POST',
    url: '/api/direct-link',
    payload: { bucketId: 999, key: 'docs/readme.txt' },
  });
  assert.equal(missingBucket.statusCode, 404);

  const token = await setupAdminToken(ctx);
  const current = await adminRequest<RuntimeSettingsDto>(
    ctx,
    token,
    'GET',
    '/api/admin/settings',
  );
  assert.equal(current.statusCode, 200);
  assert.equal(current.body.syncEnabled, true);

  const disabled = await adminPost<RuntimeSettingsDto>(ctx, token, '/api/admin/settings', {
    ...current.body,
    syncEnabled: false,
  });
  assert.equal(disabled.statusCode, 200);
  assert.equal(disabled.body.syncEnabled, false);

  const status = await getJson<StatusResponseDto>(ctx, '/api/status');
  assert.equal(status.meta.syncEnabled, false);
  const browse = await getJson<BrowseResponseDto>(ctx, `/api/browse?bucketId=${bucketId}`);
  assert.equal(browse.meta.syncEnabled, false);

  const blockedJob = await ctx.app.inject({
    method: 'POST',
    url: '/api/jobs',
    payload: { bucketId, keys: ['docs/readme.txt'] },
  });
  assert.equal(blockedJob.statusCode, 403);
  assert.match(blockedJob.json<{ error?: string }>().error ?? '', /同步功能/);

  const directWhileDisabled = await postJson<DirectLinkResponseDto>(ctx, '/api/direct-link', {
    bucketId,
    key: 'docs/readme.txt',
  });
  assert.equal(directWhileDisabled.url, direct.url);

  // Re-enabling sync allows jobs again and the worker can process them.
  const enabled = await adminPost<RuntimeSettingsDto>(ctx, token, '/api/admin/settings', {
    ...current.body,
    syncEnabled: true,
  });
  assert.equal(enabled.statusCode, 200);
  assert.equal(enabled.body.syncEnabled, true);
  ctx.worker.start();
  const jobs = await postJson<CreateJobsResponseDto>(ctx, '/api/jobs', {
    bucketId,
    keys: ['docs/readme.txt'],
  });
  const ready = await waitForJob(ctx, jobs.jobs[0].id);
  assert.equal(ready.status, 'ready');
  assert.ok(fs.existsSync(path.join(dataDir, 'files', 'default', String(ready.id))));
});
