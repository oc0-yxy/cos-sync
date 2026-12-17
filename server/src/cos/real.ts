import fs from 'node:fs';
import path from 'node:path';
import { finished } from 'node:stream/promises';
import COS from 'cos-nodejs-sdk-v5';
import type { CosConfig } from '../config.js';
import type { CosAdapter, DownloadOptions, RemoteObject } from '../types.js';
import {
  delay,
  errorMessage,
  normalizeRemoteDate,
  stripSurroundingQuotes,
} from '../utils.js';

const PAGE_SIZE = 1000;
const DOWNLOAD_ATTEMPTS = 3;

/**
 * Tencent COS adapter using the official Node.js SDK.
 * Keys exposed by this adapter are relative to the configured bucket prefix.
 */
export class TencentCosAdapter implements CosAdapter {
  readonly mock = false;
  readonly prefix: string;
  readonly sourceLabel: string;

  private readonly cos: COS;
  private readonly bucket: string;
  private readonly region: string;

  constructor(config: CosConfig, cosClient?: COS) {
    if (!config.secretId || !config.secretKey || !config.bucket || !config.region) {
      throw new Error('COS 配置不完整：需要 SecretId、SecretKey、Bucket 和 Region');
    }
    this.bucket = config.bucket;
    this.region = config.region;
    this.prefix = config.prefix;
    this.sourceLabel = config.bucket;
    this.cos =
      cosClient ??
      new COS({
        SecretId: config.secretId,
        SecretKey: config.secretKey,
        Timeout: 120_000,
        ProgressInterval: 250,
      });
  }

  async probe(): Promise<{ message: string }> {
    await this.cos.getBucket({
      Bucket: this.bucket,
      Region: this.region,
      ...(this.prefix ? { Prefix: this.prefix } : {}),
      MaxKeys: 1,
    });
    return { message: `连接成功：可访问存储桶 ${this.bucket}` };
  }

  async listObjects(): Promise<RemoteObject[]> {
    const objects: RemoteObject[] = [];
    let marker: string | undefined;

    for (let page = 0; page < 100_000; page += 1) {
      const data = await this.cos.getBucket({
        Bucket: this.bucket,
        Region: this.region,
        ...(this.prefix ? { Prefix: this.prefix } : {}),
        ...(marker ? { Marker: marker } : {}),
        MaxKeys: PAGE_SIZE,
      });

      const contents = data.Contents ?? [];
      for (const item of contents) {
        const rawKey = item.Key ?? '';
        if (!rawKey || rawKey.endsWith('/')) continue;

        let key = rawKey;
        if (this.prefix) {
          if (!rawKey.startsWith(this.prefix)) continue;
          key = rawKey.slice(this.prefix.length);
        }
        if (!key || key.endsWith('/')) continue;

        const parsedSize = Number(item.Size);
        objects.push({
          key,
          size: Number.isFinite(parsedSize) && parsedSize >= 0 ? parsedSize : 0,
          etag: stripSurroundingQuotes(item.ETag),
          lastModified: normalizeRemoteDate(item.LastModified),
        });
      }

      const truncatedValue = data.IsTruncated as unknown;
      const truncated =
        truncatedValue === true || String(truncatedValue).toLowerCase() === 'true';
      if (!truncated) break;

      const nextMarker =
        data.NextMarker || (contents.length > 0 ? contents[contents.length - 1].Key : '');
      if (!nextMarker || nextMarker === marker) {
        throw new Error('COS 列举分页标记未推进，已终止列举以避免死循环');
      }
      marker = nextMarker;
    }

    return objects;
  }

  async downloadObject(
    key: string,
    destPath: string,
    onProgress: (loaded: number, total: number) => void,
    options?: DownloadOptions,
  ): Promise<void> {
    const fullKey = this.prefix + key;
    const expectedSize = options?.expectedSize;
    await fs.promises.mkdir(path.dirname(destPath), { recursive: true });

    let lastError: unknown;
    for (let attempt = 1; attempt <= DOWNLOAD_ATTEMPTS; attempt += 1) {
      await fs.promises.rm(destPath, { force: true });
      const stream = fs.createWriteStream(destPath);
      const finishedPromise = finished(stream).then(() => undefined);
      const requestPromise = this.cos.getObject({
        Bucket: this.bucket,
        Region: this.region,
        Key: fullKey,
        Headers: {},
        Output: stream,
        onProgress: (info) => {
          const loaded = Number(info?.loaded) || 0;
          const total = expectedSize ?? (Number(info?.total) || 0);
          onProgress(loaded, total || loaded);
        },
      });

      try {
        await Promise.all([requestPromise, finishedPromise]);
        return;
      } catch (error) {
        lastError = error;
        stream.destroy();
        await Promise.allSettled([requestPromise, finishedPromise]);
        await fs.promises.rm(destPath, { force: true }).catch(() => undefined);
        if (attempt < DOWNLOAD_ATTEMPTS) {
          await delay(500 * 2 ** (attempt - 1));
        }
      }
    }

    throw new Error(`COS 下载失败 (${key}): ${errorMessage(lastError)}`);
  }
}
