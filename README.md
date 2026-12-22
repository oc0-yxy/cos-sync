# 版本同步

内网 HTTP 文件门户：本地缓存腾讯云 COS 的对象元数据，用户在页面浏览桶内容，按需触发同步，同步完成后直接从本地磁盘下载，不再重复消耗 COS 流量。支持配置多个 COS 存储桶，每个存储桶通过自定义“路径名称”对应本地缓存文件夹；所有应用级配置统一在管理控制台维护。

## 功能特性

- **统一管理控制台（`/console`）**：支持添加、编辑、删除多个存储桶；COS 配置、元数据同步间隔、同步并发数、缓存保留天数、自动清理间隔全部在控制台表单中配置，保存后持久化并热生效，无需重启服务。
- **多存储桶与本地路径**：每个存储桶配置一个唯一的“路径名称”（如 `release`、`ftp-havon`），保存后自动在 `DATA_DIR/files/<路径名称>/` 创建本地缓存文件夹；首页先展示存储桶列表，点击进入对应存储桶浏览、搜索、同步和下载。修改路径名称会同步重命名本地文件夹并更新任务缓存路径。
- **管理员登录**：首次访问控制台可设置管理员密码；也可通过 `ADMIN_PASSWORD` 环境变量指定。登录后获得 12 小时有效的 Bearer token，管理接口均需鉴权。
- **主页访问密码**：可在管理控制台设置、修改或关闭独立的“主页访问密码”。开启后访问首页需先输入访问密码，登录成功获得 7 天有效的 `HttpOnly` 签名 Cookie；未登录访问浏览、状态、同步任务、本地下载、COS 直链接口均返回 401，避免公网部署时被随意下载消耗 COS 流量。修改或关闭密码会立即使旧会话失效。
- **COS 配置**：支持真实 COS 与 Mock 演示模式切换、连接测试、热应用；不再需要自定义域名配置。切换 Bucket / Region / 前缀 / 模式会清空该存储桶的旧元数据、任务和本地缓存并重新同步。SecretKey 永不回显，SecretId 仅返回脱敏提示。
- **本地元数据缓存**：后台按控制台设置的间隔调用各存储桶的 COS `ListObjects` 把对象元数据快照写入本地 SQLite；浏览、目录导航、搜索全部查本地库。
- **按需异步同步**：点击“同步”只创建任务并返回，后台 Worker 按控制台设置的并发数用官方 Node.js COS SDK 拉取文件，实时写入进度，任务状态持久化，刷新页面不丢失。
- **同步开关与 COS 直链下载**：控制台可关闭“启用文件同步”。关闭后首页隐藏同步选项、复选框和缓存状态，所有文件直接展示“下载”和“复制链接”按钮：下载按钮使用 COS SDK 生成临时签名直链（默认 24 小时有效）由浏览器直接从 COS 下载；“复制链接”复制同一个 COS 签名直链。关闭期间 `/api/jobs` 返回 403，Worker 不再领取新的同步任务。
- **分片并发与断点续传**：COS→同步机 的大文件下载支持按阈值拆分为多个 `Range` 分片并行拉取，分片状态写入 SQLite（`job_parts`），失败或服务重启后保留共享临时文件并只补下未完成分片；重试时若 COS 对象 ETag/大小未变化会复用原任务继续下载。本地 HTTP 下载本身已支持 `Range`，浏览器/下载工具可直接断点续传。
- **本地下载**：同步完成后按钮切换为“下载”，文件由 Node 直接从对应存储桶的本地缓存目录流式返回，支持 `Range` 断点续传、`HEAD` 请求和中文文件名。
- **已同步筛选**：首页工具栏提供“仅展示已同步”复选框，按完整层级展示。在存储桶列表页勾选时只显示有已同步文件的存储桶（列显示已同步文件数）；点击进入某个存储桶后，保留正常的目录层级导航，只展示包含已同步文件的子目录以及已就绪可下载的文件，支持在桶内搜索同步文件；取消勾选恢复展示全部内容。
- **去重与恢复**：同一存储桶内同一文件排队/同步中/已就绪时重复点击会复用原任务；服务异常重启后会把中断的 `running` 任务重新排队（最多尝试 3 次，超过则标记失败）。
- **清理策略**：系统按控制台设置的保留天数和清理周期自动清理过期缓存与残留临时文件；手动“清理过期缓存”仅在管理控制台提供，且接口要求管理员登录。普通文件列表页不提供清理入口。
- **Mock 模式**：在控制台添加/编辑存储桶时选择“Mock 演示”并保存，即可使用内置演示文件，不需要任何 COS 凭据。

## 技术栈

- 运行时：Node.js 22 LTS + TypeScript
- 后端：Fastify + better-sqlite3（WAL）+ `cos-nodejs-sdk-v5`
- 前端：Vue 3 + Vue Router + Vite + Tailwind CSS v4，采用 shadcn-vue 风格组件（`Button` / `Badge` / `Table` / `Input` / `Progress` / `AlertDialog` / Sonner），图标使用 Lucide；与后端共享 `shared/types.ts` 类型定义
- 下载：Node 流式响应（无需额外部署 Nginx）
- 测试：Node.js 内置测试运行器 + tsx

## 快速开始

### 1. 安装依赖

```bash
# 需要 Node.js >= 22.12
npm install
```

### 2. 配置 `.env`（仅服务级设置，全部可选）

```bash
cp .env.example .env
```

`.env` 只保留服务监听和数据目录设置，全部有默认值，可以直接使用：

```ini
HOST=0.0.0.0
PORT=3000
DATA_DIR=./data
LOG_LEVEL=info
# 可选：管理员登录密码；留空时首次打开 /console 在页面设置
ADMIN_PASSWORD=
```

> 存储桶、COS 密钥、元数据同步间隔、同步并发数、缓存保留天数和自动清理间隔都**不读取 `.env`**，统一在 `/console` 控制台配置并持久化到 `DATA_DIR/app.db`。旧的 `COS_*`、`META_SYNC_INTERVAL_MS`、`SYNC_CONCURRENCY`、`CACHE_TTL_DAYS`、`CLEANUP_INTERVAL_MS` 等环境变量会被忽略。

### 3. 构建并启动

```bash
npm run build
npm start
```

1. 打开 `http://<服务器IP>:3000/console`。
2. 首次访问时设置管理员密码（未设置 `ADMIN_PASSWORD` 时），或使用 `ADMIN_PASSWORD` 登录。
3. 在“存储桶管理”中点击“添加存储桶”，填写路径名称、选择真实 COS 或 Mock 演示，并填写 Bucket、Region、SecretId、SecretKey 等信息，点击“测试连接”后保存。保存后自动创建 `DATA_DIR/files/<路径名称>` 并开始同步元数据。
4. 建议先在“主页访问密码”中设置访问密码（至少 6 位），避免公网部署后被随意下载消耗 COS 流量；不需要时可随时修改或关闭。
5. 在“同步与清理设置”中按需调整是否启用文件同步、元数据同步间隔、同步并发数、缓存保留天数、自动清理间隔并保存。
6. 打开 `http://<服务器IP>:3000/`，输入主页访问密码后，在存储桶列表中点击对应路径名称进入浏览、同步和下载。

Windows 上后台运行可使用 NSSM、WinSW 或任务计划程序托管 `node dist/server/src/server.js`；Linux 上可使用 systemd。**注意保持单进程实例**，不要使用 PM2 cluster 模式，否则定时同步和任务队列会重复执行。

> 建议在控制台中使用只读子账号（仅授权目标桶/前缀的 GetObject、List 权限）的密钥，不要把主账号密钥配置到控制台。

### 4. Mock 演示模式

登录管理控制台，添加一个存储桶并在“数据源模式”选择 **Mock 演示**（可自定义路径名称如 `demo`，按需填写模拟下载延迟），保存即可看到内置演示文件。

```bash
npm run build && npm start
# 或开发模式（后端 3000，Vite 5173 代理 /api）：
npm run dev
```

Mock 模式下内置了文档、安装包、备份、中文文件名等 13 个演示对象。

## 环境变量

`.env` 仅支持以下服务级配置：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `HOST` | `0.0.0.0` | 服务监听地址 |
| `PORT` | `3000` | 服务端口 |
| `DATA_DIR` | `./data` | SQLite 数据库、控制台配置、`files/<路径名称>/` 缓存、`tmp/` 临时文件目录 |
| `LOG_LEVEL` | `info` | Fastify 日志级别 |
| `ADMIN_PASSWORD` | 空 | 可选管理员登录密码；留空时首次访问 `/console` 在页面中初始化 |

以下配置全部存储于 `DATA_DIR/app.db` 的 `app_state` / `buckets` 表中，由控制台维护：

| 控制台配置 | 默认值 | 说明 |
| --- | --- | --- |
| 存储桶列表 | 空 | 可添加多个存储桶；每个桶包含路径名称、Mock/真实模式、SecretId、SecretKey、Bucket、Region、对象前缀、Mock 延迟 |
| 主页访问密码 | 未设置（不验证） | 设置后首页需登录访问；至少 6 位，支持修改/关闭；修改或关闭会使旧登录 Cookie 立即失效 |
| 启用文件同步 | 开启 | 关闭后首页直接展示 COS 原始文件下载和复制链接按钮，不提供同步选项；新同步任务会被拒绝，已有任务可重新开启后继续 |
| 路径名称 | - | 唯一，不能包含 `/ \ : * ? " < > \|` 等字符、不能以点开头/结尾；对应本地文件夹 `DATA_DIR/files/<路径名称>` |
| 元数据同步间隔 | `15` 秒 | 允许 5 秒 ~ 1 小时，建议 10~30 秒 |
| 同步并发数 | `3` | 同时从 COS 拉取的文件数，1~16 |
| 缓存保留天数 | `7` 天 | 按最后下载/访问时间计算，1~3650 天 |
| 自动清理间隔 | `60` 分钟 | 定时清理过期缓存的周期，1 分钟 ~ 7 天 |
| 分片阈值 | `64` MB | 文件大于该大小时启用分片并行下载，1~102400 MB |
| 分片大小 | `32` MB | 每个 `Range` 分片的大小，1~1024 MB |
| 单任务分片并发数 | `8` | 单个同步任务同时下载的分片数，1~16；总连接数约等于“同步并发数 × 单任务分片并发数” |

> 安全提示：控制台保存的存储桶配置（包含 SecretId / SecretKey）以 JSON 形式存放在 `DATA_DIR/app.db` 中，API 永远不会回显 SecretKey，SecretId 仅返回脱敏提示；请务必限制服务器 `DATA_DIR` 的访问权限。管理员密码使用 `scrypt` 哈希存储。

## 工作流程

```
普通用户页面 /            管理控制台 /console
   │ 存储桶列表 → 浏览/同步/下载   │ 登录（首次初始化或 ADMIN_PASSWORD）
   │                              │ 存储桶增删改/连接测试、同步与清理设置、手动清理缓存
   ▼                              ▼
Fastify API ── admin 路由使用 Bearer token 校验；主页公开 API 在开启访问密码后校验签名 Cookie
  ├─ /api/site/auth/status|login|logout   主页访问密码状态、登录（写入 HttpOnly Cookie）与退出
  ├─ GET  /api/browse                     无 bucketId 返回存储桶列表；带 bucketId 浏览/搜索对应桶
  ├─ POST /api/jobs                       创建异步同步任务（{ bucketId, keys }），关闭同步时返回 403
  ├─ POST /api/direct-link                获取 COS 原始文件临时签名直链（{ bucketId, key }，默认 24 小时有效）
  ├─ GET  /api/direct-mock                Mock 存储桶的模拟直链流式下载（仅演示模式使用）
  ├─ GET  /api/download/:id               本地 data/files/<路径名称>/<jobId>（流式 + Range）
  ├─ /api/admin/auth/*                    管理员状态/初始化/登录
  ├─ GET/POST /api/admin/buckets          存储桶列表/新增
  ├─ POST /api/admin/buckets/test         连接测试（编辑时留空密钥可复用已保存值）
  ├─ PUT /api/admin/buckets/:id           编辑存储桶（路径改名/数据源切换）
  ├─ DELETE /api/admin/buckets/:id        删除存储桶及本地缓存目录
  ├─ GET/POST/DELETE /api/admin/site-password 主页访问密码状态/设置/关闭
  ├─ GET/POST /api/admin/settings         运行时设置读取/保存并热生效
  └─ POST /api/admin/cleanup              管理员手动清理过期缓存
后台服务
  ├─ BucketRegistry：管理多个存储桶的配置与适配器，控制台变更后热替换
  ├─ RuntimeSettingsStore：元数据间隔/并发/保留期/清理周期，持久化并动态生效
  ├─ MetadataService：按设置间隔逐桶分页 ListObjects，分别记录最近同步状态与错误
  ├─ JobWorker：按并发设置领取 queued 任务，写入临时文件后原子改名到桶对应目录
  └─ CleanupService：按保留天数与清理周期自动清理，并支持管理员手动触发
```

### 多存储桶与旧数据迁移

- 每个存储桶的元数据、目录、任务都带有 `bucket_id` 隔离存储；`GET /api/browse` 不带 `bucketId` 时返回存储桶列表，带 `bucketId` 时只返回该桶的数据。
- 本地缓存路径为 `DATA_DIR/files/<路径名称>/<jobId>`；添加存储桶时自动创建目录，修改路径名称时自动重命名目录并更新任务记录，切换数据源时清空该桶的旧元数据/任务/缓存文件并重新同步。
- 如果从旧版单存储桶数据库启动，会自动迁移：旧的 COS 配置转为第一个存储桶（路径名称优先取对象前缀的第一段，如 `ftp-havon/` → `ftp-havon`，否则取 Bucket 名称或 `default`），原有元数据、任务和缓存文件会迁移到新目录结构，管理员密码与清理时间等状态保持不变。

### 元数据同步

1. `MetadataService` 通过 `BucketRegistry` 中每个存储桶的适配器用 `getBucket` 分页拉取该桶前缀下的全部对象（`Key`、`Size`、`ETag`、`LastModified`）。
2. 仅对新增或变化的行做 upsert，全部拉取成功后再删除 COS 已不存在的对象；任一桶失败只保留该桶旧快照并记录各自错误，不影响其他桶。
3. 目录表由所有对象的路径前缀推导并增量维护。
4. 下一次同步在上一次执行完成后再等待当前设置的间隔时间；修改同步间隔后立即按新间隔重新排期。

> 注意：当前实现是**每次全量列举**。对于几千到几万对象的桶，15 秒一次没有问题；如果对象数量达到几十万以上，请在控制台调大同步间隔、通过“对象前缀”缩小范围，或后续改为事件通知增量更新。

### 控制台、存储桶配置与运行时设置

- **管理员认证**：`GET /api/admin/auth/status` 返回是否已初始化及当前 token 是否有效；首次初始化 `POST /api/admin/auth/setup` 或登录 `POST /api/admin/auth/login` 返回有效期 12 小时的签名 token。前端将 token 保存在 `sessionStorage`，管理接口通过 `Authorization: Bearer <token>` 访问。若设置了 `ADMIN_PASSWORD`，登录只接受该密码。
- **主页访问密码**：`GET/POST/DELETE /api/admin/site-password` 读取/设置/关闭访问密码（均需管理员 Bearer token）；密码使用 `scrypt` 哈希存放在 `app_state.site_password_hash`。登录接口 `POST /api/site/auth/login` 校验成功后签发 7 天有效的 HMAC 签名 Cookie（`cos_site_session`，`HttpOnly; SameSite=Lax; Path=/`），登录失败按 IP 限制频率（10 分钟内最多 8 次，超限锁 5 分钟）。开启密码后，除 `/api/health`、`/api/site/auth/*` 和 `/api/admin/*` 外的主页 API 均需有效 Cookie，否则返回 401；首页会切换到密码登录页，登录后提供“退出”按钮。
- **连接测试**：`POST /api/admin/buckets/test` 使用表单当前值（编辑时传 `id`，密钥留空沿用已保存密钥）创建临时适配器并调用 `probe()`，真实 COS 使用一次 `MaxKeys=1` 的列举请求验证连通性，超时 15 秒。
- **存储桶增删改**：新增时校验路径名称唯一并创建本地目录；编辑支持修改路径名称（迁移本地目录与任务路径）和修改数据源（清空旧缓存并重新同步）；删除会停止后台任务、清理元数据、任务记录和本地缓存文件夹后移除配置并重启后台循环。
- **同步与清理设置**：`POST /api/admin/settings` 校验并保存启用文件同步、元数据同步间隔、同步并发数、缓存保留天数、自动清理间隔、分片阈值、分片大小和单任务分片并发数。所有设置保存在控制台并可热生效：元数据定时器和清理定时器立即按新周期重排，Worker 下次调度使用新的同步开关、并发与分片配置；关闭同步后 Worker 暂停领取 queued 任务，重新开启后继续；修改保留天数后，可等待下次自动清理或到控制台手动清理一次。
- 控制台接口不会返回 SecretKey；SecretId 只返回 `前4位****后4位` 形式的脱敏提示，表单留空表示保持当前已保存值。

### 同步任务

- 任务表状态：`queued → running → ready / failed`。
- Worker 按当前并发设置领取任务；文件大小超过“分片阈值”时按“分片大小”拆分为多个分片（默认 64MB / 32MB），最多按“单任务分片并发数”并行发起带 `Range` 和 `If-Match` 的 COS 下载请求；小文件仍为单分片。
- 所有分片写入同一个预分配临时文件 `data/tmp/<jobId>.part` 的不同偏移位置，无需合并拷贝；分片进度和完成状态记录在 `job_parts` 表，任务进度最多每 200ms 写入 SQLite 一次。
- 单个分片请求失败会自动重试最多 3 次；整体任务因网络等瞬时错误失败时保留临时文件和已完成分片，点击“重试”且 COS 对象 ETag/大小未变化时会复用原任务继续下载；ETag 变化（412）、大小校验失败、对象不存在等致命错误会清空部分数据并标记失败。
- 服务重启会把中断的 `running` 任务重新排队，保留 `data/tmp/<jobId>.part` 中已完成分片，只补下未完成分片。
- 全部分片完成后校验文件总大小与元数据一致，再原子重命名为 `data/files/<路径名称>/<jobId>` 并清理分片记录。
- 原始文件名记录在数据库，下载时通过 `Content-Disposition` 还原，避免对象 key 中的中文、特殊字符、超长路径问题。

### 缓存清理

- 自动清理：`CleanupService` 启动时先执行一次，之后按控制台设置的清理周期执行，过期阈值取控制台设置的缓存保留天数。
- 手动清理：仅管理员登录 `/console` 后可在“本地缓存管理”中点击“清理过期缓存”并确认，调用受保护的 `POST /api/admin/cleanup`。普通用户页面没有清理入口，也没有公开的清理接口。
- 过期判断使用 `COALESCE(last_access_at, finished_at, updated_at)`，即最近一次下载时间优先。
- 下载请求中会登记到内存计数器，清理时跳过活跃下载。
- `data/tmp` 下未被活跃任务占用且超过 1 小时的临时文件会被清理。

## API 摘要

| 方法与路径 | 鉴权 | 说明 |
| --- | --- | --- |
| `GET /api/health` | 无 | 健康检查 |
| `GET /api/browse` | 无 | 返回存储桶列表、全局元数据状态 |
| `GET /api/browse?bucketId=&prefix=&page=&pageSize=` | 无 | 按目录浏览指定存储桶的本地元数据快照，附带每个文件的最新任务状态 |
| `GET /api/browse?bucketId=&q=关键词` | 无 | 在指定存储桶的对象 key 中搜索（最多返回 200 条，`totalFiles` 为总数） |
| `GET /api/browse?syncedOnly=1` | 无 | 不带 `bucketId` 时只返回有已同步文件的存储桶列表（含 `syncedCount`）；带 `bucketId` 时按目录层级返回已同步子目录与已就绪文件，配 `q` 时在该桶已同步文件中搜索 |
| `GET /api/status` | 无 | 全局元数据同步状态、缓存统计、排队/运行中任务数 |
| `POST /api/jobs` | 无 | 请求体 `{ "bucketId": 1, "keys": ["a/b.txt"] }`，单次最多 100 个 key，返回任务列表 |
| `GET /api/jobs/:id` | 无 | 查询单个任务状态与进度 |
| `GET/HEAD /api/download/:id` | 无 | 下载本地缓存文件，支持单段 `Range: bytes=...` |
| `GET /api/admin/auth/status` | 可选 Bearer | 返回 `{ initialized, authenticated }` |
| `POST /api/admin/auth/setup` | 无 | 首次设置管理员密码（`{ "password": "..." }`），已初始化时返回 409 |
| `POST /api/admin/auth/login` | 无 | 管理员登录，返回 `{ token, expiresAt }` |
| `GET /api/admin/buckets` | 管理员 | 读取已配置的存储桶列表（密钥脱敏） |
| `POST /api/admin/buckets/test` | 管理员 | 测试存储桶配置连接，返回 `{ ok, message }` |
| `POST /api/admin/buckets` | 管理员 | 添加存储桶，创建本地路径文件夹并后台同步 |
| `PUT /api/admin/buckets/:id` | 管理员 | 编辑存储桶（路径改名/数据源切换/密钥更新） |
| `DELETE /api/admin/buckets/:id` | 管理员 | 删除存储桶、元数据、任务与本地缓存目录 |
| `GET /api/admin/settings` | 管理员 | 读取元数据同步、并发、保留天数、清理周期设置 |
| `POST /api/admin/settings` | 管理员 | 校验并保存运行时设置，立即热生效 |
| `POST /api/admin/cleanup` | 管理员 | 立即执行一次过期缓存清理 |

错误统一返回 `{ "error": "..." }`。

## 开发与测试

```bash
npm run typecheck   # 后端 tsc + 前端 vue-tsc
npm test            # 单元测试 + API 集成测试（内置 TestAdapter，不访问真实 COS）
npm run dev         # 后端 watch + Vite 开发服务器
npm run build       # 编译后端到 dist/，构建前端到 web/dist/
```

测试覆盖：

- Range 解析、Content-Disposition、目录推导、前缀规范化、路径名称校验、存储配置解析与数据源签名、运行时设置校验与持久化；
- SQLite 多存储桶隔离、元数据快照 diff、目录/搜索查询、任务生命周期与重启恢复、旧版单存储桶数据库与缓存文件迁移；
- API：存储桶列表与浏览/搜索、任务去重/失败重试/大小校验/分片并行与断点续传/致命 ETag 变化清理/本地断点下载/HEAD/中文文件名/清理与活跃下载保护/后台定时元数据刷新；
- 管理控制台：首次初始化密码、环境变量密码、登录校验、伪造 token 拦截、管理接口鉴权、多存储桶增删改、路径名称重命名与本地目录迁移、数据源切换清空缓存、连接测试复用已保存密钥、运行时设置保存并更新状态。

## 目录结构

```
.
├── server/
│   └── src/
│       ├── app.ts          # Fastify 应用、路由、管理接口鉴权、静态资源
│       ├── server.ts       # 启动入口与优雅关闭
│       ├── config.ts       # 服务级环境变量加载（仅 host/port/dataDir/log/adminPassword）
│       ├── settings.ts     # 控制台运行时设置校验、持久化与动态读取
│       ├── admin.ts        # 管理员认证、会话 token、存储桶管理、运行时设置
│       ├── db.ts           # SQLite schema、旧库迁移与数据访问
│       ├── metadata.ts     # 多存储桶元数据定时同步（间隔动态读取）
│       ├── jobs.ts         # 任务创建、Worker 队列（并发动态读取、按桶目录落盘）
│       ├── cleanup.ts      # 定时清理（保留期/周期动态读取）
│       ├── tracker.ts      # 活跃下载计数
│       ├── cos/
│       │   ├── real.ts     # 腾讯云 COS SDK 适配器
│       │   ├── mock.ts     # Mock 演示数据源
│       │   ├── runtime.ts  # BucketRegistry、路径名称校验与配置解析
│       │   └── index.ts
│       ├── types.ts
│       └── utils.ts
├── web/
│   ├── index.html
│   ├── vite.config.ts
│   └── src/
│       ├── App.vue         # 根组件（RouterView）
│       ├── router.ts       # / 存储桶与文件列表，/console 管理控制台
│       ├── api.ts
│       ├── format.ts
│       ├── style.css       # Tailwind v4 + shadcn 风格 CSS 变量主题
│       ├── lib/utils.ts    # cn() 类名合并工具
│       ├── views/
│       │   ├── HomeView.vue    # 存储桶列表、文件浏览、同步状态、下载
│       │   └── ConsoleView.vue # 管理控制台：存储桶管理、同步与清理设置、缓存管理
│       └── components/
│           ├── ConfirmDialog.vue
│           └── ui/         # shadcn 风格基础组件（Button/Badge/Table/...）
├── shared/
│   └── types.ts            # 前后端共享的 API 类型
├── tests/
│   ├── unit.test.ts
│   └── api.test.ts
├── .env.example
├── package.json
├── tsconfig.server.json
└── README.md
```

## 第一版范围与后续可扩展

已包含多存储桶浏览/按需同步/本地下载、本地路径名称与目录管理、元数据自动刷新、定时清理、管理员控制台（存储桶增删改、连接测试、同步与清理设置热生效 + 管理员手动清理），以及管理员登录保护。

以下内容暂未实现，结构上可以直接追加：

- 目录级“同步整个前缀并打包成 zip”（需要处理大目录、Zip64、临时空间和后台压缩，压缩建议放到 `worker_threads`）。
- 每个登录用户的可浏览前缀权限、下载审计（当前普通文件页面默认部署在可信内网，仅控制台和清理操作需要管理员登录）。
- 控制台内修改管理员密码（当前密码由 `ADMIN_PASSWORD` 环境变量或首次初始化决定）。
- 针对百万级对象的增量元数据同步（COS 事件通知或清单文件）。
- 如需在 Node 前面增加 Nginx，可把本地文件下载替换为 `X-Accel-Redirect`，业务接口不变。
