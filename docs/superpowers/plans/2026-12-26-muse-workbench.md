# Muse Workbench Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 构建一款面向 macOS Apple Silicon (`arm64`) 的 Electron 多账号 `muse.ai` 桌面工作台，支持 10+ 账号独立会话与内置 `mihomo` 多节点并发代理、主窗口与弹出多窗口无刷新切换、以及统一拦截下载与本地素材库管理。

**Architecture:** 采用 Electron 主进程 + React/TypeScript 渲染进程（`electron-vite` 构建）+ 内置 `node:sqlite` 本地持久化 + 受管 `mihomo` (`darwin-arm64`) 多槽位代理引擎。每个账号对应独立 Chromium 分区 `persist:account-<id>` 与独立 `mihomo` 回环监听端口（挂载 `type: select` 槽位组实现热切节点零中断）；主窗口与独立弹出窗口之间通过迁移同一个 `WebContentsView` 实例实现无刷新切窗；主进程按分区单次绑定 `will-download` 拦截全部下载并入库，配合隐藏离屏 `<video>` 窗口零依赖提取视频封面。

**Tech Stack:** Electron 35+ (内置 Chromium 与 `node:sqlite`)、TypeScript 5、React 19、`electron-vite`、`electron-builder`、Tailwind CSS、Lucide React、`js-yaml`、Vitest、Bun 1.4+、官方 `mihomo` (`darwin-arm64`)。

**Spec:** `docs/superpowers/specs/2026-12-26-muse-workbench-design.md`

---

## Global Constraints

- 目标平台仅限 macOS Apple Silicon (`arm64`，M1/M2/M3/M4)，产出 `.dmg` / `.zip`，不做 Intel `x64` 兼容；目标机器不能依赖预装 Homebrew、Node、`v2rayN` 或 `ffmpeg`。
- 固定 Bundle ID：`com.museworkbench.app`；支持本地 ad-hoc 签名打包（含内置 `mihomo` 可执行权限与签名）及通过环境变量注入 Developer ID 证书。
- 目标站点为 `https://muse.ai`，登录流中的 `meta.com`、`facebook.com`、`instagram.com`、`accounts.google.com`、`platform.muse.ai` 跳转与 OAuth 弹窗必须留在同一 `persist:account-<id>` 分区与代理链路内。
- 严格 Fail-Closed：未绑定节点、订阅更新导致节点失效、本地密钥解密失败或 `mihomo` 异常时，槽位指向 `REJECT` 且阻止加载 `muse.ai`，绝不静默回退直连；所有账号视图强制 `webRTCIPHandlingPolicy = 'disable_non_proxied_udp'`。
- 严格不修改也不冲突用户本机 `v2rayN`（`127.0.0.1:10808`）与系统代理设置；受管 `mihomo` 动态探测高位回环端口（`24100` 起），`external-controller` 绑定 `127.0.0.1` 随机端口并启用每次启动随机生成的 `secret`。
- 禁止明文泄露订阅链接、节点配置密钥与代理密码：本地通过 Electron `safeStorage` 加密存储，运行期 `mihomo` 临时配置权限 `0600` 并在退出时清理，跨机含凭证备份采用口令派生的 `scrypt` + `AES-256-GCM`（`.musebackup`），日志严格脱敏。
- 默认下载归档根目录：`~/Documents/MuseWorkbenchAssets`，默认目录结构 `<root>/<YYYY-MM-DD>/<账号名安全slug>/`，重名自动递增 `filename (2).ext` 绝不覆盖；磁盘文件删除必须二次确认并走 `shell.trashItem` 移至废纸篓。
- 切号、弹出独立窗口、收回主窗口、切到素材库或设置时，均不得销毁或刷新活跃账号的 `WebContentsView`；删除账号不得删除已入库的本地素材文件。
- 阶段一完成后必须暂停进行 **Go / No-Go 真机验证**（用户用真实 `muse.ai` 账号与真实节点验证双号出口 IP 隔离、登录畅通与下载落盘），通过后再进入阶段二、三。

---

## Review Focus

以下 5 类高风险输入/故障模式是规格文档隐含但极易在实际使用中触发的问题，每条都已绑定到对应任务的测试用例中：

1. **真实机场节点名含空格、中文、竖线 `|`、倍率小数点或非法 YAML**（如截图中的 `美国洛杉矶08 | 三网推荐`、`日本东京02-0.1倍 | 电信联通`）：YAML 解析与 `mihomo` 控制接口必须完整保留原节点名并在 HTTP 路径中使用 `encodeURIComponent`，遇到畸形 YAML 返回结构化错误而非崩溃。（绑定至 Task 3）
2. **无付费证书重打包后 `safeStorage.decryptString()` 抛错**：Keychain ACL 变更导致旧密文无法解密时，`vault.ts` 必须按项捕获并返回 `{ ok: false, reason: 'decrypt_failed' }`，触发 Fail-Closed 与恢复引导，绝不导致启动白屏或崩溃。（绑定至 Task 2）
3. **弹出 / 收回 / 休眠再唤醒导致同一分区重复注册 `will-download`**：`Session` 按 `persist:account-<id>` 单例复用，必须用 `Set<string>` 去重绑定，确保每次下载只触发一次落盘与一条数据库记录。（绑定至 Task 5）
4. **同名文件并发下载、`blob:` 无扩展名下载与恶意账号名路径穿越**（如账号名含 `../`、`/`、`:`）：必须消毒目录名、按 `mimeType` 补全扩展名，并基于内存预留集合原子生成无碰撞路径，绝不越界写入归档目录之外或覆盖旧文件。（绑定至 Task 5）
5. **刷新订阅后某账号绑定节点消失，或 `mihomo` 子进程意外退出**：必须立即将受影响账号转入 `node_missing` / `engine_down` 的 Fail-Closed 状态，把对应槽位切回 `REJECT` 并阻止加载 `muse.ai`，绝不降级直连。（绑定至 Task 3 & Task 4）

---

## File Structure

```text
muse-workbench/
├── package.json                           # bun 脚本、Electron 35+ / React 19 / Tailwind / Vitest 依赖
├── tsconfig.json                          # 根 TypeScript 配置
├── tsconfig.node.json                     # main / preload / scripts 编译配置
├── tsconfig.web.json                      # renderer 编译配置
├── electron.vite.config.ts                # electron-vite 三端构建配置 (main/preload/renderer)
├── electron-builder.yml                   # macOS arm64 (.dmg/.zip) 打包与 extraResources 配置
├── vitest.config.ts                       # Vitest 单元测试配置
├── scripts/
│   ├── fetch-mihomo.ts                    # 拉取官方 mihomo darwin-arm64 二进制并校验 SHA256
│   └── after-pack.ts                      # 打包后修正内置 mihomo 权限并执行 ad-hoc 签名
├── resources/
│   └── bin/
│       └── mihomo                         # gitignored，受管 mihomo arm64 可执行文件
├── src/
│   ├── shared/
│   │   ├── types.ts                       # 全部共享领域类型定义
│   │   └── ipc.ts                         # IPC 通道常量与预加载桥接契约 MuseWorkbenchApi
│   ├── main/
│   │   ├── index.ts                       # 应用入口、主窗口启动、全生命周期与退出清理
│   │   ├── storage/
│   │   │   ├── database.ts                # node:sqlite Schema 建表、WAL 与迁移
│   │   │   ├── vault.ts                   # safeStorage 加解密封装与容错状态
│   │   │   ├── backupCrypto.ts            # 纯 JSON 导出与 scrypt + AES-256-GCM .musebackup
│   │   │   ├── backupService.ts           # 配置导出/导入编排服务（纯 JSON 与加密备份）
│   │   │   └── repositories.ts            # AccountRepo / NodeSourceRepo / AssetRepo / SettingsRepo
│   │   ├── proxy/
│   │   │   ├── proxyParser.ts             # Clash YAML proxies 解析与手动 HTTP/HTTPS/SOCKS5 解析
│   │   │   ├── portAllocator.ts           # 127.0.0.1 高位空闲端口探测 (24100+)
│   │   │   ├── mihomoConfig.ts            # 多槽位 mihomo 运行时 YAML 生成器 (REJECT 兜底)
│   │   │   ├── mihomoManager.ts           # mihomo 子进程托管、槽位热切、延迟测速、出口 IP 探测
│   │   │   ├── batchAssign.ts             # 10+ 账号不重复节点自动分配与冲突检测
│   │   │   └── subscriptionFetcher.ts     # 订阅 URL 拉取（支持直连或指定本机代理）
│   │   ├── browser/
│   │   │   ├── uaAndPolicy.ts             # Chrome UA 清洗与 OAuth 弹窗/域名策略
│   │   │   ├── sessionManager.ts          # 分区初始化、代理绑定、WebRTC 策略、Fail-Closed 门禁
│   │   │   └── windowManager.ts           # MainWindow 嵌入视图 + Pop-Out 独立窗口无刷新迁移与休眠
│   │   ├── downloads/
│   │   │   ├── pathResolver.ts            # 归档目录规则、账号名消毒、MIME 扩展名与防碰撞路径
│   │   │   ├── downloadManager.ts         # 每分区单次 will-download 拦截、进度广播、残留清理
│   │   │   ├── mediaProtocol.ts           # 只读安全协议 muse-media://（仅限库内路径，支持视频 Range）
│   │   │   └── assetService.ts            # 断链检测、磁盘+DB 同步重命名、移至废纸篓、批量导出
│   │   ├── thumbnails/
│   │   │   └── thumbnailWorker.ts         # 隐藏 BrowserWindow 离屏 <video>+<canvas> 抽帧缓存
│   │   └── ipc/
│   │       └── registerHandlers.ts        # IPC 路由注册与事件广播
│   ├── preload/
│   │   ├── index.ts                       # contextBridge 暴露 window.museApi
│   │   └── thumbnailPreload.ts            # 离屏缩略图抽帧窗口专用极简桥接
│   └── renderer/
│       ├── index.html                     # 主工作台页面入口
│       ├── popout.html                    # 独立弹出窗口顶部控制栏入口
│       ├── thumbnail.html                 # 隐藏离屏视频抽帧页面
│       └── src/
│           ├── main.tsx
│           ├── popoutMain.tsx
│           ├── styles.css
│           ├── App.tsx                    # 主工作台状态协调与视图切换
│           └── components/
│               ├── Sidebar.tsx            # 10+ 账号搜索/分组/状态筛选/重复节点提示/操作菜单
│               ├── AccountModal.tsx       # 新增/编辑账号（节点下拉或手动代理）
│               ├── BatchAccountModal.tsx  # 批量建号 + 按地区自动分配不同节点
│               ├── NodePoolModal.tsx      # YAML 导入 / 订阅刷新 / 全节点测速 / 手动代理池
│               ├── DownloadDrawer.tsx     # 实时下载进度队列抽屉
│               ├── AssetLibrary.tsx       # 统一本地素材库、内嵌播放器与批量导出
│               ├── SettingsView.tsx       # 归档规则、mihomo 路径、Keychain 恢复与加密备份
│               └── PopoutBar.tsx          # 独立弹出窗口顶部控制栏
└── tests/
    ├── storage/
    │   ├── vault.test.ts
    │   ├── backupCrypto.test.ts
    │   ├── backupFlow.test.ts
    │   └── repositories.test.ts
    ├── proxy/
    │   ├── proxyParser.test.ts
    │   ├── portAllocator.test.ts
    │   ├── mihomoConfig.test.ts
    │   ├── mihomoManager.test.ts
    │   └── batchAssign.test.ts
    ├── browser/
    │   ├── uaAndPolicy.test.ts
    │   └── windowManager.test.ts
    ├── downloads/
    │   ├── pathResolver.test.ts
    │   ├── downloadManager.test.ts
    │   └── assetService.test.ts
    └── main/
        └── stage1Smoke.test.ts
```

---

## Stage 1: 核心多节点工作台与真机登录验证（Go / No-Go 里程碑）

### Task 1: 项目脚手架、核心领域类型与 `mihomo` (`darwin-arm64`) 获取脚本

**Files:**
- Create: `.gitignore`, `package.json`, `tsconfig.json`, `tsconfig.node.json`, `tsconfig.web.json`, `electron.vite.config.ts`, `vitest.config.ts`
- Create: `src/shared/types.ts`, `src/shared/ipc.ts`
- Create: `scripts/fetch-mihomo.ts`
- Test: `tests/main/stage1Smoke.test.ts`

**Interfaces:**
- Consumes: 无
- Produces:
  - `src/shared/types.ts`: 导出 `AccountRuntimeState` (`'hibernated' | 'embedded' | 'popped_out'`), `ProxyBindingMode` (`'node' | 'manual' | 'system'`), `ProxyProtocol` (`'http' | 'https' | 'socks5'`), `ProxyHealthStatus` (`'idle' | 'ok' | 'node_missing' | 'decrypt_failed' | 'engine_down' | 'error'`), `AccountRecord`, `ProxyNodeSummary`, `ManualProxyInput`, `DownloadProgressEvent`, `AssetRecord`, `ArchiveLayoutRule` (`'date_account' | 'account_date' | 'flat'`), `AppSettings`, `ExportNamingMode` (`'original' | 'account_prefix'`)
  - `src/shared/ipc.ts`: 导出 `IPC_CHANNELS` 常量对象与 `MuseWorkbenchApi` 接口
  - `scripts/fetch-mihomo.ts`: `resolveMihomoAssetUrl(releaseJson: unknown): { name: string; downloadUrl: string }` 与 CLI 入口（下载解压官方 `mihomo-darwin-arm64` 至 `resources/bin/mihomo` 并设置 `0755` 权限）

- [ ] **Step 1: 初始化 Git 仓库与 `.gitignore`，提交既有设计文档**

运行：`git init && git add docs/ && git commit -m "docs: add Muse Workbench design spec and implementation plan"`（`.gitignore` 需忽略 `node_modules/`、`out/`、`dist/`、`resources/bin/mihomo`、`.DS_Store`）。

- [ ] **Step 2: 编写脚手架配置文件与 `package.json`**

在 `package.json` 中固定脚本（使用 `bun`）：`dev`（`electron-vite dev`）、`build`（`electron-vite build`）、`typecheck`（`tsc --noEmit -p tsconfig.node.json && tsc --noEmit -p tsconfig.web.json`）、`test`（`vitest run`）、`fetch:mihomo`（`bun run scripts/fetch-mihomo.ts`）、`package:mac`（`electron-vite build && electron-builder --mac --arm64`）。安装核心依赖：`electron` (>=35)、`electron-vite`、`electron-builder`、`react`、`react-dom`、`lucide-react`、`js-yaml`、`tailwindcss`、`@tailwindcss/vite`、`vitest`、`@types/node`、`@types/react`、`@types/react-dom`、`@types/js-yaml`。在 `electron.vite.config.ts` 中配置 `main`、`preload`（含 `index` 与 `thumbnailPreload`）、`renderer`（多入口 `index.html`、`popout.html`、`thumbnail.html`），并将 `node:sqlite` 保留为 Node 内置模块不打包。

- [ ] **Step 3: 编写失败的冒烟与脚本解析测试 `tests/main/stage1Smoke.test.ts`**

```ts
import { describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { IPC_CHANNELS } from '../../src/shared/ipc';
import { resolveMihomoAssetUrl } from '../../scripts/fetch-mihomo';

describe('Stage 1 environment and shared contracts', () => {
  it('supports built-in node:sqlite in memory', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY)');
    db.close();
    expect(true).toBe(true);
  });

  it('exposes core IPC channel groups', () => {
    expect(IPC_CHANNELS.ACCOUNTS_LIST).toBe('accounts:list');
    expect(IPC_CHANNELS.NODES_IMPORT_YAML).toBe('nodes:import-yaml');
    expect(IPC_CHANNELS.ASSETS_EXPORT_BATCH).toBe('assets:export-batch');
  });

  it('selects darwin-arm64 non-compatible gzip asset from GitHub release metadata', () => {
    const fakeRelease = {
      assets: [
        { name: 'mihomo-darwin-amd64-v1.19.0.gz', browser_download_url: 'https://example.com/amd64.gz' },
        { name: 'mihomo-darwin-arm64-v1.19.0.gz', browser_download_url: 'https://example.com/arm64.gz' },
        { name: 'mihomo-darwin-arm64-go120-v1.19.0.gz', browser_download_url: 'https://example.com/go120.gz' },
      ],
    };
    const picked = resolveMihomoAssetUrl(fakeRelease);
    expect(picked.name).toBe('mihomo-darwin-arm64-v1.19.0.gz');
  });
});
```

- [ ] **Step 4: 运行测试确认失败**

运行：`bun run test tests/main/stage1Smoke.test.ts`
Expected: FAIL（`src/shared/ipc` 与 `scripts/fetch-mihomo` 尚未创建）。

- [ ] **Step 5: 实现 `src/shared/types.ts`、`src/shared/ipc.ts` 与 `scripts/fetch-mihomo.ts`**

在 `src/shared/types.ts` 中定义完整领域类型（包含 `AccountRecord` 的 `id`, `name`, `groupName`, `notes`, `colorTag`, `proxyMode`, `boundNodeName`, `manualProxyId`, `lastExitIp`, `lastExitCountry`, `lastLatencyMs`, `healthStatus`, `runtimeState`, `sortOrder`, `createdAt`, `lastActiveAt`；`AssetRecord` 含 `accountNameSnapshot`, `filePath`, `missingOnDisk`, `thumbnailPath`, `mediaType`, `tags`, `note`；`AppSettings` 默认 `archiveRoot` 指向 `~/Documents/MuseWorkbenchAssets`、`archiveLayout: 'date_account'`、`bundleId: 'com.museworkbench.app'`）。在 `scripts/fetch-mihomo.ts` 中实现 `resolveMihomoAssetUrl`（优先匹配 `/^mihomo-darwin-arm64-v[\d.]+\.gz$/`）及 CLI 下载解压并 `chmod 0o755` 逻辑。

- [ ] **Step 6: 运行测试并拉取本机 `mihomo` `arm64` 二进制验证可执行**

运行：`bun run test tests/main/stage1Smoke.test.ts && bun run typecheck && bun run fetch:mihomo && ./resources/bin/mihomo -v`
Expected: 测试全部 PASS，类型检查 0 错误，输出 `Mihomo Meta ... darwin arm64`。

- [ ] **Step 7: 提交**

```bash
git add .gitignore package.json tsconfig*.json electron.vite.config.ts vitest.config.ts src/shared scripts/fetch-mihomo.ts tests/main/stage1Smoke.test.ts
git commit -m "chore: scaffold Electron app, shared types, and mihomo arm64 fetcher"
```

---

### Task 2: 加密 Vault、SQLite 持久化仓库与 `.musebackup` 加解密模块

**Files:**
- Create: `src/main/storage/vault.ts`
- Create: `src/main/storage/backupCrypto.ts`
- Create: `src/main/storage/database.ts`
- Create: `src/main/storage/repositories.ts`
- Test: `tests/storage/vault.test.ts`, `tests/storage/backupCrypto.test.ts`, `tests/storage/repositories.test.ts`

**Interfaces:**
- Consumes: `src/shared/types.ts`
- Produces:
  - `src/main/storage/vault.ts`:
    - `interface SafeStorageAdapter { isEncryptionAvailable(): boolean; encryptString(plain: string): Buffer; decryptString(buf: Buffer): string }`
    - `type DecryptResult = { ok: true; value: string } | { ok: false; reason: 'unavailable' | 'decrypt_failed'; errorMessage: string }`
    - `class SecretVault { constructor(adapter: SafeStorageAdapter); encrypt(plain: string): string; decrypt(encoded: string): DecryptResult }`
  - `src/main/storage/backupCrypto.ts`:
    - `encryptBackupPayload(payload: BackupPayload, passphrase: string): string`（生成 JSON 信封 `{ format: 'musebackup', version: 1, kdf: 'scrypt', cipher: 'aes-256-gcm', salt, iv, tag, ciphertext }`）
    - `decryptBackupPayload(rawText: string, passphrase: string): BackupPayload`
    - `sanitizeExportJson(payload: BackupPayload): PlainExportPayload`（剥离订阅 URL、节点密钥、手动代理密码，仅保留账号元数据与绑定节点名）
  - `src/main/storage/database.ts`:
    - `openAppDatabase(dbPath: string): DatabaseSync`（启用 WAL、外键约束并初始化 `accounts`、`node_sources`、`manual_proxies`、`assets`、`settings` 表）
  - `src/main/storage/repositories.ts`:
    - `class AppRepositories { constructor(db: DatabaseSync, vault: SecretVault); listAccounts(): AccountRecord[]; upsertAccount(...); deleteAccount(id: string): void; saveNodeSource(...); getActiveNodeSourceRaw(): DecryptResult | null; upsertManualProxy(...); listManualProxies(...); insertAsset(...); listAssets(filter?: AssetFilter): AssetRecord[]; updateAsset(...); deleteAssetRecord(id: string): void; getSettings(): AppSettings; updateSettings(patch: Partial<AppSettings>): AppSettings }`

- [ ] **Step 1: 编写失败测试（覆盖 Review Focus #2：Keychain ACL 变更导致解密失败绝不崩溃）**

在 `tests/storage/vault.test.ts` 中编写测试：
```ts
import { describe, expect, it } from 'vitest';
import { SecretVault } from '../../src/main/storage/vault';

describe('SecretVault', () => {
  it('round-trips encrypted secrets via adapter', () => {
    const adapter = {
      isEncryptionAvailable: () => true,
      encryptString: (s: string) => Buffer.from(`enc:${s}`, 'utf8'),
      decryptString: (b: Buffer) => b.toString('utf8').replace(/^enc:/, ''),
    };
    const vault = new SecretVault(adapter);
    const cipher = vault.encrypt('vless-secret-uuid');
    expect(cipher).not.toContain('vless-secret-uuid');
    expect(vault.decrypt(cipher)).toEqual({ ok: true, value: 'vless-secret-uuid' });
  });

  it('returns decrypt_failed instead of throwing when Keychain ACL changes', () => {
    const adapter = {
      isEncryptionAvailable: () => true,
      encryptString: (s: string) => Buffer.from(s, 'utf8'),
      decryptString: () => { throw new Error('Error while decrypting the ciphertext provided to safeStorage.decryptString.'); },
    };
    const vault = new SecretVault(adapter);
    const result = vault.decrypt(Buffer.from('stale').toString('base64'));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('decrypt_failed');
  });
});
```

在 `tests/storage/backupCrypto.test.ts` 中编写测试：验证 `encryptBackupPayload` 输出不包含明文订阅链接或密码；正确口令可完整还原 `BackupPayload`；错误口令抛 `InvalidPassphraseError`；`sanitizeExportJson` 彻底移除 `subscriptionUrl`、`rawYaml` 与 `password` 字段。

在 `tests/storage/repositories.test.ts` 中编写测试：验证使用 `:memory:` SQLite 增删改查账号、删除账号后已入库 `assets` 记录仍保留原 `accountNameSnapshot` 不被级联删除、以及 `SecretVault` 解密失败时读取节点源返回 `decrypt_failed` 状态而不崩溃。

- [ ] **Step 2: 运行测试确认失败**

运行：`bun run test tests/storage/`
Expected: FAIL（模块不存在）。

- [ ] **Step 3: 实现 `vault.ts`、`backupCrypto.ts`、`database.ts` 与 `repositories.ts`**

- `vault.ts` 使用 base64 编码存储 `safeStorage` Buffer，捕获全部解密异常转为 `DecryptResult`，禁止在异常信息中回显密文或明文。
- `backupCrypto.ts` 使用 Node 原生 `node:crypto`：`scryptSync(passphrase, salt, 32, { N: 16384, r: 8, p: 1 })` + 12 字节随机 IV + `aes-256-gcm`（认证标签校验防篡改）。
- `database.ts` 中 `assets` 表不设 `ON DELETE CASCADE` 外键删除，确保删账号不丢素材记录。

- [ ] **Step 4: 运行测试验证全部通过**

运行：`bun run test tests/storage/ && bun run typecheck`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/main/storage tests/storage
git commit -m "feat(storage): add SQLite repositories, safeStorage vault, and encrypted backup crypto"
```

---

### Task 3: Clash/`mihomo` 节点解析器、动态端口分配与受管 `mihomo` 多通道引擎

**Files:**
- Create: `src/main/proxy/proxyParser.ts`
- Create: `src/main/proxy/portAllocator.ts`
- Create: `src/main/proxy/mihomoConfig.ts`
- Create: `src/main/proxy/mihomoManager.ts`
- Create: `src/main/proxy/subscriptionFetcher.ts`
- Test: `tests/proxy/proxyParser.test.ts`, `tests/proxy/portAllocator.test.ts`, `tests/proxy/mihomoConfig.test.ts`, `tests/proxy/mihomoManager.test.ts`

**Interfaces:**
- Consumes: `src/shared/types.ts`
- Produces:
  - `src/main/proxy/proxyParser.ts`:
    - `parseClashYamlProxies(yamlText: string): { ok: true; proxies: Record<string, unknown>[]; summaries: ProxyNodeSummary[] } | { ok: false; error: string }`
    - `parseManualProxyString(input: string, defaultProtocol?: ProxyProtocol): ManualProxyInput | null`（支持 `protocol://user:pass@host:port`、`host:port:user:pass`、`host:port`）
    - `manualProxyToMihomoObject(id: string, name: string, input: ManualProxyInput): Record<string, unknown>`
  - `src/main/proxy/portAllocator.ts`:
    - `allocateFreeLoopbackPorts(count: number, startPort?: number): Promise<number[]>`（默认 `startPort = 24100`，通过实际 TCP listen on `127.0.0.1` 探测可用端口并立刻释放）
  - `src/main/proxy/mihomoConfig.ts`:
    - `interface SlotAllocation { slotId: string; accountId: string | null; port: number; groupName: string; targetProxyName: string }`
    - `generateMihomoRuntimeYaml(params: { controllerPort: number; controllerSecret: string; proxies: Record<string, unknown>[]; slots: SlotAllocation[] }): string`
  - `src/main/proxy/mihomoManager.ts`:
    - `class MihomoManager { start(binaryPath: string, runtimeDir: string, proxies: Record<string, unknown>[], initialAccountBindings: Map<string, string | null>): Promise<void>; stop(): Promise<void>; getAccountSlotPort(accountId: string): { ok: true; port: number; nodeName: string } | { ok: false; reason: 'engine_down' | 'node_missing' | 'unbound' }; assignAccountNode(accountId: string, nodeName: string | null): Promise<{ ok: boolean; reason?: string; reloaded?: boolean }>; reloadProxies(proxies: Record<string, unknown>[], bindings: Map<string, string | null>): Promise<{ missingAccountIds: string[] }>; testNodeDelay(nodeName: string, testUrl?: string, timeoutMs?: number): Promise<number | null>; probeSlotExitIp(accountId: string): Promise<{ ok: true; ip: string; country?: string; latencyMs: number } | { ok: false; error: string }>; onEngineExit(listener: (code: number | null) => void): () => void }`
  - `src/main/proxy/subscriptionFetcher.ts`:
    - `fetchSubscriptionYaml(url: string, options?: { proxyUrl?: string; timeoutMs?: number }): Promise<string>`

- [ ] **Step 1: 编写失败测试（覆盖 Review Focus #1 与 #5）**

在 `tests/proxy/proxyParser.test.ts` 中编写测试：
```ts
import { describe, expect, it } from 'vitest';
import { parseClashYamlProxies, parseManualProxyString } from '../../src/main/proxy/proxyParser';

describe('proxyParser', () => {
  it('preserves CJK, pipes, spaces, and decimal multipliers in node names', () => {
    const yaml = `
proxies:
  - name: "美国洛杉矶08 | 三网推荐"
    type: vless
    server: la08.example.com
    port: 443
    uuid: 11111111-1111-1111-1111-111111111111
  - name: "日本东京02-0.1倍 | 电信联通"
    type: vless
    server: jp02.example.com
    port: 443
    uuid: 22222222-2222-2222-2222-222222222222
`;
    const res = parseClashYamlProxies(yaml);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.summaries.map((n) => n.name)).toEqual([
        '美国洛杉矶08 | 三网推荐',
        '日本东京02-0.1倍 | 电信联通',
      ]);
    }
  });

  it('returns structured error on malformed YAML or missing proxies list', () => {
    expect(parseClashYamlProxies('proxies: [unclosed').ok).toBe(false);
    expect(parseClashYamlProxies('mode: rule\n').ok).toBe(false);
  });

  it('parses common manual proxy formats', () => {
    expect(parseManualProxyString('socks5://alice:p@ss@1.2.3.4:1080')).toEqual({
      protocol: 'socks5', host: '1.2.3.4', port: 1080, username: 'alice', password: 'p@ss',
    });
    expect(parseManualProxyString('5.6.7.8:8080:bob:secret', 'http')).toEqual({
      protocol: 'http', host: '5.6.7.8', port: 8080, username: 'bob', password: 'secret',
    });
  });
});
```

在 `tests/proxy/mihomoConfig.test.ts` 中编写测试：
- 验证每个 `slot` 生成独立 `listeners`（`listen: 127.0.0.1`, `type: mixed`, `proxy: slot-XX`）与独立 `proxy-groups`（`type: select`，且 `'REJECT'` 始终排第一）；
- 验证 `rules` 仅包含 `MATCH,REJECT`，`allow-lan: false`，`external-controller: 127.0.0.1:<port>` 与 `secret` 存在；
- 验证节点名含 `|` 与空格时 YAML 可被 `js-yaml` 无损回读。

在 `tests/proxy/portAllocator.test.ts` 中编写测试：验证分配出的 5 个端口互不相同、均 `>= 24100` 且自动跳过已被占用的端口。

在 `tests/proxy/mihomoManager.test.ts` 中编写测试（使用本地 mock HTTP server 模拟 `mihomo` controller API 检验调用路径，外加一条基于 `./resources/bin/mihomo` 的启动与退出清理集成测试）：
- 验证 `assignAccountNode` 对含中文和 `|` 的节点名调用 `PUT /proxies/${encodeURIComponent(groupName)}` 且不重启子进程；
- 验证 `reloadProxies` 后原绑定节点消失的账号被列入 `missingAccountIds`，其 `getAccountSlotPort` 返回 `{ ok: false, reason: 'node_missing' }` 且槽位被置为 `REJECT`（Review Focus #5）；
- 验证 `mihomo` 子进程意外退出时 `getAccountSlotPort` 立即返回 `{ ok: false, reason: 'engine_down' }` 并触发 `onEngineExit` 回调，且 `stop()` 删除运行时临时 YAML 文件。

- [ ] **Step 2: 运行测试确认失败**

运行：`bun run test tests/proxy/`
Expected: FAIL（模块尚未实现）。

- [ ] **Step 3: 实现 `proxyParser.ts`、`portAllocator.ts`、`mihomoConfig.ts`、`mihomoManager.ts` 与 `subscriptionFetcher.ts`**

关键实现约束：
- `mihomoConfig.ts` 预分配 `Math.max(accounts + 10, 30)` 个槽位，默认所有槽位初始节点为 `'REJECT'`，启动后由 `MihomoManager` 通过受鉴权控制 API（`Authorization: Bearer <secret>`）把已绑定账号切到各自目标节点。
- 写入运行时临时配置 `runtimeDir/mihomo-runtime.yaml` 时设置文件模式 `0o600`，`stop()` 与进程 `before-quit` 钩子强制删除该临时文件；日志不打印 `secret`、订阅 URL 或节点字段。
- `probeSlotExitIp` 通过目标槽位 `http://127.0.0.1:<slotPort>` 隧道请求轻量公网 IP 接口（如 `https://api.ip.sb/geoip` / 备用 `https://ipinfo.io/json`）并返回出口 IP、国家与 RTT。
- `parseManualProxyString` 对密码含 `@` 的 URL 从最后一个 `@` 分割鉴权段与主机段。

- [ ] **Step 4: 运行测试验证全部通过**

运行：`bun run test tests/proxy/ && bun run typecheck`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/main/proxy tests/proxy
git commit -m "feat(proxy): add Clash YAML parser and managed multi-slot mihomo engine"
```

---

### Task 4: 账号会话隔离管理器、`WebContentsView` 无刷新弹出与休眠生命周期

**Files:**
- Create: `src/main/browser/uaAndPolicy.ts`
- Create: `src/main/browser/sessionManager.ts`
- Create: `src/main/browser/windowManager.ts`
- Test: `tests/browser/uaAndPolicy.test.ts`, `tests/browser/windowManager.test.ts`

**Interfaces:**
- Consumes: `src/shared/types.ts`, `src/main/proxy/mihomoManager.ts`
- Produces:
  - `src/main/browser/uaAndPolicy.ts`:
    - `sanitizeChromeUserAgent(rawUa: string): string`（移除 `Electron/x.y.z` 与应用名片段，保留标准 macOS Chrome UA）
    - `shouldAllowInSessionPopup(url: string): boolean`（允许 `muse.ai`、`*.muse.ai`、`meta.com`、`*.meta.com`、`facebook.com`、`*.facebook.com`、`instagram.com`、`*.instagram.com`、`accounts.google.com`、`appleid.apple.com` 及 `about:blank` 在同分区内弹窗）
  - `src/main/browser/sessionManager.ts`:
    - `class AccountSessionManager { constructor(mihomo: MihomoManager, onBindDownload: (accountId: string, session: Electron.Session) => void); ensureAccountSession(account: AccountRecord): Promise<{ ok: true; session: Electron.Session; partition: string } | { ok: false; reason: ProxyHealthStatus; message: string }>; clearAccountSessionData(accountId: string): Promise<void> }`
  - `src/main/browser/windowManager.ts`:
    - `class WorkspaceWindowManager { attachMainWindow(win: Electron.BrowserWindow, getContentBounds: () => Electron.Rectangle): void; openOrFocusAccount(account: AccountRecord): Promise<{ ok: boolean; error?: string }>; popOutAccount(account: AccountRecord): Promise<{ ok: boolean; error?: string }>; dockAccountBack(accountId: string): boolean; hibernateAccount(accountId: string, force?: boolean): Promise<{ ok: boolean; blockedByActiveDownloads?: number }>; hibernateAllExcept(activeAccountId: string | null): Promise<{ hibernatedIds: string[]; skippedActiveDownloads: string[] }>; setEmbeddedOverlayVisible(visible: boolean): void; handleProxyEngineDown(): void; getRuntimeStates(): Record<string, AccountRuntimeState>; disposeAll(): void }`

- [ ] **Step 1: 编写失败测试**

在 `tests/browser/uaAndPolicy.test.ts` 中编写测试：
```ts
import { describe, expect, it } from 'vitest';
import { sanitizeChromeUserAgent, shouldAllowInSessionPopup } from '../../src/main/browser/uaAndPolicy';

describe('uaAndPolicy', () => {
  it('strips Electron and app tokens while preserving Chrome version', () => {
    const raw = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) muse-workbench/0.1.0 Chrome/134.0.6998.88 Electron/35.0.0 Safari/537.36';
    const cleaned = sanitizeChromeUserAgent(raw);
    expect(cleaned).not.toContain('Electron');
    expect(cleaned).not.toContain('muse-workbench');
    expect(cleaned).toContain('Chrome/134.0.6998.88');
  });

  it('keeps muse.ai and OAuth login domains inside the isolated session', () => {
    expect(shouldAllowInSessionPopup('https://muse.ai/create')).toBe(true);
    expect(shouldAllowInSessionPopup('https://www.facebook.com/v18.0/dialog/oauth')).toBe(true);
    expect(shouldAllowInSessionPopup('https://accounts.google.com/o/oauth2/v2/auth')).toBe(true);
    expect(shouldAllowInSessionPopup('javascript:alert(1)')).toBe(false);
  });
});
```

在 `tests/browser/windowManager.test.ts` 中编写测试（通过注入轻量的 `ViewFactory` / `WindowAdapter` mock，避免依赖无头 GUI）：
- 验证切到账号 B 时，账号 A 的 `WebContentsView` 实例保留在内存中未被销毁且 `reload()` 调用次数为 0；
- 验证 `popOutAccount` 与 `dockAccountBack` 复用**同一个 `WebContentsView` 实例**（引用相等 `===`，0 次重载），状态依次流转 `hibernated -> embedded -> popped_out -> embedded`；
- 验证 `setEmbeddedOverlayVisible(false)`（切到素材库）仅隐藏当前嵌入视图而不销毁；
- 验证当账号存在活跃下载时，`hibernateAccount(id, false)` 返回 `{ ok: false, blockedByActiveDownloads: 1 }` 并不销毁视图；
- 验证 `handleProxyEngineDown()` 触发 Fail-Closed：立即更新所有运行中账号为阻断提示态，阻止新导航加载 `muse.ai`（Review Focus #5）。

- [ ] **Step 2: 运行测试确认失败**

运行：`bun run test tests/browser/`
Expected: FAIL（模块不存在）。

- [ ] **Step 3: 实现 `uaAndPolicy.ts`、`sessionManager.ts` 与 `windowManager.ts`**

关键实现约束：
- `AccountSessionManager.ensureAccountSession` 对 `proxyMode !== 'system'` 的账号先查 `mihomo.getAccountSlotPort(account.id)`，若非 `ok` 直接返回 Fail-Closed 错误（不加载 `muse.ai`）；成功后调用 `session.setProxy({ proxyRules: 'http://127.0.0.1:<port>', proxyBypassRules: '<local>' })`，强制 `webRTCIPHandlingPolicy = 'disable_non_proxied_udp'`，并触发 `onBindDownload(account.id, session)`。
- 创建 `WebContentsView` 时设置 `webPreferences: { partition, sandbox: true, contextIsolation: true, nodeIntegration: false }`，覆盖 `userAgent`，并在 `setWindowOpenHandler` 中使用 `overrideBrowserWindowOptions: { webPreferences: { partition, sandbox: true } }` 确保 OAuth 弹窗继承同一隔离分区与代理。
- `WorkspaceWindowManager` 监听独立弹出窗口 `close` 事件：若该账号无活跃下载则执行休眠销毁；若有活跃下载则通知渲染端/弹出原生对话框让用户选择“收回主窗口继续下载”或“取消下载并关闭”。

- [ ] **Step 4: 运行测试验证全部通过**

运行：`bun run test tests/browser/ && bun run typecheck`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/main/browser tests/browser
git commit -m "feat(browser): add isolated session manager and zero-reload multi-window controller"
```

---

### Task 5: 统一资源下载拦截器与归档路径引擎

**Files:**
- Create: `src/main/downloads/pathResolver.ts`
- Create: `src/main/downloads/downloadManager.ts`
- Test: `tests/downloads/pathResolver.test.ts`, `tests/downloads/downloadManager.test.ts`

**Interfaces:**
- Consumes: `src/shared/types.ts`, `src/main/storage/repositories.ts`
- Produces:
  - `src/main/downloads/pathResolver.ts`:
    - `sanitizePathSegment(input: string, fallback?: string): string`
    - `inferExtensionFromMime(mimeType: string): string`
    - `class ArchivePathResolver { resolveUniquePath(params: { archiveRoot: string; layout: ArchiveLayoutRule; accountName: string; rawFilename: string; mimeType: string; now?: Date }): { finalPath: string; tempPath: string; finalFilename: string; relativeDir: string }; releaseReservation(finalPath: string): void }`
  - `src/main/downloads/downloadManager.ts`:
    - `class UnifiedDownloadManager { constructor(deps: { repos: AppRepositories; pathResolver: ArchivePathResolver; onProgress: (evt: DownloadProgressEvent) => void; onCompleted: (asset: AssetRecord) => void }); attachToSession(accountId: string, accountNameProvider: () => string, session: Electron.Session): void; getActiveDownloadCount(accountId?: string): number; cancelAccountDownloads(accountId: string): void }`

- [ ] **Step 1: 编写失败测试（覆盖 Review Focus #3 与 #4）**

在 `tests/downloads/pathResolver.test.ts` 中编写测试：
```ts
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ArchivePathResolver, sanitizePathSegment } from '../../src/main/downloads/pathResolver';

describe('ArchivePathResolver', () => {
  it('sanitizes traversal and illegal macOS path chars in account names', () => {
    expect(sanitizePathSegment('../../etc:passwd/evil')).toBe('etc_passwd_evil');
    expect(sanitizePathSegment('   ')).toBe('account');
  });

  it('prevents overwrite across concurrent same-name downloads and infers extension for blob downloads', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-assets-'));
    const resolver = new ArchivePathResolver();
    const fixedDate = new Date('2026-12-26T10:00:00Z');

    const first = resolver.resolveUniquePath({
      archiveRoot: root, layout: 'date_account', accountName: '账号01',
      rawFilename: 'video.mp4', mimeType: 'video/mp4', now: fixedDate,
    });
    const second = resolver.resolveUniquePath({
      archiveRoot: root, layout: 'date_account', accountName: '账号01',
      rawFilename: 'video.mp4', mimeType: 'video/mp4', now: fixedDate,
    });
    expect(first.finalPath.startsWith(root)).toBe(true);
    expect(first.finalFilename).toBe('video.mp4');
    expect(second.finalFilename).toBe('video (2).mp4');

    const blob = resolver.resolveUniquePath({
      archiveRoot: root, layout: 'flat', accountName: '账号01',
      rawFilename: 'blob', mimeType: 'video/mp4', now: fixedDate,
    });
    expect(blob.finalFilename.endsWith('.mp4')).toBe(true);
    fs.rmSync(root, { recursive: true, force: true });
  });
});
```

在 `tests/downloads/downloadManager.test.ts` 中编写测试（使用 EventEmitter mock `Session` 与 `DownloadItem`）：
- 验证对同一 `accountId` 连续调用 3 次 `attachToSession`（模拟弹出、收回、休眠再唤醒），触发一次 `will-download` 只产生 1 次落盘与 1 条 `insertAsset` 记录（Review Focus #3）；
- 验证下载完成时将 `.downloading` 临时文件重命名为最终路径、写入带 `accountNameSnapshot` 的 `AssetRecord` 并触发 `onCompleted`；
- 验证下载失败或取消时清理残留 `.downloading` 文件，不写入已完成的素材库，并释放路径预留。

- [ ] **Step 2: 运行测试确认失败**

运行：`bun run test tests/downloads/pathResolver.test.ts tests/downloads/downloadManager.test.ts`
Expected: FAIL。

- [ ] **Step 3: 实现 `pathResolver.ts` 与 `downloadManager.ts`**

- `ArchivePathResolver` 维护内存 `reservedPaths: Set<string>`，同步检测 `fs.existsSync(candidate) || reservedPaths.has(candidate)` 生成唯一路径，并校验 `path.resolve(finalPath)` 严格位于 `path.resolve(archiveRoot)` 之内。
- `UnifiedDownloadManager` 维护 `boundPartitions: Set<string>`，每分区只绑定一次 `session.on('will-download', ...)`；下载完成后通过 `fs.renameSync(tempPath, finalPath)` 提交原子成品。

- [ ] **Step 4: 运行测试验证全部通过**

运行：`bun run test tests/downloads/pathResolver.test.ts tests/downloads/downloadManager.test.ts && bun run typecheck`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/main/downloads/pathResolver.ts src/main/downloads/downloadManager.ts tests/downloads/
git commit -m "feat(downloads): add single-bind download interceptor and collision-safe archive resolver"
```

---

### Task 6: 阶段一可运行工作台闭环（IPC、Preload、主入口与最小 UI）+ Go/No-Go 真机验证

**Files:**
- Create: `src/main/ipc/registerHandlers.ts`
- Create: `src/main/index.ts`
- Create: `src/preload/index.ts`
- Create: `src/renderer/index.html`, `src/renderer/src/styles.css`, `src/renderer/src/main.tsx`, `src/renderer/src/App.tsx`
- Create: `src/renderer/src/components/Sidebar.tsx`, `src/renderer/src/components/AccountModal.tsx`, `src/renderer/src/components/NodePoolModal.tsx`, `src/renderer/src/components/DownloadDrawer.tsx`

**Interfaces:**
- Consumes: Task 1–5 全部后端模块与 `src/shared/ipc.ts`
- Produces:
  - `src/preload/index.ts`: 通过 `contextBridge.exposeInMainWorld('museApi', ...)` 暴露阶段一全部核心方法（导入 YAML / 订阅、节点测速、账号增改删、切号、弹出独立窗口、测出口 IP、订阅下载进度事件）
  - `src/main/index.ts`: 启动 `AppRepositories` -> `MihomoManager` -> `UnifiedDownloadManager` -> `AccountSessionManager` -> `WorkspaceWindowManager` -> `MainWindow`，并在 `before-quit` 时优雅停止 `mihomo` 并清理临时配置
  - 可直接通过 `bun run dev` 启动的阶段一 macOS 桌面应用

- [ ] **Step 1: 实现 `src/main/ipc/registerHandlers.ts`、`src/preload/index.ts` 与 `src/main/index.ts`**

在 `registerHandlers.ts` 中绑定阶段一全部 IPC Handler（`nodes:import-yaml`、`nodes:import-subscription`、`nodes:list`、`nodes:test-delay`、`accounts:list`、`accounts:save`、`accounts:delete`、`accounts:open`、`accounts:popout`、`accounts:dock`、`accounts:hibernate`、`accounts:test-exit-ip`、`downloads:list`、`settings:get`、`settings:update`），以及主窗口右侧 `WebContentsView` 的边界同步 IPC（`workspace:set-bounds`、`workspace:set-overlay-visible`）。在 `src/main/index.ts` 中保证单实例锁（`app.requestSingleInstanceLock()`）与 `will-quit` 时调用 `mihomo.stop()`。

- [ ] **Step 2: 实现阶段一工作台前端 UI（`App.tsx`、`Sidebar.tsx`、`AccountModal.tsx`、`NodePoolModal.tsx`、`DownloadDrawer.tsx`）**

UI 满足阶段一闭环验证：
- 左侧栏显示账号列表（名称、分组、绑定节点、运行状态点、出口 IP 徽章）、“导入节点”按钮与“+ 新增账号”按钮；“导入节点”弹窗同时支持选择本地 YAML 文件和粘贴订阅链接（并附带可选的“拉取订阅时使用本地代理”输入框，如 `http://127.0.0.1:10808`，避免订阅域名被墙拉不到）；
- 顶部紧凑工具栏显示后退/前进/刷新、当前账号节点与出口 IP 检测按钮、弹出独立窗口按钮、休眠按钮与下载抽屉角标；
- 中央区域用 `ResizeObserver` 精确上报 `WebContentsView` 像素坐标；若当前账号 Fail-Closed（未绑节点/节点失效/引擎异常）则展示清晰错误卡片并引导修复，绝不显示空白页；
- 下载抽屉实时展示进度条、来源账号、文件名与“在 Finder 打开”按钮。

- [ ] **Step 3: 运行全量单测、类型检查与构建检查**

运行：`bun run test && bun run typecheck && bun run build`
Expected: 全部测试 PASS，TypeScript 0 错误，`electron-vite build` 生成 `out/main`、`out/preload`、`out/renderer` 无报错。

- [ ] **Step 4: 提交阶段一里程碑代码**

```bash
git add src/main/ipc src/main/index.ts src/preload/index.ts src/renderer
git commit -m "feat: complete Stage 1 runnable multi-node muse.ai workbench"
```

- [ ] **Step 5: 【阶段一 Go / No-Go 真机验证关卡】暂停交由用户实测**

运行 `bun run dev` 启动应用，请用户用自己的真实配置完成 4 项验证：
1. 导入现有 Clash/`mihomo` YAML 文件（或订阅链接），看到二十多个 VLESS 节点列表。
2. 创建 2 个测试账号，分别绑定 2 个不同地区节点（如 `美国洛杉矶08` 与 `美国圣何塞04`），点击“测出口 IP”，确认显示 **2 个不同的海外出口 IP** 且用户本机 `v2rayN` 未受影响。
3. 在 2 个账号中分别打开 `https://muse.ai` 并手动登录，验证登录流与 OAuth 弹窗畅通、切号互不串号且无需重登。
4. 在任一账号中点击下载一个生成素材，确认静默保存到 `~/Documents/MuseWorkbenchAssets/<日期>/<账号名>/` 且在下载抽屉中可见。

*（通过验证后再进入 Stage 2 与 Stage 3。）*

---

## Stage 2: 极致指纹隔离、10+ 账号规模化管理、弹出窗口与跨机加密迁移

### Task 6.5: 账号持久化指纹配置、GeoIP 时区/语言自动匹配与 CDP + 早期注入引擎

**Files:**
- Create: `src/main/browser/fingerprintProfile.ts`, `src/main/browser/fingerprintInjector.ts`, `src/main/browser/cdpFingerprint.ts`
- Modify: `src/shared/types.ts`, `src/main/storage/database.ts`, `src/main/storage/repositories.ts`, `src/main/proxy/mihomoManager.ts`, `src/main/browser/sessionManager.ts`, `src/main/browser/electronWindowAdapter.ts`
- Test: `tests/browser/fingerprint.test.ts`

**Interfaces:**
- Produces:
  - `generateAccountFingerprint(seed?: string, geoHint?: { country?: string; timezone?: string }): AccountFingerprintProfile`
  - `resolveEffectiveLocaleAndTimezone(profile: AccountFingerprintProfile, geoHint?: { country?: string; timezone?: string }): { timezoneId: string; locale: string; languages: string[]; acceptLanguage: string }`
  - `buildFingerprintInjectionScript(profile: AccountFingerprintProfile, resolved: { locale: string; languages: string[] }): string`
  - `applyCdpFingerprint(webContents: Electron.WebContents, profile: AccountFingerprintProfile, resolved: ResolvedGeoProfile): Promise<void>`

---

### Task 7: 10+ 账号分组筛选、批量建号、自动分配节点与手动 HTTP/SOCKS5 代理

**Files:**
- Create: `src/main/proxy/batchAssign.ts`, `src/renderer/src/components/BatchAccountModal.tsx`
- Modify: `src/renderer/src/components/Sidebar.tsx`, `src/renderer/src/components/AccountModal.tsx`, `src/renderer/src/components/NodePoolModal.tsx`, `src/main/ipc/registerHandlers.ts`, `src/main/storage/repositories.ts`, `src/main/proxy/mihomoManager.ts`
- Test: `tests/proxy/batchAssign.test.ts`

**Interfaces:**
- Consumes: `AppRepositories`, `MihomoManager`, `parseManualProxyString`
- Produces:
  - `src/main/proxy/batchAssign.ts`:
    - `autoAssignDistinctNodes(accountIds: string[], candidateNodeNames: string[], existingBindings: Map<string, string | null>): Map<string, string>`（优先分配未被占用的节点，尽量避免多账号撞节点）
    - `findDuplicateNodeBindings(accounts: AccountRecord[]): Map<string, string[]>`（返回被 2 个及以上账号共同绑定的节点名及其账号 ID 列表）

- [ ] **Step 1: 编写失败测试 `tests/proxy/batchAssign.test.ts`**

```ts
import { describe, expect, it } from 'vitest';
import { autoAssignDistinctNodes, findDuplicateNodeBindings } from '../../src/main/proxy/batchAssign';

describe('batchAssign', () => {
  it('assigns unused distinct nodes before reusing existing ones', () => {
    const existing = new Map<string, string | null>([['a1', 'US-01']]);
    const assigned = autoAssignDistinctNodes(['a2', 'a3'], ['US-01', 'US-02', 'JP-01'], existing);
    expect(assigned.get('a2')).toBe('US-02');
    expect(assigned.get('a3')).toBe('JP-01');
  });

  it('detects duplicate node bindings across accounts', () => {
    const dupes = findDuplicateNodeBindings([
      { id: 'a1', proxyMode: 'node', boundNodeName: 'US-01' } as any,
      { id: 'a2', proxyMode: 'node', boundNodeName: 'US-01' } as any,
      { id: 'a3', proxyMode: 'node', boundNodeName: 'JP-01' } as any,
    ]);
    expect(dupes.get('US-01')).toEqual(['a1', 'a2']);
    expect(dupes.has('JP-01')).toBe(false);
  });
});
```

- [ ] **Step 2: 运行测试确认失败**

运行：`bun run test tests/proxy/batchAssign.test.ts`
Expected: FAIL。

- [ ] **Step 3: 实现 `batchAssign.ts` 并接入 10+ 账号规模化 UI 与手动代理支持**

- `Sidebar.tsx` 增加按名称/备注/出口 IP 搜索、分组筛选下拉、运行状态筛选（全部 / 运行中 / 已弹出 / 休眠）、重复节点冲突橙色警告徽章、右键菜单（弹出/收回/休眠/测 IP/清缓存/编辑/删除）及“一键休眠除当前外所有账号”按钮与活跃实例计数。
- `BatchAccountModal.tsx` 支持多行粘贴批量建号（`别名,分组,备注`）+ 按关键词筛选节点池一键分配不重复节点。
- `NodePoolModal.tsx` 补齐“批量测全部节点延迟”、“批量检测全部账号出口 IP（限并发 4）”与“手动添加 HTTP/HTTPS/SOCKS5 代理（转入 `mihomo` proxies 池统一路由）”。
- 删除账号弹窗默认勾选“同时清理该账号本地会话缓存”，明确提示“不会删除已下载入库的素材”。

- [ ] **Step 4: 运行测试与构建验证**

运行：`bun run test && bun run typecheck && bun run build`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/main/proxy/batchAssign.ts src/main/ipc src/main/storage src/renderer/src/components tests/proxy/batchAssign.test.ts
git commit -m "feat(accounts): add 10+ account scale filters, batch auto-assign, and manual proxy pool"
```

---

### Task 8: 独立弹出窗口顶部控制栏、设置页与 Keychain 容错恢复 UI

**Files:**
- Create: `src/renderer/popout.html`, `src/renderer/src/popoutMain.tsx`, `src/renderer/src/components/PopoutBar.tsx`
- Create: `src/renderer/src/components/SettingsView.tsx`
- Modify: `src/main/browser/windowManager.ts`, `src/main/ipc/registerHandlers.ts`, `src/renderer/src/App.tsx`

**Interfaces:**
- Consumes: `WorkspaceWindowManager`, `IPC_CHANNELS`, `AppSettings`
- Produces:
  - 独立弹出窗口顶部 `44px` 控制栏（显示账号名称与色标、后退/前进/刷新、当前节点与出口 IP 徽章、下载中提示、一键`收回主窗口`、`休眠并关闭`）
  - 设置页：修改归档根目录（调用系统 `dialog.showOpenDialog`）、切换目录结构规则（`按日期/账号` / `按账号/日期` / `平铺`）、自定义 `mihomo` 路径、系统代理模式说明与 `safeStorage` 解密失败恢复横幅

- [ ] **Step 1: 实现 `popout.html`、`popoutMain.tsx` 与 `PopoutBar.tsx` 并联调 `windowManager.ts`**

在 `WorkspaceWindowManager.popOutAccount` 中为独立 `BrowserWindow` 加载 `popout.html?accountId=<id>` 作为顶部控制栏，并将账号对应的 `WebContentsView` 精准定位在 `y = 44, height = winHeight - 44`，监听窗口 `resize` 实时更新 bounds；点击`收回主窗口`无缝迁回主窗；点击关闭按钮时如有进行中下载弹出原生三选一确认框（“收回主窗口继续下载” / “取消下载并关闭” / “继续保留窗口”）。

- [ ] **Step 2: 实现 `SettingsView.tsx` 与 Keychain 解密失败恢复引导**

在 `App.tsx` 启动拉取状态时，若主进程报告 `vaultDecryptFailed === true`，顶部展示非阻塞告警横幅，引导用户一键跳转设置页重新导入订阅或从 `.musebackup` 加密备份恢复。

- [ ] **Step 3: 运行测试、类型检查与构建验证**

运行：`bun run test && bun run typecheck && bun run build`
Expected: PASS。

- [ ] **Step 4: 提交**

```bash
git add src/renderer/popout.html src/renderer/src/popoutMain.tsx src/renderer/src/components/PopoutBar.tsx src/renderer/src/components/SettingsView.tsx src/renderer/src/App.tsx src/main/browser/windowManager.ts src/main/ipc/registerHandlers.ts
git commit -m "feat(ui): add pop-out window toolbar, settings panel, and Keychain recovery UX"
```

---

### Task 9: 跨台 Apple 芯片 Mac 配置导出与 `.musebackup` 口令加密迁移

**Files:**
- Create: `src/main/storage/backupService.ts`
- Modify: `src/main/ipc/registerHandlers.ts`, `src/preload/index.ts`, `src/renderer/src/components/SettingsView.tsx`
- Test: `tests/storage/backupFlow.test.ts`

**Interfaces:**
- Consumes: `encryptBackupPayload`, `decryptBackupPayload`, `sanitizeExportJson`, `AppRepositories`, `MihomoManager`
- Produces:
  - `src/main/storage/backupService.ts`:
    - `exportConfigToFile(deps, options: { targetPath: string; includeSecrets: boolean; passphrase?: string }): Promise<void>`
    - `importConfigFromFile(deps, options: { sourcePath: string; passphrase?: string }): Promise<{ importedAccounts: number; importedNodeSource: boolean; importedManualProxies: number }>`

- [ ] **Step 1: 编写失败测试 `tests/storage/backupFlow.test.ts`**

测试两套完整闭环：
1. `includeSecrets: false` 导出可读 JSON，断言磁盘文件不含订阅链接与手动代理密码，且导入新库后还原全部账号别名、分组与绑定节点名；
2. `includeSecrets: true` 未传口令直接拒绝抛错；传入口令导出 `.musebackup`，断言磁盘文件不含明文订阅链接或密码，用错误口令导入报错，用正确口令导入到全新空 SQLite + 新 `SecretVault` 后完整还原账号、订阅 YAML 与手动代理密码。

- [ ] **Step 2: 运行测试确认失败**

运行：`bun run test tests/storage/backupFlow.test.ts`
Expected: FAIL。

- [ ] **Step 3: 实现 `backupService.ts` 并接入 IPC 与 `SettingsView.tsx` 导出/导入弹窗**

导入成功后自动触发 `mihomoManager.reloadProxies` 使新机器上的节点槽位立即生效。

- [ ] **Step 4: 运行测试、类型检查与构建验证**

运行：`bun run test && bun run typecheck && bun run build`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/main/storage/backupService.ts src/main/ipc/registerHandlers.ts src/preload/index.ts src/renderer/src/components/SettingsView.tsx tests/storage/backupFlow.test.ts
git commit -m "feat(backup): add plain JSON export and passphrase-encrypted .musebackup migration"
```

---

## Stage 3: 统一本地素材库、离屏缩略图与 Apple Silicon 打包交付

### Task 10: 安全媒体协议、零 `ffmpeg` 离屏 `<video>` 缩略图管线与素材维护服务

**Files:**
- Create: `src/main/downloads/mediaProtocol.ts`
- Create: `src/main/downloads/assetService.ts`
- Create: `src/main/thumbnails/thumbnailWorker.ts`
- Create: `src/preload/thumbnailPreload.ts`
- Create: `src/renderer/thumbnail.html`
- Modify: `src/main/index.ts`
- Test: `tests/downloads/assetService.test.ts`

**Interfaces:**
- Consumes: `AppRepositories`, `ArchivePathResolver`, `src/shared/types.ts`
- Produces:
  - `src/main/downloads/mediaProtocol.ts`:
    - `registerMediaProtocol(repos: AppRepositories): void`（注册只读协议 `muse-media://asset/<assetId>` 与 `muse-media://thumb/<assetId>`，严格按库中登记路径读取，支持 HTTP `Range` 请求以便视频抽帧与拖动播放，拒绝任何未登记路径）
  - `src/main/downloads/assetService.ts`:
    - `class AssetMaintenanceService { constructor(deps: { repos: AppRepositories; trashFile: (p: string) => Promise<void> }); scanMissingFiles(): Promise<string[]>; renameAsset(assetId: string, newFilename: string): Promise<AssetRecord>; deleteAsset(assetId: string, moveFileToTrash: boolean): Promise<void>; batchExportAssets(assetIds: string[], destinationDir: string, namingMode: ExportNamingMode): Promise<{ exported: number; skippedMissing: string[] }> }`
  - `src/main/thumbnails/thumbnailWorker.ts`:
    - `class OffscreenThumbnailWorker { generateVideoThumbnail(assetId: string, outputJpegPath: string, timeoutMs?: number): Promise<boolean>; dispose(): void }`（队列串行抽帧，创建隐藏 `BrowserWindow` 加载 `thumbnail.html`，通过 `muse-media://asset/<assetId>` 加载 `<video>` 在 `loadeddata` / `seeked(0.5s)` 绘制 `<canvas>` 输出 JPEG 到应用缓存目录；超时或格式不支持时返回 `false` 降级默认占位图，绝不阻塞入库）

- [ ] **Step 1: 编写失败测试 `tests/downloads/assetService.test.ts`**

测试覆盖：
- `scanMissingFiles` 识别磁盘上被手动移走的素材并标记 `missingOnDisk = true`；
- `renameAsset` 同步重命名磁盘文件与数据库记录，并拒绝含 `/` 或 `..` 的非法文件名及已存在同名冲突；
- `deleteAsset(id, true)` 调用 `trashFile`（绝不直接 `rmSync`）并移除库记录；`deleteAsset(id, false)` 仅删库记录保留磁盘文件；
- `batchExportAssets` 在 `namingMode: 'account_prefix'` 下导出为 `<账号名>_<原文件名>`，同名冲突自动加 `(2)`，缺失文件记录到 `skippedMissing` 而不中断其余文件导出。

- [ ] **Step 2: 运行测试确认失败**

运行：`bun run test tests/downloads/assetService.test.ts`
Expected: FAIL。

- [ ] **Step 3: 实现 `mediaProtocol.ts`、`assetService.ts`、`thumbnailWorker.ts`、`thumbnailPreload.ts` 与 `thumbnail.html`**

在 `src/main/index.ts` 启动早期通过 `protocol.registerSchemesAsPrivileged` 声明 `muse-media` 支持 `stream` 与 `supportFetchAPI`，并在 `app.whenReady()` 调用 `registerMediaProtocol(repos)`。在 `UnifiedDownloadManager` 的 `onCompleted` 回调中异步入队调用 `thumbnailWorker.generateVideoThumbnail`（图片素材直接缓存路径或跳过抽帧），生成完成后更新数据库 `thumbnailPath` 并广播给渲染端刷新卡片封面。

- [ ] **Step 4: 运行测试、类型检查与构建验证**

运行：`bun run test && bun run typecheck && bun run build`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/main/downloads/mediaProtocol.ts src/main/downloads/assetService.ts src/main/thumbnails src/preload/thumbnailPreload.ts src/renderer/thumbnail.html src/main/index.ts tests/downloads/assetService.test.ts
git commit -m "feat(assets): add muse-media protocol, asset maintenance service, and video thumbnail worker"
```

---

### Task 11: 统一本地素材库 UI、内嵌视频播放器与批量导出

**Files:**
- Create: `src/renderer/src/components/AssetLibrary.tsx`
- Modify: `src/renderer/src/App.tsx`, `src/main/ipc/registerHandlers.ts`, `src/preload/index.ts`

**Interfaces:**
- Consumes: `AssetMaintenanceService`, `muse-media://`（Task 10）, `IPC_CHANNELS`
- Produces:
  - `AssetLibrary.tsx`：网格/列表切换、按账号/分组/媒体类型（视频/图片/其他）/日期范围/关键词筛选、多选与“全选当前筛选结果”、内嵌带声视频播放器与图片放大灯箱、单条操作（Finder 定位、复制路径、重命名、编辑标签/备注、移出库或二次确认移至废纸篓）、批量导出弹窗（选择目录 + 选择保留原名或加账号前缀）、断链素材灰色徽章与一键清理。

- [ ] **Step 1: 在 `registerHandlers.ts` 与 `preload/index.ts` 接入素材库 IPC**

注册 `assets:list`、`assets:scan-missing`、`assets:rename`、`assets:update-meta`、`assets:delete`、`assets:reveal-in-finder`、`assets:copy-path`、`assets:export-batch` IPC 处理并暴露到 `window.museApi`。

- [ ] **Step 2: 实现 `AssetLibrary.tsx` 并接入主工作台模式切换**

确保从工作台切换到`统一素材库`时调用 `workspace:set-overlay-visible(false)` 仅隐藏当前 `WebContentsView`，切回`工作台`毫秒级恢复且不打断任何账号的视频生成。

- [ ] **Step 3: 运行测试、类型检查与构建验证**

运行：`bun run test && bun run typecheck && bun run build`
Expected: PASS。

- [ ] **Step 4: 提交**

```bash
git add src/renderer/src/components/AssetLibrary.tsx src/renderer/src/App.tsx src/main/ipc/registerHandlers.ts src/preload/index.ts
git commit -m "feat(library): add unified local asset library, inline media player, and batch export"
```

---

### Task 12: macOS Apple Silicon (`arm64`) 打包配置、签名检查与端到端交付验收

**Files:**
- Create: `electron-builder.yml`
- Create: `scripts/after-pack.ts`（确保打入 `.app/Contents/Resources/bin/mihomo` 具备 `0755` 权限与 ad-hoc codesign）
- Create: `README.md`（开发运行、打包命令、以及在无 Apple Developer ID 证书时其他 Apple 芯片 Mac 首次打开的放行说明）

**Interfaces:**
- Consumes: `out/`, `resources/bin/mihomo`
- Produces:
  - `dist/Muse Workbench-<version>-arm64.dmg` 与 `dist/Muse Workbench-<version>-arm64-mac.zip`

- [ ] **Step 1: 编写 `electron-builder.yml` 与 `scripts/after-pack.ts`**

配置固定 `appId: com.museworkbench.app`、`productName: Muse Workbench`、`mac.target: [dmg, zip]`、`mac.arch: [arm64]`、`extraResources: [{ from: 'resources/bin/mihomo', to: 'bin/mihomo' }]`、`asar: true`。在 `after-pack.ts` 中对打包产物内的 `bin/mihomo` 执行 `chmod 0o755`，并在无外部证书时执行 `codesign --force --sign -` 避免 macOS 拒绝拉起内置子进程。

- [ ] **Step 2: 编写简洁实用的 `README.md`**

说明本地开发命令（`bun install`、`bun run fetch:mihomo`、`bun run dev`、`bun run test`）、Apple Silicon 打包命令（`bun run package:mac`）、以及其他 M1/M2/M3/M4 Mac 首次打开未公证 `.app` 时的标准系统设置放行方式（或 `xattr -cr` 说明）。

- [ ] **Step 3: 运行全量测试、类型检查与真实 `arm64` 打包验证**

运行：`bun run test && bun run typecheck && bun run package:mac`
Expected: 全部单元测试 PASS，产出 `dist/` 下 Apple Silicon `.dmg` 与 `.zip`，验证产物内 `Muse Workbench.app/Contents/Resources/bin/mihomo` 存在且具备可执行权限（`-rwxr-xr-x`）。

- [ ] **Step 4: 提交**

```bash
git add electron-builder.yml scripts/after-pack.ts README.md
git commit -m "build(mac): add Apple Silicon arm64 packaging, mihomo signing hook, and usage guide"
```
