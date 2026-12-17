import path from 'node:path';
import dotenv from 'dotenv';

dotenv.config({ quiet: true });

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

/** COS connection settings. Managed in the admin console and stored in SQLite. */
export interface CosConfig {
  mock: boolean;
  secretId: string;
  secretKey: string;
  bucket: string;
  region: string;
  prefix: string;
  mockLatencyMs: number;
}

/**
 * Process-level configuration. Everything application-specific (COS, metadata
 * sync, cleanup, concurrency) lives in the admin console instead of .env.
 */
export interface AppConfig {
  host: string;
  port: number;
  dataDir: string;
  webDistDir: string;
  adminPassword: string;
  logLevel: string;
}

export function normalizeBucketPrefix(raw: string | undefined): string {
  let prefix = (raw ?? '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
  if (prefix && !prefix.endsWith('/')) {
    prefix += '/';
  }
  return prefix;
}

function parseNumber(
  name: string,
  raw: string | undefined,
  fallback: number,
  options: { min?: number; max?: number; integer?: boolean } = {},
): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw.trim());
  if (!Number.isFinite(value)) {
    throw new ConfigError(`${name} 必须是数字，当前值: ${raw}`);
  }
  if (options.integer && !Number.isInteger(value)) {
    throw new ConfigError(`${name} 必须是整数，当前值: ${raw}`);
  }
  if (options.min !== undefined && value < options.min) {
    throw new ConfigError(`${name} 不能小于 ${options.min}，当前值: ${raw}`);
  }
  if (options.max !== undefined && value > options.max) {
    throw new ConfigError(`${name} 不能大于 ${options.max}，当前值: ${raw}`);
  }
  return value;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  return {
    host: (env.HOST ?? '0.0.0.0').trim() || '0.0.0.0',
    port: parseNumber('PORT', env.PORT, 3000, { min: 1, max: 65535, integer: true }),
    dataDir: path.resolve((env.DATA_DIR ?? 'data').trim() || 'data'),
    webDistDir: path.resolve(
      (env.WEB_DIST_DIR ?? path.join('web', 'dist')).trim() || path.join('web', 'dist'),
    ),
    adminPassword: (env.ADMIN_PASSWORD ?? '').trim(),
    logLevel: (env.LOG_LEVEL ?? 'info').trim() || 'info',
  };
}
