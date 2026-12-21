import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { buildQuotaExecEnv, parseQuota, queryQuota, storedQuota } from './antigravity-quota'
import { exemptionBody, remoteNotify } from './controls'
import { normalizeSnapshot, normalizeVersionInfo, type Row } from './normalize'
import { auditRules, globalFilters } from './rule-diagnostics'

const response = JSON.stringify({ status: 'SUCCESS', command: { data: { groups: [
  { name: 'Shared', description: 'Models within this group: Neon, Carbon', buckets: [
    { window: '5h', remaining_fraction: .8551, reset_time: '2026-12-27T01:00:00Z' },
    { window: 'weekly', remainingFraction: 0 },
    { window: '5h', remaining_fraction: .8, disabled: true },
    { window: 'bad', remaining_fraction: 1.5 }
  ] }
] } } })

test('reads fractional balances, pool models and reset times from CLI envelopes and persisted quota', () => {
  const items = parseQuota('diagnostic\n' + response)
  assert.equal(items.length, 2)
  assert.deepEqual(items[0], { group: 'Shared', window: 'Five Hour', windowKind: 'five_hour',
    models: 'Neon, Carbon', remainingPct: 85.5, usedPct: 14.5, resetAtTs: Date.parse('2026-12-27T01:00:00Z') })
  assert.equal(items[1]?.remainingPct, 0)
  assert.deepEqual(storedQuota({ available: true, items, fetchedAt: 1 })?.items, items)
  assert.deepEqual(parseQuota('{"status":"ERROR","response":"A\\tB\\t99%"}'), [])
  assert.equal(parseQuota('{"response":"A\\tB\\t99%"}')[0]?.remainingPct, 99)
  assert.deepEqual(buildQuotaExecEnv({ ci: '0', CI: 'false' }), { CI: 'true', AGY_CLI_DISABLE_AUTO_UPDATE: 'true' })
})

test('gates quota reads by CLI version, manual intent and login status without surfacing OAuth details', async () => {
  const calls: string[] = []
  async function run(version: string, manual = false, status = 'Signed in', output = response) {
    calls.length = 0
    return queryQuota(async args => {
      calls.push(args.join(' '))
      return { ok: true, stdout: args[0] === '--version' ? version : args[0] === 'login' ? status : output, stderr: '' }
    }, manual)
  }
  assert.ok((await run('agy 1.5.28')).available)
  assert.deepEqual(calls, ['--version', 'login --status', 'usage --json'])
  assert.ok((await run('1.6.1', true, 'Not signed in')).authRequired)
  assert.deepEqual(calls, ['--version', 'login --status'])
  assert.ok((await run('1.6.1', false, '')).manualOnly)
  assert.deepEqual(calls, ['--version', 'login --status'])
  const denied = await run('1.6.1', false, 'Signed in', 'invalid_grant secret')
  assert.ok(denied.manualOnly && !JSON.stringify(denied).includes('secret'))
  assert.ok((await run('1.5.27')).manualOnly)
  assert.deepEqual(calls, ['--version'])
  assert.ok((await run('1.5.22', true)).available)
  assert.deepEqual(calls, ['--version', 'usage --json'])
  assert.ok((await run('1.5.21', true)).available)
  assert.deepEqual(calls, ['--version', '-p /usage --output-format json'])
  for (const version of ['1.1.10', 'unknown']) {
    assert.ok(!(await run(version, true)).available)
    assert.deepEqual(calls, ['--version'])
  }
})

test('isolates check excerpts, limits failures and separates local byte equivalents from costs', () => {
  const failure = { command: 'npm test', outcome: 'fail', firstErrorLine: 'first\nprivate', exitCode: 1 }
  const diag = { conversationId: 'verified', checkStatus: { latestCheck: failure, unresolvedFailures: Array(9).fill(failure) } }
  const base = { scope: 'conversation' as const, requestedConversationId: '', conversationId: 'verified', pluginPath: '', diag }
  const stats = { totalRawBytes: 20, totalReturnedBytes: 24, netBytes: -4, tokensKeptOut: 4,
    breakdown: { indexedBytes: 9000, retrievedBytes: 16, dedups: 2, legacyCalls: 3, incompleteCalls: 2, bypasses: 4, guardRetries: 5 } }
  const snap = normalizeSnapshot({ ...base, stats })
  assert.equal(snap.checks?.total, 9)
  assert.equal(snap.checks?.failures.length, 5)
  assert.equal(snap.checks?.latest?.firstError, 'first')
  assert.equal(normalizeSnapshot({ ...base, scope: 'app' }).checks, undefined)
  assert.equal(normalizeSnapshot({ ...base, scope: 'global' }).checks, undefined)
  assert.equal(normalizeSnapshot({ ...base, conversationId: 'other' }).checks, undefined)
  assert.equal(normalizeSnapshot({ ...base, diag: { ...diag, conversationConfirmed: false } }).checks, undefined)
  assert.equal(snap.savings.tokens, 0)
  assert.deepEqual(snap.savings.ledger, { raw: 20, returned: 24, net: -4, indexed: 9000, retrieved: 16,
    dedups: 2, legacy: 3, incomplete: 2, bypasses: 4, retries: 5 })
  const positive = normalizeSnapshot({ ...base, stats: { ...stats, totalReturnedBytes: 4, netBytes: 16 } })
  assert.equal(positive.savings.tokens, 4)
  assert.equal(positive.cost.pluginSavedTokens, 0)
  assert.equal(normalizeVersionInfo({ status: 'update', reason: 'noVerifiedAsset' }).status, 'error')
})

test('validates scoped exemptions and strips remote secrets, masking upstream errors', async () => {
  assert.deepEqual(exemptionBody({ action: 'add', ext: 'LOG' }), { action: 'add', ext: '.log' })
  await assert.rejects(async () => exemptionBody({ action: 'add', ext: '../bad' }))
  await assert.rejects(async () => exemptionBody({ action: 'toggleCategory', category: 'bad', enabled: true }))
  const calls: Row[] = []
  let envLocked = false
  const source = { version: '1.22.10', close() {}, listSources: async () => [],
    async request(route: string, body: Row = {}) {
      assert.equal(route, 'remote-notify')
      calls.push(body)
      if (body.action === 'test') throw new Error('token secret')
      return { remoteNotify: { envLocked, channel: 'telegram', token: 'secret', urlPreview: 'secret',
        events: ['stall', 'bad'], configured: true, hasToken: true } }
    } }
  const request = { action: 'save' as const, enabled: true, channel: 'telegram' as const, events: [], token: 'secret' }
  const result = await remoteNotify(source, request)
  assert.ok(!JSON.stringify(result).includes('secret'))
  assert.deepEqual(result.events, ['stall'])
  assert.deepEqual(calls.at(-1), request)
  await remoteNotify(source, { ...request, clear: true })
  assert.deepEqual(calls.at(-1), { action: 'save', enabled: false, events: [], channel: 'telegram',
    clearUrl: true, clearTarget: true, clearToken: true })
  envLocked = true
  await assert.rejects(remoteNotify(source, request))
  assert.deepEqual(calls.at(-1), { action: 'get' })
  await assert.rejects(remoteNotify(source, { action: 'test' }), /Remote notification request failed/)
})

test('uses workspace-only upstream audits when present and scans duplicates without returning file contents otherwise', async () => {
  const root = await mkdtemp(join(tmpdir(), 'monitor-audit-'))
  try {
    await mkdir(join(root, 'skills', 'one'), { recursive: true })
    await mkdir(join(root, 'hooks'))
    await mkdir(join(root, 'scripts'))
    const secret = 'A long instruction which should never be in the report.'
    await writeFile(join(root, 'AGENTS.md'), secret)
    await writeFile(join(root, 'skills', 'one', 'SKILL.md'), secret)
    const basic = await auditRules(root, root)
    assert.ok(basic.mode === 'basic' && basic.files === 2 && basic.repeated === 1)
    assert.ok(!basic.report.includes(secret))
    await writeFile(join(root, 'scripts', 'harness-audit.mjs'),
      'export const auditHarness = o => o; export const formatHarnessAuditMarkdown = o => o.workspaceOnly ? "local" : "all"')
    assert.deepEqual(await auditRules(root, root), { mode: 'upstream', report: 'local' })
    await writeFile(join(root, 'hooks', 'filter-rules.mjs'),
      'export const inspectGlobalFilterRules = () => ({ path:"filters.json",exists:true,loadedCount:3,rejectedCount:1 })')
    assert.deepEqual(await globalFilters(root), { path: 'filters.json', exists: true, loaded: 3, rejected: 1, error: '' })
  } finally { await rm(root, { recursive: true, force: true }) }
})
