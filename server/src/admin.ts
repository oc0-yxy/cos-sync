import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { FastifyBaseLogger } from 'fastify';
import type {
  AdminAuthStatusDto,
  AdminBucketDeleteResponseDto,
  AdminBucketDto,
  AdminBucketInputDto,
  AdminBucketSaveResponseDto,
  AdminBucketsResponseDto,
  AdminBucketTestResponseDto,
  AdminLoginResponseDto,
  RuntimeSettingsDto,
} from '../../shared/types.js';
import type { AppConfig, CosConfig } from './config.js';
import { normalizeBucketPrefix } from './config.js';
import type { CleanupService } from './cleanup.js';
import type { AppDatabase } from './db.js';
import type { JobWorker } from './jobs.js';
import type { MetadataService } from './metadata.js';
import type { CosAdapter } from './types.js';
import { HttpError, errorMessage, resolveInside } from './utils.js';
import {
  BucketRegistry,
  bucketLocalDir,
  sourceSignature,
  validatePathName,
  type ManagedBucket,
} from './cos/runtime.js';
import {
  validateRuntimeSettingsInput,
  type RuntimeSettingsStore,
} from './settings.js';

const ADMIN_HASH_STATE_KEY = 'admin_password_hash';
const SESSION_SECRET_STATE_KEY = 'admin_session_secret';
const SESSION_TTL_SECONDS = 12 * 60 * 60;
const PASSWORD_MIN_LENGTH = 8;
const PROBE_TIMEOUT_MS = 15_000;

export type AdapterFactory = (config: CosConfig) => CosAdapter;

interface TokenPayload {
  sub: 'admin';
  iat: number;
  exp: number;
}

export interface AdminServiceOptions {
  config: AppConfig;
  db: AppDatabase;
  registry: BucketRegistry;
  metadata: MetadataService;
  worker: JobWorker;
  cleanup: CleanupService;
  settingsStore: RuntimeSettingsStore;
  logger: FastifyBaseLogger;
  adapterFactory: AdapterFactory;
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const parts = stored.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  try {
    const salt = Buffer.from(parts[1], 'hex');
    const expected = Buffer.from(parts[2], 'hex');
    if (salt.length === 0 || expected.length === 0) return false;
    const actual = crypto.scryptSync(password, salt, expected.length);
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

function safeStringEqual(a: string, b: string): boolean {
  const hashA = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hashB = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function maskSecretId(secretId: string): string {
  if (secretId.length <= 8) return '****';
  return `${secretId.slice(0, 4)}****${secretId.slice(-4)}`;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function parseIdValue(raw: unknown, message = '无效的存储桶 ID'): number {
  const text =
    typeof raw === 'number'
      ? String(raw)
      : typeof raw === 'string'
        ? raw
        : '';
  if (!/^\d+$/.test(text)) throw new HttpError(400, message);
  const id = Number(text);
  if (!Number.isSafeInteger(id) || id <= 0) throw new HttpError(400, message);
  return id;
}

export class AdminService {
  private readonly config: AppConfig;
  private readonly db: AppDatabase;
  private readonly registry: BucketRegistry;
  private readonly metadata: MetadataService;
  private readonly worker: JobWorker;
  private readonly cleanup: CleanupService;
  private readonly settingsStore: RuntimeSettingsStore;
  private readonly logger: FastifyBaseLogger;
  private readonly adapterFactory: AdapterFactory;
  private readonly envPassword: string;
  private readonly sessionSecret: string;

  constructor(options: AdminServiceOptions) {
    this.config = options.config;
    this.db = options.db;
    this.registry = options.registry;
    this.metadata = options.metadata;
    this.worker = options.worker;
    this.cleanup = options.cleanup;
    this.settingsStore = options.settingsStore;
    this.logger = options.logger;
    this.adapterFactory = options.adapterFactory;
    this.envPassword = options.config.adminPassword.trim();
    this.sessionSecret = this.getOrCreateSessionSecret();
  }

  private getOrCreateSessionSecret(): string {
    const existing = this.db.getState(SESSION_SECRET_STATE_KEY);
    if (existing) return existing;
    const secret = crypto.randomBytes(32).toString('hex');
    this.db.setState(SESSION_SECRET_STATE_KEY, secret);
    return secret;
  }

  // ---------------------------------------------------------------------------
  // Auth
  // ---------------------------------------------------------------------------

  isInitialized(): boolean {
    return Boolean(this.envPassword) || Boolean(this.db.getState(ADMIN_HASH_STATE_KEY));
  }

  getAuthStatus(token: string | null): AdminAuthStatusDto {
    return {
      initialized: this.isInitialized(),
      authenticated: token ? this.verifyToken(token) : false,
    };
  }

  setup(rawPassword: unknown): AdminLoginResponseDto {
    if (this.isInitialized()) {
      throw new HttpError(409, '管理员密码已设置，请直接登录');
    }
    const password = this.validateNewPassword(rawPassword);
    this.db.setState(ADMIN_HASH_STATE_KEY, hashPassword(password));
    this.logger.info('admin password initialized from console');
    return this.issueToken();
  }

  login(rawPassword: unknown): AdminLoginResponseDto {
    if (!this.isInitialized()) {
      throw new HttpError(409, '尚未设置管理员密码，请先完成初始化');
    }
    if (typeof rawPassword !== 'string' || rawPassword.length === 0) {
      throw new HttpError(400, '请输入管理员密码');
    }

    let ok = false;
    if (this.envPassword) {
      // ADMIN_PASSWORD takes precedence over any previously initialized database password.
      ok = safeStringEqual(rawPassword, this.envPassword);
    } else {
      const stored = this.db.getState(ADMIN_HASH_STATE_KEY);
      if (stored) ok = verifyPassword(rawPassword, stored);
    }
    if (!ok) {
      throw new HttpError(401, '管理员密码错误');
    }
    return this.issueToken();
  }

  private validateNewPassword(rawPassword: unknown): string {
    if (typeof rawPassword !== 'string' || rawPassword.length === 0) {
      throw new HttpError(400, '请输入管理员密码');
    }
    if (rawPassword.length < PASSWORD_MIN_LENGTH) {
      throw new HttpError(400, `管理员密码至少需要 ${PASSWORD_MIN_LENGTH} 位`);
    }
    if (rawPassword.length > 200) {
      throw new HttpError(400, '管理员密码过长');
    }
    return rawPassword;
  }

  private issueToken(): AdminLoginResponseDto {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const exp = nowSeconds + SESSION_TTL_SECONDS;
    const payload: TokenPayload = { sub: 'admin', iat: nowSeconds, exp };
    const payloadPart = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const signature = crypto
      .createHmac('sha256', this.sessionSecret)
      .update(payloadPart)
      .digest('base64url');
    return {
      token: `${payloadPart}.${signature}`,
      expiresAt: new Date(exp * 1000).toISOString(),
    };
  }

  verifyToken(token: string | null | undefined): boolean {
    if (!token) return false;
    const parts = token.split('.');
    if (parts.length !== 2) return false;
    const [payloadPart, signaturePart] = parts;
    if (!payloadPart || !signaturePart) return false;

    try {
      const expected = crypto
        .createHmac('sha256', this.sessionSecret)
        .update(payloadPart)
        .digest();
      const actual = Buffer.from(signaturePart, 'base64url');
      if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
        return false;
      }
      const payload = JSON.parse(
        Buffer.from(payloadPart, 'base64url').toString('utf8'),
      ) as Partial<TokenPayload>;
      if (payload.sub !== 'admin' || typeof payload.exp !== 'number') return false;
      return payload.exp * 1000 > Date.now();
    } catch {
      return false;
    }
  }

  // ---------------------------------------------------------------------------
  // Storage buckets
  // ---------------------------------------------------------------------------

  private toBucketDto(bucket: ManagedBucket): AdminBucketDto {
    const record = this.db.getBucket(bucket.id);
    return {
      id: bucket.id,
      pathName: bucket.pathName,
      localDir: bucket.localDir,
      mock: bucket.config.mock,
      bucket: bucket.config.bucket,
      region: bucket.config.region,
      prefix: bucket.config.prefix,
      mockLatencyMs: bucket.config.mockLatencyMs,
      secretIdSet: Boolean(bucket.config.secretId),
      secretKeySet: Boolean(bucket.config.secretKey),
      secretIdHint: bucket.config.secretId ? maskSecretId(bucket.config.secretId) : '',
      objectCount: this.db.getObjectCount(bucket.id),
      syncing: this.metadata.isSyncing(bucket.id),
      lastSyncAt: record?.lastSyncAt ?? null,
      lastSyncError: record?.lastSyncError ?? null,
      lastDurationMs: record?.lastDurationMs ?? null,
    };
  }

  listBuckets(): AdminBucketsResponseDto {
    return { buckets: this.registry.list().map((bucket) => this.toBucketDto(bucket)) };
  }

  private parseBucketInput(raw: unknown): AdminBucketInputDto {
    if (!raw || typeof raw !== 'object') {
      throw new HttpError(400, '请求体格式无效');
    }
    const body = raw as Record<string, unknown>;
    const pathName = validatePathName(body.pathName);
    if (typeof body.mock !== 'boolean') {
      throw new HttpError(400, 'mock 必须是布尔值');
    }

    const readString = (key: string): string => {
      const value = body[key];
      if (value === undefined || value === null) return '';
      if (typeof value !== 'string') {
        throw new HttpError(400, `${key} 必须是字符串`);
      }
      return value.trim();
    };

    const secretId = readString('secretId');
    const secretKey = readString('secretKey');
    const bucket = readString('bucket');
    const region = readString('region');
    const prefix = readString('prefix');

    const rawLatency = body.mockLatencyMs ?? 0;
    const numericLatency = typeof rawLatency === 'number' ? rawLatency : Number(rawLatency);
    if (!Number.isFinite(numericLatency) || numericLatency < 0 || numericLatency > 10_000) {
      throw new HttpError(400, '模拟延迟需在 0~10000 毫秒之间');
    }

    return {
      pathName,
      mock: body.mock,
      secretId,
      secretKey,
      bucket,
      region,
      prefix,
      mockLatencyMs: Math.round(numericLatency),
    };
  }

  private buildBucketConfig(
    input: AdminBucketInputDto,
    existing?: ManagedBucket,
  ): CosConfig {
    const config: CosConfig = {
      mock: input.mock,
      secretId: input.secretId || existing?.config.secretId || '',
      secretKey: input.secretKey || existing?.config.secretKey || '',
      bucket: input.bucket,
      region: input.region,
      prefix: normalizeBucketPrefix(input.prefix),
      mockLatencyMs: input.mockLatencyMs,
    };

    if (!config.mock) {
      const missing: string[] = [];
      if (!config.secretId) missing.push('SecretId');
      if (!config.secretKey) missing.push('SecretKey');
      if (!config.bucket) missing.push('Bucket');
      if (!config.region) missing.push('Region');
      if (missing.length > 0) {
        throw new HttpError(400, `请填写：${missing.join('、')}`);
      }
    }
    return config;
  }

  private createAdapterOrThrow(config: CosConfig): CosAdapter {
    try {
      return this.adapterFactory(config);
    } catch (error) {
      throw new HttpError(400, errorMessage(error));
    }
  }

  private ensureBucketDirectory(pathName: string): string {
    const localDir = bucketLocalDir(pathName);
    const absolute = resolveInside(this.config.dataDir, localDir);
    if (!absolute) throw new HttpError(500, '本地缓存路径无效');
    try {
      fs.mkdirSync(absolute, { recursive: true });
    } catch (error) {
      throw new HttpError(500, `无法创建本地文件夹 files/${pathName}：${errorMessage(error)}`);
    }
    return localDir;
  }

  async testBucket(raw: unknown): Promise<AdminBucketTestResponseDto> {
    let existing: ManagedBucket | undefined;
    if (raw && typeof raw === 'object') {
      const rawId = (raw as Record<string, unknown>).id;
      if (rawId !== undefined && rawId !== null && rawId !== '') {
        try {
          existing = this.registry.get(parseIdValue(rawId));
        } catch {
          existing = undefined;
        }
      }
    }

    let config: CosConfig;
    try {
      const input = this.parseBucketInput(raw);
      config = this.buildBucketConfig(input, existing);
    } catch (error) {
      return { ok: false, message: errorMessage(error) };
    }

    try {
      const adapter = this.createAdapterOrThrow(config);
      const result = await withTimeout(
        adapter.probe(),
        PROBE_TIMEOUT_MS,
        '连接测试超时（15 秒）',
      );
      return { ok: true, message: result.message };
    } catch (error) {
      return { ok: false, message: errorMessage(error) };
    }
  }

  async addBucket(raw: unknown): Promise<AdminBucketSaveResponseDto> {
    const input = this.parseBucketInput(raw);
    if (this.registry.isPathNameTaken(input.pathName) || this.db.getBucketByPathName(input.pathName)) {
      throw new HttpError(409, `路径名称「${input.pathName}」已被使用`);
    }
    const config = this.buildBucketConfig(input);
    const adapter = this.createAdapterOrThrow(config);
    const localDir = this.ensureBucketDirectory(input.pathName);

    const now = new Date().toISOString();
    const record = this.db.insertBucket({
      pathName: input.pathName,
      configJson: JSON.stringify(config),
      now,
    });
    const managed: ManagedBucket = {
      id: record.id,
      pathName: input.pathName,
      config,
      adapter,
      localDir,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    };
    this.registry.add(managed);

    this.logger.info(
      { bucketId: managed.id, pathName: managed.pathName, mock: config.mock, bucket: config.mock ? null : config.bucket },
      'storage bucket added from admin console',
    );
    void this.metadata.syncBucketById(managed.id);

    return {
      bucket: this.toBucketDto(managed),
      message: `存储桶「${managed.pathName}」已添加，正在后台同步元数据`,
    };
  }

  async updateBucket(rawId: unknown, raw: unknown): Promise<AdminBucketSaveResponseDto> {
    const id = parseIdValue(rawId);
    const existing = this.registry.get(id);
    if (!existing) {
      throw new HttpError(404, '存储桶不存在或已被删除');
    }

    const input = this.parseBucketInput(raw);
    if (this.registry.isPathNameTaken(input.pathName, id)) {
      throw new HttpError(409, `路径名称「${input.pathName}」已被使用`);
    }
    const config = this.buildBucketConfig(input, existing);
    const adapter = this.createAdapterOrThrow(config);

    const pathNameChanged = existing.pathName !== input.pathName;
    const sourceChanged = sourceSignature(existing.config) !== sourceSignature(config);
    const needsPause = pathNameChanged || sourceChanged;

    if (needsPause) {
      await this.worker.stop();
      await this.metadata.stop();
    }

    const filesRoot = path.join(this.config.dataDir, 'files');
    let folderRenamed = false;
    let dbUpdated = false;

    try {
      if (pathNameChanged) {
        const oldDir = path.join(filesRoot, existing.pathName);
        const newDir = path.join(filesRoot, input.pathName);
        if (fs.existsSync(oldDir)) {
          if (fs.existsSync(newDir)) {
            throw new HttpError(
              409,
              `目标本地文件夹 files/${input.pathName} 已存在，请更换路径名称或先处理该文件夹`,
            );
          }
          await fs.promises.mkdir(filesRoot, { recursive: true });
          await fs.promises.rename(oldDir, newDir);
          folderRenamed = true;
        } else {
          await fs.promises.mkdir(newDir, { recursive: true });
        }
      } else {
        await fs.promises.mkdir(path.join(filesRoot, input.pathName), { recursive: true });
      }

      const now = new Date().toISOString();
      this.db.updateBucket(id, {
        pathName: input.pathName,
        configJson: JSON.stringify(config),
        updatedAt: now,
        oldPathName: existing.pathName,
      });
      dbUpdated = true;

      if (sourceChanged) {
        this.db.clearBucketData(id);
        this.db.resetBucketSync(id);
        await this.clearBucketDirectory(input.pathName);
      }

      const record = this.db.getBucket(id);
      const managed: ManagedBucket = {
        id,
        pathName: input.pathName,
        config,
        adapter,
        localDir: bucketLocalDir(input.pathName),
        createdAt: existing.createdAt,
        updatedAt: record?.updatedAt ?? now,
      };
      this.registry.update(managed);

      if (needsPause) {
        this.metadata.start();
        this.worker.start();
      } else {
        void this.metadata.syncBucketById(id);
      }

      this.logger.info(
        {
          bucketId: id,
          pathName: input.pathName,
          pathNameChanged,
          sourceChanged,
          mock: config.mock,
          bucket: config.mock ? null : config.bucket,
        },
        'storage bucket updated from admin console',
      );

      const messages = ['存储桶配置已更新'];
      if (pathNameChanged) messages.push(`本地目录已调整为 files/${input.pathName}`);
      if (sourceChanged) messages.push('数据源已变更，旧元数据与缓存已清空并重新同步');

      return {
        bucket: this.toBucketDto(managed),
        cacheCleared: sourceChanged,
        message: messages.join('，'),
      };
    } catch (error) {
      if (folderRenamed && !dbUpdated) {
        try {
          await fs.promises.rename(
            path.join(filesRoot, input.pathName),
            path.join(filesRoot, existing.pathName),
          );
        } catch {
          // Best-effort rollback; leave the folder in place if it cannot be moved back.
        }
      }
      if (needsPause) {
        this.metadata.start();
        this.worker.start();
      }
      throw error;
    }
  }

  async deleteBucket(rawId: unknown): Promise<AdminBucketDeleteResponseDto> {
    const id = parseIdValue(rawId);
    const existing = this.registry.get(id);
    if (!existing) {
      throw new HttpError(404, '存储桶不存在或已被删除');
    }

    await this.worker.stop();
    await this.metadata.stop();
    try {
      this.db.deleteBucket(id);
      this.registry.remove(id);
      await this.removeBucketDirectory(existing.pathName);
      this.logger.info(
        { bucketId: id, pathName: existing.pathName },
        'storage bucket deleted from admin console',
      );
      return { message: `存储桶「${existing.pathName}」已删除` };
    } finally {
      this.metadata.start();
      this.worker.start();
    }
  }

  private async clearBucketDirectory(pathName: string): Promise<void> {
    const absolute = resolveInside(this.config.dataDir, bucketLocalDir(pathName));
    if (!absolute) return;
    try {
      const entries = await fs.promises.readdir(absolute);
      for (const entry of entries) {
        try {
          await fs.promises.rm(path.join(absolute, entry), { recursive: true, force: true });
        } catch (error) {
          this.logger.warn(
            { err: error, pathName, entry },
            'failed to delete cached file while switching bucket source',
          );
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.logger.warn({ err: error, pathName }, 'failed to clear bucket cache directory');
      }
    }
  }

  private async removeBucketDirectory(pathName: string): Promise<void> {
    const absolute = resolveInside(this.config.dataDir, bucketLocalDir(pathName));
    if (!absolute) return;
    try {
      await fs.promises.rm(absolute, { recursive: true, force: true });
    } catch (error) {
      this.logger.warn({ err: error, pathName }, 'failed to remove bucket cache directory');
    }
  }

  // ---------------------------------------------------------------------------
  // Runtime settings
  // ---------------------------------------------------------------------------

  getSettings(): RuntimeSettingsDto {
    return this.settingsStore.get();
  }

  updateSettings(raw: unknown): RuntimeSettingsDto {
    const next = validateRuntimeSettingsInput(raw);
    const previous = this.settingsStore.get();
    const saved = this.settingsStore.update(this.db, next);

    if (saved.metadataIntervalMs !== previous.metadataIntervalMs) {
      this.metadata.reschedule();
    }
    if (
      saved.cleanupIntervalMs !== previous.cleanupIntervalMs ||
      saved.cacheTtlDays !== previous.cacheTtlDays
    ) {
      this.cleanup.reschedule();
    }
    if (
      saved.syncConcurrency !== previous.syncConcurrency ||
      saved.syncEnabled !== previous.syncEnabled
    ) {
      this.worker.notify();
    }

    this.logger.info(
      {
        syncEnabled: saved.syncEnabled,
        metadataIntervalMs: saved.metadataIntervalMs,
        syncConcurrency: saved.syncConcurrency,
        cacheTtlDays: saved.cacheTtlDays,
        cleanupIntervalMs: saved.cleanupIntervalMs,
      },
      'runtime settings updated from admin console',
    );
    return saved;
  }
}
