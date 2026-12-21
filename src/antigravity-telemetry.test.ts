import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { assert, test } from 'orca/testing'
import { buildQuotaExecEnv, isUnavailableQuotaError, parseQuota, readQuota, resolveAgyBinary } from './antigravity-quota'
import { readPerformance, resolveAntigravityHomes } from './antigravity-telemetry'
import { emptyPerformance } from './normalize'

const start = 1_790_000_000_000
const truncatedMetadata = Uint8Array.of(0x0a, 0x08, 0x08)

function varint(value: number | bigint): number[] {
  let n = BigInt(value)
  const bytes = []
  while (n >= 128n) {
    bytes.push(Number(n & 127n) | 128)
    n >>= 7n
  }
  return [...bytes, Number(n)]
}

const int = (field: number, value: number | bigint) => [...varint(field * 8), ...varint(value)]
const message = (field: number, body: number[]) => [...varint(field * 8 + 2), ...varint(body.length), ...body]
const time = (field: number, ms: number) => message(field, [...int(1, Math.floor(ms / 1000)), ...int(2, ms % 1000 * 1_000_000)])

function metadata(at: number, first: number | null, total: number, output: number, thinking: number, response: number) {
  return Uint8Array.from([
    ...time(1, at), ...(first === null ? [] : time(6, at + first)), ...time(7, at + total),
    ...message(9, [...int(2, 123), ...int(3, output), ...int(5, 456), ...int(9, thinking), ...int(10, response)]),
    ...int(100, 0xffffffffffffffffn), ...message(101, [0xff, 0xab]),
    ...varint(102 * 8 + 1), 1, 2, 3, 4, 5, 6, 7, 8,
    ...varint(103 * 8 + 5), 1, 2, 3, 4
  ])
}

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'agy-telemetry-'))
  const folder = join(home, 'conversations')
  mkdirSync(folder)
  const db = new DatabaseSync(join(folder, 'conversation-1.db'))
  db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL, metadata BLOB NOT NULL)')
  const insert = db.prepare('INSERT INTO steps VALUES (?, ?, ?)')
  return { home, folder, db, insert, dispose() { db.close(); rmSync(home, { recursive: true }) } }
}

test('reads planner response timestamps and weighted performance from a WAL conversation database', async () => {
  const { home, db, insert, dispose } = fixture()
  try {
    db.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0')
    insert.run(20, 15, metadata(start + 4000, 1500, 4500, 0, 60, 240))
    insert.run(10, 15, metadata(start, 500, 1500, 200, 40, 160))
    insert.run(25, 15, truncatedMetadata)
    insert.run(30, 15, metadata(start + 9000, 50, 100, 1000, 10, 990))
    insert.run(40, 15, metadata(start + 10_000, null, 2000, 100, 20, 80))
    insert.run(50, 15, Uint8Array.from(time(1, start)))
    insert.run(60, 1, Uint8Array.of(0xff))

    const summary = await readPerformance('conversation-1', home)
    assert.equal(summary.available, true)
    assert.equal(summary.turns, 4)
    assert.equal(summary.avgGenTokensPerSec, 125)
    assert.equal(summary.avgEffectiveTokensPerSec, 75)
    assert.equal(summary.avgTtftMs, 2050 / 3)
    assert.equal(summary.p50TtftMs, 500)
    assert.equal(summary.avgTurnMs, 2025)
    assert.equal(summary.totalOutputTokens, 1600)
    assert.equal(summary.totalThinkingTokens, 130)
    assert.deepEqual(summary.recentTurns.map(turn => turn.stepIndex), [10, 20, 30, 40])
    assert.deepEqual(summary.recentTurns[0], {
      stepIndex: 10, at: start + 1500, ttftMs: 500, genMs: 1000, totalMs: 1500,
      outputTokens: 200, thinkingTokens: 40, responseTokens: 160, genTokensPerSec: 200, effectiveTokensPerSec: 133.3
    })
    assert.equal(summary.recentTurns[1]?.outputTokens, 300)
    assert.equal(summary.recentTurns[2]?.genTokensPerSec, null)
    assert.equal(summary.recentTurns[2]?.effectiveTokensPerSec, null)
    assert.equal(summary.latest?.ttftMs, null)
    assert.equal(summary.latest?.genMs, null)
    assert.equal(summary.latest?.effectiveTokensPerSec, 50)
    assert.equal(await readPerformance('conversation-1', home), summary)

    for (let i = 100; i < 120; i++) insert.run(i, 15, metadata(start, 100, 1000, 9, 3, 6))
    const updated = await readPerformance('conversation-1', home)
    assert.equal(updated.turns, 24)
    assert.equal(updated.recentTurns.length, 15)
    assert.equal(updated.recentTurns[0]?.stepIndex, 105)
    assert.equal(updated.latest?.stepIndex, 119)
  } finally {
    dispose()
  }
})

test('returns unavailable performance for busy, missing, corrupt, truncated and invalid conversation inputs', async () => {
  const { home, folder, db, insert, dispose } = fixture()
  try {
    insert.run(1, 15, truncatedMetadata)
    db.prepare('VACUUM INTO ?').run(join(folder, 'truncated.db'))
    insert.run(0, 15, metadata(start, 500, 1500, 200, 40, 160))
    db.exec('BEGIN EXCLUSIVE')
    try { assert.deepEqual(await readPerformance('conversation-1', home), emptyPerformance) }
    finally { db.exec('ROLLBACK') }
    assert.equal((await readPerformance('conversation-1', home)).turns, 1)
    db.prepare('VACUUM INTO ?').run(join(home, 'outside.db'))
    writeFileSync(join(folder, 'corrupt.db'), 'this is not a SQLite file')
    for (const id of ['', 'missing', 'corrupt', 'truncated', '../outside', '..\\outside']) {
      assert.deepEqual(await readPerformance(id, home), emptyPerformance)
    }
  } finally {
    dispose()
  }
})

test('parses and bounds usage TSV buckets and handles inactive or invalid reset dates', () => {
  const usage = [
    'Gemini Models\tWeekly Limit Remaining\t88%\t2026-12-03T07:03:44Z',
    'Gemini Models\tFive Hour Limit Remaining\t84%\t2026-11-28T05:26:10Z',
    'Claude and GPT models\tWeekly Limit Remaining\t100%\t1970-01-01T00:00:00Z',
    'Claude and GPT models\tFive Hour Limit Remaining\t100%\t1970-01-02T00:00:00Z',
    'Daily models\tDaily Limit Remaining\t0.5%\tbad date',
    'Invalid models\tWeekly Limit Remaining\t101%\t2026-12-03T07:03:44Z',
    'Unrelated output'
  ].join('\r\n')
  const items = parseQuota(usage)
  assert.deepEqual(items[0], {
    group: 'Gemini Models', window: 'Weekly Limit Remaining', windowKind: 'weekly',
    remainingPct: 88, usedPct: 12, resetAtTs: Date.parse('2026-12-03T07:03:44Z')
  })
  assert.deepEqual(items.map(item => item.windowKind), ['weekly', 'five_hour', 'weekly', 'five_hour', 'other'])
  assert.deepEqual(items.slice(2).map(item => item.resetAtTs), [null, null, null])
  assert.equal(items[4]?.usedPct, 99.5)
  const capped = parseQuota((`${'模'.repeat(100)}\tWeekly Limit Remaining\t50%\tbad date\n`).repeat(30))
  assert.equal(capped.length, 12)
  assert.ok(Buffer.byteLength(capped[0]!.group) <= 80)
})

test('does not invoke the quota CLI in check mode', async () => {
  const previous = process.env.AGY_DART_DISABLE_QUOTA_CLI
  process.env.AGY_DART_DISABLE_QUOTA_CLI = '1'
  try {
    assert.deepEqual(await readQuota(), { available: false, items: [], fetchedAt: 0, error: 'Quota CLI disabled in check mode' })
  } finally {
    if (previous === undefined) delete process.env.AGY_DART_DISABLE_QUOTA_CLI
    else process.env.AGY_DART_DISABLE_QUOTA_CLI = previous
  }
})

test('hardens quota env, binary discovery, unavailable classification, and Antigravity 2.36 paths', async () => {
  const execEnv = buildQuotaExecEnv({
    PATH: 'C:\\bin',
    agy_cli_disable_auto_update: 'false',
    AGY_CLI_DISABLE_AUTO_UPDATE: '0',
    DROP_ME: undefined
  })
  assert.equal(execEnv.AGY_CLI_DISABLE_AUTO_UPDATE, 'true')
  assert.equal(Object.keys(execEnv).filter(k => k.toUpperCase() === 'AGY_CLI_DISABLE_AUTO_UPDATE').length, 1)
  assert.equal('DROP_ME' in execEnv, false)

  const fileStat = () => ({ isFile: () => true }) as ReturnType<typeof import('node:fs').statSync>
  const winFiles = new Set([
    'c:\\users\\me\\appdata\\local\\programs\\agy\\agy.exe',
    'c:\\custom\\agy.exe',
    'd:\\quoted\\agy.exe'
  ])
  const winStat = ((p: string) => {
    if (!winFiles.has(p.toLowerCase())) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    return fileStat()
  }) as unknown as typeof import('node:fs').statSync
  assert.equal(resolveAgyBinary({
    platform: 'win32',
    env: { AGY_DART_AGY_BIN: 'C:\\custom\\agy.exe', Path: '"D:\\quoted"' },
    statSync: winStat
  }), 'C:\\custom\\agy.exe')
  assert.equal(resolveAgyBinary({
    platform: 'win32',
    env: { AGY_DART_AGY_BIN: 'C:\\missing\\agy.exe', Path: '"D:\\quoted"' },
    statSync: winStat
  }), '')
  assert.equal(resolveAgyBinary({
    platform: 'win32',
    env: { Path: '"D:\\quoted";C:\\empty' },
    statSync: winStat
  }), 'D:\\quoted\\agy.exe')
  assert.equal(resolveAgyBinary({
    platform: 'win32',
    env: { LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local' },
    homeDir: 'C:\\Users\\me',
    statSync: winStat
  }), 'C:\\Users\\me\\AppData\\Local\\Programs\\agy\\agy.exe')

  const posixFiles = new Set(['/home/me/.gemini/bin/agy'])
  assert.equal(resolveAgyBinary({
    platform: 'linux',
    env: {},
    homeDir: '/home/me',
    statSync: ((p: string) => {
      if (!posixFiles.has(p)) throw new Error('ENOENT')
      return fileStat()
    }) as unknown as typeof import('node:fs').statSync,
    accessSync: ((p: string) => {
      if (p !== '/home/me/.gemini/bin/agy') throw new Error('EACCES')
    }) as unknown as typeof import('node:fs').accessSync
  }), '/home/me/.gemini/bin/agy')

  const longDenial = 'x'.repeat(140) + ' not currently available in your location'
  assert.equal(isUnavailableQuotaError(longDenial), true)
  assert.equal(isUnavailableQuotaError('Eligibility check failed for workspace account'), true)
  assert.equal(isUnavailableQuotaError('Network connection timed out'), false)

  assert.deepEqual(
    resolveAntigravityHomes(undefined, {
      ANTIGRAVITY_HOME: '\\\\server\\share\\home',
      ANTIGRAVITY_GEMINI_DIR: 'relative/path'
    }, 'C:\\Users\\me', 'win32'),
    ['C:\\Users\\me\\.gemini\\antigravity-cli']
  )
  assert.deepEqual(
    resolveAntigravityHomes(undefined, {
      ANTIGRAVITY_HOME: '/opt/agy-home',
      ANTIGRAVITY_GEMINI_DIR: '/var/lib/gemini'
    }, '/home/me', 'linux'),
    ['/opt/agy-home', '/var/lib/gemini/antigravity-cli', '/home/me/.gemini/antigravity-cli']
  )

  const geminiDir = mkdtempSync(join(tmpdir(), 'agy-gemini-dir-'))
  const prevHome = process.env.ANTIGRAVITY_HOME
  const prevGemini = process.env.ANTIGRAVITY_GEMINI_DIR
  try {
    const cliRoot = join(geminiDir, 'antigravity-cli')
    const convDir = join(cliRoot, 'conversations')
    mkdirSync(convDir, { recursive: true })
    const db = new DatabaseSync(join(convDir, 'conv-236.db'))
    try {
      db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL, metadata BLOB NOT NULL)')
      db.prepare('INSERT INTO steps VALUES (?, ?, ?)').run(5, 15, metadata(start, 200, 1000, 100, 20, 80))
    } finally {
      db.close()
    }
    delete process.env.ANTIGRAVITY_HOME
    process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir
    const perf = await readPerformance('conv-236')
    assert.equal(perf.available, true)
    assert.equal(perf.turns, 1)
    assert.equal(perf.totalOutputTokens, 100)
  } finally {
    if (prevHome === undefined) delete process.env.ANTIGRAVITY_HOME
    else process.env.ANTIGRAVITY_HOME = prevHome
    if (prevGemini === undefined) delete process.env.ANTIGRAVITY_GEMINI_DIR
    else process.env.ANTIGRAVITY_GEMINI_DIR = prevGemini
    rmSync(geminiDir, { recursive: true, force: true })
  }
})
