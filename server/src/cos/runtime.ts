import type { CosConfig } from '../config.js';
import { normalizeBucketPrefix } from '../config.js';
import type { CosAdapter } from '../types.js';
import { HttpError } from '../utils.js';

export const DEFAULT_PATH_NAME = 'default';
const MAX_PATH_NAME_LENGTH = 64;
const INVALID_PATH_CHARS = /[<>:"/\\|?*\u0000-\u001f]/;

export interface ManagedBucket {
  id: number;
  pathName: string;
  config: CosConfig;
  adapter: CosAdapter;
  /** Local cache folder relative to DATA_DIR, e.g. "files/release". */
  localDir: string;
  createdAt: string;
  updatedAt: string;
}

export class BucketRegistry {
  private readonly buckets = new Map<number, ManagedBucket>();

  constructor(initial: ManagedBucket[] = []) {
    for (const bucket of initial) {
      this.buckets.set(bucket.id, bucket);
    }
  }

  list(): ManagedBucket[] {
    return [...this.buckets.values()].sort((a, b) => a.id - b.id);
  }

  get(id: number): ManagedBucket | undefined {
    return this.buckets.get(id);
  }

  getByPathName(pathName: string): ManagedBucket | undefined {
    return this.list().find((bucket) => bucket.pathName === pathName);
  }

  isPathNameTaken(pathName: string, excludeId?: number): boolean {
    return this.list().some(
      (bucket) => bucket.pathName === pathName && bucket.id !== excludeId,
    );
  }

  add(bucket: ManagedBucket): void {
    this.buckets.set(bucket.id, bucket);
  }

  update(bucket: ManagedBucket): void {
    this.buckets.set(bucket.id, bucket);
  }

  remove(id: number): void {
    this.buckets.delete(id);
  }
}

export function bucketLocalDir(pathName: string): string {
  return `files/${pathName}`;
}

export function validatePathName(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new HttpError(400, '路径名称必须是字符串');
  }
  const value = raw.trim();
  if (!value) {
    throw new HttpError(400, '请填写路径名称');
  }
  if (value.length > MAX_PATH_NAME_LENGTH) {
    throw new HttpError(400, `路径名称不能超过 ${MAX_PATH_NAME_LENGTH} 个字符`);
  }
  if (value === '.' || value === '..' || value.startsWith('.')) {
    throw new HttpError(400, '路径名称不能以点开头，也不能是 . 或 ..');
  }
  if (/[. ]$/.test(value)) {
    throw new HttpError(400, '路径名称不能以点或空格结尾');
  }
  if (INVALID_PATH_CHARS.test(value)) {
    throw new HttpError(400, '路径名称不能包含 / \\ : * ? " < > | 等字符');
  }
  return value;
}

/** Turn an older bucket/prefix name into a safe single-folder path name. */
export function sanitizeLegacyPathName(raw: string): string {
  const cleaned = raw
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '-')
    .trim()
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .slice(0, MAX_PATH_NAME_LENGTH);
  if (!cleaned || cleaned === '.' || cleaned === '..') return DEFAULT_PATH_NAME;
  return cleaned;
}

export function deriveLegacyPathName(rawConfig: unknown): string {
  if (rawConfig && typeof rawConfig === 'object') {
    const data = rawConfig as Record<string, unknown>;
    const prefix = typeof data.prefix === 'string' ? data.prefix : '';
    const prefixSegment = prefix
      .split('/')
      .map((segment) => segment.trim())
      .find((segment) => segment.length > 0);
    if (prefixSegment) return sanitizeLegacyPathName(prefixSegment);
    const bucketName = typeof data.bucket === 'string' ? data.bucket.trim() : '';
    if (bucketName) return sanitizeLegacyPathName(bucketName);
  }
  return DEFAULT_PATH_NAME;
}

export function parseCosConfig(raw: unknown): CosConfig | null {
  if (!raw || typeof raw !== 'object') return null;
  const data = raw as Record<string, unknown>;

  const mock = data.mock === true;
  const secretId = typeof data.secretId === 'string' ? data.secretId.trim() : '';
  const secretKey = typeof data.secretKey === 'string' ? data.secretKey.trim() : '';
  const bucket = typeof data.bucket === 'string' ? data.bucket.trim() : '';
  const region = typeof data.region === 'string' ? data.region.trim() : '';
  const prefix =
    typeof data.prefix === 'string' ? normalizeBucketPrefix(data.prefix) : '';
  const rawLatency = data.mockLatencyMs;
  const mockLatencyMs =
    typeof rawLatency === 'number' && Number.isFinite(rawLatency)
      ? Math.max(0, Math.min(10_000, Math.round(rawLatency)))
      : 0;

  if (!mock && (!secretId || !secretKey || !bucket || !region)) {
    return null;
  }

  return {
    mock,
    secretId,
    secretKey,
    bucket,
    region,
    prefix,
    mockLatencyMs,
  };
}

/** Identifies a remote data source; changing it invalidates that bucket's local metadata and files. */
export function sourceSignature(config: CosConfig | null): string {
  if (!config) return 'none';
  if (config.mock) return 'mock';
  return JSON.stringify(['real', config.bucket, config.region, config.prefix]);
}
