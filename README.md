
# agy-dart Monitor

Monitor Antigravity's context window, KV cache, token savings, safety reviews and stall watchdog in Orca's right sidebar. The bottom status badge summarizes cache and context health. Click it or run **agy-dart: Refresh Context Monitor** to refresh immediately.

Open **agy-dart Context** from the right activity bar. Use **Conversation**, **App session**, or **Global** to inspect telemetry, search FTS5 sources, generate a Markdown handoff, or manage protection. **Prune Expired Records** applies agy-dart's default retention across sessions. **Purge** applies to the displayed scope and requires a second click.

In Orca's plugin settings, leave `agyDartPluginPath` blank to discover `~/.gemini/config/plugins/agy-dart`. The poll interval defaults to five seconds. The panel follows Orca's locale by default and supports English and Simplified Chinese.

## Implementation

The trusted worker imports the installed sidecar and registers its routes in-process. Its polling, workspace and agent events, and refresh command feed the native components panel and status bar. It bounds the data sent to the panel. Indexed-source browsing uses a read-only, parameterized query against the DB path returned by the sidecar's doctor route. The upstream sidecar can write its normal SQLite bookkeeping during a refresh. Panel actions use the same agy-dart protection and maintenance settings as the upstream dashboard.

The worker has no npm runtime dependencies. Orca transpiles the plugin from source. Node's built-in SQLite is required.

## Verify locally

```powershell
npm install --no-save --package-lock=false typescript@5.9.3 @types/node@24
npx tsc -p .
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
```

The unit tests use mock hosts and routes. The live panel check uses the installed sidecar with a temporary SQLite backup and redirects its safety state to the same temporary directory. It also checks missing-installation and English and Chinese scenarios.

For an interactive preview, run `orca plugin dev watch .` in a terminal on this machine. This enables the trusted worker and uses the real agy-dart store.
