import { execFile } from 'node:child_process'
import { accessSync, constants as fsConstants, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { posix, win32 } from 'node:path'
import { promisify } from 'node:util'
import { row, rows, text } from './normalize'
import type { AntigravityQuota, QuotaItem } from './protocol'

const run = promisify(execFile)
const day = 86_400_000
const maxItems = 12
const unavailableQuotaErrorRe =
  /api[_ -]?key|enterprise|no account quota|authentication required|not logged in|eligibility check failed|not eligible|account ineligible|not currently available in your location/i

export function isUnavailableQuotaError(value: string): boolean {
  return typeof value === 'string' && value.length > 0 && unavailableQuotaErrorRe.test(value)
}

export function buildQuotaExecEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value !== undefined && key.toUpperCase() !== 'AGY_CLI_DISABLE_AUTO_UPDATE') {
      out[key] = value
    }
  }
  out.AGY_CLI_DISABLE_AUTO_UPDATE = 'true'
  return out
}

function usableBinaryFile(
  candidate: unknown,
  platform: NodeJS.Platform,
  statFn: typeof statSync,
  accessFn: typeof accessSync
): boolean {
  if (typeof candidate !== 'string') return false
  const trimmed = candidate.trim()
  if (!trimmed || trimmed.length > 512 || /[\0\r\n]/.test(trimmed)) return false
  try {
    const st = statFn(trimmed)
    if (!st?.isFile()) return false
    if (platform !== 'win32') accessFn(trimmed, fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

export function resolveAgyBinary({
  env = process.env,
  platform = process.platform,
  homeDir = homedir(),
  statSync: statFn = statSync,
  accessSync: accessFn = accessSync
}: {
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  homeDir?: string
  statSync?: typeof statSync
  accessSync?: typeof accessSync
} = {}): string {
  const pathApi = platform === 'win32' ? win32 : posix
  const explicit = typeof env.AGY_DART_AGY_BIN === 'string' ? env.AGY_DART_AGY_BIN.trim() : ''
  if (explicit) {
    return usableBinaryFile(explicit, platform, statFn, accessFn) ? pathApi.resolve(explicit) : ''
  }

  const exeName = platform === 'win32' ? 'agy.exe' : 'agy'
  const rawPath =
    (typeof env.PATH === 'string' && env.PATH) ||
    (typeof env.Path === 'string' && env.Path) ||
    (typeof env.path === 'string' && env.path) ||
    ''
  const sep = platform === 'win32' ? ';' : ':'
  const seenDirs = new Set<string>()
  for (const part of rawPath.split(sep)) {
    const dir = part.trim().replace(/^"(.*)"$/, '$1')
    if (!dir) continue
    const key = platform === 'win32' ? dir.toLowerCase() : dir
    if (seenDirs.has(key)) continue
    seenDirs.add(key)
    const candidate = pathApi.join(dir, exeName)
    if (usableBinaryFile(candidate, platform, statFn, accessFn)) return candidate
  }

  const fallbacks: string[] = []
  if (platform === 'win32') {
    const localAppData = typeof env.LOCALAPPDATA === 'string' ? env.LOCALAPPDATA.trim() : ''
    const userProfile = typeof env.USERPROFILE === 'string' ? env.USERPROFILE.trim() : ''
    if (localAppData) {
      fallbacks.push(pathApi.join(localAppData, 'agy', 'bin', 'agy.exe'))
      fallbacks.push(pathApi.join(localAppData, 'Programs', 'agy', 'agy.exe'))
    }
    for (const base of [userProfile, homeDir]) {
      const root = typeof base === 'string' ? base.trim() : ''
      if (!root) continue
      fallbacks.push(pathApi.join(root, 'AppData', 'Local', 'agy', 'bin', 'agy.exe'))
      fallbacks.push(pathApi.join(root, 'AppData', 'Local', 'Programs', 'agy', 'agy.exe'))
      fallbacks.push(pathApi.join(root, '.local', 'bin', 'agy.exe'))
      fallbacks.push(pathApi.join(root, '.gemini', 'bin', 'agy.exe'))
    }
  } else {
    const root = typeof homeDir === 'string' ? homeDir.trim() : ''
    if (root) {
      fallbacks.push(pathApi.join(root, '.local', 'bin', 'agy'))
      fallbacks.push(pathApi.join(root, '.gemini', 'bin', 'agy'))
      fallbacks.push(pathApi.join(root, '.agy', 'bin', 'agy'))
    }
    fallbacks.push('/opt/homebrew/bin/agy', '/usr/local/bin/agy')
  }

  const seenFiles = new Set<string>()
  for (const candidate of fallbacks) {
    const key = platform === 'win32' ? candidate.toLowerCase() : candidate
    if (seenFiles.has(key)) continue
    seenFiles.add(key)
    if (usableBinaryFile(candidate, platform, statFn, accessFn)) return candidate
  }
  return ''
}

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

export const unavailableQuota = (error: string, unavailable = false): AntigravityQuota =>
  ({ available: false, ...(unavailable ? { unavailable: true } : {}), items: [], fetchedAt: 0, error })

function unavailableDetail(parts: unknown[]): string {
  const strings = parts.map(part => typeof part === 'string' ? part.replace(/\s+/g, ' ').trim() : '').filter(Boolean)
  const combined = strings.join(' ')
  if (!isUnavailableQuotaError(combined)) return ''
  const matched = strings.find(part => isUnavailableQuotaError(part)) || combined
  return text(matched, 120) || 'Account quota unavailable'
}

export async function readQuota(): Promise<AntigravityQuota> {
  if (process.env.AGY_DART_DISABLE_QUOTA_CLI === '1') return unavailableQuota('Quota CLI disabled in check mode')
  const exe = resolveAgyBinary()
  if (!exe) return unavailableQuota('agy executable not found')
  const args = ['-p', '/usage', '--print-timeout', '25s']
  const options = { windowsHide: true, timeout: 30_000, env: buildQuotaExecEnv() }
  try {
    const { stdout, stderr } = await run(exe, args, options)
    const items = parseQuota(stdout)
    if (items.length) return { available: true, items, fetchedAt: Date.now() }
    const denied = unavailableDetail([stdout, stderr])
    return denied ? unavailableQuota(denied, true) : unavailableQuota('agy /usage returned no quota data')
  } catch (error) {
    const { code, killed, stdout, stderr, message } = row(error)
    const denied = unavailableDetail([stdout, stderr, message])
    if (denied) return unavailableQuota(denied, true)
    return unavailableQuota(code === 'ENOENT' ? 'agy executable not found'
      : killed === true ? 'agy /usage timed out' : 'agy /usage failed')
  }
}
