# Muse Workbench

<p align="center">
  <strong>面向 macOS Apple Silicon 的 <code>muse.ai</code> 多账号隔离工作台、纯协议全自动制片与多 CLI Agent 协作中心</strong>
</p>

<p align="center">
  <img alt="Platform" src="https://img.shields.io/badge/macOS-Apple%20Silicon%20(arm64)-black?logo=apple" />
  <img alt="Electron" src="https://img.shields.io/badge/Electron-35-47848F?logo=electron&logoColor=white" />
  <img alt="React" src="https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black" />
  <img alt="License" src="https://img.shields.io/badge/License-MIT-blue" />
</p>

Muse Workbench 把 **多账号指纹/代理隔离**、**全局账号池与周额度调度**、**免开网页的原生纯协议后台制片**，以及 **Codex CLI / Claude Code / Gemini CLI / Antigravity CLI 统一后台编排** 整合在一个原生 macOS 桌面应用里。主 Agent 只需在同一个项目目录里通过全局命令 `muse-workbench` 派单，即可驱动 Muse 自动出图出片、遇额度不足自动重建上下文换号，并与其他本地 CLI Agent 无缝串联协作。

---

## 界面预览

### 1. 项目协作 · 任务看板与多 CLI 额度断点续跑
![项目协作任务看板](docs/images/projects-board.png)

### 2. 协作配置 · 本地 CLI 编排与多 Agent 防失忆同步
![协作配置与防失忆同步](docs/images/cli-workers-config.png)

### 3. 全局账号池 · 周额度实时调度与 OTP 批量接入
![全局账号池](docs/images/account-pool.png)

---

## 核心特性

- **多账号极致隔离与独立代理**：每个 Muse 账号拥有独立的 Electron Partition、硬件/语言/时区指纹种子和内置 `mihomo` 独立代理端口，支持 Clash YAML 订阅与手动节点绑定，严格 Fail-Closed（节点失效绝不降级直连）。
- **全局账号池与主动周额度查询**：无需建项目即可掌控全部账号的套餐、周剩余百分比、重置倒计时与视频限额冷却；自动按余量优先派单，并支持邮箱 OTP 批量自动登录与原地覆盖换号。
- **免开网页纯协议后台制片**：直接复用本机隔离分区 Cookie 与账号独立代理，通过 Hatch Noise XX 加密隧道完成提交、进度追踪、成片校验与自动归档；遇到公开分享授权弹窗、交互选项或纯文字建议时，自动弹出 macOS 系统通知、支持一键打开对应账号网页，并将完整回复回传给主 Agent。
- **四家本地 CLI 协作 Agent 编排**：主 Agent 可在同一项目中向 **Codex CLI**、**Claude Code**、**Gemini CLI** 与 **Antigravity CLI** 派发代码、脚本与调研任务（`pool: "cli"`），账号仍完全交由 Cockpit Tools 等外部工具管理：
  - **单通道额度熔断**：某 CLI 遇限流/额度耗尽时仅冻结该通道并保存原生会话 ID 与执行断点，不影响 Muse 及其他 CLI。
  - **切号感知自动恢复 + 一键恢复**：后台监听不可逆 SHA-256 凭证指纹变化（稳定防抖 + 防死循环）与精确重置时间自动续跑，亦支持界面一键恢复或 `muse-workbench worker resume`。
  - **零重复等待**：主 Agent 的 `muse-workbench task submit --wait` 在 `paused_quota` 期间原地等待，恢复完成后直接返回最终结果。
  - **三层确定性会话策略**：暂停续跑强制续接原会话；同任务返修（`v1 → v2`）默认继承父会话；新独立任务默认隔离新会话，支持通过 `"session": "<标签>"` 显式跨任务串行共享会话。
- **多 Agent 防失忆与实时能力发现**：
  - 一键安装全局命令 `~/.local/bin/muse-workbench` 并向 Antigravity / Codex / Claude Code / Gemini CLI 全局规则安全写入带标记的自动发现块（内置 `MUSE_WORKBENCH_WORKER=1` 防套娃硬锁）。
  - 项目内实时同步 `.muse-workbench-capabilities.json`，Agent 派单前执行 `muse-workbench info --root <项目目录>` 即可读取最新开关状态，无需重复粘贴接入指令。
- **统一本地素材库与灵动工作台**：自动捕获与加速下载各账号生成的图片/视频，支持每账号自定义下载目录、批量导出、跨机加密迁移（`.musebackup`）以及侧边栏互动小宠与多窗口独立弹出。

---

## 快速开始（源码开发）

环境要求：macOS Apple Silicon（arm64）、[Bun](https://bun.sh/)、Node.js 22+。

```bash
# 1. 克隆仓库
git clone https://github.com/i91h1r/muse-workbench.git
cd muse-workbench

# 2. 安装依赖（国内网络可附带 ELECTRON_MIRROR）
bun install

# 3. 拉取内置 mihomo (darwin-arm64) 代理内核
bun run fetch:mihomo

# 4. 启动开发环境
bun run dev
```

常用开发命令：

```bash
# 类型检查
bun run typecheck

# 运行全部单元与集成测试
bun run test

# 构建生产包
bun run build

# 打包 macOS Apple Silicon DMG & ZIP（产物在 dist/）
bun run package:mac
```

---

## 从 Release 安装（macOS Apple Silicon）

1. 前往 [Releases](https://github.com/i91h1r/muse-workbench/releases) 下载最新的 `Muse-Workbench-*-arm64.dmg`。
2. 将 `Muse Workbench.app` 拖入「应用程序（Applications）」。
3. 由于开源构建未使用付费 Apple Developer ID 公证，首次打开若触发 macOS Gatekeeper 提示「已损坏」或「无法验证开发者」，在终端执行一次放行命令即可：

```bash
xattr -cr "/Applications/Muse Workbench.app"
```

---

## 多 Agent 项目协作速查

在工作台的「项目协作 → 协作配置」中点击 **一键同步本机环境** 后，任意主 Agent（Antigravity / Codex / Claude Code / Gemini CLI）均可直接调用固定命令：

```bash
# 1. 实时读取项目当前已启用的账号池与本地 CLI 开关
muse-workbench info --root /path/to/project

# 2. 提交任务并原地等待结果（支持 Muse 后台制片与本地 CLI，额度暂停不中断 wait）
muse-workbench task submit draft.json --root /path/to/project --wait

# 3. 退出码为 4 时提交审核（accept / revise）或换号重建（rebuild）答复
muse-workbench task respond S04 1 answer.json --root /path/to/project --wait

# 4. 手动一键恢复因额度暂停的本地 CLI 通道
muse-workbench worker resume codex --root /path/to/project
```

---

## 目录结构

```text
muse-workbench/
├── src/
│   ├── main/
│   │   ├── browser/          # Electron 多分区会话、指纹注入、OTP 自动登录与页面监控
│   │   ├── collaboration/    # 项目协作调度、纯协议池、多 CLI 协作引擎、多 Agent 环境同步
│   │   ├── downloads/        # 统一加速下载、媒体嗅探与素材归档
│   │   ├── ipc/              # 主进程 IPC 路由
│   │   ├── protocol/         # Hatch Noise XX 加密隧道、Protobuf 编解码与周额度查询
│   │   ├── proxy/            # mihomo 进程管理与 Clash YAML 解析
│   │   └── storage/          # SQLite 存储与系统钥匙串加密库
│   ├── preload/              # 安全隔离 Preload 桥接
│   ├── renderer/             # React 19 + Tailwind v4 工作台界面
│   └── shared/               # 跨进程共享协议、额度模型与任务状态机
├── scripts/
│   ├── muse.mjs              # 供外部 Agent 调用的项目协作 CLI
│   ├── muse-follow.mjs       # 后台跟单辅助脚本
│   ├── fetch-mihomo.ts       # 官方 mihomo arm64 拉取脚本
│   └── after-pack.cjs        # 打包后权限修正与 ad-hoc 签名
└── tests/                    # Vitest 单元与集成测试套件
```

---

## 致谢与第三方开源协议

- 仓库源码采用 [MIT License](LICENSE) 开源。
- 后台任务规格提示词与附件编号逻辑参考并移植自 [lichao199208/muse2api](https://github.com/lichao199208/muse2api)（MIT License，详见 [resources/LICENSE.muse2api](resources/LICENSE.muse2api)）。
- 本机多节点代理能力依赖第三方开源内核 [MetaCubeX/mihomo](https://github.com/MetaCubeX/mihomo)（GPL-3.0）。本仓库不包含 `mihomo` 二进制文件，构建或开发时通过 `bun run fetch:mihomo` 从其官方 GitHub Releases 独立拉取。

## 免责声明

本项目仅供个人技术学习、研究与合法自有账号的本地效率管理使用。作者不提供任何第三方账号、代理节点或接码服务；请严格遵守目标平台（`muse.ai` 及各 CLI 服务商）的服务条款与当地法律法规，禁止将本项目用于批量注册、规避平台限制或任何违规用途。
