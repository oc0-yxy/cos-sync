import crypto from 'node:crypto';
import type { FastifyBaseLogger, FastifyReply, FastifyRequest } from 'fastify';
import type {
  SiteAuthLoginResponseDto,
  SiteAuthStatusDto,
} from '../../shared/types.js';
import { hashPassword, verifyPassword } from './admin.js';
import type { AppDatabase } from './db.js';
import { HttpError } from './utils.js';

const SITE_PASSWORD_HASH_KEY = 'site_password_hash';
const SITE_SESSION_SECRET_KEY = 'site_session_secret';
const SITE_COOKIE_NAME = 'cos_site_session';
const SITE_SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;
const SITE_PASSWORD_MIN_LENGTH = 6;
const SITE_PASSWORD_MAX_LENGTH = 128;
const LOGIN_WINDOW_MS = 10 * 60 * 1000;
const LOGIN_BLOCK_MS = 5 * 60 * 1000;
const LOGIN_MAX_FAILURES = 8;

interface SessionPayload {
  sub: 'site';
  iat: number;
  exp: number;
}

interface LoginFailureState {
  count: number;
  firstAt: number;
  blockedUntil: number;
}

export interface SiteAccessServiceOptions {
  db: AppDatabase;
  logger: FastifyBaseLogger;
}

export function parseCookie(header: string | undefined, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index === -1) continue;
    if (part.slice(0, index).trim() !== name) continue;
    const raw = part.slice(index + 1).trim();
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }
  return null;
}

/**
 * Separate access password for the public homepage and its download APIs.
 * When enabled, visitors must log in and receive an HttpOnly signed cookie.
 */
export class SiteAccessService {
  private readonly db: AppDatabase;
  private readonly logger: FastifyBaseLogger;
  private readonly loginFailures = new Map<string, LoginFailureState>();

  constructor(options: SiteAccessServiceOptions) {
    this.db = options.db;
    this.logger = options.logger;
  }

  private getStoredHash(): string | null {
    const value = this.db.getState(SITE_PASSWORD_HASH_KEY);
    return value ? value : null;
  }

  private getOrCreateSecret(): string {
    const existing = this.db.getState(SITE_SESSION_SECRET_KEY);
    if (existing) return existing;
    const secret = crypto.randomBytes(32).toString('hex');
    this.db.setState(SITE_SESSION_SECRET_KEY, secret);
    return secret;
  }

  private rotateSessionSecret(): void {
    const secret = crypto.randomBytes(32).toString('hex');
    this.db.setState(SITE_SESSION_SECRET_KEY, secret);
  }

  isEnabled(): boolean {
    return this.getStoredHash() !== null;
  }

  getStatus(request: FastifyRequest): SiteAuthStatusDto {
    const enabled = this.isEnabled();
    return {
      enabled,
      authenticated: !enabled || this.verifyRequest(request),
    };
  }

  verifyRequest(request: FastifyRequest): boolean {
    if (!this.isEnabled()) return true;
    const token = parseCookie(request.headers.cookie, SITE_COOKIE_NAME);
    if (!token) return false;
    return this.verifySessionToken(token);
  }

  login(
    rawPassword: unknown,
    request: FastifyRequest,
    reply: FastifyReply,
  ): SiteAuthLoginResponseDto {
    const stored = this.getStoredHash();
    if (!stored) {
      throw new HttpError(400, '尚未开启主页访问密码');
    }

    const ip = request.ip || 'unknown';
    this.assertNotBlocked(ip);

    if (typeof rawPassword !== 'string' || rawPassword.length === 0) {
      this.registerFailure(ip);
      throw new HttpError(401, '访问密码错误');
    }
    if (!verifyPassword(rawPassword, stored)) {
      this.registerFailure(ip);
      throw new HttpError(401, '访问密码错误');
    }

    this.loginFailures.delete(ip);
    const secret = this.getOrCreateSecret();
    const now = Date.now();
    const { token, expiresAt } = this.createSessionToken(now, secret);
    this.setSessionCookie(reply, token, SITE_SESSION_TTL_SECONDS, request.protocol === 'https');
    return { authenticated: true, expiresAt };
  }

  logout(request: FastifyRequest, reply: FastifyReply): void {
    this.setSessionCookie(reply, '', 0, request.protocol === 'https');
  }

  setPassword(rawPassword: unknown): void {
    if (typeof rawPassword !== 'string') {
      throw new HttpError(400, '访问密码必须是字符串');
    }
    if (rawPassword.length < SITE_PASSWORD_MIN_LENGTH) {
      throw new HttpError(400, `访问密码至少需要 ${SITE_PASSWORD_MIN_LENGTH} 位`);
    }
    if (rawPassword.length > SITE_PASSWORD_MAX_LENGTH) {
      throw new HttpError(400, `访问密码不能超过 ${SITE_PASSWORD_MAX_LENGTH} 位`);
    }
    if (!rawPassword.trim()) {
      throw new HttpError(400, '访问密码不能全部为空格');
    }
    this.db.setState(SITE_PASSWORD_HASH_KEY, hashPassword(rawPassword));
    this.rotateSessionSecret();
    this.loginFailures.clear();
    this.logger.info('homepage access password updated from admin console');
  }

  clearPassword(): void {
    this.db.setState(SITE_PASSWORD_HASH_KEY, '');
    this.rotateSessionSecret();
    this.loginFailures.clear();
    this.logger.info('homepage access password disabled from admin console');
  }

  private createSessionToken(
    nowMs: number,
    secret: string,
  ): { token: string; expiresAt: string } {
    const iat = Math.floor(nowMs / 1000);
    const exp = iat + SITE_SESSION_TTL_SECONDS;
    const payload: SessionPayload = { sub: 'site', iat, exp };
    const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const signature = crypto.createHmac('sha256', secret).update(encoded).digest('base64url');
    return {
      token: `${encoded}.${signature}`,
      expiresAt: new Date(exp * 1000).toISOString(),
    };
  }

  private verifySessionToken(token: string): boolean {
    const parts = token.split('.');
    if (parts.length !== 2) return false;
    const [encoded, signature] = parts;
    if (!encoded || !signature) return false;
    const secret = this.db.getState(SITE_SESSION_SECRET_KEY);
    if (!secret) return false;
    const expected = crypto.createHmac('sha256', secret).update(encoded).digest('base64url');
    const actualBuffer = Buffer.from(signature);
    const expectedBuffer = Buffer.from(expected);
    if (
      actualBuffer.length !== expectedBuffer.length ||
      !crypto.timingSafeEqual(actualBuffer, expectedBuffer)
    ) {
      return false;
    }
    try {
      const payload = JSON.parse(
        Buffer.from(encoded, 'base64url').toString('utf8'),
      ) as Partial<SessionPayload>;
      return (
        payload.sub === 'site' &&
        typeof payload.exp === 'number' &&
        payload.exp * 1000 > Date.now()
      );
    } catch {
      return false;
    }
  }

  private setSessionCookie(
    reply: FastifyReply,
    token: string,
    maxAgeSeconds: number,
    secure: boolean,
  ): void {
    const parts = [
      `${SITE_COOKIE_NAME}=${encodeURIComponent(token)}`,
      'Path=/',
      'HttpOnly',
      'SameSite=Lax',
      `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
    ];
    if (secure) parts.push('Secure');
    reply.header('Set-Cookie', parts.join('; '));
  }

  private assertNotBlocked(ip: string): void {
    const entry = this.loginFailures.get(ip);
    if (!entry) return;
    const now = Date.now();
    if (entry.blockedUntil > now) {
      const waitSeconds = Math.ceil((entry.blockedUntil - now) / 1000);
      throw new HttpError(429, `访问密码尝试次数过多，请 ${waitSeconds} 秒后重试`);
    }
    if (entry.blockedUntil > 0 || now - entry.firstAt > LOGIN_WINDOW_MS) {
      this.loginFailures.delete(ip);
    }
  }

  private registerFailure(ip: string): void {
    const now = Date.now();
    const existing = this.loginFailures.get(ip);
    const entry =
      existing && now - existing.firstAt <= LOGIN_WINDOW_MS
        ? existing
        : { count: 0, firstAt: now, blockedUntil: 0 };
    entry.count += 1;
    if (entry.count >= LOGIN_MAX_FAILURES) {
      entry.count = 0;
      entry.firstAt = now;
      entry.blockedUntil = now + LOGIN_BLOCK_MS;
    }
    this.loginFailures.set(ip, entry);

    if (this.loginFailures.size > 5000) {
      for (const [key, value] of this.loginFailures) {
        if (value.blockedUntil <= now && now - value.firstAt > LOGIN_WINDOW_MS) {
          this.loginFailures.delete(key);
        }
      }
    }
  }
}
