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

const REQUIRED_ROUTES = [
  '/api/stats',
  '/api/doctor',
  '/api/source-chunks',
  '/api/cache-diag',
  '/api/handoff',
  '/api/search',
  '/api/cutoff',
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

  const pkgVersion = existsSync(join(pluginDir, 'package.json'))
    ? JSON.parse(readFileSync(join(pluginDir, 'package.json'), 'utf8')).version || 'unknown'
    : 'unknown'
  console.log(`OK: Upstream agy-dart v${pkgVersion} contract verified (${REQUIRED_ROUTES.length} routes + sources schema).`)
} finally {
  try { mod?.stopWatchdogMonitor?.() } catch {}
  try { mod?.closeRuntimeStore?.() } catch {}
  rmSync(scratch, { recursive: true, force: true })
}
