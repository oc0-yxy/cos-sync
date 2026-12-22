import type { JobStatus } from '../../shared/types.js';

export interface RemoteObject {
  /** Object key relative to the configured bucket prefix. */
  key: string;
  size: number;
  etag: string;
  lastModified: string;
}

export interface ObjectRecord extends RemoteObject {
  name: string;
  parent: string;
  updatedAt: string;
}

export interface DirectoryRecord {
  /** Directory path with trailing slash, e.g. "docs/guide/". */
  path: string;
  /** Parent directory path with trailing slash, or "" for the bucket root. */
  parent: string;
  name: string;
}

export interface JobRecord {
  id: number;
  bucketId: number;
  objectKey: string;
  fileName: string;
  status: JobStatus;
  bytesDone: number;
  totalSize: number;
  etag: string;
  localPath: string | null;
  error: string | null;
  attempt: number;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
  lastAccessAt: string | null;
}

/** Errors that should not be retried and invalidate any partial download state. */
export class FatalDownloadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FatalDownloadError';
  }
}

export interface RangeDownloadOptions {
  /** Inclusive object byte range. */
  start: number;
  end: number;
  /** File position where downloaded bytes are written; defaults to 0. */
  writeOffset?: number;
  /** Expected object ETag; adapters should reject if the remote object changed. */
  etag?: string;
  signal?: AbortSignal;
  /** Bytes downloaded by this range request (0..end-start+1). */
  onProgress?: (loaded: number) => void;
}

export interface DirectDownloadUrlOptions {
  bucketId: number;
  fileName: string;
  expiresSeconds: number;
}

export interface CosAdapter {
  readonly mock: boolean;
  readonly sourceLabel: string;
  readonly prefix: string;
  listObjects(): Promise<RemoteObject[]>;
  /** Build a temporary direct download URL for the original remote object. */
  createDownloadUrl(key: string, options: DirectDownloadUrlOptions): Promise<string>;
  /**
   * Download an inclusive byte range into destPath at writeOffset using
   * positional writes. Must not truncate or delete destPath on failure so
   * other parts of the same shared temporary file remain intact.
   */
  downloadRange(key: string, destPath: string, options: RangeDownloadOptions): Promise<void>;
  /** Lightweight permission/connectivity check used by the admin console. */
  probe(): Promise<{ message: string }>;
}
