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

export interface DownloadOptions {
  expectedSize?: number;
}

export interface CosAdapter {
  readonly mock: boolean;
  readonly sourceLabel: string;
  readonly prefix: string;
  listObjects(): Promise<RemoteObject[]>;
  downloadObject(
    key: string,
    destPath: string,
    onProgress: (loaded: number, total: number) => void,
    options?: DownloadOptions,
  ): Promise<void>;
  /** Lightweight permission/connectivity check used by the admin console. */
  probe(): Promise<{ message: string }>;
}
