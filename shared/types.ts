export type JobStatus = 'queued' | 'running' | 'ready' | 'failed';

export interface JobDto {
  id: number;
  bucketId: number;
  objectKey: string;
  fileName: string;
  status: JobStatus;
  bytesDone: number;
  totalSize: number;
  error: string | null;
  attempt: number;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
}

export interface FileDto {
  key: string;
  name: string;
  size: number;
  lastModified: string;
  etag: string;
  bucketId: number;
  bucketPathName: string;
  job: JobDto | null;
}

export interface DirectoryDto {
  name: string;
  path: string;
}

export interface BucketSummaryDto {
  id: number;
  pathName: string;
  mock: boolean;
  bucket: string;
  region: string;
  prefix: string;
  /** Local cache folder relative to DATA_DIR, e.g. "files/release". */
  localDir: string;
  objectCount: number;
  /** Number of objects whose latest sync job is ready and available locally. */
  syncedCount: number;
  syncing: boolean;
  lastSyncAt: string | null;
  lastSyncError: string | null;
  lastDurationMs: number | null;
}

export interface MetaStatusDto {
  /** True when at least one storage bucket is configured. */
  configured: boolean;
  bucketCount: number;
  intervalMs: number;
  syncing: boolean;
  lastSyncAt: string | null;
  lastSyncError: string | null;
  objectCount: number;
  directoryCount: number;
  ttlDays: number;
  /** Whether on-demand local sync is enabled in the admin console. */
  syncEnabled: boolean;
}

export interface CacheSummaryDto {
  readyJobs: number;
  readyBytes: number;
  activeDownloads: number;
  lastCleanupAt: string | null;
}

export interface StatusResponseDto {
  meta: MetaStatusDto;
  cache: CacheSummaryDto;
  activeJobCount: number;
  queuedJobCount: number;
  runningJobCount: number;
  serverTime: string;
}

export interface BrowseResponseDto {
  mode: 'buckets' | 'browse' | 'search' | 'synced';
  buckets: BucketSummaryDto[];
  bucket: BucketSummaryDto | null;
  prefix: string;
  query: string;
  directories: DirectoryDto[];
  files: FileDto[];
  page: number;
  pageSize: number;
  totalFiles: number;
  meta: MetaStatusDto;
  serverTime: string;
}

export interface CreateJobsRequestDto {
  bucketId: number;
  keys: string[];
}

export interface CreateJobsResponseDto {
  jobs: JobDto[];
}

export interface JobResponseDto {
  job: JobDto;
}

export interface DirectLinkRequestDto {
  bucketId: number;
  key: string;
}

export interface DirectLinkResponseDto {
  /** Signed COS URL (or a local fallback URL for the mock bucket). */
  url: string;
  expiresAt: string;
}

export interface CleanupResponseDto {
  removedJobs: number;
  removedFiles: number;
  removedTempFiles: number;
  freedBytes: number;
  ranAt: string;
  skipped?: boolean;
}

export interface ApiErrorDto {
  error: string;
}

export interface SiteAuthStatusDto {
  /** True when the homepage access password has been set. */
  enabled: boolean;
  authenticated: boolean;
}

export interface SiteAuthLoginResponseDto {
  authenticated: boolean;
  expiresAt: string;
}

export interface AdminSitePasswordStatusDto {
  enabled: boolean;
}

export interface AdminAuthStatusDto {
  initialized: boolean;
  authenticated: boolean;
}

export interface AdminLoginResponseDto {
  token: string;
  expiresAt: string;
}

export interface AdminBucketDto {
  id: number;
  pathName: string;
  localDir: string;
  mock: boolean;
  bucket: string;
  region: string;
  prefix: string;
  mockLatencyMs: number;
  secretIdSet: boolean;
  secretKeySet: boolean;
  secretIdHint: string;
  objectCount: number;
  syncing: boolean;
  lastSyncAt: string | null;
  lastSyncError: string | null;
  lastDurationMs: number | null;
}

export interface AdminBucketInputDto {
  pathName: string;
  mock: boolean;
  secretId?: string;
  secretKey?: string;
  bucket: string;
  region: string;
  prefix: string;
  mockLatencyMs: number;
}

export interface AdminBucketsResponseDto {
  buckets: AdminBucketDto[];
}

export interface AdminBucketTestRequestDto extends AdminBucketInputDto {
  /** Existing bucket id when testing an edit so blank secrets reuse stored values. */
  id?: number;
}

export interface AdminBucketTestResponseDto {
  ok: boolean;
  message: string;
}

export interface AdminBucketSaveResponseDto {
  bucket: AdminBucketDto;
  cacheCleared?: boolean;
  message: string;
}

export interface AdminBucketDeleteResponseDto {
  message: string;
}

export interface RuntimeSettingsDto {
  /** When false, the home page downloads directly from COS instead of creating sync jobs. */
  syncEnabled: boolean;
  metadataIntervalMs: number;
  syncConcurrency: number;
  cacheTtlDays: number;
  cleanupIntervalMs: number;
  partThresholdMb: number;
  partSizeMb: number;
  partConcurrency: number;
}
