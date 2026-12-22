<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { Toaster, toast } from 'vue-sonner';
import {
  ArrowLeft,
  Check,
  ChevronLeft,
  ChevronRight,
  Clock,
  CloudDownload,
  Copy,
  Download,
  File,
  Folder,
  Inbox,
  LoaderCircle,
  LockKeyhole,
  LogOut,
  RefreshCw,
  RotateCw,
  Search,
  Settings,
  TriangleExclamationPoint,
  X,
} from '@lucide/vue';
import type {
  BrowseResponseDto,
  BucketSummaryDto,
  DirectoryDto,
  FileDto,
  JobDto,
  MetaStatusDto,
  StatusResponseDto,
} from '@shared/types';
import BrandLogo from '@/components/BrandLogo.vue';
import Button from '@/components/ui/Button.vue';
import Input from '@/components/ui/Input.vue';
import Progress from '@/components/ui/Progress.vue';
import Table from '@/components/ui/Table.vue';
import TableBody from '@/components/ui/TableBody.vue';
import TableCell from '@/components/ui/TableCell.vue';
import TableHead from '@/components/ui/TableHead.vue';
import TableHeader from '@/components/ui/TableHeader.vue';
import TableRow from '@/components/ui/TableRow.vue';
import {
  ApiError,
  createJobs,
  downloadUrl,
  fetchBrowse,
  fetchDirectLink,
  fetchSiteAuthStatus,
  fetchStatus,
  loginSite,
  logoutSite,
} from '../api';
import {
  formatBytes,
  formatClock,
  formatDateTime,
  formatInterval,
} from '../format';

const PAGE_SIZE = 100;

const router = useRouter();
const currentBucketId = ref<number | null>(null);
const prefix = ref('');
const committedQuery = ref('');
const searchInput = ref('');
const page = ref(1);
const syncedOnly = ref(false);

const browsing = ref<BrowseResponseDto | null>(null);
const status = ref<StatusResponseDto | null>(null);
const loading = ref(false);
const browseError = ref('');

const siteAuthLoading = ref(true);
const siteAuthLoadError = ref('');
const sitePasswordEnabled = ref(false);
const siteAuthenticated = ref(false);
const siteLoginPassword = ref('');
const siteLoginError = ref('');
const siteLoginSubmitting = ref(false);

const selected = reactive(new Set<string>());
const creatingKeys = reactive(new Set<string>());
const copiedJobId = ref<number | null>(null);
let copiedResetTimer: number | undefined;
const directPendingKeys = reactive(new Set<string>());
const copiedDirectKey = ref<string | null>(null);
let copiedDirectTimer: number | undefined;

let fastTimer: number | undefined;
let slowTimer: number | undefined;
let lastMetaSignature = '';

const buckets = computed<BucketSummaryDto[]>(() => browsing.value?.buckets ?? []);
const currentBucket = computed<BucketSummaryDto | null>(() => browsing.value?.bucket ?? null);
const isBucketsMode = computed(() => browsing.value?.mode === 'buckets');
const isSearch = computed(() => browsing.value?.mode === 'search');
const isSyncedMode = computed(() => browsing.value?.mode === 'synced');
const files = computed<FileDto[]>(() => browsing.value?.files ?? []);
const directories = computed<DirectoryDto[]>(() => browsing.value?.directories ?? []);
const meta = computed<MetaStatusDto | null>(
  () => status.value?.meta ?? browsing.value?.meta ?? null,
);
const cache = computed(() => status.value?.cache ?? null);
const activeJobCount = computed(() => status.value?.activeJobCount ?? 0);
const syncEnabled = computed(() => meta.value?.syncEnabled ?? true);
const showSelection = computed(() => syncEnabled.value && !isSyncedMode.value);

const activeJobsVisible = computed(() =>
  files.value.some(
    (file) =>
      file.job !== null && (file.job.status === 'queued' || file.job.status === 'running'),
  ),
);

const selectedCount = computed(() => selected.size);
const allSelected = computed(
  () => files.value.length > 0 && files.value.every((file) => selected.has(file.key)),
);
const someSelected = computed(
  () => !allSelected.value && files.value.some((file) => selected.has(file.key)),
);
const syncingSelection = computed(() => {
  if (selected.size === 0) return false;
  for (const key of selected) {
    if (!creatingKeys.has(key)) return false;
  }
  return true;
});

const breadcrumbs = computed<Array<{ label: string; prefix: string; root?: boolean }>>(() => {
  if (isBucketsMode.value) return [];
  const items: Array<{ label: string; prefix: string; root?: boolean }> = [
    { label: '全部存储桶', prefix: '', root: true },
  ];
  if (!currentBucket.value) return items;
  items.push({ label: currentBucket.value.pathName, prefix: '' });
  if (!prefix.value) return items;

  const segments = prefix.value.slice(0, -1).split('/');
  let accumulated = '';
  for (const segment of segments) {
    accumulated += `${segment}/`;
    items.push({ label: segment, prefix: accumulated });
  }
  return items;
});

const totalPages = computed(() => {
  if (!browsing.value || isBucketsMode.value || isSearch.value) return 1;
  if (isSyncedMode.value && browsing.value.query) return 1;
  return Math.max(1, Math.ceil(browsing.value.totalFiles / browsing.value.pageSize));
});

const metaTooltip = computed(() => {
  const current = meta.value;
  if (!current) return '尚未获取元数据同步状态';
  if (!current.configured) return '尚未配置存储桶\n请前往管理控制台完成配置';
  const lines = [
    `存储桶数量：${current.bucketCount}`,
    `元数据同步间隔：${formatInterval(current.intervalMs)}`,
    `本地元数据：${current.objectCount} 个文件 / ${current.directoryCount} 个目录`,
  ];
  if (current.lastSyncAt) {
    lines.push(`上次同步：${formatDateTime(current.lastSyncAt)}`);
  }
  if (current.lastSyncError) {
    lines.push(`上次错误：${current.lastSyncError}`);
  }
  return lines.join('\n');
});

const headerSyncState = computed<'unconfigured' | 'error' | 'syncing' | 'idle'>(() => {
  if (meta.value && !meta.value.configured) return 'unconfigured';
  if (meta.value?.syncing) return 'syncing';
  if (meta.value?.lastSyncError) return 'error';
  return 'idle';
});

const emptyStateText = computed(() => {
  if (meta.value && !meta.value.configured) return '尚未配置存储桶，请前往管理控制台添加';
  if (isSyncedMode.value) {
    if (committedQuery.value) return `未找到匹配“${committedQuery.value}”的已同步文件`;
    return prefix.value === '' ? '该存储桶暂无已同步文件' : '该目录暂无已同步文件';
  }
  if (isSearch.value) return `未找到匹配“${committedQuery.value}”的文件`;
  if (isBucketsMode.value) {
    if (syncedOnly.value) return '暂无已同步文件';
    return meta.value?.lastSyncAt ? '暂无存储桶' : '等待首次元数据同步…';
  }
  if (currentBucket.value && !currentBucket.value.lastSyncAt) {
    return currentBucket.value.syncing
      ? '正在首次同步该存储桶元数据，请稍候…'
      : currentBucket.value.lastSyncError
        ? '首次元数据同步失败，正在等待重试…'
        : '等待首次元数据同步…';
  }
  return '当前目录为空';
});

function errorText(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return '操作失败，请稍后重试';
}

function showToast(message: string, type: 'success' | 'error' | 'info' = 'info'): void {
  if (type === 'success') toast.success(message);
  else if (type === 'error') toast.error(message);
  else toast.info(message);
}

function statusLabel(job: JobDto | null): string {
  if (!job) return '未同步';
  switch (job.status) {
    case 'queued':
      return '排队中';
    case 'running':
      return '同步中';
    case 'ready':
      return '已就绪';
    case 'failed':
      return '同步失败';
  }
}

function statusDotClass(job: JobDto | null): string {
  if (!job) return 'bg-muted-foreground/40';
  switch (job.status) {
    case 'queued':
      return 'bg-amber-500';
    case 'running':
      return 'animate-pulse bg-sky-500';
    case 'ready':
      return 'bg-emerald-500';
    case 'failed':
      return 'bg-destructive';
  }
}

function statusTextClass(job: JobDto | null): string {
  if (!job) return 'text-muted-foreground';
  if (job.status === 'failed') return 'text-destructive';
  return 'text-foreground';
}

function bucketSyncDotClass(bucket: BucketSummaryDto): string {
  if (bucket.syncing) return 'animate-pulse bg-sky-500';
  if (bucket.lastSyncError) return 'bg-destructive';
  if (bucket.lastSyncAt) return 'bg-emerald-500';
  return 'bg-muted-foreground/40';
}

function bucketSyncTextClass(bucket: BucketSummaryDto): string {
  return bucket.lastSyncError ? 'text-destructive' : 'text-foreground';
}

function bucketSyncLabel(bucket: BucketSummaryDto): string {
  if (bucket.syncing) return '同步中';
  if (bucket.lastSyncError) return '同步失败';
  if (bucket.lastSyncAt) return `已同步 ${formatClock(bucket.lastSyncAt)}`;
  return '等待同步';
}

function progressPercent(job: JobDto): number {
  if (!job.totalSize) return job.status === 'ready' ? 100 : 0;
  return Math.max(0, Math.min(100, Math.round((job.bytesDone / job.totalSize) * 100)));
}

function parentPath(key: string): string {
  const index = key.lastIndexOf('/');
  return index === -1 ? '根目录' : key.slice(0, index);
}

function syncedFileLocation(file: FileDto): string {
  const directory = parentPath(file.key);
  const dirLabel = directory === '根目录' ? '' : directory;
  if (currentBucket.value) return dirLabel || '根目录';
  return [file.bucketPathName, dirLabel].filter(Boolean).join(' / ') || '根目录';
}

function metaSignatureOf(value: MetaStatusDto | null | undefined): string {
  if (!value) return '';
  return `${value.configured}:${value.bucketCount}:${value.syncEnabled}:${value.lastSyncAt ?? ''}:${value.lastSyncError ?? ''}`;
}

function toggleSelect(key: string): void {
  if (selected.has(key)) selected.delete(key);
  else selected.add(key);
}

function toggleSelectAll(): void {
  if (allSelected.value) {
    for (const file of files.value) selected.delete(file.key);
  } else {
    for (const file of files.value) selected.add(file.key);
  }
}

function pruneSelection(visibleFiles: FileDto[]): void {
  const visibleKeys = new Set(visibleFiles.map((file) => file.key));
  for (const key of [...selected]) {
    if (!visibleKeys.has(key)) selected.delete(key);
  }
}

function resetSelectionAndPage(): void {
  page.value = 1;
  selected.clear();
}

function resetSiteData(): void {
  browsing.value = null;
  status.value = null;
  loading.value = false;
  browseError.value = '';
  selected.clear();
  creatingKeys.clear();
  directPendingKeys.clear();
  copiedJobId.value = null;
  copiedDirectKey.value = null;
  lastMetaSignature = '';
}

function handleSiteUnauthorized(error: unknown): boolean {
  if (error instanceof ApiError && error.status === 401) {
    resetSiteData();
    sitePasswordEnabled.value = true;
    siteAuthenticated.value = false;
    siteLoginPassword.value = '';
    siteLoginError.value = '';
    return true;
  }
  return false;
}

async function loadBrowse(options: { silent?: boolean } = {}): Promise<void> {
  const silent = options.silent === true;
  if (!silent) {
    loading.value = true;
    browseError.value = '';
  }

  try {
    const query = committedQuery.value.trim();
    const bucketId = currentBucketId.value;
    const syncedFilterActive = syncEnabled.value && syncedOnly.value;
    let response: BrowseResponseDto;

    if (bucketId === null) {
      response = await fetchBrowse(syncedFilterActive ? { syncedOnly: true } : {});
    } else if (query) {
      response = await fetchBrowse({
        bucketId,
        q: query,
        syncedOnly: syncedFilterActive,
      });
    } else {
      response = await fetchBrowse({
        bucketId,
        prefix: prefix.value,
        page: page.value,
        pageSize: PAGE_SIZE,
        syncedOnly: syncedFilterActive,
      });
    }

    if (response.mode === 'browse') {
      if (response.totalFiles === 0 && page.value > 1) {
        page.value = 1;
        if (!silent) loading.value = false;
        await loadBrowse({ silent: true });
        return;
      }
      const lastPage = Math.max(1, Math.ceil(response.totalFiles / response.pageSize));
      if (page.value > lastPage) {
        page.value = lastPage;
        if (!silent) loading.value = false;
        await loadBrowse({ silent: true });
        return;
      }
    }

    browsing.value = response;
    pruneSelection(response.files);
    browseError.value = '';
  } catch (error) {
    if (handleSiteUnauthorized(error)) return;
    if (error instanceof ApiError && error.status === 404 && currentBucketId.value !== null) {
      currentBucketId.value = null;
      prefix.value = '';
      committedQuery.value = '';
      searchInput.value = '';
      resetSelectionAndPage();
      if (silent) {
        void loadBrowse({ silent: true });
      } else {
        await loadBrowse();
      }
      return;
    }
    if (!silent) {
      browseError.value = errorText(error);
    }
  } finally {
    if (!silent) loading.value = false;
  }
}

async function pollStatus(): Promise<void> {
  if (!siteAuthenticated.value) return;
  try {
    const response = await fetchStatus();
    status.value = response;
    const signature = metaSignatureOf(response.meta);
    if (signature !== lastMetaSignature) {
      lastMetaSignature = signature;
      void loadBrowse({ silent: true });
    }
  } catch (error) {
    if (!handleSiteUnauthorized(error)) {
      // Keep the last known status; the next poll will retry.
    }
  }
}

async function refreshAll(): Promise<void> {
  await Promise.all([loadBrowse(), pollStatus()]);
  lastMetaSignature = metaSignatureOf(status.value?.meta ?? browsing.value?.meta);
}

async function goBucketsRoot(): Promise<void> {
  currentBucketId.value = null;
  prefix.value = '';
  committedQuery.value = '';
  searchInput.value = '';
  resetSelectionAndPage();
  await loadBrowse();
}

async function handleSyncedToggle(event: Event): Promise<void> {
  const checked = (event.target as HTMLInputElement).checked;
  syncedOnly.value = checked;
  if (checked && currentBucketId.value === null) {
    committedQuery.value = '';
    searchInput.value = '';
  }
  page.value = 1;
  selected.clear();
  await loadBrowse();
}

async function openBucket(bucket: BucketSummaryDto): Promise<void> {
  currentBucketId.value = bucket.id;
  prefix.value = '';
  committedQuery.value = '';
  searchInput.value = '';
  resetSelectionAndPage();
  await loadBrowse();
}

async function goPrefix(nextPrefix: string): Promise<void> {
  if (!isSearch.value && nextPrefix === prefix.value && !committedQuery.value) return;
  prefix.value = nextPrefix;
  committedQuery.value = '';
  searchInput.value = '';
  resetSelectionAndPage();
  await loadBrowse();
}

async function goCrumb(crumb: { prefix: string; root?: boolean }): Promise<void> {
  if (crumb.root) {
    await goBucketsRoot();
    return;
  }
  await goPrefix(crumb.prefix);
}

async function goPage(nextPage: number): Promise<void> {
  if (nextPage < 1 || nextPage > totalPages.value || nextPage === page.value) return;
  page.value = nextPage;
  selected.clear();
  await loadBrowse();
}

async function submitSearch(): Promise<void> {
  committedQuery.value = searchInput.value.trim();
  page.value = 1;
  selected.clear();
  await loadBrowse();
}

async function clearSearch(): Promise<void> {
  const hadQuery = Boolean(committedQuery.value || searchInput.value);
  searchInput.value = '';
  if (!hadQuery) return;
  committedQuery.value = '';
  page.value = 1;
  selected.clear();
  await loadBrowse();
}

async function syncKeys(rawKeys: string[]): Promise<boolean> {
  const bucketId = currentBucketId.value;
  if (bucketId === null || !syncEnabled.value) return false;
  const freshKeys = rawKeys.filter((key) => !creatingKeys.has(key));
  if (freshKeys.length === 0) return false;

  for (const key of freshKeys) creatingKeys.add(key);
  try {
    const response = await createJobs(bucketId, freshKeys);
    const jobs = response.jobs;
    const activeCount = jobs.filter(
      (job) => job.status === 'queued' || job.status === 'running',
    ).length;
    const readyCount = jobs.filter((job) => job.status === 'ready').length;
    if (readyCount > 0 && activeCount === 0) {
      showToast('文件已在本地缓存，可直接下载', 'success');
    } else {
      showToast(`已提交同步任务（${jobs.length} 个文件）`, 'success');
    }
    await Promise.all([loadBrowse({ silent: true }), pollStatus()]);
    return true;
  } catch (error) {
    if (handleSiteUnauthorized(error)) {
      showToast('登录状态已失效，请重新输入访问密码', 'error');
      return false;
    }
    showToast(errorText(error), 'error');
    return false;
  } finally {
    for (const key of freshKeys) creatingKeys.delete(key);
  }
}

async function syncFile(file: FileDto): Promise<void> {
  await syncKeys([file.key]);
}

async function syncSelected(): Promise<void> {
  const keys = files.value.filter((file) => selected.has(file.key)).map((file) => file.key);
  if (keys.length === 0) return;
  const ok = await syncKeys(keys);
  if (ok) selected.clear();
}

function triggerBrowserDownload(url: string): void {
  const iframe = document.createElement('iframe');
  iframe.style.display = 'none';
  iframe.src = url;
  document.body.appendChild(iframe);
  window.setTimeout(() => iframe.remove(), 60_000);
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall back to execCommand for non-secure origins such as LAN HTTP.
  }
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.top = '-9999px';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.focus();
    textarea.select();
    const copied = document.execCommand('copy');
    textarea.remove();
    return copied;
  } catch {
    return false;
  }
}

async function copyDownloadLink(file: FileDto): Promise<void> {
  const job = file.job;
  if (!job || job.status !== 'ready') return;
  const link = new URL(downloadUrl(job.id), window.location.origin).href;
  const copied = await copyTextToClipboard(link);
  if (!copied) {
    showToast('复制下载链接失败，请手动复制地址栏中的链接', 'error');
    return;
  }
  copiedJobId.value = job.id;
  if (copiedResetTimer !== undefined) window.clearTimeout(copiedResetTimer);
  copiedResetTimer = window.setTimeout(() => {
    copiedJobId.value = null;
    copiedResetTimer = undefined;
  }, 2000);
  showToast('下载链接已复制', 'success');
}

async function downloadFile(file: FileDto): Promise<void> {
  const job = file.job;
  if (!job || job.status !== 'ready') return;
  const url = downloadUrl(job.id);

  try {
    const response = await fetch(url, { method: 'HEAD' });
    if (response.status === 401) {
      handleSiteUnauthorized(new ApiError(401, '需要输入访问密码'));
      return;
    }
    if (!response.ok) {
      if (response.status === 404) {
        showToast('本地缓存不存在或已过期，请重新同步', 'error');
      } else {
        showToast(`下载失败（HTTP ${response.status}）`, 'error');
      }
      await Promise.all([loadBrowse({ silent: true }), pollStatus()]);
      return;
    }
  } catch {
    showToast('无法连接下载服务，请检查服务是否正在运行', 'error');
    return;
  }

  triggerBrowserDownload(url);
}

async function resolveDirectLink(file: FileDto): Promise<string> {
  const response = await fetchDirectLink(file.bucketId, file.key);
  return new URL(response.url, window.location.origin).href;
}

async function downloadDirect(file: FileDto): Promise<void> {
  if (directPendingKeys.has(file.key)) return;
  directPendingKeys.add(file.key);
  try {
    const url = await resolveDirectLink(file);
    triggerBrowserDownload(url);
  } catch (error) {
    if (!handleSiteUnauthorized(error)) {
      showToast(errorText(error), 'error');
    }
  } finally {
    directPendingKeys.delete(file.key);
  }
}

async function copyDirectLink(file: FileDto): Promise<void> {
  if (directPendingKeys.has(file.key)) return;
  directPendingKeys.add(file.key);
  try {
    const link = await resolveDirectLink(file);
    const copied = await copyTextToClipboard(link);
    if (!copied) {
      showToast('复制下载链接失败，请手动复制', 'error');
      return;
    }
    copiedDirectKey.value = file.key;
    if (copiedDirectTimer !== undefined) window.clearTimeout(copiedDirectTimer);
    copiedDirectTimer = window.setTimeout(() => {
      copiedDirectKey.value = null;
      copiedDirectTimer = undefined;
    }, 2000);
    showToast('COS 下载链接已复制（24 小时内有效）', 'success');
  } catch (error) {
    if (!handleSiteUnauthorized(error)) {
      showToast(errorText(error), 'error');
    }
  } finally {
    directPendingKeys.delete(file.key);
  }
}

async function initSiteAuth(): Promise<void> {
  siteAuthLoading.value = true;
  siteAuthLoadError.value = '';
  try {
    const auth = await fetchSiteAuthStatus();
    sitePasswordEnabled.value = auth.enabled;
    siteAuthenticated.value = auth.authenticated;
    if (auth.enabled && !auth.authenticated) return;
    await refreshAll();
  } catch (error) {
    siteAuthLoadError.value = errorText(error);
  } finally {
    siteAuthLoading.value = false;
  }
}

async function submitSiteLogin(): Promise<void> {
  if (siteLoginSubmitting.value) return;
  if (!siteLoginPassword.value) {
    siteLoginError.value = '请输入访问密码';
    return;
  }
  siteLoginSubmitting.value = true;
  siteLoginError.value = '';
  try {
    await loginSite(siteLoginPassword.value);
    siteLoginPassword.value = '';
    siteAuthenticated.value = true;
    await refreshAll();
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      siteLoginError.value = '访问密码错误';
    } else if (error instanceof ApiError && error.status === 429) {
      siteLoginError.value = error.message;
    } else {
      siteLoginError.value = errorText(error);
    }
  } finally {
    siteLoginSubmitting.value = false;
  }
}

async function handleSiteLogout(): Promise<void> {
  try {
    await logoutSite();
  } catch {
    // Clear local state even if the request fails.
  }
  resetSiteData();
  sitePasswordEnabled.value = true;
  siteAuthenticated.value = false;
  siteLoginPassword.value = '';
  siteLoginError.value = '';
}

function handleVisibilityChange(): void {
  if (document.visibilityState === 'visible' && siteAuthenticated.value) {
    void pollStatus();
    if (activeJobsVisible.value) void loadBrowse({ silent: true });
  }
}

watch(activeJobsVisible, (isActive, wasActive) => {
  if (wasActive && !isActive) {
    void pollStatus();
  }
});

watch(syncEnabled, (enabled) => {
  if (enabled) return;
  const wasSyncedView = syncedOnly.value || isSyncedMode.value;
  syncedOnly.value = false;
  selected.clear();
  directPendingKeys.clear();
  copiedDirectKey.value = null;
  if (wasSyncedView) {
    void loadBrowse({ silent: true });
  }
});

onMounted(async () => {
  await initSiteAuth();
  fastTimer = window.setInterval(() => {
    if (siteAuthenticated.value && activeJobsVisible.value) {
      void loadBrowse({ silent: true });
    }
  }, 1000);
  slowTimer = window.setInterval(() => {
    if (siteAuthenticated.value) void pollStatus();
  }, 5000);
  document.addEventListener('visibilitychange', handleVisibilityChange);
});

onBeforeUnmount(() => {
  if (fastTimer !== undefined) window.clearInterval(fastTimer);
  if (slowTimer !== undefined) window.clearInterval(slowTimer);
  if (copiedResetTimer !== undefined) window.clearTimeout(copiedResetTimer);
  if (copiedDirectTimer !== undefined) window.clearTimeout(copiedDirectTimer);
  document.removeEventListener('visibilitychange', handleVisibilityChange);
});
</script>

<template>
  <div class="flex min-h-screen flex-col bg-muted/30">
    <div
      v-if="siteAuthLoading"
      class="flex flex-1 items-center justify-center gap-3 px-4 py-10 text-sm text-muted-foreground"
    >
      <LoaderCircle class="size-5 animate-spin" />
      <span>正在检查访问状态…</span>
    </div>

    <div v-else-if="siteAuthLoadError" class="flex flex-1 items-center justify-center px-4 py-10">
      <section class="w-full max-w-sm rounded-xl border bg-card p-6 text-card-foreground shadow-sm sm:p-8">
        <div
          role="alert"
          class="flex items-start gap-2.5 rounded-lg border border-destructive/30 bg-destructive/5 px-3.5 py-2.5 text-sm text-destructive"
        >
          <TriangleExclamationPoint class="mt-0.5 size-4 shrink-0" />
          <span class="break-words">{{ siteAuthLoadError }}</span>
        </div>
        <Button variant="outline" class="mt-4 h-9 w-full" @click="initSiteAuth">
          <RefreshCw class="size-3.5" />
          重试
        </Button>
      </section>
    </div>

    <div
      v-else-if="sitePasswordEnabled && !siteAuthenticated"
      class="flex flex-1 items-center justify-center px-4 py-10"
    >
      <section class="w-full max-w-sm rounded-xl border bg-card p-6 text-card-foreground shadow-sm sm:p-8">
        <div class="mb-6 flex flex-col gap-2">
          <BrandLogo class="size-11 shrink-0" />
          <h1 class="mt-1 text-xl font-semibold tracking-tight">版本同步</h1>
          <p class="text-sm leading-relaxed text-muted-foreground">
            请输入访问密码后浏览和下载文件。
          </p>
        </div>
        <form class="flex flex-col gap-4" @submit.prevent="submitSiteLogin">
          <div
            v-if="siteLoginError"
            role="alert"
            class="flex items-start gap-2.5 rounded-lg border border-destructive/30 bg-destructive/5 px-3.5 py-2.5 text-sm text-destructive"
          >
            <TriangleExclamationPoint class="mt-0.5 size-4 shrink-0" />
            <span class="break-words">{{ siteLoginError }}</span>
          </div>
          <div class="grid gap-2">
            <label for="site-access-password" class="text-sm font-medium leading-none">
              访问密码
            </label>
            <Input
              id="site-access-password"
              v-model="siteLoginPassword"
              type="password"
              placeholder="请输入主页访问密码"
              autocomplete="current-password"
              autofocus
              :disabled="siteLoginSubmitting"
            />
          </div>
          <Button type="submit" class="h-9 w-full" :disabled="siteLoginSubmitting">
            <LoaderCircle v-if="siteLoginSubmitting" class="size-4 animate-spin" />
            <LockKeyhole v-else class="size-4" />
            {{ siteLoginSubmitting ? '验证中…' : '进入' }}
          </Button>
        </form>
      </section>
    </div>

    <div v-else class="mx-auto flex w-full max-w-6xl flex-1 flex-col gap-4 px-4 py-6 sm:px-6 lg:py-8">
      <header class="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div class="flex items-center gap-3">
          <BrandLogo class="size-10 shrink-0" />
          <h1 class="text-lg font-semibold leading-tight tracking-tight">版本同步</h1>
        </div>

        <div class="flex flex-wrap items-center gap-3">
          <div
            class="inline-flex max-w-full items-center gap-2 text-xs text-muted-foreground"
            :class="headerSyncState === 'error' && 'text-destructive'"
            :title="metaTooltip"
          >
            <span
              class="size-1.5 shrink-0 rounded-full"
              :class="
                headerSyncState === 'error'
                  ? 'bg-destructive'
                  : headerSyncState === 'syncing'
                    ? 'animate-pulse bg-sky-500'
                    : headerSyncState === 'unconfigured'
                      ? 'bg-muted-foreground/50'
                      : 'bg-emerald-500'
              "
              aria-hidden="true"
            ></span>
            <span class="truncate">
              <template v-if="headerSyncState === 'unconfigured'">尚未配置存储桶</template>
              <template v-else-if="headerSyncState === 'syncing'">正在同步元数据…</template>
              <template v-else-if="headerSyncState === 'error'">部分存储桶同步失败</template>
              <template v-else-if="meta?.lastSyncAt">
                元数据已同步 {{ formatClock(meta.lastSyncAt) }}
              </template>
              <template v-else>等待首次元数据同步</template>
            </span>
          </div>
          <Button variant="outline" size="sm" @click="router.push('/console')">
            <Settings class="size-3.5" />
            控制台
          </Button>
          <Button variant="outline" size="sm" :disabled="loading" @click="refreshAll">
            <RefreshCw :class="['size-3.5', loading && 'animate-spin']" />
            刷新
          </Button>
          <Button
            v-if="sitePasswordEnabled"
            variant="ghost"
            size="sm"
            class="text-muted-foreground hover:text-foreground"
            @click="handleSiteLogout"
          >
            <LogOut class="size-3.5" />
            退出
          </Button>
        </div>
      </header>

      <div
        v-if="meta?.lastSyncError"
        role="alert"
        class="flex items-start gap-3 rounded-lg border border-destructive/30 bg-destructive/5 px-4 py-3 text-sm text-destructive"
      >
        <TriangleExclamationPoint class="mt-0.5 size-4 shrink-0" />
        <div class="min-w-0 leading-relaxed">
          元数据同步失败：{{ meta.lastSyncError }}
          <template v-if="meta.lastSyncAt">
            <span class="text-destructive/80">（失败存储桶当前保留上次成功同步的数据）</span>
          </template>
        </div>
      </div>

      <section class="overflow-hidden rounded-xl border bg-card text-card-foreground shadow-sm">
        <div
          class="flex flex-col gap-3 border-b p-4 lg:flex-row lg:items-center lg:justify-between"
        >
          <div class="flex min-w-0 flex-wrap items-center gap-2">
            <template v-if="isBucketsMode">
              <span class="text-sm font-medium">
                {{ syncedOnly ? '已同步存储桶' : '全部存储桶' }}
              </span>
              <span class="text-sm text-muted-foreground">{{ buckets.length }} 个</span>
            </template>
            <template v-else-if="isSearch">
              <div class="flex min-w-0 items-center gap-2 text-sm">
                <span class="shrink-0 text-muted-foreground">搜索结果</span>
                <span class="max-w-[220px] truncate font-medium">“{{ browsing?.query }}”</span>
              </div>
              <Button variant="ghost" size="sm" class="h-8 px-2.5" @click="clearSearch">
                <ArrowLeft class="size-3.5" />
                返回目录
              </Button>
            </template>
            <nav
              v-else
              aria-label="目录路径"
              class="flex min-w-0 flex-wrap items-center gap-0.5"
            >
              <template v-for="(crumb, index) in breadcrumbs" :key="`${crumb.root ? 'root' : crumb.prefix}-${index}`">
                <ChevronRight
                  v-if="index > 0"
                  class="size-3.5 shrink-0 text-muted-foreground/60"
                  aria-hidden="true"
                />
                <button
                  type="button"
                  :disabled="loading"
                  :aria-current="index === breadcrumbs.length - 1 ? 'page' : undefined"
                  class="max-w-[220px] truncate rounded-sm px-1.5 py-1 text-sm outline-none transition-colors focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:pointer-events-none"
                  :class="
                    index === breadcrumbs.length - 1
                      ? 'font-medium text-foreground'
                      : 'text-muted-foreground hover:bg-accent hover:text-foreground'
                  "
                  @click="goCrumb(crumb)"
                >
                  {{ crumb.label }}
                </button>
              </template>
            </nav>
          </div>

          <div class="flex flex-col gap-2 sm:flex-row sm:items-center">
            <label
              v-if="syncEnabled"
              class="inline-flex h-9 w-fit shrink-0 select-none items-center gap-2 rounded-md px-1 text-sm text-muted-foreground"
              title="仅显示已同步到本地、可直接下载的文件"
            >
              <input
                type="checkbox"
                class="size-4 accent-primary disabled:cursor-not-allowed disabled:opacity-50"
                :checked="syncedOnly"
                :disabled="!meta?.configured"
                aria-label="仅展示已同步文件"
                @change="handleSyncedToggle"
              />
              仅展示已同步
            </label>

            <template v-if="!isBucketsMode">
              <form class="relative w-full sm:w-64" role="search" @submit.prevent="submitSearch">
                <Search
                  class="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
                  aria-hidden="true"
                />
                <Input
                  v-model="searchInput"
                  type="search"
                  maxlength="200"
                  placeholder="搜索当前存储桶文件…"
                  aria-label="搜索当前存储桶文件"
                  autocomplete="off"
                  class="h-9 bg-background pl-8 pr-8 shadow-xs"
                />
                <button
                  v-if="searchInput || committedQuery"
                  class="absolute right-1.5 top-1/2 inline-flex size-6 -translate-y-1/2 items-center justify-center rounded-sm text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50"
                  type="button"
                  aria-label="清除搜索"
                  title="清除搜索"
                  @click="clearSearch"
                >
                  <X class="size-3.5" />
                </button>
              </form>

              <Button
                v-if="syncEnabled && !isSyncedMode"
                class="h-9 w-full sm:w-auto"
                :disabled="selectedCount === 0 || syncingSelection"
                @click="syncSelected"
              >
                <CloudDownload class="size-4" />
                {{
                  syncingSelection
                    ? '提交中…'
                    : selectedCount > 0
                      ? `同步所选 (${selectedCount})`
                      : '同步所选'
                }}
              </Button>
            </template>
          </div>
        </div>

        <div
          v-if="browseError"
          role="alert"
          class="mx-4 mt-4 flex items-center justify-between gap-3 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive"
        >
          <span class="flex min-w-0 items-start gap-2">
            <TriangleExclamationPoint class="mt-0.5 size-4 shrink-0" />
            <span class="break-words">{{ browseError }}</span>
          </span>
          <Button variant="outline" size="sm" @click="loadBrowse()">重试</Button>
        </div>

        <Table v-if="isBucketsMode" class="min-w-[840px] table-fixed">
          <TableHeader>
            <TableRow class="hover:bg-transparent">
              <TableHead class="w-auto pl-4">路径名称 / 本地目录</TableHead>
              <TableHead class="w-64">数据源</TableHead>
              <TableHead class="w-24 text-right">{{ syncedOnly ? '已同步' : '对象数' }}</TableHead>
              <TableHead class="w-56">同步状态</TableHead>
              <TableHead class="w-28 pr-4 text-right">操作</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            <TableRow v-for="bucket in buckets" :key="bucket.id">
              <TableCell class="max-w-0 pl-4">
                <button
                  type="button"
                  class="flex max-w-full items-center gap-2.5 rounded-sm text-left outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
                  @click="openBucket(bucket)"
                >
                  <span
                    class="flex size-8 shrink-0 items-center justify-center rounded-md border bg-muted/60 text-foreground"
                    aria-hidden="true"
                  >
                    <Folder class="size-4" />
                  </span>
                  <div class="flex min-w-0 flex-col gap-0.5">
                    <span
                      class="truncate text-sm font-medium underline-offset-4 hover:underline"
                      :title="bucket.pathName"
                    >
                      {{ bucket.pathName }}
                    </span>
                    <span
                      class="truncate font-mono text-xs text-muted-foreground"
                      :title="bucket.localDir"
                    >
                      {{ bucket.localDir }}
                    </span>
                  </div>
                </button>
              </TableCell>
              <TableCell>
                <div class="flex min-w-0 flex-col gap-0.5">
                  <span class="truncate text-sm font-medium">
                    {{ bucket.mock ? 'Mock 演示' : bucket.bucket }}
                  </span>
                  <span class="truncate text-xs text-muted-foreground">
                    {{
                      bucket.mock
                        ? '内置演示数据'
                        : `${bucket.region}${bucket.prefix ? ` · ${bucket.prefix}` : ''}`
                    }}
                  </span>
                </div>
              </TableCell>
              <TableCell class="text-right text-sm tabular-nums text-muted-foreground">
                {{ syncedOnly ? bucket.syncedCount : bucket.objectCount }}
              </TableCell>
              <TableCell>
                <div class="flex flex-col gap-1">
                  <span
                    class="inline-flex items-center gap-1.5 text-sm"
                    :class="bucketSyncTextClass(bucket)"
                  >
                    <span
                      class="size-1.5 rounded-full"
                      :class="bucketSyncDotClass(bucket)"
                      aria-hidden="true"
                    ></span>
                    {{ bucketSyncLabel(bucket) }}
                  </span>
                  <p
                    v-if="bucket.lastSyncError"
                    class="max-w-[190px] truncate text-xs text-destructive"
                    :title="bucket.lastSyncError"
                  >
                    {{ bucket.lastSyncError }}
                  </p>
                </div>
              </TableCell>
              <TableCell class="pr-4 text-right">
                <Button
                  variant="ghost"
                  size="sm"
                  class="h-8 px-2.5"
                  @click="openBucket(bucket)"
                >
                  打开
                  <ChevronRight class="size-3.5" />
                </Button>
              </TableCell>
            </TableRow>

            <TableRow v-if="buckets.length === 0" class="hover:bg-transparent">
              <TableCell colspan="5" class="h-56 text-center">
                <div class="flex flex-col items-center justify-center gap-3 text-sm text-muted-foreground">
                  <template v-if="loading">
                    <LoaderCircle class="size-5 animate-spin" />
                    <span>加载中…</span>
                  </template>
                  <template v-else>
                    <span
                      class="flex size-10 items-center justify-center rounded-full border bg-muted/40 text-muted-foreground"
                      aria-hidden="true"
                    >
                      <Inbox class="size-5" />
                    </span>
                    <span>{{ emptyStateText }}</span>
                    <Button
                      v-if="meta && !meta.configured"
                      variant="outline"
                      size="sm"
                      @click="router.push('/console')"
                    >
                      <Settings class="size-3.5" />
                      前往控制台配置
                    </Button>
                  </template>
                </div>
              </TableCell>
            </TableRow>
          </TableBody>
        </Table>

        <Table v-else class="min-w-[920px] table-fixed">
          <TableHeader>
            <TableRow class="hover:bg-transparent">
              <TableHead v-if="showSelection" class="w-12 pl-4 pr-2">
                <input
                  type="checkbox"
                  class="size-4 accent-primary disabled:cursor-not-allowed disabled:opacity-50"
                  :checked="allSelected"
                  :indeterminate.prop="someSelected"
                  :disabled="files.length === 0"
                  aria-label="全选当前页文件"
                  @change="toggleSelectAll"
                />
              </TableHead>
              <TableHead class="w-auto" :class="!showSelection && 'pl-4'">名称</TableHead>
              <TableHead class="w-28">大小</TableHead>
              <TableHead class="w-44">修改时间</TableHead>
              <TableHead v-if="syncEnabled" class="w-60">状态</TableHead>
              <TableHead class="w-48 pr-4 text-right">操作</TableHead>
            </TableRow>
          </TableHeader>

          <TableBody>
            <TableRow v-for="dir in directories" :key="dir.path">
              <TableCell v-if="showSelection" class="pl-4 pr-2"></TableCell>
              <TableCell class="max-w-0" :class="!showSelection && 'pl-4'">
                <button
                  type="button"
                  class="flex max-w-full items-center gap-2.5 rounded-sm text-left outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
                  @click="goPrefix(dir.path)"
                >
                  <span
                    class="flex size-8 shrink-0 items-center justify-center rounded-md border bg-muted/60 text-foreground"
                    aria-hidden="true"
                  >
                    <Folder class="size-4" />
                  </span>
                  <span
                    class="truncate text-sm font-medium underline-offset-4 hover:underline"
                    :title="dir.name"
                  >
                    {{ dir.name }}
                  </span>
                </button>
              </TableCell>
              <TableCell class="text-sm text-muted-foreground">—</TableCell>
              <TableCell class="text-sm text-muted-foreground">—</TableCell>
              <TableCell v-if="syncEnabled">
                <span class="text-sm text-muted-foreground">文件夹</span>
              </TableCell>
              <TableCell class="pr-4 text-right">
                <Button
                  variant="ghost"
                  size="sm"
                  class="h-8 px-2.5"
                  @click="goPrefix(dir.path)"
                >
                  打开
                  <ChevronRight class="size-3.5" />
                </Button>
              </TableCell>
            </TableRow>

            <TableRow
              v-for="file in files"
              :key="file.key"
              :class="selected.has(file.key) && 'bg-muted/50'"
            >
              <TableCell v-if="showSelection" class="pl-4 pr-2">
                <input
                  type="checkbox"
                  class="size-4 accent-primary"
                  :checked="selected.has(file.key)"
                  :aria-label="`选择 ${file.name}`"
                  @change="toggleSelect(file.key)"
                />
              </TableCell>
              <TableCell class="max-w-0" :class="!showSelection && 'pl-4'">
                <div class="flex min-w-0 items-center gap-2.5">
                  <span
                    class="flex size-8 shrink-0 items-center justify-center rounded-md border bg-background text-muted-foreground"
                    aria-hidden="true"
                  >
                    <File class="size-4" />
                  </span>
                  <div class="flex min-w-0 flex-col gap-0.5">
                    <span class="truncate text-sm font-medium" :title="file.key">
                      {{ file.name }}
                    </span>
                    <span
                      v-if="isSearch"
                      class="truncate text-xs text-muted-foreground"
                      :title="file.key"
                    >
                      {{ parentPath(file.key) }}
                    </span>
                    <span
                      v-else-if="isSyncedMode && committedQuery"
                      class="truncate text-xs text-muted-foreground"
                      :title="file.key"
                    >
                      {{ syncedFileLocation(file) }}
                    </span>
                  </div>
                </div>
              </TableCell>
              <TableCell class="whitespace-nowrap text-sm tabular-nums text-muted-foreground">
                {{ formatBytes(file.size) }}
              </TableCell>
              <TableCell class="whitespace-nowrap text-xs tabular-nums text-muted-foreground">
                {{ formatDateTime(file.lastModified) }}
              </TableCell>
              <TableCell v-if="syncEnabled">
                <div class="flex flex-col gap-1.5">
                  <div class="flex items-center gap-2">
                    <span
                      class="inline-flex items-center gap-1.5 text-sm"
                      :class="statusTextClass(file.job)"
                    >
                      <span
                        class="size-1.5 rounded-full"
                        :class="statusDotClass(file.job)"
                        aria-hidden="true"
                      ></span>
                      {{ statusLabel(file.job) }}
                    </span>
                    <span
                      v-if="file.job?.status === 'running'"
                      class="text-xs font-medium tabular-nums text-muted-foreground"
                    >
                      {{ progressPercent(file.job) }}%
                    </span>
                  </div>
                  <template v-if="file.job?.status === 'running'">
                    <Progress
                      :model-value="progressPercent(file.job)"
                      class="w-28"
                      :title="`${formatBytes(file.job.bytesDone)} / ${formatBytes(file.job.totalSize)}`"
                    />
                  </template>
                  <p
                    v-if="file.job?.status === 'failed'"
                    class="max-w-[200px] truncate text-xs text-destructive"
                    :title="file.job.error || '同步失败'"
                  >
                    {{ file.job.error || '同步失败' }}
                  </p>
                </div>
              </TableCell>
              <TableCell class="pr-4 text-right">
                <template v-if="!syncEnabled">
                  <div class="flex items-center justify-end gap-1.5">
                    <Button
                      size="sm"
                      class="h-8 px-2.5"
                      :disabled="directPendingKeys.has(file.key)"
                      @click="downloadDirect(file)"
                    >
                      <LoaderCircle
                        v-if="directPendingKeys.has(file.key)"
                        class="size-3.5 animate-spin"
                      />
                      <Download v-else class="size-3.5" />
                      下载
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      class="h-8 px-2.5"
                      :disabled="directPendingKeys.has(file.key)"
                      title="复制 COS 原始文件下载链接"
                      @click="copyDirectLink(file)"
                    >
                      <Check v-if="copiedDirectKey === file.key" class="size-3.5" />
                      <Copy v-else class="size-3.5" />
                      {{ copiedDirectKey === file.key ? '已复制' : '复制链接' }}
                    </Button>
                  </div>
                </template>
                <template v-else-if="!file.job">
                  <Button
                    variant="outline"
                    size="sm"
                    class="h-8 px-2.5"
                    :disabled="creatingKeys.has(file.key)"
                    @click="syncFile(file)"
                  >
                    <LoaderCircle
                      v-if="creatingKeys.has(file.key)"
                      class="size-3.5 animate-spin"
                    />
                    <Download v-else class="size-3.5" />
                    {{ creatingKeys.has(file.key) ? '提交中' : '同步' }}
                  </Button>
                </template>
                <template v-else-if="file.job.status === 'queued'">
                  <Button variant="secondary" size="sm" class="h-8 px-2.5" disabled>
                    <Clock class="size-3.5" />
                    等待中
                  </Button>
                </template>
                <template v-else-if="file.job.status === 'running'">
                  <Button variant="secondary" size="sm" class="h-8 px-2.5" disabled>
                    <LoaderCircle class="size-3.5 animate-spin" />
                    同步中
                  </Button>
                </template>
                <template v-else-if="file.job.status === 'ready'">
                  <div class="flex items-center justify-end gap-1.5">
                    <Button size="sm" class="h-8 px-2.5" @click="downloadFile(file)">
                      <Download class="size-3.5" />
                      下载
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      class="h-8 px-2.5"
                      title="复制该文件的直链下载地址"
                      @click="copyDownloadLink(file)"
                    >
                      <Check v-if="copiedJobId === file.job.id" class="size-3.5" />
                      <Copy v-else class="size-3.5" />
                      {{ copiedJobId === file.job.id ? '已复制' : '复制链接' }}
                    </Button>
                  </div>
                </template>
                <template v-else>
                  <Button
                    variant="outline"
                    size="sm"
                    class="h-8 px-2.5 text-destructive hover:bg-destructive/5 hover:text-destructive"
                    :disabled="creatingKeys.has(file.key)"
                    @click="syncFile(file)"
                  >
                    <LoaderCircle
                      v-if="creatingKeys.has(file.key)"
                      class="size-3.5 animate-spin"
                    />
                    <RotateCw v-else class="size-3.5" />
                    {{ creatingKeys.has(file.key) ? '重试中' : '重试' }}
                  </Button>
                </template>
              </TableCell>
            </TableRow>

            <TableRow
              v-if="files.length === 0 && directories.length === 0"
              class="hover:bg-transparent"
            >
              <TableCell
                :colspan="!syncEnabled ? 4 : isSyncedMode ? 5 : 6"
                class="h-48 text-center"
                :class="!showSelection && 'pl-4'"
              >
                <div class="flex flex-col items-center justify-center gap-3 text-sm text-muted-foreground">
                  <template v-if="loading">
                    <LoaderCircle class="size-5 animate-spin" />
                    <span>加载中…</span>
                  </template>
                  <template v-else>
                    <span
                      class="flex size-10 items-center justify-center rounded-full border bg-muted/40 text-muted-foreground"
                      aria-hidden="true"
                    >
                      <Inbox class="size-5" />
                    </span>
                    <span>{{ emptyStateText }}</span>
                  </template>
                </div>
              </TableCell>
            </TableRow>
          </TableBody>
        </Table>

        <div
          class="flex flex-col gap-3 border-t bg-muted/20 px-4 py-3 text-xs text-muted-foreground sm:flex-row sm:items-center sm:justify-between"
        >
          <div class="flex flex-wrap items-center gap-x-3 gap-y-1">
            <template v-if="isBucketsMode">
              <span>
                {{
                  syncedOnly
                    ? `共 ${buckets.length} 个存储桶有已同步文件`
                    : `共 ${buckets.length} 个存储桶`
                }}
              </span>
            </template>
            <template v-else-if="isSyncedMode">
              <span v-if="committedQuery">
                共找到 {{ browsing?.totalFiles ?? 0 }} 个匹配的已同步文件 · 搜索“{{ browsing?.query }}”
              </span>
              <span v-else>
                {{ prefix ? '当前目录' : '存储桶根目录' }}共
                {{ browsing?.totalFiles ?? 0 }} 个已同步文件
                <template v-if="directories.length > 0">
                  · {{ directories.length }} 个子目录
                </template>
              </span>
            </template>
            <template v-else-if="isSearch">
              <span>共找到 {{ browsing?.totalFiles ?? 0 }} 个匹配文件</span>
              <span v-if="(browsing?.totalFiles ?? 0) > files.length">
                仅显示前 {{ files.length }} 个
              </span>
            </template>
            <template v-else>
              <span>
                共 {{ browsing?.totalFiles ?? 0 }} 个文件
                <template v-if="directories.length > 0">
                  · {{ directories.length }} 个子目录
                </template>
                <template v-if="syncEnabled && !loading && files.length > 0">
                  · 已缓存 {{ files.filter((file) => file.job?.status === 'ready').length }} 个
                </template>
              </span>
            </template>
          </div>

          <div
            v-if="!isBucketsMode && !isSearch && totalPages > 1"
            class="flex items-center gap-2"
          >
            <Button
              variant="outline"
              size="sm"
              class="h-7 px-2 text-xs"
              :disabled="page <= 1 || loading"
              @click="goPage(page - 1)"
            >
              <ChevronLeft class="size-3.5" />
              上一页
            </Button>
            <span class="tabular-nums text-muted-foreground">第 {{ page }} / {{ totalPages }} 页</span>
            <Button
              variant="outline"
              size="sm"
              class="h-7 px-2 text-xs"
              :disabled="page >= totalPages || loading"
              @click="goPage(page + 1)"
            >
              下一页
              <ChevronRight class="size-3.5" />
            </Button>
          </div>
        </div>
      </section>

      <footer
        v-if="syncEnabled"
        class="flex flex-col gap-2 px-1 text-xs text-muted-foreground sm:flex-row sm:items-center"
      >
        <div class="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span>缓存 {{ cache?.readyJobs ?? 0 }} 个文件 · {{ formatBytes(cache?.readyBytes ?? 0) }}</span>
          <span>保留 {{ meta?.ttlDays ?? '—' }} 天</span>
          <span v-if="cache?.lastCleanupAt">上次清理 {{ formatDateTime(cache.lastCleanupAt) }}</span>
          <span v-if="activeJobCount > 0" class="font-medium text-foreground">
            后台任务 {{ activeJobCount }} 个进行中
          </span>
        </div>
      </footer>
    </div>

    <Toaster position="bottom-right" theme="light" close-button />
  </div>
</template>
