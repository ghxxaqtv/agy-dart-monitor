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
- **Estimated Cost / 费用估算** — Expand the Overview section to see API-equivalent estimates for input, cache reads and writes, output (including thinking and upstream cross-model thinking share on `v1.20.0+`), cache savings and waste, and `agy-dart` plugin savings (1× uncached input to multi-turn cache replay range plus estimated cost without the plugin) for Conversation, App, and Global scopes, with a one-click `USD ($)` / `CNY (¥)` switch. The status bar tooltip shows the estimated total and any savings. 展开概览中的「费用估算」可查看各范围的费用明细、插件节省估算区间与未装插件约花费参考，支持一键切换美元或人民币显示，状态栏提示显示总估算费用及节省金额。
  Thinking cost shows how much of the total went to reasoning. A conversation on a high-reasoning model shows a notice when thinking reaches 30,000 tokens and 60% of the total cost. 推理费用计入输出费用。高推理模型的会话达到 30,000 个推理词元且推理费用占比达到 60% 时，折叠栏也会显示提示。
- **Session Performance / 会话性能** — Reads local Antigravity conversation SQLite databases (including `ANTIGRAVITY_GEMINI_DIR` on Antigravity `2.36.0+`) to show time to first token (TTFT), generation and end-to-end `tok/s`, turn duration, output and thinking token totals, and merges per-turn TTFT/speed/duration into Recent Cache Turns. 从本地会话 SQLite 读取首字延迟、英文单位词元速率与轮次耗时，并合并展示在「近期缓存轮次」中。
- **Antigravity Quota / Antigravity 额度用量** — Shows five-hour and weekly balances and reset times. Opening the panel or pressing Refresh can run `agy -p /usage` silently in a separate process (disabling CLI background auto-update flashes and classifying ineligible accounts). The last successful result is cached for five minutes and remains visible if a transient refresh fails. 面板打开或手动刷新时按需静默查询额度，成功结果缓存五分钟。
- **Sessions & Rescue / 会话与抢救**：Tracked sessions list (highlighting same-workspace sessions with one-click Auto-follow reset), stall watchdog alerts (ack/clear), background safety-monitor burn alerts, configurable **Handoff Greeting** (`v1.13.2+`), one-click Markdown **Handoff Brief** generation + Save As (`.md`), and compact **Handoff Prompt** generation (`v1.21.1+`).
- **FTS5 Search / 全文检索**：Query `agy-dart`'s local SQLite FTS5 index and inspect indexed source chunks directly inside Orca. Cross-window memory entries appear under Indexed Sources with the **Memory Bank / 记忆库** label.
- **Controls & Doctor / 控制与诊断**：Live toggles for Protection Active/Paused, CLI Output Filter, Read Dedup, Read Cutoff presets (`host-45k` / `fast-32k` / `balanced-16k` / `strict-8k`), lossless **Compact DB** (`v1.10.0+`), two-step confirmed Maintenance/Purge, **agy-dart Updates** (auto-update toggle synced with upstream, Auto / Official / CN Mirror source selector on `v1.14.0+` with automatic recheck and `releaseChanged` in-place refresh on `v1.20.4+`, manual update check, and SHA256-verified one-click update), and Doctor health, reclaimable storage, and event-loop lag (`v1.13.0+`) report.
- **Bilingual UI / 中英双语**：Automatically follows Orca's UI locale (`zh-CN` / `en`), overridable in plugin settings.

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
- **Upstream Plugin**: [`zou172866/Antigravity-agy-dart`](https://github.com/zou172866/Antigravity-agy-dart) **v1.9.4 – v1.21.x**, installed globally at `~/.gemini/config/plugins/agy-dart`. To use a custom path, set `agyDartPluginPath` in Orca Settings.

> When you upgrade `Antigravity-agy-dart` locally, restart this plugin worker (`orca plugin restart <plugin-key>`) or restart Orca so the updated ESM module is loaded.

---

## Permissions / 权限说明

This plugin uses Orca's `trusted-worker` profile so its local Node worker can import your locally installed `agy-dart` sidecar routes in-process without opening any network port:

| Capability | Purpose |
| :--- | :--- |
| `workspace:read` | Detect focused workspace path and refresh on workspace switches |
| `agent:read` | Bind to the active Antigravity conversation and refresh on status changes |
| `storage:own` | Cache the last successful Antigravity quota and USD-to-CNY rate |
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
