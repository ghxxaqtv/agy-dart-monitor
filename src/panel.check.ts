
import { existsSync, mkdtempSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync, backup } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { defineCheck } from 'orca/testing'

// Several upstream read routes initialize SQLite metadata. Give the check process a
// private, WAL-consistent copy so it can exercise the real routes with live data safely.
const scratch = mkdtempSync(fileURLToPath(new URL('../.check-', import.meta.url)))
process.once('exit', () => {
  for (const name of readdirSync(scratch)) unlinkSync(join(scratch, name))
  rmdirSync(scratch)
})
const copiedDb = join(scratch, 'context.db')
const liveDb = join(homedir(), '.agy-dart', 'context.db')
if (existsSync(liveDb)) {
  const live = new DatabaseSync(liveDb, { readOnly: true, timeout: 1000 })
  try { await backup(live, copiedDb) }
  finally { live.close() }
}
process.env.AGY_DART_DB_PATH = copiedDb
process.env.AGY_DART_SAFETY_STATE_PATH = join(scratch, 'safety-audit-state.json')
process.env.AGY_DART_DISABLE_TTL_KEEPALIVE = '1'
process.env.AGY_DART_DISABLE_QUOTA_CLI = '1'
process.env.AGY_DART_DISABLE_FX_FETCH = '1'
process.env.AGY_DART_DISABLE_AUTO_UPDATE_CHECK = '1'

export default defineCheck({
  live: {},
  notInstalled: { settings: { agyDartPluginPath: '__nonexistent_agy_dart_path__' } },
  english: { settings: { locale: 'en' }, theme: 'light' },
  chinese: { settings: { locale: 'zh-CN' }, theme: 'dark' }
})
