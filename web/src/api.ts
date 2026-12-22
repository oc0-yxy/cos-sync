import type {
  AdminAuthStatusDto,
  AdminBucketDeleteResponseDto,
  AdminBucketInputDto,
  AdminBucketSaveResponseDto,
  AdminBucketsResponseDto,
  AdminBucketTestRequestDto,
  AdminBucketTestResponseDto,
  AdminLoginResponseDto,
  AdminSitePasswordStatusDto,
  BrowseResponseDto,
  CleanupResponseDto,
  CreateJobsResponseDto,
  DirectLinkResponseDto,
  RuntimeSettingsDto,
  SiteAuthLoginResponseDto,
  SiteAuthStatusDto,
  StatusResponseDto,
} from '@shared/types';

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (init?.body !== undefined && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  let response: Response;
  try {
    response = await fetch(url, { ...init, headers });
  } catch {
    throw new Error('无法连接服务，请检查服务是否正在运行');
  }

  let payload: unknown = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }

  if (!response.ok) {
    const message =
      payload &&
      typeof payload === 'object' &&
      'error' in payload &&
      typeof (payload as { error?: unknown }).error === 'string'
        ? (payload as { error: string }).error
        : `请求失败（HTTP ${response.status}）`;
    throw new ApiError(response.status, message);
  }

  return payload as T;
}

export interface BrowseParams {
  bucketId?: number;
  prefix?: string;
  q?: string;
  page?: number;
  pageSize?: number;
  syncedOnly?: boolean;
}

export function fetchBrowse(params: BrowseParams): Promise<BrowseResponseDto> {
  const search = new URLSearchParams();
  if (params.bucketId !== undefined) {
    search.set('bucketId', String(params.bucketId));
  }
  if (params.syncedOnly) {
    search.set('syncedOnly', '1');
  }
  if (params.q) {
    search.set('q', params.q);
  } else {
    if (params.prefix) search.set('prefix', params.prefix);
    if (params.page) search.set('page', String(params.page));
    if (params.pageSize) search.set('pageSize', String(params.pageSize));
  }
  const query = search.toString();
  return request<BrowseResponseDto>(`/api/browse${query ? `?${query}` : ''}`);
}

export function fetchStatus(): Promise<StatusResponseDto> {
  return request<StatusResponseDto>('/api/status');
}

export function fetchAdminStatus(): Promise<StatusResponseDto> {
  return request<StatusResponseDto>('/api/status', {
    headers: adminHeaders(),
  });
}

export function fetchSiteAuthStatus(): Promise<SiteAuthStatusDto> {
  return request<SiteAuthStatusDto>('/api/site/auth/status');
}

export function loginSite(password: string): Promise<SiteAuthLoginResponseDto> {
  return request<SiteAuthLoginResponseDto>('/api/site/auth/login', {
    method: 'POST',
    body: JSON.stringify({ password }),
  });
}

export function logoutSite(): Promise<{ ok: boolean }> {
  return request<{ ok: boolean }>('/api/site/auth/logout', {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

export function createJobs(
  bucketId: number,
  keys: string[],
): Promise<CreateJobsResponseDto> {
  return request<CreateJobsResponseDto>('/api/jobs', {
    method: 'POST',
    body: JSON.stringify({ bucketId, keys }),
  });
}

export function downloadUrl(jobId: number): string {
  return `/api/download/${jobId}`;
}

export function fetchDirectLink(bucketId: number, key: string): Promise<DirectLinkResponseDto> {
  return request<DirectLinkResponseDto>('/api/direct-link', {
    method: 'POST',
    body: JSON.stringify({ bucketId, key }),
  });
}

// ---------------------------------------------------------------------------
// Admin console APIs
// ---------------------------------------------------------------------------

const ADMIN_TOKEN_KEY = 'cos_admin_token';

export function getStoredAdminToken(): string {
  try {
    return sessionStorage.getItem(ADMIN_TOKEN_KEY) ?? '';
  } catch {
    return '';
  }
}

export function setStoredAdminToken(token: string | null): void {
  try {
    if (token) sessionStorage.setItem(ADMIN_TOKEN_KEY, token);
    else sessionStorage.removeItem(ADMIN_TOKEN_KEY);
  } catch {
    // Storage can be unavailable in restricted browser contexts.
  }
}

function adminHeaders(): Record<string, string> {
  const token = getStoredAdminToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

export function fetchAdminAuthStatus(): Promise<AdminAuthStatusDto> {
  return request<AdminAuthStatusDto>('/api/admin/auth/status', {
    headers: adminHeaders(),
  });
}

export function setupAdmin(password: string): Promise<AdminLoginResponseDto> {
  return request<AdminLoginResponseDto>('/api/admin/auth/setup', {
    method: 'POST',
    body: JSON.stringify({ password }),
  });
}

export function loginAdmin(password: string): Promise<AdminLoginResponseDto> {
  return request<AdminLoginResponseDto>('/api/admin/auth/login', {
    method: 'POST',
    body: JSON.stringify({ password }),
  });
}

export function fetchAdminBuckets(): Promise<AdminBucketsResponseDto> {
  return request<AdminBucketsResponseDto>('/api/admin/buckets', {
    headers: adminHeaders(),
  });
}

export function testAdminBucket(
  payload: AdminBucketTestRequestDto,
): Promise<AdminBucketTestResponseDto> {
  return request<AdminBucketTestResponseDto>('/api/admin/buckets/test', {
    method: 'POST',
    headers: adminHeaders(),
    body: JSON.stringify(payload),
  });
}

export function createAdminBucket(
  payload: AdminBucketInputDto,
): Promise<AdminBucketSaveResponseDto> {
  return request<AdminBucketSaveResponseDto>('/api/admin/buckets', {
    method: 'POST',
    headers: adminHeaders(),
    body: JSON.stringify(payload),
  });
}

export function updateAdminBucket(
  id: number,
  payload: AdminBucketInputDto,
): Promise<AdminBucketSaveResponseDto> {
  return request<AdminBucketSaveResponseDto>(`/api/admin/buckets/${id}`, {
    method: 'PUT',
    headers: adminHeaders(),
    body: JSON.stringify(payload),
  });
}

export function deleteAdminBucket(id: number): Promise<AdminBucketDeleteResponseDto> {
  return request<AdminBucketDeleteResponseDto>(`/api/admin/buckets/${id}`, {
    method: 'DELETE',
    headers: adminHeaders(),
  });
}

export function runAdminCleanup(): Promise<CleanupResponseDto> {
  return request<CleanupResponseDto>('/api/admin/cleanup', {
    method: 'POST',
    headers: adminHeaders(),
    body: JSON.stringify({}),
  });
}

export function fetchAdminSitePassword(): Promise<AdminSitePasswordStatusDto> {
  return request<AdminSitePasswordStatusDto>('/api/admin/site-password', {
    headers: adminHeaders(),
  });
}

export function saveAdminSitePassword(
  password: string,
): Promise<AdminSitePasswordStatusDto> {
  return request<AdminSitePasswordStatusDto>('/api/admin/site-password', {
    method: 'POST',
    headers: adminHeaders(),
    body: JSON.stringify({ password }),
  });
}

export function clearAdminSitePassword(): Promise<AdminSitePasswordStatusDto> {
  return request<AdminSitePasswordStatusDto>('/api/admin/site-password', {
    method: 'DELETE',
    headers: adminHeaders(),
  });
}

export function fetchAdminSettings(): Promise<RuntimeSettingsDto> {
  return request<RuntimeSettingsDto>('/api/admin/settings', {
    headers: adminHeaders(),
  });
}

export function saveAdminSettings(
  payload: RuntimeSettingsDto,
): Promise<RuntimeSettingsDto> {
  return request<RuntimeSettingsDto>('/api/admin/settings', {
    method: 'POST',
    headers: adminHeaders(),
    body: JSON.stringify(payload),
  });
}
