import path from 'node:path';
import crypto from 'node:crypto';
import type { DirectoryRecord } from './types.js';

export class HttpError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  if (error && typeof error === 'object') {
    const record = error as Record<string, unknown>;
    if (typeof record.message === 'string') return record.message;
    if (typeof record.Message === 'string') return record.Message;
    try {
      return JSON.stringify(error);
    } catch {
      return '未知错误';
    }
  }
  return String(error);
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Normalize a browser-supplied directory prefix (relative to the bucket prefix). */
export function normalizeBrowsePrefix(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  let prefix = raw.trim().replace(/\\/g, '/').replace(/^\/+/, '');
  if (prefix && !prefix.endsWith('/')) {
    prefix += '/';
  }
  return prefix;
}

export function escapeLike(input: string): string {
  return input.replace(/[\\%_]/g, (char) => `\\${char}`);
}

export function nameAndParentFromKey(key: string): { name: string; parent: string } {
  const index = key.lastIndexOf('/');
  if (index === -1) return { name: key, parent: '' };
  return { name: key.slice(index + 1), parent: key.slice(0, index) };
}

/** Build all ancestor directories for a set of object keys. */
export function computeDirectories(keys: Iterable<string>): DirectoryRecord[] {
  const directories = new Map<string, DirectoryRecord>();

  for (const key of keys) {
    let parent = nameAndParentFromKey(key).parent;
    while (parent !== '') {
      const index = parent.lastIndexOf('/');
      const name = index === -1 ? parent : parent.slice(index + 1);
      const grandParent = index === -1 ? '' : parent.slice(0, index);
      const directoryPath = `${parent}/`;
      const directoryParent = grandParent === '' ? '' : `${grandParent}/`;
      if (name !== '' && !directories.has(directoryPath)) {
        directories.set(directoryPath, { path: directoryPath, parent: directoryParent, name });
      }
      parent = grandParent;
    }
  }

  return [...directories.values()];
}

/** Resolve a stored relative path and make sure it stays inside baseDir. */
export function resolveInside(baseDir: string, relativePath: string): string | null {
  const base = path.resolve(baseDir);
  const resolved = path.resolve(base, relativePath);
  if (resolved === base || resolved.startsWith(base + path.sep)) {
    return resolved;
  }
  return null;
}

export function stripSurroundingQuotes(value: string | undefined | null): string {
  if (!value) return '';
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

export function normalizeRemoteDate(value: string | undefined | null): string {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toISOString();
}

export function sha256(input: string): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

export interface ParsedRange {
  start: number;
  end: number;
}

export type RangeParseResult =
  | { kind: 'none' }
  | { kind: 'invalid' }
  | { kind: 'range'; start: number; end: number };

/**
 * Parse a single-range HTTP Range header. Multi-range requests are ignored
 * (served as a normal 200 response), which is allowed by RFC 9110.
 */
export function parseRangeHeader(header: string | undefined, size: number): RangeParseResult {
  if (!header) return { kind: 'none' };
  const value = header.trim();
  if (!value.toLowerCase().startsWith('bytes=')) return { kind: 'none' };
  const spec = value.slice(6).trim();
  if (spec.includes(',')) return { kind: 'none' };

  const match = /^(\d*)-(\d*)$/.exec(spec);
  if (!match) return { kind: 'invalid' };
  const [, startRaw, endRaw] = match;
  if (startRaw === '' && endRaw === '') return { kind: 'invalid' };
  if (size <= 0) return { kind: 'invalid' };

  if (startRaw === '') {
    const suffixLength = Number(endRaw);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) return { kind: 'invalid' };
    const start = Math.max(size - suffixLength, 0);
    return { kind: 'range', start, end: size - 1 };
  }

  const start = Number(startRaw);
  if (!Number.isSafeInteger(start) || start < 0 || start >= size) return { kind: 'invalid' };
  let end = endRaw === '' ? size - 1 : Number(endRaw);
  if (!Number.isSafeInteger(end) || end < start) return { kind: 'invalid' };
  end = Math.min(end, size - 1);
  return { kind: 'range', start, end };
}

/** Build an RFC 6266/5987 Content-Disposition header that supports non-ASCII names. */
export function buildContentDisposition(fileName: string): string {
  const fallback = fileName
    .replace(/[^\x20-\x7e]/g, '_')
    .replace(/["\\]/g, '_')
    .trim() || 'download';
  const encoded = encodeURIComponent(fileName).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}
