<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref } from 'vue';
import { useRouter } from 'vue-router';
import { Toaster, toast } from 'vue-sonner';
import {
  ArrowLeft,
  CircleCheck,
  CircleX,
  Clock,
  Database,
  Eye,
  EyeOff,
  HardDrive,
  LoaderCircle,
  LockKeyhole,
  LogOut,
  Pencil,
  PlugZap,
  Plus,
  RefreshCw,
  Save,
  Server,
  ShieldCheck,
  Trash,
  TriangleExclamationPoint,
} from '@lucide/vue';
import type {
  AdminBucketDto,
  AdminBucketInputDto,
  AdminBucketTestRequestDto,
  RuntimeSettingsDto,
  StatusResponseDto,
} from '@shared/types';
import BrandLogo from '@/components/BrandLogo.vue';
import ConfirmDialog from '@/components/ConfirmDialog.vue';
import Button from '@/components/ui/Button.vue';
import Input from '@/components/ui/Input.vue';
import Table from '@/components/ui/Table.vue';
import TableBody from '@/components/ui/TableBody.vue';
import TableCell from '@/components/ui/TableCell.vue';
import TableHead from '@/components/ui/TableHead.vue';
import TableHeader from '@/components/ui/TableHeader.vue';
import TableRow from '@/components/ui/TableRow.vue';
import {
  ApiError,
  clearAdminSitePassword,
  createAdminBucket,
  deleteAdminBucket,
  fetchAdminAuthStatus,
  fetchAdminBuckets,
  fetchAdminSettings,
  fetchAdminSitePassword,
  fetchAdminStatus,
  loginAdmin,
  runAdminCleanup,
  saveAdminSettings,
  saveAdminSitePassword,
  setStoredAdminToken,
  setupAdmin,
  testAdminBucket,
  updateAdminBucket,
} from '@/api';
import { formatBytes, formatClock, formatDateTime, formatInterval } from '@/format';

const router = useRouter();

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

const authLoading = ref(true);
const authError = ref('');
const initialized = ref(true);
const authenticated = ref(false);
const passwordInput = ref('');
const confirmPasswordInput = ref('');
const authSubmitting = ref(false);

// ---------------------------------------------------------------------------
// Console data
// ---------------------------------------------------------------------------

const buckets = ref<AdminBucketDto[]>([]);
const runtimeSettings = ref<RuntimeSettingsDto | null>(null);
const status = ref<StatusResponseDto | null>(null);
const dataLoading = ref(false);
const dataError = ref('');
const statusRefreshing = ref(false);

const bucketForm = reactive({
  pathName: '',
  mock: false,
  secretId: '',
  secretKey: '',
  bucket: '',
  region: '',
  prefix: '',
  mockLatencyMs: '0',
});
const showBucketForm = ref(false);
const editingBucketId = ref<number | null>(null);
const showBucketSecretKey = ref(false);
const bucketTesting = ref(false);
const bucketSaving = ref(false);
const bucketTestResult = ref<{ ok: boolean; message: string } | null>(null);
const bucketFormError = ref('');

const deleteDialogOpen = ref(false);
const pendingDeleteBucket = ref<AdminBucketDto | null>(null);
const deleteRunning = ref(false);

const sitePasswordEnabled = ref(false);
const sitePasswordInput = ref('');
const sitePasswordSaving = ref(false);
const sitePasswordError = ref('');
const sitePasswordDisableDialogOpen = ref(false);

const settingsForm = reactive({
  syncEnabled: true,
  metadataIntervalSec: '15',
  syncConcurrency: '3',
  cacheTtlDays: '7',
  cleanupIntervalMin: '60',
  partThresholdMb: '64',
  partSizeMb: '32',
  partConcurrency: '8',
});
const settingsSaving = ref(false);
const settingsError = ref('');

const cleanupDialogOpen = ref(false);
const cleanupRunning = ref(false);

let statusTimer: number | undefined;

const meta = computed(() => status.value?.meta ?? null);
const cache = computed(() => status.value?.cache ?? null);
const activeJobCount = computed(() => status.value?.activeJobCount ?? 0);

const editingBucket = computed(() => {
  if (editingBucketId.value === null) return null;
  return buckets.value.find((bucket) => bucket.id === editingBucketId.value) ?? null;
});

const bucketFormHeading = computed(() =>
  editingBucket.value ? `编辑存储桶：${editingBucket.value.pathName}` : '添加存储桶',
);

const deleteDescription = computed(() => {
  const bucket = pendingDeleteBucket.value;
  if (!bucket) return '';
  return `将删除存储桶「${bucket.pathName}」的配置、元数据、任务记录以及本地缓存文件夹 files/${bucket.pathName}，此操作不可撤销。`;
});

const cleanupDescription = computed(() => {
  const days = meta.value?.ttlDays;
  const retention = days === undefined ? '保留期' : `保留期（${days} 天）`;
  return `将删除超过${retention}未访问的本地缓存文件。正在下载或同步中的文件不会受影响，此操作不可撤销。`;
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

function handleUnauthorized(error: unknown): boolean {
  if (error instanceof ApiError && error.status === 401) {
    setStoredAdminToken(null);
    authenticated.value = false;
    buckets.value = [];
    showBucketForm.value = false;
    editingBucketId.value = null;
    authError.value = '登录已过期，请重新登录';
    return true;
  }
  return false;
}

function bucketSyncDotClass(bucket: AdminBucketDto): string {
  if (bucket.syncing) return 'animate-pulse bg-sky-500';
  if (bucket.lastSyncError) return 'bg-destructive';
  if (bucket.lastSyncAt) return 'bg-emerald-500';
  return 'bg-muted-foreground/40';
}

function bucketSyncLabel(bucket: AdminBucketDto): string {
  if (bucket.syncing) return '同步中';
  if (bucket.lastSyncError) return '同步失败';
  if (bucket.lastSyncAt) return `已同步 ${formatClock(bucket.lastSyncAt)}`;
  return '等待同步';
}

function applySettingsToForm(settings: RuntimeSettingsDto): void {
  settingsForm.syncEnabled = settings.syncEnabled;
  settingsForm.metadataIntervalSec = String(Math.round(settings.metadataIntervalMs / 1000));
  settingsForm.syncConcurrency = String(settings.syncConcurrency);
  settingsForm.cacheTtlDays = String(settings.cacheTtlDays);
  settingsForm.cleanupIntervalMin = String(Math.round(settings.cleanupIntervalMs / 60000));
  settingsForm.partThresholdMb = String(settings.partThresholdMb);
  settingsForm.partSizeMb = String(settings.partSizeMb);
  settingsForm.partConcurrency = String(settings.partConcurrency);
  settingsError.value = '';
}

function buildSettingsPayload(): RuntimeSettingsDto {
  const metadataSec = Number(settingsForm.metadataIntervalSec);
  const concurrency = Number(settingsForm.syncConcurrency);
  const ttlDays = Number(settingsForm.cacheTtlDays);
  const cleanupMin = Number(settingsForm.cleanupIntervalMin);
  const partThresholdMb = Number(settingsForm.partThresholdMb);
  const partSizeMb = Number(settingsForm.partSizeMb);
  const partConcurrency = Number(settingsForm.partConcurrency);
  if (
    ![
      metadataSec,
      concurrency,
      ttlDays,
      cleanupMin,
      partThresholdMb,
      partSizeMb,
      partConcurrency,
    ].every(Number.isFinite)
  ) {
    throw new Error('请填写有效的数字');
  }
  return {
    syncEnabled: settingsForm.syncEnabled,
    metadataIntervalMs: Math.round(metadataSec * 1000),
    syncConcurrency: Math.round(concurrency),
    cacheTtlDays: Math.round(ttlDays),
    cleanupIntervalMs: Math.round(cleanupMin * 60000),
    partThresholdMb: Math.round(partThresholdMb),
    partSizeMb: Math.round(partSizeMb),
    partConcurrency: Math.round(partConcurrency),
  };
}

async function loadConsoleData(): Promise<void> {
  dataLoading.value = true;
  dataError.value = '';
  try {
    const [bucketsResponse, currentSettings, currentStatus, sitePassword] = await Promise.all([
      fetchAdminBuckets(),
      fetchAdminSettings(),
      fetchAdminStatus(),
      fetchAdminSitePassword(),
    ]);
    buckets.value = bucketsResponse.buckets;
    runtimeSettings.value = currentSettings;
    status.value = currentStatus;
    sitePasswordEnabled.value = sitePassword.enabled;
    applySettingsToForm(currentSettings);
  } catch (error) {
    if (handleUnauthorized(error)) return;
    dataError.value = errorText(error);
  } finally {
    dataLoading.value = false;
  }
}

async function checkAuth(): Promise<void> {
  authLoading.value = true;
  authError.value = '';
  try {
    const auth = await fetchAdminAuthStatus();
    initialized.value = auth.initialized;
    authenticated.value = auth.authenticated;
    if (auth.authenticated) {
      await loadConsoleData();
    }
  } catch (error) {
    authError.value = errorText(error);
  } finally {
    authLoading.value = false;
  }
}

async function submitAuth(): Promise<void> {
  if (authSubmitting.value) return;
  authError.value = '';

  const wasSetup = !initialized.value;
  if (wasSetup) {
    if (passwordInput.value.length < 8) {
      authError.value = '管理员密码至少需要 8 位';
      return;
    }
    if (passwordInput.value !== confirmPasswordInput.value) {
      authError.value = '两次输入的密码不一致';
      return;
    }
  } else if (!passwordInput.value) {
    authError.value = '请输入管理员密码';
    return;
  }

  authSubmitting.value = true;
  try {
    const response = wasSetup
      ? await setupAdmin(passwordInput.value)
      : await loginAdmin(passwordInput.value);
    setStoredAdminToken(response.token);
    initialized.value = true;
    authenticated.value = true;
    passwordInput.value = '';
    confirmPasswordInput.value = '';
    await loadConsoleData();
    showToast(wasSetup ? '管理员密码已设置，欢迎使用管理控制台' : '已登录管理控制台', 'success');
  } catch (error) {
    authError.value = errorText(error);
  } finally {
    authSubmitting.value = false;
  }
}

function logout(): void {
  setStoredAdminToken(null);
  authenticated.value = false;
  buckets.value = [];
  runtimeSettings.value = null;
  status.value = null;
  passwordInput.value = '';
  confirmPasswordInput.value = '';
  authError.value = '';
  showBucketForm.value = false;
  editingBucketId.value = null;
  showToast('已退出管理控制台', 'info');
}

async function pollStatus(): Promise<void> {
  if (!authenticated.value) return;
  try {
    const [currentStatus, bucketsResponse] = await Promise.all([
      fetchAdminStatus(),
      fetchAdminBuckets(),
    ]);
    status.value = currentStatus;
    buckets.value = bucketsResponse.buckets;
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      handleUnauthorized(error);
    }
  }
}

async function refreshStatus(): Promise<void> {
  if (statusRefreshing.value) return;
  statusRefreshing.value = true;
  try {
    await pollStatus();
  } catch (error) {
    showToast(errorText(error), 'error');
  } finally {
    statusRefreshing.value = false;
  }
}

// ---------------------------------------------------------------------------
// Bucket form
// ---------------------------------------------------------------------------

function resetBucketForm(): void {
  bucketForm.pathName = '';
  bucketForm.mock = false;
  bucketForm.secretId = '';
  bucketForm.secretKey = '';
  bucketForm.bucket = '';
  bucketForm.region = '';
  bucketForm.prefix = '';
  bucketForm.mockLatencyMs = '0';
  showBucketSecretKey.value = false;
  bucketTestResult.value = null;
  bucketFormError.value = '';
}

function scrollToBucketForm(): void {
  void nextTick(() => {
    document
      .getElementById('bucket-form-section')
      ?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  });
}

function openAddBucket(): void {
  editingBucketId.value = null;
  resetBucketForm();
  showBucketForm.value = true;
  scrollToBucketForm();
}

function openEditBucket(bucket: AdminBucketDto): void {
  editingBucketId.value = bucket.id;
  resetBucketForm();
  bucketForm.pathName = bucket.pathName;
  bucketForm.mock = bucket.mock;
  bucketForm.bucket = bucket.bucket;
  bucketForm.region = bucket.region;
  bucketForm.prefix = bucket.prefix;
  bucketForm.mockLatencyMs = String(bucket.mockLatencyMs);
  showBucketForm.value = true;
  scrollToBucketForm();
}

function cancelBucketForm(): void {
  showBucketForm.value = false;
  editingBucketId.value = null;
  resetBucketForm();
}

function buildBucketPayload(): AdminBucketInputDto {
  return {
    pathName: bucketForm.pathName.trim(),
    mock: bucketForm.mock,
    secretId: bucketForm.secretId.trim(),
    secretKey: bucketForm.secretKey.trim(),
    bucket: bucketForm.bucket.trim(),
    region: bucketForm.region.trim(),
    prefix: bucketForm.prefix.trim(),
    mockLatencyMs: Number(bucketForm.mockLatencyMs) || 0,
  };
}

function buildBucketTestPayload(): AdminBucketTestRequestDto {
  const payload: AdminBucketTestRequestDto = { ...buildBucketPayload() };
  if (editingBucketId.value !== null) payload.id = editingBucketId.value;
  return payload;
}

async function handleTestBucket(): Promise<void> {
  if (bucketTesting.value || bucketSaving.value) return;
  bucketTesting.value = true;
  bucketTestResult.value = null;
  bucketFormError.value = '';
  try {
    bucketTestResult.value = await testAdminBucket(buildBucketTestPayload());
  } catch (error) {
    if (handleUnauthorized(error)) return;
    bucketTestResult.value = { ok: false, message: errorText(error) };
  } finally {
    bucketTesting.value = false;
  }
}

async function handleSaveBucket(): Promise<void> {
  if (bucketSaving.value || bucketTesting.value) return;
  bucketSaving.value = true;
  bucketFormError.value = '';
  bucketTestResult.value = null;
  try {
    const payload = buildBucketPayload();
    const response =
      editingBucketId.value !== null
        ? await updateAdminBucket(editingBucketId.value, payload)
        : await createAdminBucket(payload);
    showToast(response.message, 'success');
    cancelBucketForm();
    await pollStatus();
    window.setTimeout(() => void pollStatus(), 700);
  } catch (error) {
    if (handleUnauthorized(error)) return;
    bucketFormError.value = errorText(error);
    showToast(bucketFormError.value, 'error');
  } finally {
    bucketSaving.value = false;
  }
}

function openDeleteBucket(bucket: AdminBucketDto): void {
  pendingDeleteBucket.value = bucket;
  deleteDialogOpen.value = true;
}

async function performDeleteBucket(): Promise<void> {
  deleteDialogOpen.value = false;
  const target = pendingDeleteBucket.value;
  if (!target || deleteRunning.value) return;
  deleteRunning.value = true;
  try {
    const response = await deleteAdminBucket(target.id);
    showToast(response.message, 'success');
    if (editingBucketId.value === target.id) cancelBucketForm();
    pendingDeleteBucket.value = null;
    await pollStatus();
  } catch (error) {
    if (handleUnauthorized(error)) return;
    showToast(errorText(error), 'error');
    await pollStatus();
  } finally {
    deleteRunning.value = false;
    pendingDeleteBucket.value = null;
  }
}

// ---------------------------------------------------------------------------
// Homepage access password
// ---------------------------------------------------------------------------

async function handleSaveSitePassword(): Promise<void> {
  if (sitePasswordSaving.value) return;
  const password = sitePasswordInput.value;
  if (password.length < 6) {
    sitePasswordError.value = '访问密码至少需要 6 位';
    return;
  }
  sitePasswordSaving.value = true;
  sitePasswordError.value = '';
  try {
    const result = await saveAdminSitePassword(password);
    sitePasswordEnabled.value = result.enabled;
    sitePasswordInput.value = '';
    showToast('主页访问密码已保存', 'success');
  } catch (error) {
    if (handleUnauthorized(error)) return;
    sitePasswordError.value = errorText(error);
  } finally {
    sitePasswordSaving.value = false;
  }
}

async function performDisableSitePassword(): Promise<void> {
  sitePasswordDisableDialogOpen.value = false;
  if (sitePasswordSaving.value) return;
  sitePasswordSaving.value = true;
  sitePasswordError.value = '';
  try {
    const result = await clearAdminSitePassword();
    sitePasswordEnabled.value = result.enabled;
    sitePasswordInput.value = '';
    showToast('主页访问密码已关闭', 'success');
  } catch (error) {
    if (handleUnauthorized(error)) return;
    sitePasswordError.value = errorText(error);
  } finally {
    sitePasswordSaving.value = false;
  }
}

// ---------------------------------------------------------------------------
// Settings & cleanup
// ---------------------------------------------------------------------------

async function handleSaveSettings(): Promise<void> {
  if (settingsSaving.value) return;
  settingsSaving.value = true;
  settingsError.value = '';
  try {
    const payload = buildSettingsPayload();
    const saved = await saveAdminSettings(payload);
    runtimeSettings.value = saved;
    applySettingsToForm(saved);
    showToast('同步与清理设置已保存并生效', 'success');
    await pollStatus();
    window.setTimeout(() => void pollStatus(), 600);
  } catch (error) {
    if (handleUnauthorized(error)) return;
    settingsError.value = errorText(error);
    showToast(settingsError.value, 'error');
  } finally {
    settingsSaving.value = false;
  }
}

async function performCleanup(): Promise<void> {
  cleanupDialogOpen.value = false;
  if (cleanupRunning.value) return;
  cleanupRunning.value = true;
  try {
    const result = await runAdminCleanup();
    if (result.skipped) {
      showToast('清理任务正在运行，请稍后重试', 'info');
    } else if (result.removedJobs === 0 && result.removedTempFiles === 0) {
      showToast('没有需要清理的过期缓存', 'info');
    } else {
      showToast(
        `已清理 ${result.removedJobs} 个文件，释放 ${formatBytes(result.freedBytes)}`,
        'success',
      );
    }
    await pollStatus();
  } catch (error) {
    if (handleUnauthorized(error)) return;
    showToast(errorText(error), 'error');
  } finally {
    cleanupRunning.value = false;
  }
}

onMounted(async () => {
  await checkAuth();
  statusTimer = window.setInterval(() => {
    if (authenticated.value) void pollStatus();
  }, 5000);
});

onBeforeUnmount(() => {
  if (statusTimer !== undefined) window.clearInterval(statusTimer);
});
</script>

<template>
  <div class="flex min-h-screen flex-col bg-muted/30">
    <div class="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-4 px-4 py-6 sm:px-6 lg:py-8">
      <header class="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div class="flex items-center gap-3">
          <BrandLogo class="size-10 shrink-0" />
          <div class="flex flex-col">
            <h1 class="text-lg font-semibold leading-tight tracking-tight">版本同步</h1>
            <span class="text-xs text-muted-foreground">管理控制台</span>
          </div>
        </div>

        <div class="flex flex-wrap items-center gap-2">
          <Button variant="outline" size="sm" @click="router.push('/')">
            <ArrowLeft class="size-3.5" />
            返回文件列表
          </Button>
          <Button
            v-if="authenticated"
            variant="ghost"
            size="sm"
            class="text-muted-foreground hover:text-foreground"
            @click="logout"
          >
            <LogOut class="size-3.5" />
            退出登录
          </Button>
        </div>
      </header>

      <!-- Checking auth -->
      <section
        v-if="authLoading"
        class="flex flex-col items-center justify-center gap-3 rounded-xl border bg-card p-12 text-sm text-muted-foreground shadow-sm"
      >
        <LoaderCircle class="size-5 animate-spin" />
        <span>正在检查登录状态…</span>
      </section>

      <!-- Login / first-run setup -->
      <section
        v-else-if="!authenticated"
        class="mx-auto w-full max-w-md rounded-xl border bg-card p-6 text-card-foreground shadow-sm sm:p-8"
      >
        <div class="mb-6 flex flex-col gap-2">
          <div
            class="flex size-10 items-center justify-center rounded-lg bg-muted text-foreground"
            aria-hidden="true"
          >
            <LockKeyhole class="size-5" />
          </div>
          <h2 class="mt-1 text-lg font-semibold tracking-tight">
            {{ initialized ? '管理员登录' : '初始化管理员密码' }}
          </h2>
          <p class="text-sm leading-relaxed text-muted-foreground">
            {{
              initialized
                ? '请输入管理员密码以进入控制台，管理存储桶与本地缓存。'
                : '首次使用请设置管理员密码。该密码用于登录管理控制台，之后可在控制台内配置存储桶。'
            }}
          </p>
        </div>

        <form class="flex flex-col gap-4" @submit.prevent="submitAuth">
          <div
            v-if="authError"
            role="alert"
            class="flex items-start gap-2.5 rounded-lg border border-destructive/30 bg-destructive/5 px-3.5 py-2.5 text-sm text-destructive"
          >
            <TriangleExclamationPoint class="mt-0.5 size-4 shrink-0" />
            <span class="break-words">{{ authError }}</span>
          </div>

          <div class="grid gap-2">
            <label for="admin-password" class="text-sm font-medium leading-none">管理员密码</label>
            <Input
              id="admin-password"
              v-model="passwordInput"
              type="password"
              :autocomplete="initialized ? 'current-password' : 'new-password'"
              :placeholder="initialized ? '请输入管理员密码' : '至少 8 位字符'"
              :disabled="authSubmitting"
            />
          </div>

          <div v-if="!initialized" class="grid gap-2">
            <label for="admin-password-confirm" class="text-sm font-medium leading-none">
              确认密码
            </label>
            <Input
              id="admin-password-confirm"
              v-model="confirmPasswordInput"
              type="password"
              autocomplete="new-password"
              placeholder="再次输入管理员密码"
              :disabled="authSubmitting"
            />
          </div>

          <Button type="submit" class="mt-1 w-full" :disabled="authSubmitting">
            <LoaderCircle v-if="authSubmitting" class="size-4 animate-spin" />
            <ShieldCheck v-else class="size-4" />
            {{
              authSubmitting
                ? '处理中…'
                : initialized
                  ? '登录控制台'
                  : '设置密码并进入控制台'
            }}
          </Button>
        </form>

        <p v-if="initialized" class="mt-4 text-center text-xs text-muted-foreground">
          密码由 ADMIN_PASSWORD 环境变量或首次初始化设置管理
        </p>
      </section>

      <!-- Authenticated console -->
      <template v-else>
        <div
          v-if="dataError"
          role="alert"
          class="flex items-center justify-between gap-3 rounded-lg border border-destructive/30 bg-destructive/5 px-4 py-3 text-sm text-destructive"
        >
          <span class="flex min-w-0 items-start gap-2.5">
            <TriangleExclamationPoint class="mt-0.5 size-4 shrink-0" />
            <span class="break-words">{{ dataError }}</span>
          </span>
          <Button variant="outline" size="sm" @click="loadConsoleData">重试</Button>
        </div>

        <section
          v-if="dataLoading && runtimeSettings === null"
          class="flex flex-col items-center justify-center gap-3 rounded-xl border bg-card p-12 text-sm text-muted-foreground shadow-sm"
        >
          <LoaderCircle class="size-5 animate-spin" />
          <span>正在加载控制台数据…</span>
        </section>

        <template v-else>
          <!-- Storage buckets management -->
          <section
            class="overflow-hidden rounded-xl border bg-card text-card-foreground shadow-sm"
          >
            <div
              class="flex flex-col gap-3 border-b p-5 sm:flex-row sm:items-start sm:justify-between"
            >
              <div class="flex min-w-0 flex-col gap-1.5">
                <div class="flex flex-wrap items-center gap-2">
                  <h2 class="text-base font-semibold tracking-tight">存储桶管理</h2>
                  <span class="text-sm text-muted-foreground">{{ buckets.length }} 个</span>
                </div>
                <p class="text-sm text-muted-foreground">
                  支持配置多个 COS 存储桶；路径名称对应本地缓存文件夹
                  <code class="rounded bg-muted px-1 py-0.5 font-mono text-xs text-foreground">DATA_DIR/files/&lt;路径名称&gt;</code>，保存后自动创建。
                </p>
              </div>
              <Button size="sm" class="shrink-0 self-start sm:self-auto" @click="openAddBucket">
                <Plus class="size-3.5" />
                添加存储桶
              </Button>
            </div>

            <Table class="min-w-[840px] table-fixed">
              <TableHeader>
                <TableRow class="hover:bg-transparent">
                  <TableHead class="w-auto pl-5">路径名称 / 本地目录</TableHead>
                  <TableHead class="w-60">数据源</TableHead>
                  <TableHead class="w-20 text-right">对象数</TableHead>
                  <TableHead class="w-52">同步状态</TableHead>
                  <TableHead class="w-32 pr-5 text-right">操作</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                <TableRow v-for="bucket in buckets" :key="bucket.id">
                  <TableCell class="max-w-0 pl-5">
                    <div class="flex min-w-0 flex-col gap-0.5">
                      <span class="truncate text-sm font-medium" :title="bucket.pathName">
                        {{ bucket.pathName }}
                      </span>
                      <span
                        class="truncate font-mono text-xs text-muted-foreground"
                        :title="`files/${bucket.pathName}`"
                      >
                        {{ bucket.localDir }}
                      </span>
                    </div>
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
                    {{ bucket.objectCount }}
                  </TableCell>
                  <TableCell>
                    <div class="flex flex-col gap-1">
                      <span
                        class="inline-flex items-center gap-1.5 text-sm"
                        :class="bucket.lastSyncError ? 'text-destructive' : 'text-foreground'"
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
                        class="max-w-[180px] truncate text-xs text-destructive"
                        :title="bucket.lastSyncError"
                      >
                        {{ bucket.lastSyncError }}
                      </p>
                    </div>
                  </TableCell>
                  <TableCell class="pr-5 text-right">
                    <div class="flex items-center justify-end gap-1">
                      <Button
                        variant="outline"
                        size="sm"
                        class="h-8 px-2.5"
                        @click="openEditBucket(bucket)"
                      >
                        <Pencil class="size-3.5" />
                        编辑
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        class="h-8 px-2 text-destructive hover:bg-destructive/5 hover:text-destructive"
                        :aria-label="`删除存储桶 ${bucket.pathName}`"
                        :title="`删除存储桶 ${bucket.pathName}`"
                        @click="openDeleteBucket(bucket)"
                      >
                        <Trash class="size-3.5" />
                      </Button>
                    </div>
                  </TableCell>
                </TableRow>

                <TableRow v-if="buckets.length === 0" class="hover:bg-transparent">
                  <TableCell colspan="5" class="h-40 text-center">
                    <div class="flex flex-col items-center justify-center gap-3 text-sm text-muted-foreground">
                      <span
                        class="flex size-10 items-center justify-center rounded-full border bg-muted/40 text-muted-foreground"
                        aria-hidden="true"
                      >
                        <Database class="size-5" />
                      </span>
                      <span>还没有配置存储桶，点击右上角“添加存储桶”开始配置。</span>
                    </div>
                  </TableCell>
                </TableRow>
              </TableBody>
            </Table>

            <!-- Add / edit bucket form -->
            <div
              v-if="showBucketForm"
              id="bucket-form-section"
              class="border-t bg-muted/10 p-5"
            >
              <div class="mb-4 flex flex-col gap-1">
                <h3 class="text-sm font-semibold tracking-tight">{{ bucketFormHeading }}</h3>
                <p class="text-xs text-muted-foreground">
                  路径名称用于创建本地缓存文件夹 files/&lt;路径名称&gt;，同一路径名称不可重复；修改路径名称会同步重命名本地文件夹。
                </p>
              </div>

              <form class="flex flex-col gap-5" @submit.prevent="handleSaveBucket">
                <div
                  v-if="bucketFormError"
                  role="alert"
                  class="flex items-start gap-2.5 rounded-lg border border-destructive/30 bg-destructive/5 px-3.5 py-2.5 text-sm text-destructive"
                >
                  <TriangleExclamationPoint class="mt-0.5 size-4 shrink-0" />
                  <span class="break-words">{{ bucketFormError }}</span>
                </div>

                <div class="grid gap-4 sm:grid-cols-2">
                  <div class="grid gap-2">
                    <label for="bucket-path-name" class="text-sm font-medium leading-none">
                      路径名称
                    </label>
                    <Input
                      id="bucket-path-name"
                      v-model="bucketForm.pathName"
                      autocomplete="off"
                      maxlength="64"
                      placeholder="例如 release、ftp-havon"
                      :disabled="bucketSaving || bucketTesting"
                    />
                    <p class="text-xs text-muted-foreground">
                      本地目录：DATA_DIR/files/{{ bucketForm.pathName.trim() || '&lt;路径名称&gt;' }}（自动创建）
                    </p>
                  </div>

                  <div class="flex flex-col gap-2">
                    <span class="text-sm font-medium leading-none">数据源模式</span>
                    <div
                      class="inline-flex h-9 w-fit items-center rounded-lg bg-muted p-1"
                      role="group"
                      aria-label="数据源模式"
                    >
                      <button
                        type="button"
                        class="inline-flex h-7 items-center gap-1.5 rounded-md px-3 text-sm font-medium outline-none transition-colors focus-visible:ring-[3px] focus-visible:ring-ring/50"
                        :class="
                          !bucketForm.mock
                            ? 'bg-background text-foreground shadow-xs'
                            : 'text-muted-foreground hover:text-foreground'
                        "
                        :aria-pressed="!bucketForm.mock"
                        @click="bucketForm.mock = false"
                      >
                        <Server class="size-3.5" />
                        真实 COS
                      </button>
                      <button
                        type="button"
                        class="inline-flex h-7 items-center gap-1.5 rounded-md px-3 text-sm font-medium outline-none transition-colors focus-visible:ring-[3px] focus-visible:ring-ring/50"
                        :class="
                          bucketForm.mock
                            ? 'bg-background text-foreground shadow-xs'
                            : 'text-muted-foreground hover:text-foreground'
                        "
                        :aria-pressed="bucketForm.mock"
                        @click="bucketForm.mock = true"
                      >
                        <Database class="size-3.5" />
                        Mock 演示
                      </button>
                    </div>
                    <p class="text-xs text-muted-foreground">
                      Mock 模式使用内置演示文件，不访问真实 COS。
                    </p>
                  </div>

                  <template v-if="!bucketForm.mock">
                    <div class="grid gap-2">
                      <label for="bucket-secret-id" class="text-sm font-medium leading-none">
                        SecretId
                      </label>
                      <Input
                        id="bucket-secret-id"
                        v-model="bucketForm.secretId"
                        autocomplete="off"
                        :disabled="bucketSaving || bucketTesting"
                        :placeholder="
                          editingBucket?.secretIdSet
                            ? `已配置（${editingBucket.secretIdHint}），留空保持不变`
                            : '请输入 SecretId'
                        "
                      />
                      <p class="text-xs text-muted-foreground">建议使用只读子账号的密钥。</p>
                    </div>

                    <div class="grid gap-2">
                      <label for="bucket-secret-key" class="text-sm font-medium leading-none">
                        SecretKey
                      </label>
                      <div class="relative">
                        <Input
                          id="bucket-secret-key"
                          v-model="bucketForm.secretKey"
                          :type="showBucketSecretKey ? 'text' : 'password'"
                          autocomplete="new-password"
                          class="pr-9"
                          :disabled="bucketSaving || bucketTesting"
                          :placeholder="
                            editingBucket?.secretKeySet
                              ? '已配置，留空保持不变'
                              : '请输入 SecretKey'
                          "
                        />
                        <button
                          type="button"
                          class="absolute right-1.5 top-1/2 inline-flex size-7 -translate-y-1/2 items-center justify-center rounded-sm text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50"
                          :aria-label="showBucketSecretKey ? '隐藏 SecretKey' : '显示 SecretKey'"
                          :title="showBucketSecretKey ? '隐藏' : '显示'"
                          @click="showBucketSecretKey = !showBucketSecretKey"
                        >
                          <EyeOff v-if="showBucketSecretKey" class="size-4" />
                          <Eye v-else class="size-4" />
                        </button>
                      </div>
                      <p class="text-xs text-muted-foreground">
                        密钥不会在页面回显，留空表示保持当前已保存值。
                      </p>
                    </div>

                    <div class="grid gap-2">
                      <label for="bucket-name" class="text-sm font-medium leading-none">Bucket</label>
                      <Input
                        id="bucket-name"
                        v-model="bucketForm.bucket"
                        autocomplete="off"
                        placeholder="examplebucket-1250000000"
                        :disabled="bucketSaving || bucketTesting"
                      />
                      <p class="text-xs text-muted-foreground">存储桶名称，包含 APPID 后缀。</p>
                    </div>

                    <div class="grid gap-2">
                      <label for="bucket-region" class="text-sm font-medium leading-none">
                        Region
                      </label>
                      <Input
                        id="bucket-region"
                        v-model="bucketForm.region"
                        autocomplete="off"
                        placeholder="ap-guangzhou"
                        :disabled="bucketSaving || bucketTesting"
                      />
                      <p class="text-xs text-muted-foreground">
                        例如 ap-guangzhou、ap-shanghai、ap-beijing。
                      </p>
                    </div>

                    <div class="grid gap-2 sm:col-span-2">
                      <label for="bucket-prefix" class="text-sm font-medium leading-none">
                        对象前缀（可选）
                      </label>
                      <Input
                        id="bucket-prefix"
                        v-model="bucketForm.prefix"
                        autocomplete="off"
                        placeholder="留空表示整个桶，例如 ftp-havon/"
                        :disabled="bucketSaving || bucketTesting"
                      />
                      <p class="text-xs text-muted-foreground">只同步指定前缀下的对象。</p>
                    </div>
                  </template>

                  <div v-else class="grid gap-2">
                    <label for="bucket-mock-latency" class="text-sm font-medium leading-none">
                      模拟下载延迟（毫秒）
                    </label>
                    <Input
                      id="bucket-mock-latency"
                      v-model="bucketForm.mockLatencyMs"
                      type="text"
                      inputmode="numeric"
                      autocomplete="off"
                      placeholder="0"
                      :disabled="bucketSaving || bucketTesting"
                    />
                    <p class="text-xs text-muted-foreground">
                      每个 64KB 数据块的模拟延迟，用于观察进度条；0 表示不限速。
                    </p>
                  </div>
                </div>

                <div
                  v-if="bucketTestResult"
                  role="status"
                  class="flex items-start gap-2.5 rounded-lg border px-3.5 py-3 text-sm"
                  :class="
                    bucketTestResult.ok
                      ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                      : 'border-destructive/30 bg-destructive/5 text-destructive'
                  "
                >
                  <CircleCheck v-if="bucketTestResult.ok" class="mt-0.5 size-4 shrink-0" />
                  <CircleX v-else class="mt-0.5 size-4 shrink-0" />
                  <span class="break-words">
                    {{ bucketTestResult.ok ? '连接测试成功：' : '连接测试失败：' }}{{ bucketTestResult.message }}
                  </span>
                </div>

                <div
                  class="flex flex-col-reverse gap-2 border-t pt-4 sm:flex-row sm:items-center sm:justify-end"
                >
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    :disabled="bucketSaving || bucketTesting"
                    @click="cancelBucketForm"
                  >
                    取消
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    :disabled="bucketTesting || bucketSaving"
                    @click="handleTestBucket"
                  >
                    <LoaderCircle v-if="bucketTesting" class="size-3.5 animate-spin" />
                    <PlugZap v-else class="size-3.5" />
                    {{ bucketTesting ? '测试中…' : '测试连接' }}
                  </Button>
                  <Button type="submit" size="sm" :disabled="bucketSaving || bucketTesting">
                    <LoaderCircle v-if="bucketSaving" class="size-3.5 animate-spin" />
                    <Save v-else class="size-3.5" />
                    {{
                      bucketSaving
                        ? '保存中…'
                        : editingBucketId !== null
                          ? '保存修改'
                          : '添加存储桶'
                    }}
                  </Button>
                </div>
              </form>
            </div>
          </section>

          <!-- Homepage access password -->
          <section
            class="overflow-hidden rounded-xl border bg-card text-card-foreground shadow-sm"
          >
            <div class="flex flex-col gap-1.5 border-b p-5">
              <div class="flex flex-wrap items-center gap-2">
                <h2 class="text-base font-semibold tracking-tight">主页访问密码</h2>
                <span
                  class="inline-flex items-center gap-1.5 text-xs"
                  :class="sitePasswordEnabled ? 'text-emerald-700' : 'text-muted-foreground'"
                >
                  <span
                    class="size-1.5 rounded-full"
                    :class="sitePasswordEnabled ? 'bg-emerald-500' : 'bg-muted-foreground/40'"
                    aria-hidden="true"
                  ></span>
                  {{ sitePasswordEnabled ? '已开启' : '未开启' }}
                </span>
              </div>
              <p class="text-sm text-muted-foreground">
                开启后访问首页需先输入访问密码；未登录时无法浏览元数据、创建同步任务、下载本地缓存或获取 COS
                直链，避免公网部署时被随意下载消耗 COS 流量。
              </p>
            </div>

            <div class="flex flex-col gap-4 p-5">
              <div
                v-if="sitePasswordError"
                role="alert"
                class="flex items-start gap-2.5 rounded-lg border border-destructive/30 bg-destructive/5 px-3.5 py-2.5 text-sm text-destructive"
              >
                <TriangleExclamationPoint class="mt-0.5 size-4 shrink-0" />
                <span class="break-words">{{ sitePasswordError }}</span>
              </div>

              <form
                class="flex flex-col gap-3 sm:flex-row sm:items-start"
                @submit.prevent="handleSaveSitePassword"
              >
                <div class="grid max-w-md flex-1 gap-2">
                  <label for="site-password-input" class="text-sm font-medium leading-none">
                    {{ sitePasswordEnabled ? '修改访问密码' : '设置访问密码' }}
                  </label>
                  <Input
                    id="site-password-input"
                    v-model="sitePasswordInput"
                    type="password"
                    placeholder="至少 6 位"
                    autocomplete="new-password"
                    :disabled="sitePasswordSaving"
                  />
                  <p class="text-xs text-muted-foreground">
                    修改或关闭后，已有首页登录会话会立即失效，需要使用新密码重新登录。
                  </p>
                </div>
                <div class="flex gap-2 sm:pt-6">
                  <Button
                    type="submit"
                    :disabled="sitePasswordSaving || sitePasswordInput.length === 0"
                  >
                    <LoaderCircle v-if="sitePasswordSaving" class="size-4 animate-spin" />
                    <Save v-else class="size-4" />
                    {{ sitePasswordSaving ? '保存中…' : '保存密码' }}
                  </Button>
                  <Button
                    v-if="sitePasswordEnabled"
                    type="button"
                    variant="outline"
                    :disabled="sitePasswordSaving"
                    @click="sitePasswordDisableDialogOpen = true"
                  >
                    关闭密码
                  </Button>
                </div>
              </form>
            </div>
          </section>

          <!-- Sync & cleanup settings -->
          <section
            class="overflow-hidden rounded-xl border bg-card text-card-foreground shadow-sm"
          >
            <div class="flex flex-col gap-1.5 border-b p-5">
              <h2 class="text-base font-semibold tracking-tight">同步与清理设置</h2>
              <p class="text-sm text-muted-foreground">
                控制文件同步开关，调整元数据刷新频率、同步并发、分片下载和缓存清理策略，保存后立即生效，无需重启服务。
              </p>
            </div>

            <div class="p-5">
              <form class="flex flex-col gap-4" @submit.prevent="handleSaveSettings">
                <div
                  v-if="settingsError"
                  role="alert"
                  class="flex items-start gap-2.5 rounded-lg border border-destructive/30 bg-destructive/5 px-3.5 py-2.5 text-sm text-destructive"
                >
                  <TriangleExclamationPoint class="mt-0.5 size-4 shrink-0" />
                  <span class="break-words">{{ settingsError }}</span>
                </div>

                <label
                  class="flex cursor-pointer items-start gap-3 rounded-lg border bg-muted/20 p-3.5"
                >
                  <input
                    id="settings-sync-enabled"
                    v-model="settingsForm.syncEnabled"
                    type="checkbox"
                    class="mt-0.5 size-4 shrink-0 accent-primary disabled:cursor-not-allowed disabled:opacity-50"
                    :disabled="settingsSaving"
                  />
                  <span class="flex flex-col gap-1">
                    <span class="text-sm font-medium leading-none">启用文件同步</span>
                    <span class="text-xs leading-relaxed text-muted-foreground">
                      开启后首页支持按需同步、缓存与断点续传；关闭后不显示同步选项，所有文件直接提供 COS
                      原始下载和复制链接按钮，不再创建新的同步任务。
                    </span>
                  </span>
                </label>

                <div class="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
                  <div class="grid gap-2">
                    <label for="settings-meta-interval" class="text-sm font-medium leading-none">
                      元数据同步间隔（秒）
                    </label>
                    <Input
                      id="settings-meta-interval"
                      v-model="settingsForm.metadataIntervalSec"
                      type="text"
                      inputmode="numeric"
                      autocomplete="off"
                      :disabled="settingsSaving"
                    />
                    <p class="text-xs text-muted-foreground">建议 10~30 秒，最小 5 秒</p>
                  </div>

                  <div class="grid gap-2">
                    <label for="settings-sync-concurrency" class="text-sm font-medium leading-none">
                      同步并发数
                    </label>
                    <Input
                      id="settings-sync-concurrency"
                      v-model="settingsForm.syncConcurrency"
                      type="text"
                      inputmode="numeric"
                      autocomplete="off"
                      :disabled="settingsSaving"
                    />
                    <p class="text-xs text-muted-foreground">同时从 COS 拉取的文件数（1~16）</p>
                  </div>

                  <div class="grid gap-2">
                    <label for="settings-cache-ttl" class="text-sm font-medium leading-none">
                      缓存保留天数
                    </label>
                    <Input
                      id="settings-cache-ttl"
                      v-model="settingsForm.cacheTtlDays"
                      type="text"
                      inputmode="numeric"
                      autocomplete="off"
                      :disabled="settingsSaving"
                    />
                    <p class="text-xs text-muted-foreground">按最后下载时间计算（1~3650）</p>
                  </div>

                  <div class="grid gap-2">
                    <label for="settings-cleanup-interval" class="text-sm font-medium leading-none">
                      自动清理间隔（分钟）
                    </label>
                    <Input
                      id="settings-cleanup-interval"
                      v-model="settingsForm.cleanupIntervalMin"
                      type="text"
                      inputmode="numeric"
                      autocomplete="off"
                      :disabled="settingsSaving"
                    />
                    <p class="text-xs text-muted-foreground">定时清理过期缓存的周期，最小 1 分钟</p>
                  </div>

                  <div class="grid gap-2">
                    <label for="settings-part-threshold" class="text-sm font-medium leading-none">
                      分片阈值（MB）
                    </label>
                    <Input
                      id="settings-part-threshold"
                      v-model="settingsForm.partThresholdMb"
                      type="text"
                      inputmode="numeric"
                      autocomplete="off"
                      :disabled="settingsSaving"
                    />
                    <p class="text-xs text-muted-foreground">大于该大小的文件启用分片下载（1~102400）</p>
                  </div>

                  <div class="grid gap-2">
                    <label for="settings-part-size" class="text-sm font-medium leading-none">
                      分片大小（MB）
                    </label>
                    <Input
                      id="settings-part-size"
                      v-model="settingsForm.partSizeMb"
                      type="text"
                      inputmode="numeric"
                      autocomplete="off"
                      :disabled="settingsSaving"
                    />
                    <p class="text-xs text-muted-foreground">每个 Range 分片的大小（1~1024）</p>
                  </div>

                  <div class="grid gap-2">
                    <label for="settings-part-concurrency" class="text-sm font-medium leading-none">
                      单任务分片并发数
                    </label>
                    <Input
                      id="settings-part-concurrency"
                      v-model="settingsForm.partConcurrency"
                      type="text"
                      inputmode="numeric"
                      autocomplete="off"
                      :disabled="settingsSaving"
                    />
                    <p class="text-xs text-muted-foreground">单个同步任务同时下载的分片数（1~16，默认 8）</p>
                  </div>
                </div>

                <div
                  class="flex flex-col-reverse gap-3 border-t pt-4 sm:flex-row sm:items-center sm:justify-between"
                >
                  <p class="max-w-lg text-xs leading-relaxed text-muted-foreground">
                    降低缓存保留天数后，可等待下次自动清理，或在下方手动执行一次清理。最大 COS
                    并发连接数约为“同步并发数 × 单任务分片并发数”。
                  </p>
                  <Button type="submit" :disabled="settingsSaving">
                    <LoaderCircle v-if="settingsSaving" class="size-4 animate-spin" />
                    <Save v-else class="size-4" />
                    {{ settingsSaving ? '保存中…' : '保存设置' }}
                  </Button>
                </div>
              </form>
            </div>
          </section>

          <!-- Cache management -->
          <section
            class="overflow-hidden rounded-xl border bg-card text-card-foreground shadow-sm"
          >
            <div
              class="flex flex-col gap-3 border-b p-5 sm:flex-row sm:items-center sm:justify-between"
            >
              <div class="flex flex-col gap-1.5">
                <div class="flex flex-wrap items-center gap-2">
                  <h2 class="text-base font-semibold tracking-tight">本地缓存管理</h2>
                </div>
                <p class="text-sm text-muted-foreground">
                  手动清理仅限管理员在控制台执行；系统仍会按保留期自动清理过期缓存。
                </p>
              </div>
              <Button
                variant="outline"
                size="sm"
                :disabled="statusRefreshing"
                @click="refreshStatus"
              >
                <RefreshCw :class="['size-3.5', statusRefreshing && 'animate-spin']" />
                刷新状态
              </Button>
            </div>

            <div class="flex flex-col gap-4 p-5">
              <div class="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <div class="rounded-lg border bg-muted/20 p-4">
                  <div class="flex items-center justify-between gap-2 text-xs font-medium text-muted-foreground">
                    <span>已缓存文件</span>
                    <HardDrive class="size-3.5" />
                  </div>
                  <div class="mt-2 text-2xl font-semibold tabular-nums tracking-tight">
                    {{ cache?.readyJobs ?? 0 }}
                  </div>
                  <div class="mt-1 text-xs text-muted-foreground">
                    占用 {{ formatBytes(cache?.readyBytes ?? 0) }}
                  </div>
                </div>

                <div class="rounded-lg border bg-muted/20 p-4">
                  <div class="flex items-center justify-between gap-2 text-xs font-medium text-muted-foreground">
                    <span>进行中任务</span>
                    <LoaderCircle class="size-3.5" />
                  </div>
                  <div class="mt-2 text-2xl font-semibold tabular-nums tracking-tight">
                    {{ activeJobCount }}
                  </div>
                  <div class="mt-1 text-xs text-muted-foreground">
                    排队 {{ status?.queuedJobCount ?? 0 }} · 运行 {{ status?.runningJobCount ?? 0 }}
                  </div>
                </div>

                <div class="rounded-lg border bg-muted/20 p-4">
                  <div class="flex items-center justify-between gap-2 text-xs font-medium text-muted-foreground">
                    <span>缓存保留期</span>
                    <Clock class="size-3.5" />
                  </div>
                  <div class="mt-2 text-2xl font-semibold tabular-nums tracking-tight">
                    {{ meta?.ttlDays ?? '—' }} 天
                  </div>
                  <div class="mt-1 text-xs text-muted-foreground">
                    {{
                      runtimeSettings
                        ? `每 ${formatInterval(runtimeSettings.cleanupIntervalMs)}自动清理`
                        : '按最后访问时间计算'
                    }}
                  </div>
                </div>

                <div class="rounded-lg border bg-muted/20 p-4">
                  <div class="flex items-center justify-between gap-2 text-xs font-medium text-muted-foreground">
                    <span>上次清理</span>
                    <RefreshCw class="size-3.5" />
                  </div>
                  <div class="mt-2 text-sm font-semibold tabular-nums tracking-tight">
                    {{ cache?.lastCleanupAt ? formatDateTime(cache.lastCleanupAt) : '尚未清理' }}
                  </div>
                  <div class="mt-1 text-xs text-muted-foreground">最近一次清理任务</div>
                </div>
              </div>

              <div
                class="flex flex-col gap-3 rounded-lg border border-destructive/20 bg-destructive/[0.03] p-4 sm:flex-row sm:items-center sm:justify-between"
              >
                <div class="flex items-start gap-3">
                  <span
                    class="flex size-9 shrink-0 items-center justify-center rounded-md border border-destructive/20 bg-background text-destructive"
                    aria-hidden="true"
                  >
                    <Trash class="size-4" />
                  </span>
                  <div class="flex flex-col gap-0.5">
                    <span class="text-sm font-medium">清理过期缓存</span>
                    <span class="text-xs text-muted-foreground">
                      立即删除超过保留期未访问的本地文件；正在下载或同步中的文件不会被删除。
                    </span>
                  </div>
                </div>
                <Button
                  variant="destructive"
                  size="sm"
                  class="shrink-0 self-start sm:self-auto"
                  :disabled="cleanupRunning"
                  @click="cleanupDialogOpen = true"
                >
                  <LoaderCircle v-if="cleanupRunning" class="size-3.5 animate-spin" />
                  <Trash v-else class="size-3.5" />
                  {{ cleanupRunning ? '清理中…' : '清理过期缓存' }}
                </Button>
              </div>
            </div>
          </section>
        </template>
      </template>
    </div>

    <ConfirmDialog
      v-model:open="deleteDialogOpen"
      title="删除存储桶"
      :description="deleteDescription"
      confirm-text="确认删除"
      cancel-text="取消"
      @confirm="performDeleteBucket"
    />

    <ConfirmDialog
      v-model:open="cleanupDialogOpen"
      title="清理过期缓存"
      :description="cleanupDescription"
      confirm-text="继续清理"
      cancel-text="取消"
      @confirm="performCleanup"
    />

    <ConfirmDialog
      v-model:open="sitePasswordDisableDialogOpen"
      title="关闭主页访问密码"
      description="关闭后任何能访问该地址的人都可以直接浏览和下载文件，确定关闭吗？"
      confirm-text="确认关闭"
      cancel-text="取消"
      @confirm="performDisableSitePassword"
    />

    <Toaster position="bottom-right" theme="light" close-button />
  </div>
</template>
