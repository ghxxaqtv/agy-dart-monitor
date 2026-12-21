#!/usr/bin/env node
// Contract check verifying an installed or cloned Antigravity-agy-dart matches
// the exports, routes, and SQLite sources schema used by agy-dart-monitor.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'

const pluginDir = resolve(process.argv[2] || join(homedir(), '.gemini', 'config', 'plugins', 'agy-dart'))
const serverPath = join(pluginDir, 'sidecars', 'dashboard', 'server.mjs')
assert.ok(existsSync(serverPath), `Missing upstream sidecar server: ${serverPath}`)

const scratch = mkdtempSync(join(tmpdir(), 'agy-dart-compat-'))
process.env.AGY_DART_DB_PATH = join(scratch, 'context.db')
process.env.AGY_DART_SAFETY_STATE_PATH = join(scratch, 'safety-state.json')
process.env.AGY_DART_DISABLE_TTL_KEEPALIVE = '1'

const pkgVersion = existsSync(join(pluginDir, 'package.json'))
  ? JSON.parse(readFileSync(join(pluginDir, 'package.json'), 'utf8')).version || 'unknown'
  : 'unknown'
const [major, minor, patch] = pkgVersion.split('.').map(Number)
const atLeast = (m, p = 0) => major > 1 || (major === 1 && (minor > m || (minor === m && patch >= p)))

const REQUIRED_ROUTES = [
  '/api/stats',
  '/api/doctor',
  '/api/source-chunks',
  '/api/cache-diag',
  '/api/handoff',
  '/api/search',
  '/api/cutoff',
  '/api/exemptions',
  ...(atLeast(11) ? ['/api/remote-notify'] : []),
  '/api/toggle-active',
  '/api/purge',
  '/api/maintenance',
  '/api/cli-filter',
  '/api/read-dedup',
  '/api/watchdog',
  '/api/safety-audit',
  '/api/watchdog/action',
  '/api/version',
  '/api/auto-update',
  '/api/update'
]

let mod
try {
  mod = await import(pathToFileURL(serverPath).href)
  assert.equal(typeof mod.registerSidecarRoutes, 'function', 'Missing export: registerSidecarRoutes')
  assert.equal(typeof mod.closeRuntimeStore, 'function', 'Missing export: closeRuntimeStore')
  assert.equal(typeof mod.stopWatchdogMonitor, 'function', 'Missing export: stopWatchdogMonitor')

  const routes = new Map()
  mod.registerSidecarRoutes(
    { config: {}, api: (route, handler) => routes.set(route, handler) },
    { safetyAuditOptions: { disableDesktopNotify: true, disableRemoteNotify: true, persistState: false } }
  )

  for (const route of REQUIRED_ROUTES) {
    assert.ok(routes.has(route), `Missing required route: ${route}`)
  }

  const doctor = await routes.get('/api/doctor')({})
  assert.equal(typeof doctor.dbPath, 'string', '/api/doctor missing dbPath')
  assert.ok(existsSync(doctor.dbPath), `Doctor dbPath does not exist: ${doctor.dbPath}`)

  const stats = await routes.get('/api/stats')({ scope: 'lifetime' })
  assert.equal(typeof stats.sourcesCount, 'number', '/api/stats missing numeric sourcesCount')

  // Exercise mutations only after verifying that the sidecar honored our isolated DB.
  assert.equal(resolve(doctor.dbPath), resolve(process.env.AGY_DART_DB_PATH))
  const target = { scope: 'conversation', conversationId: 'monitor-compat' }
  const exemptions = routes.get('/api/exemptions')
  const added = await exemptions({ ...target, action: 'add', ext: '.monitor-test' })
  assert.ok(added.customExtensions.includes('.monitor-test'))
  const toggled = await exemptions({ ...target, action: 'toggleCategory', category: 'code', enabled: true })
  assert.ok(toggled.exemptCategories.includes('code'))
  const scoped = await routes.get('/api/stats')(target)
  assert.ok(scoped.fileCategories.some(c => c.id === 'code'))
  assert.ok(scoped.customExtensions.includes('.monitor-test'))
  assert.ok(!(await routes.get('/api/stats')({ scope: 'lifetime' })).customExtensions.includes('.monitor-test'))
  if (routes.has('/api/remote-notify')) {
    const remote = await routes.get('/api/remote-notify')({ action: 'get' })
    assert.equal(typeof remote.remoteNotify?.configured, 'boolean')
    assert.ok(!('token' in remote.remoteNotify))
    assert.equal(typeof mod.getWatchdogMonitor().remoteDispatcher?.send, 'function')
  }

  const diag = await routes.get('/api/cache-diag')({ scope: 'lifetime' })
  assert.equal(typeof diag, 'object', '/api/cache-diag did not return object')

  const watchdog = await routes.get('/api/watchdog')({ scope: 'lifetime' })
  assert.equal(typeof watchdog, 'object', '/api/watchdog did not return object')

  const safety = await routes.get('/api/safety-audit')({ forceRefresh: false })
  assert.equal(typeof safety, 'object', '/api/safety-audit did not return object')

  // Verify SQLite `sources` table columns queried by src/agy-dart-bridge.ts
  const db = new DatabaseSync(doctor.dbPath, { readOnly: true, timeout: 1000 })
  try {
    const cols = new Set(db.prepare('PRAGMA table_info(sources)').all().map(c => c.name))
    for (const col of ['id', 'label', 'kind', 'bytes_total', 'chunk_count', 'created_ts', 'session_id', 'origin_session_id']) {
      assert.ok(cols.has(col), `SQLite table "sources" missing column: ${col}`)
    }
  } finally {
    db.close()
  }

  if (atLeast(22, 9)) {
    assert.equal(stats.netBytes, stats.totalRawBytes - stats.totalReturnedBytes)
    assert.equal(typeof stats.tokenEstimate, 'string')
    for (const field of ['indexedBytes', 'retrievedBytes', 'dedups', 'legacyCalls', 'bypasses', 'guardRetries']) {
      assert.equal(typeof stats.breakdown?.[field], 'number', 'Missing ledger field ' + field)
    }
  }
  if (atLeast(22)) {
    assert.ok(Array.isArray(diag.checkStatus?.unresolvedFailures))
    const filters = await import(pathToFileURL(join(pluginDir, 'hooks', 'filter-rules.mjs')).href)
    assert.equal(typeof filters.inspectGlobalFilterRules().loadedCount, 'number')
  }
  const auditPath = join(pluginDir, 'scripts', 'harness-audit.mjs')
  if (existsSync(auditPath)) {
    const audit = await import(pathToFileURL(auditPath).href)
    const report = audit.auditHarness({ workspace: scratch, workspaceOnly: true })
    assert.ok(report.ok && audit.formatHarnessAuditMarkdown(report).length > 0)
  }
  console.log(`OK: Upstream agy-dart v${pkgVersion} contract verified (${REQUIRED_ROUTES.length} routes + sources schema).`)
} finally {
  try { mod?.stopWatchdogMonitor?.() } catch {}
  try { mod?.closeRuntimeStore?.() } catch {}
  rmSync(scratch, { recursive: true, force: true })
}
