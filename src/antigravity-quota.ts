import { spawn } from 'node:child_process'
import { accessSync, constants as fsConstants, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { posix, win32 } from 'node:path'
import { row, rows, text } from './normalize'
import type { AntigravityQuota, QuotaItem } from './protocol'

const authError = /not (?:signed|logged) in|authentication required|unauthenticated|invalid_grant|oauth.*(?:expired|failed|error|browser|prompt|flow|required|revoked)|accounts\.google\.com|authorization code|agy login|re-?authenticat|token.*(?:expired|invalid|revoked)|please (?:sign|log) in/i
const day = 86_400_000
const maxItems = 12
const unavailableQuotaErrorRe =
  /api[_ -]?key|enterprise|no account quota|authentication required|not logged in|eligibility check failed|not eligible|account ineligible|not currently available in your location/i

export function isUnavailableQuotaError(value: string): boolean {
  return typeof value === 'string' && value.length > 0 && (authError.test(value) || unavailableQuotaErrorRe.test(value))
}

export function buildQuotaExecEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value !== undefined && !['CI', 'AGY_CLI_DISABLE_AUTO_UPDATE'].includes(key.toUpperCase())) {
      out[key] = value
    }
  }
  out.CI = 'true'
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

function quotaItem(group: unknown, window: unknown, remainingPct: unknown, resetAtTs: unknown, description?: unknown): QuotaItem | null {
  const name = text(group, 80)
  const label = text(window, 80)
  const models = text(description, 320)
  if (!name || !label || typeof remainingPct !== 'number' || !Number.isFinite(remainingPct) || remainingPct < 0 || remainingPct > 100) return null
  return {
    ...(models ? { models } : {}),
    group: name, window: label,
    windowKind: /^five hour\b/i.test(label) ? 'five_hour' : /^weekly\b/i.test(label) ? 'weekly' : 'other',
    remainingPct, usedPct: Math.round((100 - remainingPct) * 1000) / 1000,
    resetAtTs: typeof resetAtTs === 'number' && resetAtTs > day && Number.isFinite(resetAtTs) ? resetAtTs : null
  }
}

export function parseQuota(output: string): QuotaItem[] {
  const items: QuotaItem[] = []
  if (output.includes('{')) {
    try {
      const envelope = row(JSON.parse(output.slice(output.indexOf('{'), output.lastIndexOf('}') + 1)))
      if (envelope.status && envelope.status !== 'SUCCESS') return []
      const groups = row(row(envelope.command).data).groups ?? row(envelope.data).groups
      if (!Array.isArray(groups)) return typeof envelope.response === 'string' ? parseTsv(envelope.response) : []
      for (const group of rows(groups, maxItems)) {
        const models = text(group.description, 360).replace(/^Models within this group:\s*/i, '')
        for (const bucket of rows(group.buckets, maxItems)) {
          const fraction = bucket.remaining_fraction ?? bucket.remainingFraction
          if (bucket.disabled === true || typeof fraction !== 'number' || fraction < 0 || fraction > 1) continue
          const label = bucket.window === '5h' ? 'Five Hour' : bucket.window === 'weekly' ? 'Weekly' : bucket.name || bucket.window
          const item = quotaItem(group.name, label, Math.round(fraction * 1000) / 10,
            Date.parse(text(bucket.reset_time ?? bucket.resetTime)), models)
          if (item) items.push(item)
          if (items.length === maxItems) return items
        }
      }
    } catch { return [] }
    return items
  }
  return parseTsv(output)
}

function parseTsv(output: string): QuotaItem[] {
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
  const buckets = rows(items, maxItems).flatMap(({ group, window, remainingPct, resetAtTs, models }) =>
    quotaItem(group, window, remainingPct, resetAtTs, models) ?? [])
  if (buckets.length) return { available: true, fetchedAt, items: buckets }
}

export const unavailableQuota = (error: string, unavailable = false): AntigravityQuota =>
  ({ available: false, ...(unavailable ? { unavailable: true } : {}), items: [], fetchedAt: 0, error })

type Result = { ok: boolean; stdout: string; stderr: string }
type Runner = (args: string[], timeout: number) => Promise<Result>

function runCli(exe: string, args: string[], timeout: number): Promise<Result> {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, {
      windowsHide: true, env: buildQuotaExecEnv(), stdio: ['ignore', 'pipe', 'pipe'], timeout
    })
    const output = { stdout: '', stderr: '' }
    for (const key of ['stdout', 'stderr'] as const) {
      child[key].setEncoding('utf8').on('data', (part: string) => {
        if (output[key].length + part.length > 512 * 1024) child.kill()
        else output[key] += part
      })
    }
    child.once('error', reject)
    child.once('close', code => resolve({ ...output, ok: code === 0 && !child.killed }))
  })
}

export function manualQuota(authRequired: boolean): AntigravityQuota {
  return { ...unavailableQuota(authRequired ? 'Sign in with agy login' : 'Manual refresh required', true),
    manualOnly: true, authRequired }
}

export async function queryQuota(run: Runner, manual: boolean): Promise<AntigravityQuota> {
  const version = await run(['--version'], 5000)
  const match = /\bv?(\d{1,4})\.(\d{1,4})\.(\d{1,4})\b/.exec(version.stdout + '\n' + version.stderr)
  if (!version.ok || !match) return unavailableQuota('Cannot verify agy version')
  const [, major, minor, patch] = match
  const atLeast = (m: number, p: number) => Number(major) > 1 ||
    (Number(major) === 1 && (Number(minor) > m || (Number(minor) === m && Number(patch) >= p)))
  if (!atLeast(1, 11)) return unavailableQuota('Upgrade agy to query quota', true)
  if (atLeast(5, 28)) {
    const status = await run(['login', '--status'], 5000)
    const details = (status.stdout + '\n' + status.stderr).trim()
    if (!status.ok || !details || authError.test(details)) return manualQuota(true)
  } else if (!manual) return manualQuota(false)

  const args = atLeast(5, 22) ? ['usage', '--json'] : ['-p', '/usage', '--output-format', 'json']
  const result = await run(args, 25000)
  const output = result.stdout + '\n' + result.stderr
  if (authError.test(output)) return manualQuota(true)
  const items = result.ok ? parseQuota(result.stdout) : []
  if (items.length) return { available: true, items, fetchedAt: Date.now() }
  if (isUnavailableQuotaError(output)) return unavailableQuota('Account quota unavailable', true)
  return unavailableQuota('agy usage failed or returned no quota data')
}

export async function readQuota(manual = false): Promise<AntigravityQuota> {
  if (process.env.AGY_DART_DISABLE_QUOTA_CLI === '1') return unavailableQuota('Quota CLI disabled in check mode')
  const exe = resolveAgyBinary()
  if (!exe) return unavailableQuota('agy executable not found')
  try { return await queryQuota((args, timeout) => runCli(exe, args, timeout), manual) }
  catch { return unavailableQuota('Could not run agy') }
}
