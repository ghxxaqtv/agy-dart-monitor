import { statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, posix, win32 } from 'node:path'
import { conversation, emptyPerformance, recentPerformanceLimit } from './normalize'
import type { PerformanceSummary, PerformanceTurn } from './protocol'

type Field = bigint | Uint8Array

function fields(bytes: Uint8Array): Map<number, Field> {
  const result = new Map<number, Field>()
  let offset = 0
  function varint(): bigint {
    let value = 0n
    for (let i = 0; i < 10 && offset < bytes.length; i++) {
      const byte = bytes[offset++]!
      if (i === 9 && byte > 1) break
      value |= BigInt(byte & 0x7f) << BigInt(i * 7)
      if (byte < 0x80) return value
    }
    throw new Error('Invalid protobuf varint')
  }
  while (offset < bytes.length) {
    const tag = varint()
    if (tag < 8n || tag > 0xffffffffn) throw new Error('Invalid protobuf field')
    const field = Number(tag >> 3n)
    const wire = Number(tag & 7n)
    if (wire === 0) {
      result.set(field, varint())
      continue
    }
    const size = wire === 1 ? 8 : wire === 2 ? Number(varint()) : wire === 5 ? 4 : -1
    if (size < 0 || size > bytes.length - offset) throw new Error('Invalid protobuf field length')
    if (wire === 2) result.set(field, bytes.subarray(offset, offset + size))
    offset += size
  }
  return result
}

function integer(field: Field | undefined): number {
  return typeof field === 'bigint' && field <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(field) : 0
}

function timestamp(field: Field | undefined): number | null {
  if (!(field instanceof Uint8Array)) return null
  const value = fields(field)
  const seconds = value.get(1) ?? 0n
  const nanos = value.get(2) ?? 0n
  return typeof seconds === 'bigint' && seconds <= 253_402_300_799n && typeof nanos === 'bigint' && nanos < 1_000_000_000n
    ? Number(seconds) * 1000 + Number(nanos) / 1_000_000 : null
}

const round1 = (value: number) => Math.round(value * 10) / 10
const minSpeedMs = 200
const speed = (tokens: number, ms: number | null) => ms !== null && ms >= minSpeedMs ? round1(tokens / (ms / 1000)) : null

function turnFrom(stepIndex: number, metadata: Uint8Array): PerformanceTurn | null {
  const value = fields(metadata)
  const start = timestamp(value.get(1))
  const end = timestamp(value.get(7))
  const usage = value.get(9)
  if (start === null || start <= 0 || end === null || end <= start || !(usage instanceof Uint8Array)) return null
  const tokens = fields(usage)
  const thinkingTokens = integer(tokens.get(9))
  const responseTokens = integer(tokens.get(10))
  const outputTokens = integer(tokens.get(3)) || thinkingTokens + responseTokens
  if (outputTokens <= 0) return null
  const first = timestamp(value.get(6))
  const ttftMs = first !== null && first >= start && first <= end ? Math.round(first - start) : null
  const genMs = first !== null && end > first ? Math.round(end - first) : null
  const totalMs = Math.round(end - start)
  return {
    stepIndex, at: Math.round(end), ttftMs, genMs, totalMs, outputTokens, thinkingTokens, responseTokens,
    genTokensPerSec: speed(outputTokens, genMs), effectiveTokensPerSec: speed(outputTokens, totalMs)
  }
}

function weightedSpeed(turns: PerformanceTurn[], duration: 'genMs' | 'totalMs'): number | null {
  let tokens = 0
  let ms = 0
  for (const turn of turns) {
    const elapsed = turn[duration]
    if (elapsed !== null && elapsed >= minSpeedMs) {
      tokens += turn.outputTokens
      ms += elapsed
    }
  }
  return speed(tokens, ms)
}

function summarize(turns: PerformanceTurn[]): PerformanceSummary {
  const latest = turns.at(-1)
  if (!latest) return emptyPerformance
  const ttft = turns.flatMap(turn => turn.ttftMs === null ? [] : [turn.ttftMs]).sort((a, b) => a - b)
  const mid = Math.floor(ttft.length / 2)
  return {
    available: true, turns: turns.length, latest,
    avgTtftMs: ttft.length ? ttft.reduce((sum, ms) => sum + ms, 0) / ttft.length : null,
    p50TtftMs: ttft.length ? (ttft[Math.floor((ttft.length - 1) / 2)]! + ttft[mid]!) / 2 : null,
    avgGenTokensPerSec: weightedSpeed(turns, 'genMs'), avgEffectiveTokensPerSec: weightedSpeed(turns, 'totalMs'),
    avgTurnMs: turns.reduce((sum, turn) => sum + turn.totalMs, 0) / turns.length,
    totalOutputTokens: turns.reduce((sum, turn) => sum + turn.outputTokens, 0),
    totalThinkingTokens: turns.reduce((sum, turn) => sum + turn.thinkingTokens, 0),
    recentTurns: turns.slice(-recentPerformanceLimit)
  }
}

const memo = new Map<string, { signature: string; summary: PerformanceSummary }>()

function strictAbsoluteDir(raw: unknown, platform: NodeJS.Platform): string {
  if (typeof raw !== 'string') return ''
  const trimmed = raw.trim()
  if (!trimmed || trimmed.includes('\0') || /^[\\/]{2}/.test(trimmed)) return ''
  const pathApi = platform === 'win32' ? win32 : posix
  if (platform === 'win32' ? !/^[A-Za-z]:[\\/]/.test(trimmed) : !pathApi.isAbsolute(trimmed)) return ''
  const resolved = pathApi.resolve(trimmed)
  return /^[\\/]{2}/.test(resolved) ? '' : resolved
}

export function resolveAntigravityHomes(
  explicitHome?: string,
  env: NodeJS.ProcessEnv = process.env,
  homeDir = homedir(),
  platform: NodeJS.Platform = process.platform
): string[] {
  if (typeof explicitHome === 'string' && explicitHome.trim()) return [explicitHome]
  const pathApi = platform === 'win32' ? win32 : posix
  const geminiDir = strictAbsoluteDir(env.ANTIGRAVITY_GEMINI_DIR, platform)
  const candidates = [
    strictAbsoluteDir(env.ANTIGRAVITY_HOME, platform),
    geminiDir ? pathApi.join(geminiDir, 'antigravity-cli') : '',
    homeDir ? pathApi.join(homeDir, '.gemini', 'antigravity-cli') : ''
  ].filter(Boolean)
  const seen = new Set<string>()
  const unique: string[] = []
  for (const dir of candidates) {
    const key = platform === 'win32' ? dir.toLowerCase() : dir
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(dir)
  }
  return unique
}

export async function readPerformance(
  conversationId: string,
  antigravityHome?: string
): Promise<PerformanceSummary> {
  const id = conversation(conversationId)
  if (!id) return emptyPerformance
  try {
    let dbPath = ''
    let dbStat: ReturnType<typeof statSync> | undefined
    for (const root of resolveAntigravityHomes(antigravityHome)) {
      const candidate = join(root, 'conversations', id + '.db')
      const st = statSync(candidate, { throwIfNoEntry: false })
      if (st?.isFile()) {
        dbPath = candidate
        dbStat = st
        break
      }
    }
    if (!dbPath || !dbStat) return emptyPerformance
    const wal = statSync(dbPath + '-wal', { throwIfNoEntry: false })
    const signature = [dbStat.mtimeMs, dbStat.size, wal?.mtimeMs, wal?.size].join(':')
    const prior = memo.get(dbPath)
    if (prior?.signature === signature) return prior.summary

    const { DatabaseSync } = await import('node:sqlite')
    const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1000 })
    const turns: PerformanceTurn[] = []
    try {
      for (const step of db.prepare('SELECT idx, metadata FROM steps WHERE step_type = 15 ORDER BY idx ASC').iterate()) {
        if (typeof step.idx !== 'number' || !(step.metadata instanceof Uint8Array)) continue
        try {
          const turn = turnFrom(step.idx, step.metadata)
          if (turn) turns.push(turn)
        } catch {
          continue
        }
      }
    } finally {
      db.close()
    }
    const summary = summarize(turns)
    if (memo.size >= 16 && !prior) memo.delete(memo.keys().next().value!)
    memo.set(dbPath, { signature, summary })
    return summary
  } catch {
    return emptyPerformance
  }
}
