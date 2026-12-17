import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { CosAdapter, DownloadOptions, RemoteObject } from '../types.js';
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

export interface MockCosOptions {
  latencyMs?: number;
  objects?: Array<{ key: string; size: number; lastModified?: string; daysAgo?: number }>;
}

/**
 * Local stand-in for COS used for demos, UI development and end-to-end tests.
 * It produces deterministic file content of the declared size without any network access.
 */
export class MockCosAdapter implements CosAdapter {
  readonly mock = true;
  readonly prefix = '';
  readonly sourceLabel = 'Mock 演示桶';

  private readonly objects: RemoteObject[];
  private readonly sizes = new Map<string, number>();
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
      this.sizes.set(object.key, object.size);
    }
  }

  async listObjects(): Promise<RemoteObject[]> {
    return this.objects.map((object) => ({ ...object }));
  }

  async probe(): Promise<{ message: string }> {
    return { message: `Mock 演示数据源可用（${this.objects.length} 个演示对象）` };
  }

  async downloadObject(
    key: string,
    destPath: string,
    onProgress: (loaded: number, total: number) => void,
    _options?: DownloadOptions,
  ): Promise<void> {
    const size = this.sizes.get(key);
    if (size === undefined) {
      throw new Error(`模拟对象不存在: ${key}`);
    }

    await fs.promises.mkdir(path.dirname(destPath), { recursive: true });
    const pattern = buildPattern(key);
    const handle = await fs.promises.open(destPath, 'w');
    try {
      let written = 0;
      while (written < size) {
        const chunkLength = Math.min(CHUNK_SIZE, size - written);
        let chunkOffset = 0;
        while (chunkOffset < chunkLength) {
          const { bytesWritten } = await handle.write(
            pattern,
            chunkOffset,
            chunkLength - chunkOffset,
            written + chunkOffset,
          );
          if (bytesWritten <= 0) throw new Error('模拟下载写入失败');
          chunkOffset += bytesWritten;
        }
        written += chunkLength;
        onProgress(written, size);
        if (this.latencyMs > 0 && written < size) {
          await delay(this.latencyMs);
        }
      }
      if (size === 0) onProgress(0, 0);
    } finally {
      await handle.close();
    }
  }
}

function buildPattern(key: string): Buffer {
  const width = 76;
  const lines: string[] = [];
  let bytes = 0;
  let index = 0;
  while (bytes < CHUNK_SIZE) {
    const prefix = `[${String(index).padStart(4, '0')}] Mock COS object: ${key} | `;
    const padding = '.'.repeat(Math.max(0, width - (prefix.length % width)));
    const line = `${prefix}${padding}\n`;
    lines.push(line);
    bytes += Buffer.byteLength(line, 'utf8');
    index += 1;
  }
  return Buffer.from(lines.join(''), 'utf8').subarray(0, CHUNK_SIZE);
}
