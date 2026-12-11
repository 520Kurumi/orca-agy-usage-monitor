# AGY 用量统计（Orca 插件）

一款专为 [Orca](https://github.com/stablyai/orca) 开发的 **Antigravity（AGY）本地用量统计插件**。

## 解决什么问题？

Orca 启动 Antigravity 会话时，会通过 `--app-data-dir` 将每个会话隔离写入独立槽位目录：

- **macOS**：`~/Library/Application Support/orca/agy-sessions/<哈希>/conversations/*.db`
- **Windows**：`%APPDATA%\orca\agy-sessions\<哈希>\conversations\*.db`
- **Linux**：`~/.config/orca/agy-sessions/<哈希>/conversations/*.db`

当前 Magpie 本地会话扫描器仅扫描默认 `~/.gemini/antigravity-cli` 和 `~/.gemini/antigravity`，导致 Orca 内的 Antigravity 用量全部漏统计。

本插件直接通过 Orca 内置的 `node:sqlite` 以**只读模式**扫描所有隔离槽位目录（以及默认 CLI、桌面端与自定义目录），完整解析 `gen_metadata` 与 `steps` 中的 Protobuf 数据，**无需修改 Orca 启动参数、无需硬链接目录、不影响多并发 SQLite 锁**。

## 统计指标

完整覆盖以下全部 13 列请求明细与汇总趋势：

| 列名 | 说明与数据来源 |
| --- | --- |
| **时间** | `steps.metadata` 请求创建时间（精确到毫秒） |
| **AGENT** | 自动区分 `Antigravity (Orca)`（附槽位短哈希）、`Antigravity CLI`、`Antigravity IDE`、`自定义目录` |
| **请求模型** | `gen_metadata` 中的展示模型名（如 `Gemini 4 Neon (High)`、`Claude Opus 5.5 (High)`） |
| **供应商 · 账号** | 优先读取各槽位日志 `log/acp-server-*.log` 的 `applyAuthResult` 登录账号（回退读取 Antigravity 桌面端 `app_storage.json`），区分 `Antigravity` 与 `Antigravity (Vertex)` |
| **实际模型** | `gen_metadata` 中的实际后端模型 ID（如 `gemini-4-neon`、`claude-opus-5-5-high`） |
| **输入** | 总输入 Token（悬停或展开行可查看未缓存新输入、缓存读取、缓存写入明细） |
| **输出** | 总输出 Token（悬停或展开行可查看思考 Token 与正文 Token 拆分） |
| **缓存命中率** | `缓存读取 / (未缓存输入 + 缓存读取 + 缓存写入)` 百分比 |
| **费用** | 基于内置或自定义单价表（美元 / 百万 Token）计算的本地估算费用 |
| **首字耗时** | `gen_metadata` 原生纳秒级首字延迟（≤10 秒绿色、10–30 秒橙色、>30 秒红色） |
| **耗时** | 总耗时（`首字耗时 + 流式输出耗时`） |
| **速度** | 输出速度 `tok/s`（内置短窗口突刺保护） |
| **状态** | `成功` / `失败`（展开可看错误原文）/ `已取消` / `进行中` |

此外还支持：
- **状态栏实时展示**：最新请求模型、输出速度、首字/总耗时、缓存命中率、可选今日估算费用，点击即可打开统计面板。
- **双视图与自定义列配置**：支持完整 13 列横向滚动「明细表」与适合窄侧栏的「紧凑」视图；点击「列配置」可分别针对「明细表」与「紧凑模式」**拖动排序（或点 ↑/↓）**并**勾选控制每项显示/隐藏**，在明细表视图下还可直接**拖动表头列**调整顺序，所有配置自动持久化保存。
- **趋势图表与多维筛选**：今天 / 7 日 / 30 日 / 全部、来源、模型、状态、关键词搜索、按模型堆叠柱状图。
- **一键导出 CSV**：内置 UTF-8 BOM，Windows Excel 直接打开不乱码。

## 安装方法

本插件为**零依赖纯脚本插件**，无需执行 `npm install` 或任何编译步骤。

### 方式一：通过 Orca 社区插件市场或 GitHub 直接安装（推荐）

在 Orca → **设置 → 插件** 中搜索 `AGY 用量统计`，或使用命令行直接安装：

```bash
orca plugin install 520Kurumi/orca-agy-usage-monitor
```

### 方式二：在 Orca 界面安装本地目录

1. 打开 Orca → **设置 → 插件**（确认已启用插件系统）。
2. 选择从本地文件夹安装，选中本插件目录（包含 `orca-plugin.json` 的文件夹）。
3. 启用并授权（仅需插件自身的配置与本地存储权限）。

### 方式二：通过 Orca 命令行安装或调试

macOS / Linux：

```bash
# 直接安装本目录
orca plugin install "/path/to/agy统计显示" --approve

# 或以开发模式加载并打开侧栏面板
orca plugin dev load "/path/to/agy统计显示"
orca plugin open local.agy-usage-monitor --panel monitor
```

Windows（PowerShell）：

```powershell
orca plugin install "C:\path\to\agy统计显示" --approve
```

## 目录结构

```text
agy统计显示/
├── orca-plugin.json       # 插件清单（后台 Worker、HTML 面板、状态栏与全中文配置项）
├── runtime/
│   ├── worker.mjs         # 后台 Worker（定时轮询、状态栏更新、面板通信与导出）
│   ├── scanner.mjs        # 跨平台目录发现、只读增量 SQLite 扫描、账号识别、去重与聚合
│   ├── protobuf.mjs       # 零依赖 Protobuf 解析器（gen_metadata / steps / error_details）
│   ├── pricing.mjs        # 模型单价估算表、缓存命中率与输出速度计算
│   ├── panel.html         # 适配 Orca 深浅主题的 13 列统计面板
│   └── panel.js           # 面板交互、趋势图、筛选与导出逻辑
├── test/
│   └── scanner.test.mjs   # 单元测试
└── README.md              # 中文说明文档
```
