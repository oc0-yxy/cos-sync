import type { RuntimeSettingsDto } from '../../shared/types.js';
import type { AppDatabase } from './db.js';
import { HttpError } from './utils.js';

export const RUNTIME_SETTINGS_STATE_KEY = 'runtime_settings';

export const DEFAULT_RUNTIME_SETTINGS: RuntimeSettingsDto = {
  syncEnabled: true,
  metadataIntervalMs: 15_000,
  syncConcurrency: 3,
  cacheTtlDays: 7,
  cleanupIntervalMs: 3_600_000,
  partThresholdMb: 64,
  partSizeMb: 32,
  partConcurrency: 8,
};

interface Limit {
  label: string;
  min: number;
  max: number;
}

type IntegerSettingKey = Exclude<keyof RuntimeSettingsDto, 'syncEnabled'>;

const LIMITS: Record<IntegerSettingKey, Limit> = {
  metadataIntervalMs: {
    label: '元数据同步间隔',
    min: 5_000,
    max: 3_600_000,
  },
  syncConcurrency: {
    label: '同步并发数',
    min: 1,
    max: 16,
  },
  cacheTtlDays: {
    label: '缓存保留天数',
    min: 1,
    max: 3_650,
  },
  cleanupIntervalMs: {
    label: '自动清理间隔',
    min: 60_000,
    max: 604_800_000,
  },
  partThresholdMb: {
    label: '分片阈值',
    min: 1,
    max: 102_400,
  },
  partSizeMb: {
    label: '分片大小',
    min: 1,
    max: 1_024,
  },
  partConcurrency: {
    label: '单任务分片并发数',
    min: 1,
    max: 16,
  },
};

function coerceStoredInt(value: unknown, key: IntegerSettingKey): number {
  const limit = LIMITS[key];
  const fallback = DEFAULT_RUNTIME_SETTINGS[key];
  const numeric = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.min(limit.max, Math.max(limit.min, Math.round(numeric)));
}

export function loadRuntimeSettings(db: AppDatabase): RuntimeSettingsDto {
  const raw = db.getState(RUNTIME_SETTINGS_STATE_KEY);
  if (!raw) return { ...DEFAULT_RUNTIME_SETTINGS };
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return {
      syncEnabled: typeof parsed.syncEnabled === 'boolean' ? parsed.syncEnabled : true,
      metadataIntervalMs: coerceStoredInt(parsed.metadataIntervalMs, 'metadataIntervalMs'),
      syncConcurrency: coerceStoredInt(parsed.syncConcurrency, 'syncConcurrency'),
      cacheTtlDays: coerceStoredInt(parsed.cacheTtlDays, 'cacheTtlDays'),
      cleanupIntervalMs: coerceStoredInt(parsed.cleanupIntervalMs, 'cleanupIntervalMs'),
      partThresholdMb: coerceStoredInt(parsed.partThresholdMb, 'partThresholdMb'),
      partSizeMb: coerceStoredInt(parsed.partSizeMb, 'partSizeMb'),
      partConcurrency: coerceStoredInt(parsed.partConcurrency, 'partConcurrency'),
    };
  } catch {
    return { ...DEFAULT_RUNTIME_SETTINGS };
  }
}

export function validateRuntimeSettingsInput(raw: unknown): RuntimeSettingsDto {
  if (!raw || typeof raw !== 'object') {
    throw new HttpError(400, '请求体格式无效');
  }
  const body = raw as Record<string, unknown>;

  const read = (key: IntegerSettingKey): number => {
    const limit = LIMITS[key];
    const value = body[key];
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new HttpError(400, `${limit.label}必须是数字`);
    }
    if (!Number.isInteger(value)) {
      throw new HttpError(400, `${limit.label}必须是整数`);
    }
    if (value < limit.min || value > limit.max) {
      throw new HttpError(400, `${limit.label}需在 ${limit.min}~${limit.max} 之间`);
    }
    return value;
  };

  const rawSyncEnabled = body.syncEnabled;
  if (rawSyncEnabled !== undefined && typeof rawSyncEnabled !== 'boolean') {
    throw new HttpError(400, '同步功能开关必须是布尔值');
  }

  return {
    syncEnabled: rawSyncEnabled ?? true,
    metadataIntervalMs: read('metadataIntervalMs'),
    syncConcurrency: read('syncConcurrency'),
    cacheTtlDays: read('cacheTtlDays'),
    cleanupIntervalMs: read('cleanupIntervalMs'),
    partThresholdMb: read('partThresholdMb'),
    partSizeMb: read('partSizeMb'),
    partConcurrency: read('partConcurrency'),
  };
}

export class RuntimeSettingsStore {
  private current: RuntimeSettingsDto;

  constructor(db: AppDatabase, initialOverrides?: Partial<RuntimeSettingsDto>) {
    this.current = { ...loadRuntimeSettings(db), ...initialOverrides };
  }

  get(): RuntimeSettingsDto {
    return { ...this.current };
  }

  update(db: AppDatabase, next: RuntimeSettingsDto): RuntimeSettingsDto {
    this.current = {
      syncEnabled: next.syncEnabled,
      metadataIntervalMs: next.metadataIntervalMs,
      syncConcurrency: next.syncConcurrency,
      cacheTtlDays: next.cacheTtlDays,
      cleanupIntervalMs: next.cleanupIntervalMs,
      partThresholdMb: next.partThresholdMb,
      partSizeMb: next.partSizeMb,
      partConcurrency: next.partConcurrency,
    };
    db.setState(RUNTIME_SETTINGS_STATE_KEY, JSON.stringify(this.current));
    return this.get();
  }
}
