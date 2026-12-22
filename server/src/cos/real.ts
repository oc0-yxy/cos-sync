import fs from 'node:fs';
import path from 'node:path';
import { finished } from 'node:stream/promises';
import COS from 'cos-nodejs-sdk-v5';
import type { CosConfig } from '../config.js';
import type {
  CosAdapter,
  DirectDownloadUrlOptions,
  RangeDownloadOptions,
  RemoteObject,
} from '../types.js';
import { FatalDownloadError } from '../types.js';
import {
  buildContentDisposition,
  delay,
  errorMessage,
  normalizeRemoteDate,
  stripSurroundingQuotes,
} from '../utils.js';

const PAGE_SIZE = 1000;
const DOWNLOAD_ATTEMPTS = 3;

function quoteEtag(etag: string): string {
  const trimmed = etag.trim();
  if (trimmed.startsWith('"') || trimmed.startsWith('W/"')) return trimmed;
  return `"${trimmed}"`;
}

function isPreconditionFailed(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { statusCode?: unknown; code?: unknown; message?: unknown };
  if (Number(candidate.statusCode) === 412) return true;
  const code = String(candidate.code ?? '');
  if (code === 'PreconditionFailed' || code === '412') return true;
  const message = String(candidate.message ?? '');
  return /precondition\s*failed|412/i.test(message);
}

function wrapDownloadError(key: string, start: number, end: number, lastError: unknown): Error {
  const source =
    lastError instanceof Error ? lastError : new Error(errorMessage(lastError));
  const wrapped = new Error(
    `COS 分片下载失败 (${key} bytes=${start}-${end}): ${source.message}`,
  );
  const sourceRecord = lastError as Record<string, unknown> | null;
  if (sourceRecord && typeof sourceRecord === 'object') {
    const target = wrapped as unknown as Record<string, unknown>;
    for (const property of ['statusCode', 'code', 'Code', 'RequestId']) {
      if (sourceRecord[property] !== undefined) {
        target[property] = sourceRecord[property];
      }
    }
  }
  return wrapped;
}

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

  async createDownloadUrl(key: string, options: DirectDownloadUrlOptions): Promise<string> {
    const fullKey = this.prefix + key;
    return new Promise<string>((resolve, reject) => {
      try {
        this.cos.getObjectUrl(
          {
            Bucket: this.bucket,
            Region: this.region,
            Key: fullKey,
            Sign: true,
            Expires: options.expiresSeconds,
            Query: {
              'response-content-disposition': buildContentDisposition(options.fileName),
            },
          },
          (error, data) => {
            if (error) {
              reject(new Error(`生成 COS 直链失败 (${key}): ${errorMessage(error)}`));
              return;
            }
            if (!data?.Url) {
              reject(new Error(`生成 COS 直链失败 (${key}): 未返回 URL`));
              return;
            }
            resolve(data.Url);
          },
        );
      } catch (error) {
        reject(new Error(`生成 COS 直链失败 (${key}): ${errorMessage(error)}`));
      }
    });
  }

  async downloadRange(
    key: string,
    destPath: string,
    options: RangeDownloadOptions,
  ): Promise<void> {
    const { start, end, etag, signal } = options;
    if (
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      start < 0 ||
      end < start
    ) {
      throw new FatalDownloadError(`无效的分片范围: ${start}-${end}`);
    }

    const fullKey = this.prefix + key;
    const expectedLength = end - start + 1;
    const writeOffset = options.writeOffset ?? 0;
    await fs.promises.mkdir(path.dirname(destPath), { recursive: true });
    try {
      await fs.promises.access(destPath);
    } catch {
      const handle = await fs.promises.open(destPath, 'a');
      await handle.close();
    }

    let lastError: unknown;
    for (let attempt = 1; attempt <= DOWNLOAD_ATTEMPTS; attempt += 1) {
      if (signal?.aborted) throw new Error('下载已取消');

      const stream = fs.createWriteStream(destPath, { flags: 'r+', start: writeOffset });
      const finishedPromise = finished(stream);
      const requestPromise = this.cos.getObject({
        Bucket: this.bucket,
        Region: this.region,
        Key: fullKey,
        Headers: {},
        Output: stream,
        Range: `bytes=${start}-${end}`,
        ...(etag ? { IfMatch: quoteEtag(etag) } : {}),
        onProgress: (info) => {
          const loaded = Math.max(
            0,
            Math.min(expectedLength, Number(info?.loaded) || 0),
          );
          options.onProgress?.(loaded);
        },
      });

      let aborted = false;
      const onAbort = (): void => {
        aborted = true;
        stream.destroy(new Error('下载已取消'));
      };
      if (signal) {
        if (signal.aborted) {
          stream.destroy();
          await Promise.allSettled([requestPromise, finishedPromise]);
          throw new Error('下载已取消');
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }

      try {
        const [result] = await Promise.all([requestPromise, finishedPromise]);
        if (aborted || signal?.aborted) throw new Error('下载已取消');
        const statusCode = (result as { statusCode?: number } | undefined)?.statusCode;
        if (statusCode !== undefined && statusCode !== 206) {
          throw new FatalDownloadError(
            `COS 未按 Range 返回分段内容（HTTP ${statusCode}）`,
          );
        }
        if (stream.bytesWritten !== expectedLength) {
          throw new FatalDownloadError(
            `分片大小校验失败：期望 ${expectedLength} 字节，实际 ${stream.bytesWritten} 字节`,
          );
        }
        options.onProgress?.(expectedLength);
        return;
      } catch (error) {
        lastError = error;
        stream.destroy();
        await Promise.allSettled([requestPromise, finishedPromise]);
        if (error instanceof FatalDownloadError) throw error;
        if (isPreconditionFailed(error)) {
          throw new FatalDownloadError(
            '对象内容已变化（ETag 不匹配），请等待元数据同步后重试',
          );
        }
        if (aborted || signal?.aborted) throw new Error('下载已取消');
        if (attempt < DOWNLOAD_ATTEMPTS) {
          await delay(500 * 2 ** (attempt - 1));
        }
      } finally {
        signal?.removeEventListener('abort', onAbort);
      }
    }

    throw wrapDownloadError(key, start, end, lastError);
  }
}
