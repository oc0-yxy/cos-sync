import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type COS from 'cos-nodejs-sdk-v5';
import Database from 'better-sqlite3';
import {
  ConfigError,
  loadConfig,
  normalizeBucketPrefix,
  type CosConfig,
} from '../server/src/config.js';
import { TencentCosAdapter } from '../server/src/cos/real.js';
import {
  DEFAULT_PATH_NAME,
  deriveLegacyPathName,
  parseCosConfig,
  sanitizeLegacyPathName,
  sourceSignature,
  validatePathName,
} from '../server/src/cos/runtime.js';
import { AppDatabase } from '../server/src/db.js';
import {
  DEFAULT_RUNTIME_SETTINGS,
  RuntimeSettingsStore,
  loadRuntimeSettings,
  validateRuntimeSettingsInput,
} from '../server/src/settings.js';
import {
  buildContentDisposition,
  computeDirectories,
  escapeLike,
  normalizeBrowsePrefix,
  parseRangeHeader,
} from '../server/src/utils.js';

test('parseRangeHeader handles common and invalid ranges', () => {
  assert.deepEqual(parseRangeHeader(undefined, 100), { kind: 'none' });
  assert.deepEqual(parseRangeHeader('bytes=0-9', 100), { kind: 'range', start: 0, end: 9 });
  assert.deepEqual(parseRangeHeader('bytes=10-', 100), { kind: 'range', start: 10, end: 99 });
  assert.deepEqual(parseRangeHeader('bytes=0-1000', 100), { kind: 'range', start: 0, end: 99 });
  assert.deepEqual(parseRangeHeader('bytes=-10', 100), { kind: 'range', start: 90, end: 99 });
  assert.deepEqual(parseRangeHeader('bytes=-500', 100), { kind: 'range', start: 0, end: 99 });
  assert.deepEqual(parseRangeHeader('bytes=0-1,3-4', 100), { kind: 'none' });
  assert.deepEqual(parseRangeHeader('items=0-5', 100), { kind: 'none' });
  assert.deepEqual(parseRangeHeader('bytes=100-', 100), { kind: 'invalid' });
  assert.deepEqual(parseRangeHeader('bytes=5-2', 100), { kind: 'invalid' });
  assert.deepEqual(parseRangeHeader('bytes=abc', 100), { kind: 'invalid' });
  assert.deepEqual(parseRangeHeader('bytes=-', 100), { kind: 'invalid' });
  assert.deepEqual(parseRangeHeader('bytes=-0', 100), { kind: 'invalid' });
  assert.deepEqual(parseRangeHeader('bytes=0-0', 0), { kind: 'invalid' });
});

test('buildContentDisposition supports ASCII and UTF-8 file names', () => {
  const ascii = buildContentDisposition('report final.pdf');
  assert.match(ascii, /^attachment; filename="report final\.pdf"; filename\*=UTF-8''report%20final\.pdf$/);

  const chinese = buildContentDisposition('说明文档.txt');
  assert.match(chinese, /filename\*=UTF-8''%E8%AF%B4%E6%98%8E%E6%96%87%E6%A1%A3\.txt/);
  assert.match(chinese, /^attachment; filename="[^"]+"/);

  const risky = buildContentDisposition('a"b\\c\r\n.txt');
  assert.ok(!risky.includes('\r'));
  assert.ok(!risky.includes('\n'));
  assert.match(risky, /filename="a_b_c__\.txt"/);
});

test('normalize browse prefix and escape like wildcard characters', () => {
  assert.equal(normalizeBrowsePrefix(undefined), '');
  assert.equal(normalizeBrowsePrefix('/docs'), 'docs/');
  assert.equal(normalizeBrowsePrefix('docs\\guide/'), 'docs/guide/');
  assert.equal(escapeLike('100%_a\\b'), '100\\%\\_a\\\\b');
});

test('computeDirectories builds ancestors for nested keys', () => {
  const dirs = computeDirectories([
    'root.txt',
    'a/b/c.txt',
    'a/d.txt',
    'a/b/e/f.txt',
  ]);
  const byPath = new Map(dirs.map((dir) => [dir.path, dir]));
  assert.deepEqual([...byPath.keys()].sort(), ['a/', 'a/b/', 'a/b/e/']);
  assert.deepEqual(byPath.get('a/'), { path: 'a/', parent: '', name: 'a' });
  assert.deepEqual(byPath.get('a/b/'), { path: 'a/b/', parent: 'a/', name: 'b' });
  assert.deepEqual(byPath.get('a/b/e/'), { path: 'a/b/e/', parent: 'a/b/', name: 'e' });
});

test('loadConfig reads only process-level settings from env', () => {
  const config = loadConfig({
    PORT: '8080',
    HOST: '127.0.0.1',
    DATA_DIR: './custom-data',
    LOG_LEVEL: 'debug',
    ADMIN_PASSWORD: ' secret-pass ',
    // Old runtime settings in env must be ignored.
    COS_MOCK: 'true',
    META_SYNC_INTERVAL_MS: '12000',
    CACHE_TTL_DAYS: '3',
  });
  assert.equal(config.port, 8080);
  assert.equal(config.host, '127.0.0.1');
  assert.equal(config.logLevel, 'debug');
  assert.equal(config.adminPassword, 'secret-pass');
  assert.ok(config.dataDir.endsWith('custom-data'));
  assert.equal('cos' in config, false);
  assert.equal('metadataIntervalMs' in config, false);

  const defaults = loadConfig({});
  assert.equal(defaults.port, 3000);
  assert.equal(defaults.host, '0.0.0.0');
  assert.equal(defaults.adminPassword, '');
  assert.equal(defaults.logLevel, 'info');

  assert.equal(normalizeBucketPrefix('/a/b'), 'a/b/');
  assert.equal(normalizeBucketPrefix(''), '');
  assert.throws(() => loadConfig({ PORT: 'abc' }), ConfigError);
  assert.throws(() => loadConfig({ PORT: '70000' }), ConfigError);
});

test('runtime settings validation and persistence', (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cos-gateway-settings-'));
  const db = new AppDatabase(path.join(tempDir, 'app.db'));
  t.after(() => {
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  assert.deepEqual(loadRuntimeSettings(db), DEFAULT_RUNTIME_SETTINGS);
  assert.equal(DEFAULT_RUNTIME_SETTINGS.syncEnabled, true);
  assert.equal(DEFAULT_RUNTIME_SETTINGS.partThresholdMb, 64);
  assert.equal(DEFAULT_RUNTIME_SETTINGS.partSizeMb, 32);
  assert.equal(DEFAULT_RUNTIME_SETTINGS.partConcurrency, 8);

  const next = validateRuntimeSettingsInput({
    syncEnabled: false,
    metadataIntervalMs: 10_000,
    syncConcurrency: 5,
    cacheTtlDays: 3,
    cleanupIntervalMs: 1_800_000,
    partThresholdMb: 128,
    partSizeMb: 16,
    partConcurrency: 4,
  });
  const store = new RuntimeSettingsStore(db);
  assert.deepEqual(store.update(db, next), next);
  assert.deepEqual(loadRuntimeSettings(db), next);

  // A fresh store reads the persisted values from SQLite.
  const reloaded = new RuntimeSettingsStore(db);
  assert.deepEqual(reloaded.get(), next);

  // Older persisted settings without part fields fall back to new defaults.
  db.setState(
    'runtime_settings',
    JSON.stringify({
      metadataIntervalMs: 20_000,
      syncConcurrency: 2,
      cacheTtlDays: 7,
      cleanupIntervalMs: 3_600_000,
    }),
  );
  const legacySettings = loadRuntimeSettings(db);
  assert.equal(legacySettings.metadataIntervalMs, 20_000);
  assert.equal(legacySettings.syncEnabled, true);
  assert.equal(legacySettings.partThresholdMb, 64);
  assert.equal(legacySettings.partSizeMb, 32);
  assert.equal(legacySettings.partConcurrency, 8);

  // BuildApp test-style overrides merge over persisted values.
  const overridden = new RuntimeSettingsStore(db, { metadataIntervalMs: 60 });
  assert.equal(overridden.get().metadataIntervalMs, 60);
  assert.equal(overridden.get().syncConcurrency, 2);

  const base = { ...DEFAULT_RUNTIME_SETTINGS };
  assert.throws(
    () => validateRuntimeSettingsInput({ ...base, metadataIntervalMs: 1_000 }),
    /元数据同步间隔/,
  );
  assert.throws(
    () => validateRuntimeSettingsInput({ ...base, syncConcurrency: 0 }),
    /同步并发数/,
  );
  assert.throws(
    () => validateRuntimeSettingsInput({ ...base, partSizeMb: 0 }),
    /分片大小/,
  );
  assert.throws(
    () => validateRuntimeSettingsInput({ ...base, partConcurrency: 0 }),
    /单任务分片并发数/,
  );
  assert.throws(
    () => validateRuntimeSettingsInput({ ...base, syncEnabled: 'false' }),
    /同步功能开关/,
  );
  assert.throws(() => validateRuntimeSettingsInput(null), /请求体/);
});

test('COS runtime helpers parse stored config and source signatures', () => {
  const parsed = parseCosConfig({
    mock: false,
    secretId: 'id',
    secretKey: 'key',
    bucket: 'b-1',
    region: 'ap-guangzhou',
    prefix: 'public',
    // Legacy domain fields must be ignored.
    domain: 'old.example.com',
    mockLatencyMs: 25,
  });
  assert.deepEqual(parsed, {
    mock: false,
    secretId: 'id',
    secretKey: 'key',
    bucket: 'b-1',
    region: 'ap-guangzhou',
    prefix: 'public/',
    mockLatencyMs: 25,
  });
  assert.equal(parseCosConfig({ mock: false, bucket: 'b-1' }), null);
  assert.equal(parseCosConfig(null), null);
  assert.equal(parseCosConfig({ mock: true, mockLatencyMs: 99_999 })?.mockLatencyMs, 10_000);
  assert.equal(parseCosConfig({ mock: true, mockLatencyMs: -5 })?.mockLatencyMs, 0);

  assert.equal(
    sourceSignature(parsed),
    sourceSignature({ ...(parsed as CosConfig), prefix: 'public/' }),
  );
  assert.notEqual(
    sourceSignature(parsed),
    sourceSignature({ ...(parsed as CosConfig), bucket: 'b-2' }),
  );
  assert.equal(sourceSignature({ ...(parsed as CosConfig), mock: true }), 'mock');
  assert.equal(sourceSignature(null), 'none');

  assert.equal(validatePathName('  release-2026  '), 'release-2026');
  assert.equal(validatePathName('版本目录'), '版本目录');
  for (const invalid of ['', '.', '..', '.hidden', 'a/b', 'a\\b', 'a:b', 'name.', 'a'.repeat(65), 123]) {
    assert.throws(() => validatePathName(invalid), /路径名称/);
  }
  assert.equal(sanitizeLegacyPathName('ftp-havon'), 'ftp-havon');
  assert.equal(sanitizeLegacyPathName('a/b:c'), 'a-b-c');
  assert.equal(sanitizeLegacyPathName('...'), DEFAULT_PATH_NAME);
  assert.equal(deriveLegacyPathName({ prefix: 'ftp-havon/', bucket: 'b' }), 'ftp-havon');
  assert.equal(deriveLegacyPathName({ prefix: '', bucket: 'customer-uploads-1424' }), 'customer-uploads-1424');
  assert.equal(deriveLegacyPathName({}), DEFAULT_PATH_NAME);
});

test('TencentCosAdapter lists paginated objects relative to prefix and streams downloads', async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cos-gateway-adapter-'));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

  const bucketCalls: Array<Record<string, unknown>> = [];
  const objectCalls: Array<Record<string, unknown>> = [];
  const urlCalls: Array<Record<string, unknown>> = [];
  const content = Buffer.from('hello cos adapter');
  const fakeCos = {
    getObjectUrl(
      params: Record<string, unknown>,
      callback: (error: null, data: { Url: string }) => void,
    ) {
      urlCalls.push({ ...params });
      const url = `https://${String(params.Bucket)}.cos.${String(params.Region)}.myqcloud.com/${String(params.Key)}?sign=mock`;
      callback(null, { Url: url });
      return url;
    },
    async getBucket(params: Record<string, unknown>) {
      bucketCalls.push({ ...params });
      if (!params.Marker) {
        return {
          Contents: [
            {
              Key: 'public/a.txt',
              Size: '5',
              ETag: '"etag-a"',
              LastModified: '2026-12-01T00:00:00.000Z',
            },
            {
              Key: 'public/dir/',
              Size: '0',
              ETag: '"dir"',
              LastModified: '2026-12-01T00:00:00.000Z',
            },
            {
              Key: 'other/skip.txt',
              Size: '9',
              ETag: '"skip"',
              LastModified: '2026-12-01T00:00:00.000Z',
            },
          ],
          IsTruncated: 'true',
          NextMarker: 'public/b.txt',
        };
      }
      return {
        Contents: [
          {
            Key: 'public/b.txt',
            Size: '7',
            ETag: '"etag-b"',
            LastModified: '2026-12-02T00:00:00.000Z',
          },
        ],
        IsTruncated: 'false',
      };
    },
    async getObject(params: {
      Key: string;
      Range?: string;
      IfMatch?: string;
      Output: NodeJS.WritableStream & {
        write: (chunk: Buffer) => boolean;
        end: (chunk?: Buffer) => void;
      };
      onProgress?: (info: { loaded: number; total: number; speed: number; percent: number }) => void;
    }) {
      objectCalls.push({ Key: params.Key, Range: params.Range, IfMatch: params.IfMatch });
      if (params.IfMatch && params.IfMatch !== '"etag-a"') {
        const error = Object.assign(new Error('Precondition Failed'), {
          statusCode: 412,
          code: 'PreconditionFailed',
        });
        throw error;
      }
      const rangeMatch = /^bytes=(\d+)-(\d+)$/.exec(params.Range ?? '');
      if (!rangeMatch) {
        throw Object.assign(new Error('Range required'), { statusCode: 400 });
      }
      const start = Number(rangeMatch[1]);
      const end = Number(rangeMatch[2]);
      const slice = content.subarray(start, end + 1);
      params.onProgress?.({ loaded: slice.length, total: slice.length, speed: 1, percent: 1 });
      params.Output.write(slice);
      params.Output.end();
      return { ETag: '"etag-a"', statusCode: 206, headers: {} };
    },
  };

  const cosConfig: CosConfig = {
    mock: false,
    secretId: 'test-id',
    secretKey: 'test-key',
    bucket: 'bucket-1250000000',
    region: 'ap-guangzhou',
    prefix: 'public/',
    mockLatencyMs: 0,
  };
  const adapter = new TencentCosAdapter(cosConfig, fakeCos as unknown as COS);

  assert.equal(adapter.mock, false);
  assert.equal(adapter.prefix, 'public/');
  assert.equal(adapter.sourceLabel, 'bucket-1250000000');

  const objects = await adapter.listObjects();
  assert.deepEqual(
    objects.map((object) => object.key),
    ['a.txt', 'b.txt'],
  );
  assert.deepEqual(objects[0], {
    key: 'a.txt',
    size: 5,
    etag: 'etag-a',
    lastModified: '2026-12-01T00:00:00.000Z',
  });
  assert.equal(bucketCalls.length, 2);
  assert.equal(bucketCalls[0].Prefix, 'public/');
  assert.equal(bucketCalls[0].Marker, undefined);
  assert.equal(bucketCalls[0].MaxKeys, 1000);
  assert.equal(bucketCalls[1].Marker, 'public/b.txt');

  const directUrl = await adapter.createDownloadUrl('a.txt', {
    bucketId: 1,
    fileName: '中文 a.txt',
    expiresSeconds: 3600,
  });
  assert.equal(
    directUrl,
    'https://bucket-1250000000.cos.ap-guangzhou.myqcloud.com/public/a.txt?sign=mock',
  );
  assert.equal(urlCalls.length, 1);
  assert.equal(urlCalls[0].Key, 'public/a.txt');
  assert.equal(urlCalls[0].Sign, true);
  assert.equal(urlCalls[0].Expires, 3600);
  const disposition = (urlCalls[0].Query as Record<string, string>)[
    'response-content-disposition'
  ];
  assert.match(disposition ?? '', /^attachment; filename="__ a\.txt"; filename\*=UTF-8''/);

  const dest = path.join(tempDir, 'a.txt.part');
  const progress: number[] = [];
  await adapter.downloadRange('a.txt', dest, {
    start: 0,
    end: content.length - 1,
    etag: 'etag-a',
    onProgress: (loaded) => progress.push(loaded),
  });
  assert.equal(objectCalls.length, 1);
  assert.equal(objectCalls[0].Key, 'public/a.txt');
  assert.equal(objectCalls[0].Range, `bytes=0-${content.length - 1}`);
  assert.equal(objectCalls[0].IfMatch, '"etag-a"');
  assert.equal(await fs.promises.readFile(dest, 'utf8'), content.toString('utf8'));
  assert.equal(progress[progress.length - 1], content.length);

  // Positional writes into a shared temp file preserve surrounding bytes.
  const shared = path.join(tempDir, 'shared.part');
  const initialShared = Buffer.alloc(content.length);
  content.copy(initialShared, 0, 0, 6);
  await fs.promises.writeFile(shared, initialShared);
  objectCalls.length = 0;
  await adapter.downloadRange('a.txt', shared, {
    start: 6,
    end: content.length - 1,
    writeOffset: 6,
    etag: 'etag-a',
  });
  assert.equal(objectCalls[0].Range, `bytes=6-${content.length - 1}`);
  assert.equal(await fs.promises.readFile(shared, 'utf8'), content.toString('utf8'));

  // ETag mismatch is fatal and not retried.
  const beforeMismatch = objectCalls.length;
  await assert.rejects(
    () =>
      adapter.downloadRange('a.txt', shared, {
        start: 0,
        end: 1,
        etag: 'other-etag',
      }),
    /ETag|内容已变化/,
  );
  assert.equal(objectCalls.length, beforeMismatch + 1);
});

test('AppDatabase applies metadata snapshots, browses and searches', (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cos-gateway-db-'));
  const db = new AppDatabase(path.join(tempDir, 'app.db'));
  t.after(() => {
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const ts = '2026-01-01T00:00:00.000Z';
  const bucketId = 1;
  const secondBucketId = 2;
  const first = db.applySnapshot(
    bucketId,
    [
      { key: 'a/1.txt', size: 10, etag: 'e1', lastModified: ts },
      { key: 'a/b/2.txt', size: 20, etag: 'e2', lastModified: ts },
      { key: '100%.txt', size: 5, etag: 'e3', lastModified: ts },
      { key: 'c.txt', size: 7, etag: 'e4', lastModified: ts },
      { key: 'folder/', size: 0, etag: 'e5', lastModified: ts },
    ],
    '2026-01-02T00:00:00.000Z',
  );
  assert.deepEqual(first, { added: 4, updated: 0, removed: 0, total: 4 });
  assert.equal(db.getObjectCount(), 4);
  assert.equal(db.getObjectCount(bucketId), 4);
  assert.equal(db.getDirectoryCount(bucketId), 2);

  // Another bucket with the same keys must stay isolated.
  const other = db.applySnapshot(
    secondBucketId,
    [{ key: 'a/1.txt', size: 99, etag: 'other', lastModified: ts }],
    '2026-01-02T00:00:00.000Z',
  );
  assert.equal(other.added, 1);
  assert.equal(db.getObjectCount(), 5);
  assert.equal(db.getObject(bucketId, 'a/1.txt')?.size, 10);
  assert.equal(db.getObject(secondBucketId, 'a/1.txt')?.size, 99);
  assert.equal(db.listDirectories(bucketId, '').length, 1);

  assert.deepEqual(
    db.listDirectories(bucketId, '').map((dir) => dir.path),
    ['a/'],
  );
  assert.deepEqual(
    db.listDirectories(bucketId, 'a/').map((dir) => dir.path),
    ['a/b/'],
  );
  const rootFiles = db.listFiles(bucketId, '', 10, 0);
  assert.equal(rootFiles.total, 2);
  assert.deepEqual(
    rootFiles.rows.map((row) => row.key),
    ['100%.txt', 'c.txt'],
  );

  const page = db.listFiles(bucketId, 'a', 1, 0);
  assert.equal(page.total, 1);
  assert.deepEqual(page.rows.map((row) => row.key), ['a/1.txt']);

  const percentSearch = db.searchFiles(bucketId, '%', 50);
  assert.equal(percentSearch.total, 1);
  assert.deepEqual(percentSearch.rows.map((row) => row.key), ['100%.txt']);
  assert.equal(db.searchFiles(bucketId, '_', 50).total, 0);
  assert.equal(db.searchFiles(bucketId, '2.txt', 50).total, 1);

  const second = db.applySnapshot(
    bucketId,
    [
      { key: 'a/1.txt', size: 11, etag: 'e1b', lastModified: '2026-01-03T00:00:00.000Z' },
      { key: 'a/b/2.txt', size: 20, etag: 'e2', lastModified: ts },
      { key: '100%.txt', size: 5, etag: 'e3', lastModified: ts },
      { key: 'd/new.txt', size: 3, etag: 'e6', lastModified: ts },
    ],
    '2026-01-03T00:00:00.000Z',
  );
  assert.deepEqual(second, { added: 1, updated: 1, removed: 1, total: 4 });
  assert.deepEqual(
    db.listDirectories(bucketId, '').map((dir) => dir.path),
    ['a/', 'd/'],
  );
  assert.equal(db.getObject(bucketId, 'c.txt'), null);
  assert.equal(db.getObject(bucketId, 'a/1.txt')?.size, 11);
  assert.equal(db.getObject(secondBucketId, 'a/1.txt')?.size, 99);
});

test('AppDatabase job lifecycle and restart recovery', (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cos-gateway-jobs-'));
  const db = new AppDatabase(path.join(tempDir, 'app.db'));
  t.after(() => {
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const t0 = '2026-01-01T00:00:00.000Z';
  const bucketId = 1;
  const job = db.insertJob({
    bucketId,
    objectKey: 'a/1.txt',
    fileName: '1.txt',
    totalSize: 11,
    etag: 'e1',
    now: t0,
  });
  assert.equal(job.status, 'queued');
  assert.equal(job.bucketId, bucketId);
  assert.equal(db.findReusableJob(bucketId, 'a/1.txt')?.id, job.id);
  assert.equal(db.findReusableJob(999, 'a/1.txt'), null);

  const claimed = db.claimNextQueuedJob('2026-01-01T00:00:01.000Z');
  assert.equal(claimed?.id, job.id);
  assert.equal(claimed?.status, 'running');
  assert.equal(claimed?.attempt, 1);

  db.updateJobProgress(job.id, 5, '2026-01-01T00:00:02.000Z');
  assert.equal(db.getJob(job.id)?.bytesDone, 5);

  db.markJobReady(job.id, `files/release/${job.id}`, 11, '2026-01-01T00:00:03.000Z');
  assert.equal(db.getJob(job.id)?.status, 'ready');
  assert.equal(db.findReusableJob(bucketId, 'a/1.txt')?.id, job.id);
  assert.equal(
    db.getLatestJobsForKeys(bucketId, ['a/1.txt', 'missing.txt']).get('a/1.txt')?.id,
    job.id,
  );
  assert.equal(db.getLatestJobsForKeys(999, ['a/1.txt']).size, 0);

  const summary = db.getCacheSummary(2);
  assert.equal(summary.readyJobs, 1);
  assert.equal(summary.readyBytes, 11);
  assert.equal(summary.activeDownloads, 2);

  assert.equal(db.getReadyJobsForCleanup('2026-01-01T00:00:02.000Z').length, 0);
  assert.equal(db.getReadyJobsForCleanup('2026-01-02T00:00:00.000Z').length, 1);
  db.touchJobAccess(job.id, '2026-01-10T00:00:00.000Z');
  assert.equal(db.getReadyJobsForCleanup('2026-01-05T00:00:00.000Z').length, 0);
  assert.equal(db.getReadyJobsForCleanup('2026-01-11T00:00:00.000Z').length, 1);

  const second = db.insertJob({
    bucketId,
    objectKey: 'd/new.txt',
    fileName: 'new.txt',
    totalSize: 3,
    etag: 'e2',
    now: t0,
  });
  const c1 = db.claimNextQueuedJob('2026-01-01T00:01:00.000Z');
  assert.equal(c1?.id, second.id);
  assert.equal(c1?.attempt, 1);

  assert.deepEqual(db.resetRunningJobsOnStartup(3, '2026-01-01T00:02:00.000Z'), {
    requeued: 1,
    failed: 0,
  });
  assert.equal(db.getJob(second.id)?.status, 'queued');

  const c2 = db.claimNextQueuedJob('2026-01-01T00:03:00.000Z');
  assert.equal(c2?.attempt, 2);
  assert.deepEqual(db.resetRunningJobsOnStartup(3, '2026-01-01T00:04:00.000Z'), {
    requeued: 1,
    failed: 0,
  });
  const c3 = db.claimNextQueuedJob('2026-01-01T00:05:00.000Z');
  assert.equal(c3?.attempt, 3);
  assert.deepEqual(db.resetRunningJobsOnStartup(3, '2026-01-01T00:06:00.000Z'), {
    requeued: 0,
    failed: 1,
  });
  assert.equal(db.getJob(second.id)?.status, 'failed');
  assert.match(db.getJob(second.id)?.error ?? '', /服务重启/);

  db.deleteJob(job.id);
  assert.equal(db.getJob(job.id), null);
});

test('AppDatabase keeps folder hierarchy when listing only synced files', (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cos-gateway-synced-'));
  const db = new AppDatabase(path.join(tempDir, 'app.db'));
  t.after(() => {
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const bucketId = 1;
  const ts = '2026-01-01T00:00:00.000Z';
  db.applySnapshot(
    bucketId,
    [
      { key: 'docs/a.txt', size: 10, etag: 'e1', lastModified: ts },
      { key: 'docs/子目录/b.txt', size: 20, etag: 'e2', lastModified: ts },
      { key: 'other/c.txt', size: 30, etag: 'e3', lastModified: ts },
      { key: 'root.txt', size: 40, etag: 'e4', lastModified: ts },
    ],
    '2026-01-02T00:00:00.000Z',
  );

  const markReady = (key: string): void => {
    const job = db.insertJob({
      bucketId,
      objectKey: key,
      fileName: key.split('/').pop() ?? key,
      totalSize: 10,
      etag: 'e',
      now: ts,
    });
    const claimed = db.claimNextQueuedJob('2026-01-02T00:00:01.000Z');
    assert.equal(claimed?.id, job.id);
    db.markJobReady(job.id, `files/default/${job.id}`, 10, '2026-01-02T00:00:02.000Z');
  };

  markReady('docs/a.txt');
  markReady('docs/子目录/b.txt');
  markReady('other/c.txt');
  // root.txt remains unsynced and must never appear in synced listings.

  assert.equal(db.getSyncedCount(bucketId), 3);

  const root = db.listSyncedDirectory(bucketId, '', 100, 0);
  assert.deepEqual(
    root.directories.map((dir) => dir.path),
    ['docs/', 'other/'],
  );
  assert.equal(root.rows.length, 0);
  assert.equal(root.total, 0);

  const docs = db.listSyncedDirectory(bucketId, 'docs/', 100, 0);
  assert.deepEqual(
    docs.directories.map((dir) => dir.path),
    ['docs/子目录/'],
  );
  assert.deepEqual(
    docs.rows.map((row) => row.key),
    ['docs/a.txt'],
  );
  assert.equal(docs.total, 1);

  const nested = db.listSyncedDirectory(bucketId, 'docs/子目录/', 100, 0);
  assert.deepEqual(nested.directories, []);
  assert.deepEqual(
    nested.rows.map((row) => row.key),
    ['docs/子目录/b.txt'],
  );

  const unsyncedOnlyDir = db.listSyncedDirectory(bucketId, 'missing/', 100, 0);
  assert.deepEqual(unsyncedOnlyDir.directories, []);
  assert.equal(unsyncedOnlyDir.rows.length, 0);

  assert.equal(db.searchSyncedFiles(bucketId, 'b.txt', 100).total, 1);
  assert.equal(db.searchSyncedFiles(bucketId, 'root', 100).total, 0);
  assert.equal(db.searchSyncedFiles(bucketId, 'txt', 100).total, 3);
});

test('AppDatabase migrates legacy single-bucket schema preserving config, data and cached files', (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cos-gateway-legacy-'));
  const dbPath = path.join(tempDir, 'app.db');

  const legacy = new Database(dbPath);
  legacy.exec(`
    CREATE TABLE objects (
      key TEXT PRIMARY KEY, name TEXT NOT NULL, parent TEXT NOT NULL, size INTEGER NOT NULL,
      etag TEXT NOT NULL, last_modified TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE directories (path TEXT PRIMARY KEY, parent TEXT NOT NULL, name TEXT NOT NULL);
    CREATE TABLE jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT, object_key TEXT NOT NULL, file_name TEXT NOT NULL,
      status TEXT NOT NULL, bytes_done INTEGER NOT NULL DEFAULT 0, total_size INTEGER NOT NULL DEFAULT 0,
      etag TEXT NOT NULL DEFAULT '', local_path TEXT, error TEXT, attempt INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, finished_at TEXT, last_access_at TEXT
    );
    CREATE TABLE app_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `);
  const legacyConfig = {
    mock: false,
    secretId: 'legacy-id',
    secretKey: 'legacy-key',
    bucket: 'customer-uploads-1424221134',
    region: 'ap-nanjing',
    prefix: 'ftp-havon/',
    domain: '',
    mockLatencyMs: 0,
  };
  legacy
    .prepare('INSERT INTO app_state (key, value) VALUES (?, ?)')
    .run('cos_config', JSON.stringify(legacyConfig));
  legacy.prepare('INSERT INTO app_state (key, value) VALUES (?, ?)').run('admin_password_hash', 'hash-value');
  legacy
    .prepare('INSERT INTO app_state (key, value) VALUES (?, ?)')
    .run('last_meta_sync_at', '2026-12-17T00:00:00.000Z');
  legacy
    .prepare('INSERT INTO app_state (key, value) VALUES (?, ?)')
    .run('last_meta_sync_error', '');
  legacy
    .prepare('INSERT INTO app_state (key, value) VALUES (?, ?)')
    .run('last_meta_sync_duration_ms', '12');
  legacy
    .prepare('INSERT INTO app_state (key, value) VALUES (?, ?)')
    .run('last_cleanup_at', '2026-12-17T00:01:00.000Z');

  legacy
    .prepare('INSERT INTO objects (key, name, parent, size, etag, last_modified, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run('dir/file.mp1', 'file.mp1', 'dir', 5, 'etag-1', '2026-12-16T00:00:00.000Z', '2026-12-17T00:00:00.000Z');
  legacy
    .prepare('INSERT INTO directories (path, parent, name) VALUES (?, ?, ?)')
    .run('dir/', '', 'dir');
  legacy
    .prepare(
      `INSERT INTO jobs (id, object_key, file_name, status, bytes_done, total_size, etag, local_path,
        error, attempt, created_at, updated_at, finished_at, last_access_at)
       VALUES (1, 'dir/file.mp1', 'file.mp1', 'ready', 5, 5, 'etag-1', 'files/1', NULL, 1,
        '2026-12-17T00:00:00.000Z', '2026-12-17T00:00:00.000Z', '2026-12-17T00:00:00.000Z', NULL)`,
    )
    .run();
  legacy.close();

  const filesDir = path.join(tempDir, 'files');
  fs.mkdirSync(filesDir, { recursive: true });
  fs.writeFileSync(path.join(filesDir, '1'), 'cached-bytes');

  const db = new AppDatabase(dbPath);
  t.after(() => {
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const buckets = db.listBuckets();
  assert.equal(buckets.length, 1);
  const bucket = buckets[0];
  assert.equal(bucket.pathName, 'ftp-havon');
  const config = parseCosConfig(JSON.parse(bucket.configJson));
  assert.equal(config?.mock, false);
  assert.equal(config?.secretId, 'legacy-id');
  assert.equal(config?.secretKey, 'legacy-key');
  assert.equal(config?.bucket, 'customer-uploads-1424221134');
  assert.equal(config?.region, 'ap-nanjing');
  assert.equal(config?.prefix, 'ftp-havon/');
  assert.equal(bucket.lastSyncAt, '2026-12-17T00:00:00.000Z');
  assert.equal(bucket.lastDurationMs, 12);

  assert.equal(db.getObjectCount(bucket.id), 1);
  assert.equal(db.getDirectoryCount(bucket.id), 1);
  const files = db.listFiles(bucket.id, 'dir', 10, 0);
  assert.equal(files.rows[0]?.key, 'dir/file.mp1');

  const job = db.getJob(1);
  assert.equal(job?.bucketId, bucket.id);
  assert.equal(job?.localPath, 'files/ftp-havon/1');

  assert.equal(fs.existsSync(path.join(filesDir, 'ftp-havon', '1')), true);
  assert.equal(fs.existsSync(path.join(filesDir, '1')), false);
  assert.equal(fs.readFileSync(path.join(filesDir, 'ftp-havon', '1'), 'utf8'), 'cached-bytes');

  assert.equal(db.getState('admin_password_hash'), 'hash-value');
  assert.equal(db.getState('cos_config'), null);
  assert.equal(db.getState('last_meta_sync_at'), null);
  assert.equal(db.getState('last_cleanup_at'), '2026-12-17T00:01:00.000Z');
});
