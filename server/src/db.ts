import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import type {
  CacheSummaryDto,
  JobDto,
  JobStatus,
} from '../../shared/types.js';
import type {
  DirectoryRecord,
  JobRecord,
  ObjectRecord,
  RemoteObject,
} from './types.js';
import {
  computeDirectories,
  escapeLike,
  nameAndParentFromKey,
} from './utils.js';
import {
  bucketLocalDir,
  deriveLegacyPathName,
  parseCosConfig,
} from './cos/runtime.js';

interface JobRow {
  id: number;
  bucket_id: number;
  object_key: string;
  file_name: string;
  status: string;
  bytes_done: number;
  total_size: number;
  etag: string;
  local_path: string | null;
  error: string | null;
  attempt: number;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
  last_access_at: string | null;
}

interface ObjectRow {
  key: string;
  name: string;
  parent: string;
  size: number;
  etag: string;
  lastModified: string;
  updatedAt: string;
}

interface BucketRow {
  id: number;
  path_name: string;
  config_json: string;
  last_sync_at: string | null;
  last_sync_error: string | null;
  last_sync_duration_ms: number | null;
  created_at: string;
  updated_at: string;
}

export interface BucketRecord {
  id: number;
  pathName: string;
  configJson: string;
  lastSyncAt: string | null;
  lastSyncError: string | null;
  lastDurationMs: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface JobPartRecord {
  jobId: number;
  partIndex: number;
  startByte: number;
  endByte: number;
  status: 'pending' | 'done';
  updatedAt: string;
}

interface JobPartRow {
  job_id: number;
  part_index: number;
  start_byte: number;
  end_byte: number;
  status: string;
  updated_at: string;
}

function mapJobPartRow(row: JobPartRow): JobPartRecord {
  return {
    jobId: row.job_id,
    partIndex: row.part_index,
    startByte: row.start_byte,
    endByte: row.end_byte,
    status: row.status === 'done' ? 'done' : 'pending',
    updatedAt: row.updated_at,
  };
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS buckets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  path_name TEXT NOT NULL UNIQUE,
  config_json TEXT NOT NULL,
  last_sync_at TEXT,
  last_sync_error TEXT,
  last_sync_duration_ms INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS objects (
  bucket_id INTEGER NOT NULL,
  key TEXT NOT NULL,
  name TEXT NOT NULL,
  parent TEXT NOT NULL,
  size INTEGER NOT NULL,
  etag TEXT NOT NULL,
  last_modified TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (bucket_id, key)
);
CREATE INDEX IF NOT EXISTS idx_objects_parent_name ON objects(bucket_id, parent, name);
CREATE INDEX IF NOT EXISTS idx_objects_updated_at ON objects(updated_at);

CREATE TABLE IF NOT EXISTS directories (
  bucket_id INTEGER NOT NULL,
  path TEXT NOT NULL,
  parent TEXT NOT NULL,
  name TEXT NOT NULL,
  PRIMARY KEY (bucket_id, path)
);
CREATE INDEX IF NOT EXISTS idx_directories_parent_name ON directories(bucket_id, parent, name);

CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bucket_id INTEGER NOT NULL,
  object_key TEXT NOT NULL,
  file_name TEXT NOT NULL,
  status TEXT NOT NULL,
  bytes_done INTEGER NOT NULL DEFAULT 0,
  total_size INTEGER NOT NULL DEFAULT 0,
  etag TEXT NOT NULL DEFAULT '',
  local_path TEXT,
  error TEXT,
  attempt INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  finished_at TEXT,
  last_access_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_jobs_bucket_object_key_id ON jobs(bucket_id, object_key, id);
CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status);

CREATE TABLE IF NOT EXISTS job_parts (
  job_id INTEGER NOT NULL,
  part_index INTEGER NOT NULL,
  start_byte INTEGER NOT NULL,
  end_byte INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (job_id, part_index)
);
CREATE INDEX IF NOT EXISTS idx_job_parts_job_id ON job_parts(job_id);

CREATE TABLE IF NOT EXISTS app_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

const JOB_STATUSES: ReadonlySet<string> = new Set(['queued', 'running', 'ready', 'failed']);

function mapJobRow(row: JobRow): JobRecord {
  const status: JobStatus = JOB_STATUSES.has(row.status) ? (row.status as JobStatus) : 'failed';
  return {
    id: row.id,
    bucketId: row.bucket_id,
    objectKey: row.object_key,
    fileName: row.file_name,
    status,
    bytesDone: row.bytes_done,
    totalSize: row.total_size,
    etag: row.etag,
    localPath: row.local_path,
    error: row.error,
    attempt: row.attempt,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    finishedAt: row.finished_at,
    lastAccessAt: row.last_access_at,
  };
}

function mapBucketRow(row: BucketRow): BucketRecord {
  return {
    id: row.id,
    pathName: row.path_name,
    configJson: row.config_json,
    lastSyncAt: row.last_sync_at,
    lastSyncError: row.last_sync_error,
    lastDurationMs: row.last_sync_duration_ms,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function toJobDto(job: JobRecord): JobDto {
  return {
    id: job.id,
    bucketId: job.bucketId,
    objectKey: job.objectKey,
    fileName: job.fileName,
    status: job.status,
    bytesDone: job.bytesDone,
    totalSize: job.totalSize,
    error: job.error,
    attempt: job.attempt,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    finishedAt: job.finishedAt,
  };
}

export interface SnapshotApplyResult {
  added: number;
  updated: number;
  removed: number;
  total: number;
}

export interface BrowseFileRow {
  key: string;
  name: string;
  size: number;
  etag: string;
  lastModified: string;
}

export interface SyncedFileRow extends BrowseFileRow {
  bucketId: number;
}

export interface JobCounts {
  queued: number;
  running: number;
  ready: number;
  failed: number;
}

interface LegacySchemaData {
  objects: Array<{
    key: string;
    name: string;
    parent: string;
    size: number;
    etag: string;
    last_modified: string;
    updated_at: string;
  }>;
  directories: DirectoryRecord[];
  jobs: Array<{
    id: number;
    object_key: string;
    file_name: string;
    status: string;
    bytes_done: number;
    total_size: number;
    etag: string | null;
    local_path: string | null;
    error: string | null;
    attempt: number | null;
    created_at: string;
    updated_at: string;
    finished_at: string | null;
    last_access_at: string | null;
  }>;
  legacyConfigRaw: string | null;
  state: Record<string, string>;
}

export class AppDatabase {
  readonly db: Database.Database;
  private readonly dbPath: string;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = NORMAL');
    this.db.pragma('foreign_keys = ON');

    const legacy = this.detectLegacySchema();
    if (legacy) {
      this.db.exec('DROP TABLE IF EXISTS objects; DROP TABLE IF EXISTS directories; DROP TABLE IF EXISTS jobs;');
    }
    this.db.exec(SCHEMA);
    if (legacy) {
      this.importLegacySchema(legacy);
    }
  }

  close(): void {
    if (this.db.open) this.db.close();
  }

  // ---------------------------------------------------------------------------
  // Legacy single-bucket schema migration
  // ---------------------------------------------------------------------------

  private detectLegacySchema(): LegacySchemaData | null {
    const objectsTable = this.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'objects'")
      .get() as { name: string } | undefined;
    if (!objectsTable) return null;

    const columns = this.db.prepare('PRAGMA table_info(objects)').all() as Array<{ name: string }>;
    if (columns.some((column) => column.name === 'bucket_id')) return null;

    const objects = this.db
      .prepare('SELECT key, name, parent, size, etag, last_modified, updated_at FROM objects')
      .all() as LegacySchemaData['objects'];
    const directories = this.db
      .prepare('SELECT path, parent, name FROM directories')
      .all() as DirectoryRecord[];
    const jobs = this.db.prepare('SELECT * FROM jobs ORDER BY id ASC').all() as LegacySchemaData['jobs'];

    const state: Record<string, string> = {};
    let legacyConfigRaw: string | null = null;
    const appStateTable = this.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'app_state'")
      .get() as { name: string } | undefined;
    if (appStateTable) {
      const rows = this.db.prepare('SELECT key, value FROM app_state').all() as Array<{
        key: string;
        value: string;
      }>;
      for (const row of rows) {
        state[row.key] = row.value;
        if (row.key === 'cos_config') legacyConfigRaw = row.value;
      }
    }

    return { objects, directories, jobs, legacyConfigRaw, state };
  }

  private importLegacySchema(legacy: LegacySchemaData): void {
    const now = new Date().toISOString();
    let parsedLegacyConfig: unknown = null;
    if (legacy.legacyConfigRaw) {
      try {
        parsedLegacyConfig = JSON.parse(legacy.legacyConfigRaw);
      } catch {
        parsedLegacyConfig = null;
      }
    }
    const config = parseCosConfig(parsedLegacyConfig);

    let bucketId: number | null = null;
    let pathName = '';

    const migrate = this.db.transaction(() => {
      if (config) {
        pathName = deriveLegacyPathName(parsedLegacyConfig);
        const rawDuration = legacy.state.last_meta_sync_duration_ms;
        const parsedDuration = rawDuration ? Number(rawDuration) : NaN;
        const lastDurationMs = Number.isFinite(parsedDuration) ? parsedDuration : null;

        const bucketInfo = this.db
          .prepare(
            `INSERT INTO buckets
             (path_name, config_json, last_sync_at, last_sync_error, last_sync_duration_ms, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            pathName,
            JSON.stringify(config),
            legacy.state.last_meta_sync_at || null,
            legacy.state.last_meta_sync_error || null,
            lastDurationMs,
            now,
            now,
          );
        bucketId = Number(bucketInfo.lastInsertRowid);

        const insertObject = this.db.prepare(
          `INSERT INTO objects (bucket_id, key, name, parent, size, etag, last_modified, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        for (const object of legacy.objects) {
          insertObject.run(
            bucketId,
            object.key,
            object.name,
            object.parent,
            object.size,
            object.etag,
            object.last_modified,
            object.updated_at,
          );
        }

        const insertDirectory = this.db.prepare(
          'INSERT INTO directories (bucket_id, path, parent, name) VALUES (?, ?, ?, ?)',
        );
        for (const directory of legacy.directories) {
          insertDirectory.run(bucketId, directory.path, directory.parent, directory.name);
        }

        const insertJob = this.db.prepare(
          `INSERT INTO jobs
           (id, bucket_id, object_key, file_name, status, bytes_done, total_size, etag,
            local_path, error, attempt, created_at, updated_at, finished_at, last_access_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        for (const job of legacy.jobs) {
          let localPath = job.local_path;
          if (localPath) {
            const normalized = localPath.replace(/\\/g, '/');
            const relative = normalized.startsWith('files/')
              ? normalized.slice('files/'.length)
              : path.posix.basename(normalized);
            localPath = `${bucketLocalDir(pathName)}/${relative}`;
          }
          insertJob.run(
            job.id,
            bucketId,
            job.object_key,
            job.file_name,
            job.status,
            job.bytes_done,
            job.total_size,
            job.etag ?? '',
            localPath,
            job.error ?? null,
            job.attempt ?? 0,
            job.created_at,
            job.updated_at,
            job.finished_at ?? null,
            job.last_access_at ?? null,
          );
        }
      }

      for (const key of [
        'cos_config',
        'last_meta_sync_at',
        'last_meta_sync_error',
        'last_meta_sync_duration_ms',
      ]) {
        this.db.prepare('DELETE FROM app_state WHERE key = ?').run(key);
      }
    });
    migrate();

    if (bucketId !== null && pathName) {
      this.moveLegacyCacheFiles(bucketId, pathName);
    }
  }

  private moveLegacyCacheFiles(_bucketId: number, pathName: string): void {
    const filesRoot = path.join(path.dirname(this.dbPath), 'files');
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(filesRoot, { withFileTypes: true });
    } catch {
      return;
    }

    const targetDir = path.join(filesRoot, pathName);
    try {
      fs.mkdirSync(targetDir, { recursive: true });
    } catch (error) {
      console.warn(
        `[migration] 无法创建本地缓存目录 ${targetDir}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return;
    }

    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const source = path.join(filesRoot, entry.name);
      const destination = path.join(targetDir, entry.name);
      if (fs.existsSync(destination)) continue;
      try {
        fs.renameSync(source, destination);
      } catch (error) {
        console.warn(
          `[migration] 无法移动缓存文件 ${source}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
  }

  // ---------------------------------------------------------------------------
  // App state
  // ---------------------------------------------------------------------------

  getState(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM app_state WHERE key = ?').get(key) as
      | { value: string }
      | undefined;
    return row?.value ?? null;
  }

  setState(key: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO app_state (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(key, value);
  }

  // ---------------------------------------------------------------------------
  // Storage buckets
  // ---------------------------------------------------------------------------

  listBuckets(): BucketRecord[] {
    const rows = this.db.prepare('SELECT * FROM buckets ORDER BY id ASC').all() as BucketRow[];
    return rows.map(mapBucketRow);
  }

  getBucket(id: number): BucketRecord | null {
    const row = this.db.prepare('SELECT * FROM buckets WHERE id = ?').get(id) as
      | BucketRow
      | undefined;
    return row ? mapBucketRow(row) : null;
  }

  getBucketByPathName(pathName: string): BucketRecord | null {
    const row = this.db.prepare('SELECT * FROM buckets WHERE path_name = ?').get(pathName) as
      | BucketRow
      | undefined;
    return row ? mapBucketRow(row) : null;
  }

  insertBucket(input: { pathName: string; configJson: string; now: string }): BucketRecord {
    const info = this.db
      .prepare(
        `INSERT INTO buckets (path_name, config_json, created_at, updated_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(input.pathName, input.configJson, input.now, input.now);
    const bucket = this.getBucket(Number(info.lastInsertRowid));
    if (!bucket) throw new Error('创建存储桶记录失败');
    return bucket;
  }

  updateBucket(
    id: number,
    input: {
      pathName: string;
      configJson: string;
      updatedAt: string;
      oldPathName?: string;
    },
  ): BucketRecord | null {
    const update = this.db.transaction(() => {
      this.db
        .prepare('UPDATE buckets SET path_name = ?, config_json = ?, updated_at = ? WHERE id = ?')
        .run(input.pathName, input.configJson, input.updatedAt, id);

      if (input.oldPathName && input.oldPathName !== input.pathName) {
        const oldPrefix = `${bucketLocalDir(input.oldPathName)}/`;
        const newPrefix = `${bucketLocalDir(input.pathName)}/`;
        this.db
          .prepare(
            `UPDATE jobs
             SET local_path = ? || substr(local_path, ?)
             WHERE bucket_id = ? AND local_path LIKE ?`,
          )
          .run(newPrefix, oldPrefix.length + 1, id, `${oldPrefix}%`);
      }
    });
    update();
    return this.getBucket(id);
  }

  recordBucketSyncSuccess(id: number, lastSyncAt: string, durationMs: number): void {
    this.db
      .prepare(
        `UPDATE buckets
         SET last_sync_at = ?, last_sync_error = NULL, last_sync_duration_ms = ?
         WHERE id = ?`,
      )
      .run(lastSyncAt, durationMs, id);
  }

  recordBucketSyncError(id: number, error: string, durationMs: number): void {
    this.db
      .prepare(
        `UPDATE buckets
         SET last_sync_error = ?, last_sync_duration_ms = ?
         WHERE id = ?`,
      )
      .run(error, durationMs, id);
  }

  resetBucketSync(id: number): void {
    this.db
      .prepare(
        `UPDATE buckets
         SET last_sync_at = NULL, last_sync_error = NULL, last_sync_duration_ms = NULL
         WHERE id = ?`,
      )
      .run(id);
  }

  clearBucketData(id: number): void {
    const clear = this.db.transaction(() => {
      this.db
        .prepare('DELETE FROM job_parts WHERE job_id IN (SELECT id FROM jobs WHERE bucket_id = ?)')
        .run(id);
      this.db.prepare('DELETE FROM directories WHERE bucket_id = ?').run(id);
      this.db.prepare('DELETE FROM objects WHERE bucket_id = ?').run(id);
      this.db.prepare('DELETE FROM jobs WHERE bucket_id = ?').run(id);
    });
    clear();
  }

  deleteBucket(id: number): void {
    const remove = this.db.transaction(() => {
      this.db
        .prepare('DELETE FROM job_parts WHERE job_id IN (SELECT id FROM jobs WHERE bucket_id = ?)')
        .run(id);
      this.db.prepare('DELETE FROM directories WHERE bucket_id = ?').run(id);
      this.db.prepare('DELETE FROM objects WHERE bucket_id = ?').run(id);
      this.db.prepare('DELETE FROM jobs WHERE bucket_id = ?').run(id);
      this.db.prepare('DELETE FROM buckets WHERE id = ?').run(id);
    });
    remove();
  }

  // ---------------------------------------------------------------------------
  // Metadata snapshot
  // ---------------------------------------------------------------------------

  clearMetadata(bucketId: number): void {
    const clear = this.db.transaction(() => {
      this.db.prepare('DELETE FROM directories WHERE bucket_id = ?').run(bucketId);
      this.db.prepare('DELETE FROM objects WHERE bucket_id = ?').run(bucketId);
    });
    clear();
  }

  applySnapshot(
    bucketId: number,
    remoteObjects: RemoteObject[],
    syncedAt: string,
  ): SnapshotApplyResult {
    const nextObjects = new Map<string, RemoteObject>();
    for (const item of remoteObjects) {
      if (!item.key || item.key.endsWith('/')) continue;
      nextObjects.set(item.key, item);
    }

    const existingObjects = new Map<string, { size: number; etag: string; lastModified: string }>();
    const existingRows = this.db
      .prepare(
        `SELECT key, size, etag, last_modified AS lastModified
         FROM objects WHERE bucket_id = ?`,
      )
      .all(bucketId) as Array<{ key: string; size: number; etag: string; lastModified: string }>;
    for (const row of existingRows) {
      existingObjects.set(row.key, {
        size: row.size,
        etag: row.etag,
        lastModified: row.lastModified,
      });
    }

    let added = 0;
    let updated = 0;
    const toUpsert: Array<{
      key: string;
      name: string;
      parent: string;
      size: number;
      etag: string;
      lastModified: string;
      updatedAt: string;
    }> = [];

    for (const [key, item] of nextObjects) {
      const existing = existingObjects.get(key);
      const changed =
        !existing ||
        existing.size !== item.size ||
        existing.etag !== item.etag ||
        existing.lastModified !== item.lastModified;
      if (!existing) {
        added += 1;
      } else if (changed) {
        updated += 1;
      }
      if (changed) {
        const { name, parent } = nameAndParentFromKey(key);
        toUpsert.push({
          key,
          name,
          parent,
          size: item.size,
          etag: item.etag,
          lastModified: item.lastModified,
          updatedAt: syncedAt,
        });
      }
    }

    const removedKeys = [...existingObjects.keys()].filter((key) => !nextObjects.has(key));

    const nextDirectories = computeDirectories(nextObjects.keys());
    const nextDirectoryMap = new Map(nextDirectories.map((dir) => [dir.path, dir]));
    const existingDirectoryPaths = new Set(
      (
        this.db.prepare('SELECT path FROM directories WHERE bucket_id = ?').pluck().all(bucketId) as string[]
      ),
    );
    const dirsToAdd = nextDirectories.filter((dir) => !existingDirectoryPaths.has(dir.path));
    const dirsToRemove = [...existingDirectoryPaths].filter((dirPath) => !nextDirectoryMap.has(dirPath));

    const apply = this.db.transaction(() => {
      const upsertObject = this.db.prepare(
        `INSERT INTO objects (bucket_id, key, name, parent, size, etag, last_modified, updated_at)
         VALUES (@bucketId, @key, @name, @parent, @size, @etag, @lastModified, @updatedAt)
         ON CONFLICT(bucket_id, key) DO UPDATE SET
           name = excluded.name,
           parent = excluded.parent,
           size = excluded.size,
           etag = excluded.etag,
           last_modified = excluded.last_modified,
           updated_at = excluded.updated_at`,
      );
      for (const item of toUpsert) upsertObject.run({ bucketId, ...item });

      const deleteObject = this.db.prepare('DELETE FROM objects WHERE bucket_id = ? AND key = ?');
      for (const key of removedKeys) deleteObject.run(bucketId, key);

      const insertDirectory = this.db.prepare(
        `INSERT INTO directories (bucket_id, path, parent, name)
         VALUES (@bucketId, @path, @parent, @name)
         ON CONFLICT(bucket_id, path) DO UPDATE SET parent = excluded.parent, name = excluded.name`,
      );
      for (const dir of dirsToAdd) insertDirectory.run({ bucketId, ...dir });

      const deleteDirectory = this.db.prepare('DELETE FROM directories WHERE bucket_id = ? AND path = ?');
      for (const dirPath of dirsToRemove) deleteDirectory.run(bucketId, dirPath);
    });
    apply();

    return {
      added,
      updated,
      removed: removedKeys.length,
      total: nextObjects.size,
    };
  }

  getObjectCount(bucketId?: number): number {
    const row =
      bucketId === undefined
        ? (this.db.prepare('SELECT COUNT(*) AS count FROM objects').get() as { count: number })
        : (this.db.prepare('SELECT COUNT(*) AS count FROM objects WHERE bucket_id = ?').get(bucketId) as { count: number });
    return row.count;
  }

  getDirectoryCount(bucketId?: number): number {
    const row =
      bucketId === undefined
        ? (this.db.prepare('SELECT COUNT(*) AS count FROM directories').get() as { count: number })
        : (this.db.prepare('SELECT COUNT(*) AS count FROM directories WHERE bucket_id = ?').get(bucketId) as { count: number });
    return row.count;
  }

  getObject(bucketId: number, key: string): ObjectRecord | null {
    const row = this.db
      .prepare(
        `SELECT key, name, parent, size, etag, last_modified AS lastModified, updated_at AS updatedAt
         FROM objects WHERE bucket_id = ? AND key = ?`,
      )
      .get(bucketId, key) as ObjectRow | undefined;
    return row ? { ...row } : null;
  }

  getObjects(bucketId: number, keys: string[]): Map<string, ObjectRecord> {
    const result = new Map<string, ObjectRecord>();
    if (keys.length === 0) return result;
    const uniqueKeys = [...new Set(keys)];
    const placeholders = uniqueKeys.map(() => '?').join(',');
    const rows = this.db
      .prepare(
        `SELECT key, name, parent, size, etag, last_modified AS lastModified, updated_at AS updatedAt
         FROM objects WHERE bucket_id = ? AND key IN (${placeholders})`,
      )
      .all(bucketId, ...uniqueKeys) as ObjectRow[];
    for (const row of rows) result.set(row.key, { ...row });
    return result;
  }

  listDirectories(bucketId: number, parentPrefix: string): DirectoryRecord[] {
    const rows = this.db
      .prepare(
        `SELECT path, parent, name FROM directories
         WHERE bucket_id = ? AND parent = ?
         ORDER BY name COLLATE NOCASE, name`,
      )
      .all(bucketId, parentPrefix) as DirectoryRecord[];
    return rows;
  }

  listFiles(
    bucketId: number,
    parentPath: string,
    limit: number,
    offset: number,
  ): { rows: BrowseFileRow[]; total: number } {
    const totalRow = this.db
      .prepare('SELECT COUNT(*) AS count FROM objects WHERE bucket_id = ? AND parent = ?')
      .get(bucketId, parentPath) as { count: number };
    const rows = this.db
      .prepare(
        `SELECT key, name, size, etag, last_modified AS lastModified
         FROM objects
         WHERE bucket_id = ? AND parent = ?
         ORDER BY name COLLATE NOCASE, key
         LIMIT ? OFFSET ?`,
      )
      .all(bucketId, parentPath, limit, offset) as BrowseFileRow[];
    return { rows, total: totalRow.count };
  }

  searchFiles(
    bucketId: number,
    query: string,
    limit: number,
  ): { rows: BrowseFileRow[]; total: number } {
    const pattern = `%${escapeLike(query)}%`;
    const totalRow = this.db
      .prepare(`SELECT COUNT(*) AS count FROM objects WHERE bucket_id = ? AND key LIKE ? ESCAPE '\\'`)
      .get(bucketId, pattern) as { count: number };
    const rows = this.db
      .prepare(
        `SELECT key, name, size, etag, last_modified AS lastModified
         FROM objects
         WHERE bucket_id = ? AND key LIKE ? ESCAPE '\\'
         ORDER BY key COLLATE NOCASE, key
         LIMIT ?`,
      )
      .all(bucketId, pattern, limit) as BrowseFileRow[];
    return { rows, total: totalRow.count };
  }

  private static readonly SYNCED_OBJECT_EXISTS = `EXISTS (
    SELECT 1 FROM jobs j
    WHERE j.bucket_id = o.bucket_id AND j.object_key = o.key AND j.status = 'ready'
      AND j.id = (
        SELECT MAX(j2.id) FROM jobs j2
        WHERE j2.bucket_id = j.bucket_id AND j2.object_key = j.object_key
      )
  )`;

  getSyncedCount(bucketId: number): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS count FROM objects o
         WHERE o.bucket_id = ? AND ${AppDatabase.SYNCED_OBJECT_EXISTS}`,
      )
      .get(bucketId) as { count: number };
    return row.count;
  }

  /**
   * Directory browsing restricted to objects whose latest job is ready:
   * only files with a local cache entry and directories containing at least
   * one synced file are returned.
   */
  listSyncedDirectory(
    bucketId: number,
    prefix: string,
    limit: number,
    offset: number,
  ): { directories: DirectoryRecord[]; rows: BrowseFileRow[]; total: number } {
    const parentPath = prefix === '' ? '' : prefix.slice(0, -1);
    const totalRow = this.db
      .prepare(
        `SELECT COUNT(*) AS count FROM objects o
         WHERE o.bucket_id = ? AND o.parent = ? AND ${AppDatabase.SYNCED_OBJECT_EXISTS}`,
      )
      .get(bucketId, parentPath) as { count: number };
    const rows = this.db
      .prepare(
        `SELECT o.key AS key, o.name AS name, o.size AS size, o.etag AS etag,
                o.last_modified AS lastModified
         FROM objects o
         WHERE o.bucket_id = ? AND o.parent = ? AND ${AppDatabase.SYNCED_OBJECT_EXISTS}
         ORDER BY o.name COLLATE NOCASE, o.key
         LIMIT ? OFFSET ?`,
      )
      .all(bucketId, parentPath, limit, offset) as BrowseFileRow[];

    const parentRows =
      prefix === ''
        ? (this.db
            .prepare(
              `SELECT DISTINCT o.parent AS parent FROM objects o
               WHERE o.bucket_id = ? AND o.parent != '' AND ${AppDatabase.SYNCED_OBJECT_EXISTS}`,
            )
            .all(bucketId) as Array<{ parent: string }>)
        : (this.db
            .prepare(
              `SELECT DISTINCT o.parent AS parent FROM objects o
               WHERE o.bucket_id = ? AND o.parent LIKE ? ESCAPE '\\'
                 AND ${AppDatabase.SYNCED_OBJECT_EXISTS}`,
            )
            .all(bucketId, `${escapeLike(prefix)}%`) as Array<{ parent: string }>);

    const directoryMap = new Map<string, DirectoryRecord>();
    for (const row of parentRows) {
      const remainder = prefix === '' ? row.parent : row.parent.slice(prefix.length);
      if (!remainder) continue;
      const segment = remainder.split('/')[0];
      if (!segment) continue;
      const directoryPath = `${prefix}${segment}/`;
      if (!directoryMap.has(directoryPath)) {
        directoryMap.set(directoryPath, {
          path: directoryPath,
          parent: prefix,
          name: segment,
        });
      }
    }
    const directories = [...directoryMap.values()].sort((a, b) =>
      a.name.localeCompare(b.name),
    );

    return { directories, rows, total: totalRow.count };
  }

  /** Flat search restricted to synced files in a bucket. */
  searchSyncedFiles(
    bucketId: number,
    query: string,
    limit: number,
  ): { rows: BrowseFileRow[]; total: number } {
    const pattern = `%${escapeLike(query)}%`;
    const condition = `o.bucket_id = ?
       AND (o.key LIKE ? ESCAPE '\\' OR o.name LIKE ? ESCAPE '\\')
       AND ${AppDatabase.SYNCED_OBJECT_EXISTS}`;
    const totalRow = this.db
      .prepare(`SELECT COUNT(*) AS count FROM objects o WHERE ${condition}`)
      .get(bucketId, pattern, pattern) as { count: number };
    const rows = this.db
      .prepare(
        `SELECT o.key AS key, o.name AS name, o.size AS size, o.etag AS etag,
                o.last_modified AS lastModified
         FROM objects o
         WHERE ${condition}
         ORDER BY o.key COLLATE NOCASE, o.key
         LIMIT ?`,
      )
      .all(bucketId, pattern, pattern, limit) as BrowseFileRow[];
    return { rows, total: totalRow.count };
  }

  // ---------------------------------------------------------------------------
  // Jobs
  // ---------------------------------------------------------------------------

  findReusableJob(bucketId: number, objectKey: string): JobRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM jobs
         WHERE bucket_id = ? AND object_key = ? AND status IN ('queued', 'running', 'ready')
         ORDER BY id DESC LIMIT 1`,
      )
      .get(bucketId, objectKey) as JobRow | undefined;
    return row ? mapJobRow(row) : null;
  }

  insertJob(input: {
    bucketId: number;
    objectKey: string;
    fileName: string;
    totalSize: number;
    etag: string;
    now: string;
  }): JobRecord {
    const info = this.db
      .prepare(
        `INSERT INTO jobs (bucket_id, object_key, file_name, status, bytes_done, total_size, etag, created_at, updated_at)
         VALUES (?, ?, ?, 'queued', 0, ?, ?, ?, ?)`,
      )
      .run(
        input.bucketId,
        input.objectKey,
        input.fileName,
        input.totalSize,
        input.etag,
        input.now,
        input.now,
      );
    const job = this.getJob(Number(info.lastInsertRowid));
    if (!job) throw new Error('创建同步任务失败');
    return job;
  }

  getJob(id: number): JobRecord | null {
    const row = this.db.prepare('SELECT * FROM jobs WHERE id = ?').get(id) as JobRow | undefined;
    return row ? mapJobRow(row) : null;
  }

  getLatestJobForObjectKey(bucketId: number, objectKey: string): JobRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM jobs
         WHERE bucket_id = ? AND object_key = ?
         ORDER BY id DESC LIMIT 1`,
      )
      .get(bucketId, objectKey) as JobRow | undefined;
    return row ? mapJobRow(row) : null;
  }

  requeueFailedJob(id: number, bytesDone: number, now: string): JobRecord | null {
    const info = this.db
      .prepare(
        `UPDATE jobs
         SET status = 'queued', bytes_done = ?, error = NULL, finished_at = NULL, updated_at = ?
         WHERE id = ? AND status = 'failed'`,
      )
      .run(bytesDone, now, id);
    return info.changes > 0 ? this.getJob(id) : null;
  }

  // ---------------------------------------------------------------------------
  // Download parts (resumable / multipart)
  // ---------------------------------------------------------------------------

  getJobParts(jobId: number): JobPartRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM job_parts WHERE job_id = ? ORDER BY part_index ASC')
      .all(jobId) as JobPartRow[];
    return rows.map(mapJobPartRow);
  }

  createJobParts(
    jobId: number,
    ranges: Array<{ startByte: number; endByte: number }>,
    now: string,
  ): JobPartRecord[] {
    const insert = this.db.prepare(
      `INSERT INTO job_parts (job_id, part_index, start_byte, end_byte, status, updated_at)
       VALUES (?, ?, ?, ?, 'pending', ?)`,
    );
    const run = this.db.transaction(() => {
      ranges.forEach((range, index) => {
        insert.run(jobId, index, range.startByte, range.endByte, now);
      });
    });
    run();
    return this.getJobParts(jobId);
  }

  markJobPartDone(jobId: number, partIndex: number, now: string): void {
    this.db
      .prepare(
        `UPDATE job_parts SET status = 'done', updated_at = ?
         WHERE job_id = ? AND part_index = ?`,
      )
      .run(now, jobId, partIndex);
  }

  resetJobPartsToPending(jobId: number, now: string): void {
    this.db
      .prepare(`UPDATE job_parts SET status = 'pending', updated_at = ? WHERE job_id = ?`)
      .run(now, jobId);
  }

  deleteJobParts(jobId: number): void {
    this.db.prepare('DELETE FROM job_parts WHERE job_id = ?').run(jobId);
  }

  getDoneJobPartBytes(jobId: number): number {
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(end_byte - start_byte + 1), 0) AS bytes
         FROM job_parts WHERE job_id = ? AND status = 'done'`,
      )
      .get(jobId) as { bytes: number };
    return row.bytes;
  }

  getLatestJobsForKeys(bucketId: number, keys: string[]): Map<string, JobRecord> {
    const result = new Map<string, JobRecord>();
    const uniqueKeys = [...new Set(keys)];
    if (uniqueKeys.length === 0) return result;

    const chunkSize = 400;
    for (let offset = 0; offset < uniqueKeys.length; offset += chunkSize) {
      const chunk = uniqueKeys.slice(offset, offset + chunkSize);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = this.db
        .prepare(
          `SELECT j.* FROM jobs j
           INNER JOIN (
             SELECT object_key, MAX(id) AS max_id
             FROM jobs
             WHERE bucket_id = ? AND object_key IN (${placeholders})
             GROUP BY object_key
           ) latest ON latest.max_id = j.id`,
        )
        .all(bucketId, ...chunk) as JobRow[];
      for (const row of rows) {
        const job = mapJobRow(row);
        result.set(job.objectKey, job);
      }
    }
    return result;
  }

  claimNextQueuedJob(now: string): JobRecord | null {
    const claim = this.db.transaction((): JobRecord | null => {
      const row = this.db
        .prepare(`SELECT * FROM jobs WHERE status = 'queued' ORDER BY id ASC LIMIT 1`)
        .get() as JobRow | undefined;
      if (!row) return null;
      this.db
        .prepare(
          `UPDATE jobs
           SET status = 'running', attempt = attempt + 1, error = NULL, updated_at = ?
           WHERE id = ? AND status = 'queued'`,
        )
        .run(now, row.id);
      return this.getJob(row.id);
    });
    return claim();
  }

  updateJobProgress(id: number, bytesDone: number, now: string): void {
    this.db
      .prepare(`UPDATE jobs SET bytes_done = ?, updated_at = ? WHERE id = ? AND status = 'running'`)
      .run(bytesDone, now, id);
  }

  markJobReady(id: number, localPath: string, totalSize: number, now: string): void {
    this.db
      .prepare(
        `UPDATE jobs
         SET status = 'ready', bytes_done = ?, total_size = ?, local_path = ?, error = NULL,
             finished_at = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(totalSize, totalSize, localPath, now, now, id);
  }

  markJobFailed(id: number, error: string, now: string): void {
    this.db
      .prepare(
        `UPDATE jobs
         SET status = 'failed', error = ?, finished_at = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(error, now, now, id);
  }

  resetRunningJobsOnStartup(
    maxAttempts: number,
    now: string,
  ): { requeued: number; failed: number } {
    const reset = this.db.transaction(() => {
      const rows = this.db
        .prepare(`SELECT * FROM jobs WHERE status = 'running' ORDER BY id ASC`)
        .all() as JobRow[];
      let requeued = 0;
      let failed = 0;
      for (const row of rows) {
        if (row.attempt >= maxAttempts) {
          this.db
            .prepare(
              `UPDATE jobs
               SET status = 'failed', error = ?, finished_at = ?, updated_at = ?
               WHERE id = ?`,
            )
            .run('服务重启导致同步中断，已达到最大重试次数', now, now, row.id);
          failed += 1;
        } else {
          const completedBytes = this.getDoneJobPartBytes(row.id);
          this.db
            .prepare(
              `UPDATE jobs
               SET status = 'queued', bytes_done = ?, error = NULL, updated_at = ?
               WHERE id = ?`,
            )
            .run(completedBytes, now, row.id);
          requeued += 1;
        }
      }
      return { requeued, failed };
    });
    return reset();
  }

  getReadyJobsForCleanup(cutoffIso: string): JobRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM jobs
         WHERE status = 'ready'
           AND COALESCE(last_access_at, finished_at, updated_at) < ?
         ORDER BY id ASC`,
      )
      .all(cutoffIso) as JobRow[];
    return rows.map(mapJobRow);
  }

  touchJobAccess(id: number, now: string): void {
    this.db.prepare('UPDATE jobs SET last_access_at = ? WHERE id = ?').run(now, id);
  }

  deleteJob(id: number): void {
    const remove = this.db.transaction(() => {
      this.db.prepare('DELETE FROM job_parts WHERE job_id = ?').run(id);
      this.db.prepare('DELETE FROM jobs WHERE id = ?').run(id);
    });
    remove();
  }

  getAllJobs(bucketId?: number): JobRecord[] {
    const rows =
      bucketId === undefined
        ? (this.db.prepare('SELECT * FROM jobs ORDER BY id ASC').all() as JobRow[])
        : (this.db.prepare('SELECT * FROM jobs WHERE bucket_id = ? ORDER BY id ASC').all(bucketId) as JobRow[]);
    return rows.map(mapJobRow);
  }

  getJobCounts(): JobCounts {
    const counts: JobCounts = { queued: 0, running: 0, ready: 0, failed: 0 };
    const rows = this.db
      .prepare('SELECT status, COUNT(*) AS count FROM jobs GROUP BY status')
      .all() as Array<{ status: string; count: number }>;
    for (const row of rows) {
      if (JOB_STATUSES.has(row.status)) {
        counts[row.status as JobStatus] = row.count;
      }
    }
    return counts;
  }

  getCacheSummary(activeDownloads: number): CacheSummaryDto {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS count, COALESCE(SUM(total_size), 0) AS bytes
         FROM jobs WHERE status = 'ready'`,
      )
      .get() as { count: number; bytes: number };
    return {
      readyJobs: row.count,
      readyBytes: row.bytes,
      activeDownloads,
      lastCleanupAt: this.getState('last_cleanup_at'),
    };
  }
}
