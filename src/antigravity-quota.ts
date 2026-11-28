import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { row, rows, text } from './normalize'
import type { AntigravityQuota, QuotaItem } from './protocol'

const run = promisify(execFile)
const day = 86_400_000
const maxItems = 12

function quotaItem(group: unknown, window: unknown, remainingPct: unknown, resetAtTs: unknown): QuotaItem | null {
  const name = text(group, 80)
  const label = text(window, 80)
  if (!name || !label || typeof remainingPct !== 'number' || !Number.isFinite(remainingPct) || remainingPct < 0 || remainingPct > 100) return null
  return {
    group: name, window: label,
    windowKind: /^five hour\b/i.test(label) ? 'five_hour' : /^weekly\b/i.test(label) ? 'weekly' : 'other',
    remainingPct, usedPct: 100 - remainingPct,
    resetAtTs: typeof resetAtTs === 'number' && resetAtTs > day && Number.isFinite(resetAtTs) ? resetAtTs : null
  }
}

export function parseQuota(output: string): QuotaItem[] {
  const items: QuotaItem[] = []
  for (const line of output.split(/\r?\n/)) {
    const [group, window, remaining, reset] = line.split('\t')
    if (!remaining || !/^\d+(?:\.\d+)?%$/.test(remaining.trim())) continue
    const item = quotaItem(group, window, Number.parseFloat(remaining), Date.parse(reset ?? ''))
    if (item) items.push(item)
    if (items.length === maxItems) break
  }
  return items
}

export function storedQuota(value: unknown): AntigravityQuota | undefined {
  const { available, fetchedAt, items } = row(value)
  if (available !== true || typeof fetchedAt !== 'number' || !Number.isFinite(fetchedAt) || fetchedAt <= 0) return
  const buckets = rows(items, maxItems).flatMap(({ group, window, remainingPct, resetAtTs }) =>
    quotaItem(group, window, remainingPct, resetAtTs) ?? [])
  if (buckets.length) return { available: true, fetchedAt, items: buckets }
}

export const unavailableQuota = (error: string): AntigravityQuota => ({ available: false, items: [], fetchedAt: 0, error })

export async function readQuota(): Promise<AntigravityQuota> {
  if (process.env.AGY_DART_DISABLE_QUOTA_CLI === '1') return unavailableQuota('Quota CLI disabled in check mode')
  const args = ['-p', '/usage', '--print-timeout', '25s']
  const options = { windowsHide: true, timeout: 30_000 }
  try {
    const { stdout } = await run('agy', args, options).catch(error => {
      if (process.platform !== 'win32' || error.code !== 'ENOENT') throw error
      const exe = join(homedir(), 'AppData', 'Local', 'agy', 'bin', 'agy.exe')
      if (!existsSync(exe)) throw error
      return run(exe, args, options)
    })
    const items = parseQuota(stdout)
    return items.length ? { available: true, items, fetchedAt: Date.now() }
      : unavailableQuota('agy /usage returned no quota data')
  } catch (error) {
    const { code, killed } = row(error)
    return unavailableQuota(code === 'ENOENT' ? 'agy executable not found'
      : killed === true ? 'agy /usage timed out' : 'agy /usage failed')
  }
}
