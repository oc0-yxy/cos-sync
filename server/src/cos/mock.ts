import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { finished } from 'node:stream/promises';
import type {
  CosAdapter,
  DirectDownloadUrlOptions,
  RangeDownloadOptions,
  RemoteObject,
} from '../types.js';
import { FatalDownloadError } from '../types.js';
import { delay } from '../utils.js';

interface MockObjectSeed {
  key: string;
  size: number;
  daysAgo: number;
}

const MOCK_SEEDS: MockObjectSeed[] = [
  { key: 'docs/README.txt', size: 1_843, daysAgo: 21 },
  { key: 'docs/release-notes.md', size: 4_096, daysAgo: 6 },
  { key: 'docs/guide/quick-start.md', size: 6_420, daysAgo: 14 },
  { key: 'docs/guide/faq.md', size: 3_584, daysAgo: 9 },
  { key: 'installers/app-2.4.0-win64.exe', size: 6 * 1024 * 1024, daysAgo: 4 },
  { key: 'installers/app-2.4.0.dmg', size: 5 * 1024 * 1024, daysAgo: 4 },
  { key: 'installers/latest.txt', size: 24, daysAgo: 4 },
  { key: 'media/logo.png', size: 20_480, daysAgo: 30 },
  { key: 'media/banner.jpg', size: 120_000, daysAgo: 18 },
  { key: 'backups/daily-2026-12-01/db-dump.sql.gz', size: 1_500_000, daysAgo: 16 },
  { key: 'backups/daily-2026-12-08/db-dump.sql.gz', size: 1_600_000, daysAgo: 9 },
  { key: 'backups/daily-2026-12-15/db-dump.sql.gz', size: 1_650_000, daysAgo: 2 },
  { key: '资料/使用说明.txt', size: 1_024, daysAgo: 11 },
];

const CHUNK_SIZE = 64 * 1024;
const PATTERN_SIZE = 64 * 1024;

export interface MockCosOptions {
  latencyMs?: number;
  objects?: Array<{ key: string; size: number; lastModified?: string; daysAgo?: number }>;
}

/**
 * Local stand-in for COS used for demos, UI development and end-to-end tests.
 * Supports Range downloads with deterministic content and simulated latency.
 */
export class MockCosAdapter implements CosAdapter {
  readonly mock = true;
  readonly prefix = '';
  readonly sourceLabel = 'Mock 演示桶';

  private readonly objects: RemoteObject[];
  private readonly objectsByKey = new Map<string, RemoteObject>();
  private readonly latencyMs: number;

  constructor(options: MockCosOptions = {}) {
    this.latencyMs = Math.max(0, options.latencyMs ?? 0);
    const now = Date.now();
    const seeds: Array<{ key: string; size: number; lastModified?: string; daysAgo?: number }> =
      options.objects ?? MOCK_SEEDS;
    this.objects = seeds.map((seed) => {
      const lastModified = seed.lastModified
        ? new Date(seed.lastModified).toISOString()
        : new Date(now - (seed.daysAgo ?? 0) * 86_400_000).toISOString();
      return {
        key: seed.key,
        size: seed.size,
        etag: crypto.createHash('md5').update(`${seed.key}:${seed.size}`).digest('hex'),
        lastModified,
      };
    });
    for (const object of this.objects) {
      this.objectsByKey.set(object.key, object);
    }
  }

  async listObjects(): Promise<RemoteObject[]> {
    return this.objects.map((object) => ({ ...object }));
  }

  async probe(): Promise<{ message: string }> {
    return { message: `Mock 演示数据源可用（${this.objects.length} 个演示对象）` };
  }

  async createDownloadUrl(key: string, options: DirectDownloadUrlOptions): Promise<string> {
    if (!this.objectsByKey.has(key)) {
      throw new FatalDownloadError(`模拟对象不存在: ${key}`);
    }
    return `/api/direct-mock?bucketId=${options.bucketId}&key=${encodeURIComponent(key)}`;
  }

  async downloadRange(
    key: string,
    destPath: string,
    options: RangeDownloadOptions,
  ): Promise<void> {
    const object = this.objectsByKey.get(key);
    if (!object) {
      throw new FatalDownloadError(`模拟对象不存在: ${key}`);
    }
    if (options.etag && options.etag !== object.etag) {
      throw new FatalDownloadError('模拟对象内容已变化（ETag 不匹配）');
    }

    const { start, end } = options;
    if (
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      start < 0 ||
      end < start ||
      end >= object.size
    ) {
      throw new FatalDownloadError(`无效的分片范围: ${start}-${end}`);
    }

    const length = end - start + 1;
    const writeOffset = options.writeOffset ?? 0;
    await fs.promises.mkdir(path.dirname(destPath), { recursive: true });
    try {
      await fs.promises.access(destPath);
    } catch {
      await fs.promises.writeFile(destPath, Buffer.alloc(0));
    }

    const pattern = buildPattern(key);
    const stream = fs.createWriteStream(destPath, { flags: 'r+', start: writeOffset });
    try {
      let written = 0;
      while (written < length) {
        if (options.signal?.aborted) {
          throw new Error('下载已取消');
        }
        const chunkLength = Math.min(CHUNK_SIZE, length - written);
        const chunk = Buffer.allocUnsafe(chunkLength);
        for (let index = 0; index < chunkLength; index += 1) {
          chunk[index] = pattern[(start + written + index) % pattern.length];
        }
        if (!stream.write(chunk)) {
          await once(stream, 'drain');
        }
        written += chunkLength;
        options.onProgress?.(written);
        if (this.latencyMs > 0 && written < length) {
          await delay(this.latencyMs);
        }
      }
      stream.end();
      await finished(stream);
      if (options.signal?.aborted) throw new Error('下载已取消');
    } catch (error) {
      stream.destroy();
      throw error;
    }
  }
}

export function createMockObjectStream(key: string, start: number, end: number): Readable {
  const pattern = buildPattern(key);
  let position = start;
  return new Readable({
    read() {
      if (position > end) {
        this.push(null);
        return;
      }
      const length = Math.min(CHUNK_SIZE, end - position + 1);
      const chunk = Buffer.allocUnsafe(length);
      for (let index = 0; index < length; index += 1) {
        chunk[index] = pattern[(position + index) % pattern.length];
      }
      position += length;
      this.push(chunk);
    },
  });
}

function buildPattern(key: string): Buffer {
  const width = 76;
  const lines: string[] = [];
  let bytes = 0;
  let index = 0;
  while (bytes < PATTERN_SIZE) {
    const prefix = `[${String(index).padStart(4, '0')}] Mock COS object: ${key} | `;
    const padding = '.'.repeat(Math.max(0, width - (prefix.length % width)));
    const line = `${prefix}${padding}\n`;
    lines.push(line);
    bytes += Buffer.byteLength(line, 'utf8');
    index += 1;
  }
  return Buffer.from(lines.join(''), 'utf8').subarray(0, PATTERN_SIZE);
}
