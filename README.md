# agy-dart Monitor for Orca

> **Unofficial companion plugin built specifically for [Orca](https://www.onorca.dev).**  
> **专为 [Orca](https://www.onorca.dev) 打造的第三方伴侣插件。**
>
> Powered by and credited to the upstream Antigravity plugin **[zou172866/Antigravity-agy-dart](https://github.com/zou172866/Antigravity-agy-dart)** (MIT License).  
> 本插件不含任何上游源码拷贝，仅在运行时直连你本机已安装的 [`zou172866/Antigravity-agy-dart`](https://github.com/zou172866/Antigravity-agy-dart) 数据与路由；核心省额度、缓存分析与安全审查逻辑均归功于原作者项目。

---

## What It Does / 功能简介

Bring `Antigravity-agy-dart`'s live monitoring into **Orca's right sidebar** and **bottom status bar**, both marked with the `gauge` icon. The monitor opens no listening ports and has zero runtime npm dependencies. Snapshot polling runs in-process.

将 `Antigravity-agy-dart` 的实时监控接入 **Orca 右侧边栏**与**底部状态栏**，两处均使用 `gauge` 图标。监控不监听端口，无运行时 npm 依赖，快照轮询在进程内运行。

- **Bottom Status Bar / 底部状态栏**：Real-time context %, KV-cache warmth & TTL (`CTX 47% · Warm 7m`), pause/stall/burn alerts, and multi-line hover summary. Click to refresh immediately.
- **Overview / 概览**：Context window progress bar (honoring effective input window when output tokens are reserved on `v1.13.0+`), model profile, KV-cache temperature & countdown, hit rate (with unreported cache-read turn handling on `v1.14.0+`), tail reprocess tokens, compaction count & advice (`v1.20.0+`), short-gap cold-cliff guard status (`v1.10.3+`), token/noise savings & idle wake-up guard breakdown (`v1.18.0+`), context composition, and recent cache turns table.
- **Session checks / 会话检查** — Expand the latest result and up to five unresolved failures for the selected conversation. 仅在已绑定的会话显示命令、退出码和首行错误，应用与全局视图不展示这些内容。
- **Measured tool output / 工具输出实测** — On `v1.22.9+`, compare measured raw and returned bytes, including net growth, indexed and retrieved volume, deduplicated reads, interceptions, bypasses, retries and incomplete records. 新版按每 4 字节约合 1 个词元展示本地输出净减量。索引体积单列，输出净增时显示增加量，字节差额不参与费用估算。
- **Estimated Cost / 费用估算** — View API-equivalent estimates for input, cache reads and writes, output, thinking, cache savings and waste. Older upstream versions also provide a legacy plugin savings estimate. 支持美元和人民币切换。新版上游仍显示缓存节省与总费用估算，仅旧版展示插件省费区间。
  Thinking cost shows how much of the total went to reasoning. A conversation on a high-reasoning model shows a notice when thinking reaches 30,000 tokens and 60% of the total cost. 推理费用计入输出费用。高推理模型的会话达到 30,000 个推理词元且推理费用占比达到 60% 时，折叠栏也会显示提示。
- **Session Performance / 会话性能** — Reads local Antigravity conversation SQLite databases (including `ANTIGRAVITY_GEMINI_DIR` on Antigravity `2.36.0+`) to show time to first token (TTFT), generation and end-to-end `tok/s`, turn duration, output and thinking token totals, and merges per-turn TTFT/speed/duration into Recent Cache Turns. 从本地会话 SQLite 读取首字延迟、英文单位词元速率与轮次耗时，并合并展示在「近期缓存轮次」中。
- **Antigravity Quota / Antigravity 额度用量** — Shows model pools, five-hour and weekly balances to one decimal place, and reset times. Automatic queries require `agy 1.5.28+` and a successful `agy login --status`. The worker uses `agy usage --json` from `1.5.22`, with manual print-mode fallback on `1.1.11–1.5.21`. 成功结果缓存五分钟。旧版 CLI 仅支持手动刷新，低于 `1.1.11` 需升级。登录失效时清除额度缓存并暂停自动查询。运行 `agy login` 后点击额度卡片的「刷新」恢复。
- **Sessions & Rescue / 会话与抢救**：Tracked sessions list (highlighting same-workspace sessions with one-click Auto-follow reset), stall watchdog alerts (ack/clear), background safety-monitor burn alerts, configurable **Handoff Greeting** (`v1.13.2+`), one-click Markdown **Handoff Brief** generation + Save As (`.md`), and compact **Handoff Prompt** generation (`v1.21.1+`).
- **FTS5 Search / 全文检索**：Query `agy-dart`'s local SQLite FTS5 index and inspect indexed source chunks directly inside Orca. Cross-window memory entries appear under Indexed Sources with the **Memory Bank / 记忆库** label.
- **Controls & Doctor / 控制与诊断**：Live toggles for Protection Active/Paused, CLI Output Filter, Read Dedup, Read Cutoff presets (`host-45k` / `fast-32k` / `balanced-16k` / `strict-8k`), lossless **Compact DB** (`v1.10.0+`), two-step confirmed Maintenance/Purge, **agy-dart Updates** (auto-update toggle synced with upstream, Auto / Official / CN Mirror source selector on `v1.14.0+` with automatic recheck and `releaseChanged` in-place refresh on `v1.20.4+`, manual update check, and one-click updates with upstream verification and localized missing-package errors), and Doctor health, reclaimable storage, and event-loop lag (`v1.13.0+`) report.
- **Read cutoff exemptions / 文件截断豁免** — Toggle file categories or add and remove custom extensions for a conversation, the app session or globally. 在「控制与诊断」按当前范围设置分类与后缀豁免，重置需二次确认。
- **Remote notifications / 远程告警** — Configure Webhook, Feishu, DingTalk, Telegram, Bark or ntfy and choose which alerts to receive. Credentials are saved by the upstream plugin. An explicit test sends the project name through the saved channel, even when alerts are disabled. 全局告警设置由上游保存，已有凭据留空保留，切换渠道并保存会清除旧凭据。环境变量接管时只读。日常通知由上游负责，监控插件仅在点击「发送测试」时发送。
- **Rules and skills / 规则与技能** — Inspect global `~/.agy-dart/filters.json` status and run a read-only, workspace-only `harness-audit` without model calls. 安装包未附带体检脚本时，基础扫描会统计本地规则与技能文件体积和至少 32 个字符的重复行，不显示原文。最多检查 96 个文件，跳过超过 128 KiB 的文件。
- **Bilingual UI / 中英双语** — Automatically follows Orca's UI locale (`zh-CN` / `en`), overridable in plugin settings.

---

## Install in Orca / 在 Orca 中安装

1. First install the upstream Antigravity plugin **[zou172866/Antigravity-agy-dart](https://github.com/zou172866/Antigravity-agy-dart)** (by [@zou172866](https://github.com/zou172866)).
2. Install this Orca companion plugin:

```powershell
orca plugin install ghxxaqtv/agy-dart-monitor
```

---

## Prerequisites & Compatibility / 前置要求与兼容性

- **Orca**: `>= 1.4.248` (desktop app, built-in Node with `node:sqlite`)
- **Upstream Plugin**: [`zou172866/Antigravity-agy-dart`](https://github.com/zou172866/Antigravity-agy-dart) **v1.9.4 – v1.22.10**, installed globally at `~/.gemini/config/plugins/agy-dart`. To use a custom path, set `agyDartPluginPath` in Orca Settings.

> When you upgrade `Antigravity-agy-dart` locally, restart this plugin worker (`orca plugin restart <plugin-key>`) or restart Orca so the updated ESM module is loaded.

---

## Permissions / 权限说明

This plugin uses Orca's `trusted-worker` profile so its local Node worker can import your locally installed `agy-dart` sidecar routes in-process without opening any network port:

| Capability | Purpose |
| :--- | :--- |
| `workspace:read` | Detect focused workspace path and refresh on workspace switches |
| `agent:read` | Bind to the active Antigravity conversation and refresh on status changes |
| `storage:own` | Cache the last successful Antigravity quota or manual refresh state and the USD-to-CNY rate |
| `settings:own` | Read `agyDartPluginPath`, `pollIntervalSec` (2–60s), `locale`, `currency`, and `updateSource` |

The monitor reads session telemetry from local files. The `agy` CLI uses your Antigravity account to look up quota when requested.

The `currency` setting accepts `USD` (default) or `CNY` and can also be switched directly inside the **Estimated Cost** section. When `CNY` is selected, the worker uses a keyless public USD-to-CNY lookup cached for 24 hours. It sends no local or session data and uses the last stored rate or 7.2 if the lookup fails. 可在设置或「费用估算」内直接切换美元或人民币显示；仅在显示人民币时查询公开汇率，无需密钥，不发送本地或会话数据，汇率缓存 24 小时。

---

## Local Verification / 本地校验

```powershell
# Optional type check (no runtime dependencies required)
npm install --no-save --package-lock=false typescript@5.9.3 @types/node@24
npx tsc -p .

# Orca official checks
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json

# Check contract compatibility against local agy-dart
node scripts/check-upstream-compat.mjs
```

---

## Credits & License / 致谢与协议

- Upstream local metrics & Antigravity plugin: **[zou172866/Antigravity-agy-dart](https://github.com/zou172866/Antigravity-agy-dart)** (MIT License)
- Orca companion plugin: [MIT License](./LICENSE)
