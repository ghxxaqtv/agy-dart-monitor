
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { mock } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { assert, hostError, mockHost, mountWorker, test } from 'orca/testing'
import { bindRoutes, openBridge, supportsHandoffPrompt, supportsUpdateSource, workspaceConversation } from './agy-dart-bridge'
import { fallbackExchangeRate, FX_TTL_MS } from './exchange-rate'
import { emptyPerformance, normalizeDoctor, normalizeHandoff, normalizeSearch, normalizeSnapshot, normalizeUpdateResult, type Row } from './normalize'
import type { AntigravityQuota, ExchangeRate, PerformanceSummary, PerformanceTurn } from './protocol'
import * as main from './worker'

const offlineFx = () => fallbackExchangeRate('FX test stub')
main.setExchangeRateReaderForTesting(offlineFx)

const id = 'agy-session-1'
const cooldown = 360_000
const measuredTurn: PerformanceTurn = {
  stepIndex: 15, at: 1_790_000_000_000, ttftMs: 900, genMs: 1000, totalMs: 1900, outputTokens: 150,
  thinkingTokens: 20, responseTokens: 130, genTokensPerSec: 150, effectiveTokensPerSec: 78.9
}
const performance: PerformanceSummary = {
  available: true, turns: 1, latest: measuredTurn, avgTtftMs: 900, p50TtftMs: 900,
  avgGenTokensPerSec: 150, avgEffectiveTokensPerSec: 78.9, avgTurnMs: 1900,
  totalOutputTokens: 150, totalThinkingTokens: 20, recentTurns: [measuredTurn]
}
const quotaSample: AntigravityQuota = {
  available: true, fetchedAt: Date.now(), items: [{ group: 'Gemini Models', window: 'Weekly Limit Remaining',
    windowKind: 'weekly', remainingPct: 88, usedPct: 12, resetAtTs: null }]
}
const focus = {
  'workspace.readContext': { workspaceId: 'ws', branch: 'main', displayName: 'Dev', terminals: [] },
  'workspace.list': { workspaces: [{ id: 'ws', name: 'Dev', kind: 'folder', path: 'D:/dev', branch: 'main', hostId: null }], truncated: false },
  'agents.list': { agents: [
    { terminalId: null, title: 'Codex', agent: 'codex', sessionId: 'unrelated', state: 'working', stateStartedAt: 10 },
    { terminalId: null, title: 'AGY', agent: 'antigravity', sessionId: id, state: 'working', stateStartedAt: 5 }
  ] }
}

test('opens the companion bridge with silent notifications and reads the indexed source kind', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agy-bridge-'))
  try {
    const folder = join(root, 'sidecars', 'dashboard')
    const dbPath = join(root, 'context.db')
    await mkdir(folder, { recursive: true })
    await writeFile(join(folder, 'server.mjs'), `
      let watchdog
      export function getWatchdogMonitor(options) {
        watchdog = options
        return { remoteDispatcher: { send(alert, opts) { return { alert, opts } } } }
      }
      export function registerSidecarRoutes(app, { safetyAuditOptions }) {
        app.api('/api/doctor', () => ({ dbPath: ${JSON.stringify(dbPath)} }))
        app.api('/api/trial', input => watchdog.remoteNotifyFn(input))
        app.api('/api/options', () => ({
          safetyAuditOptions, desktop: watchdog.notifyFn(), remote: watchdog.remoteNotifyFn()
        }))
      }
    `)
    const db = new DatabaseSync(dbPath)
    try {
      db.exec("CREATE TABLE sources (id, label, kind, bytes_total, chunk_count, created_ts);" +
        "INSERT INTO sources VALUES ('source', 'Notes', 'memory', 80, 1, 0)")
    } finally { db.close() }
    const bridge = await openBridge(root, false)
    try {
      assert.deepEqual(await bridge.request('options'), {
        safetyAuditOptions: { disableDesktopNotify: true, disableRemoteNotify: true, persistState: false },
        desktop: { ok: false }, remote: { ok: false }
      })
      assert.deepEqual(await bridge.requestRaw?.('trial', { eventType: 'stall', isTest: true }), { ok: false })
      assert.deepEqual(await bridge.requestRaw?.('trial', { eventType: 'test', isTest: false }), { ok: false })
      assert.deepEqual(await bridge.request('trial', { eventType: 'test', isTest: true, config: { enabled: false } }),
        { alert: { eventType: 'test' }, opts: { isTest: true, config: { enabled: false } } })
      const sources = await bridge.listSources('global', { sourcesCount: 1 })
      const snapshot = normalizeSnapshot({ scope: 'global', pluginPath: root, requestedConversationId: '', conversationId: '', sources })
      assert.deepEqual(snapshot.sources, [{ id: 'source', title: 'Notes', kind: 'memory', bytes: 80, chunks: 1 }])
    } finally { await bridge.close() }
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('dispatches the sidecar adapter and normalizes route data through the worker', async () => {
  const calls: { route: string; body: Row }[] = []
  let closed = 0
  let paused = false
  let cutoff = 46080
  const request = bindRoutes({
    registerSidecarRoutes(app, options) {
      assert.deepEqual(app.config, {})
      assert.deepEqual(options?.safetyAuditOptions, { disableDesktopNotify: true, disableRemoteNotify: true, persistState: true })
      const add = (route: string, data: (input: Row) => unknown) => app.api('/api/' + route, input => {
        calls.push({ route, body: input })
        return data(input)
      })
      add('watchdog', () => ({ sessions: [{ conversationId: id, convTitle: 'AGY', phase: 'IDLE', contextTokens: 180_000, windowTokens: 1_000_000 }] }))
      add('cache-diag', () => ({
        transcriptFound: true, resolvedConversationId: id, currentContextTokens: 180_000,
        modelProfile: { id: 'gemini', windowTokens: 1_000_000 }, weightedHitRate: .87,
        ttlKeepalive: { estimatedExpireTs: Date.now() + cooldown, tailReprocessTokens: 2100, shortCliffSkip: { skippedReason: 'short_cliff_churn' } },
        shortGapColdSummary: { count: 3, recentChurn: true },
        ttlStatus: 'warm', recentTurns: [{ turn: 8, stepIndex: 15, ctxTokens: 180_000, hitRate: .9, triggerTool: 'read_file' }],
        contextComposition: { fileReads: { estTokens: 580, pct: 20 } }
      }))
      add('stats', () => ({
        keptOutBytes: 24_000, tokensKeptOut: 6000, savingsPercent: 30,
        version: '1.9.4', isPaused: paused, cutoffBytes: cutoff, sourcesCount: 1,
        breakdown: { cliFilterSavedBytes: 3000, dedupSavedBytes: 4000, fastToolSavedBytes: 2000, interceptions: 12 }
      }))
      add('safety-audit', () => ({ severity: 'ok', status: 'ok' }))
      add('toggle-active', async body => ({ ok: true, isPaused: (paused = body.paused === true) }))
      add('cutoff', body => ({ ok: true, cutoffBytes: (cutoff = Number(body.cutoff)) }))
      add('exemptions', () => ({ ok: true }))
      add('remote-notify', () => ({ ok: true, remoteNotify: { channel: 'bark', token: 'secret' } }))
      add('search', () => ({ totalMatches: 1, hits: [{ sourceId: 'src-1', title: 'Readme', rrfScore: .125, snippet: 'content' }] }))
      add('source-chunks', () => ({ ok: true, sourceId: 'src-1', chunks: [{ ord: 0, body: 'body', title: 'Readme' }] }))
      add('handoff', () => ({ ok: true, markdown: '# Brief', hasSafetyContext: true }))
      add('watchdog/action', () => ({ ok: true }))
      add('maintenance', body => body.action === 'vacuum_only'
        ? { ok: true, vacuumed: true, reclaimedBytes: 8192 }
        : { ok: true, deletedEvents: 2, reclaimedBytes: 4096 })
      add('purge', () => ({ ok: false, error: 'SQLite busy' }))
      add('doctor', () => ({
        status: 'HEALTHY', allOk: true, sqliteVersion: '3.50', schemaVersion: 4, dbSizeBytes: 4096, walSizeBytes: 2048,
        storageHealth: { dbSizeBytes: 4096, walSizeBytes: 2048, reclaimableBytes: 1024, reclaimablePct: 25, lastVacuumAt: '2026-11-28T10:00:00Z' },
        trackedFileReads: 2, totalEvents: 4
      }))
    }
  })
  main.setBridgeFactoryForTesting(async () => ({
    version: '1.10.4', request,
    listSources: async () => [{ id: 'src-1', label: 'Readme', bytes_total: 4000, chunk_count: 1 }],
    close: () => { closed++ }
  }))
  main.setPerformanceReaderForTesting(conversationId => {
    assert.equal(conversationId, id)
    return performance
  })
  const host = mockHost({ results: focus })
  const worker = await mountWorker(main, { host })
  try {
    const snapshot = await worker.request('monitor.snapshot', {})
    assert.equal(snapshot.installed, true)
    assert.equal(snapshot.conversationId, id)
    assert.equal(snapshot.context.percent, 18)
    assert.equal(snapshot.context.effectiveWindowTokens, undefined)
    assert.equal(snapshot.cache.unreportedTurns, undefined)
    assert.equal(snapshot.handoffGreeting, undefined)
    assert.equal(snapshot.cache.warmth, 'warm')
    assert.equal(snapshot.cache.hitRatePct, 87)
    assert.equal(snapshot.cache.shortGapColdCount, 3)
    assert.equal(snapshot.cache.shortGapChurn, true)
    assert.equal(snapshot.cache.shortCliffSkipped, true)
    assert.equal(snapshot.savings.tokens, 6000)
    assert.equal(snapshot.sources[0]?.title, 'Readme')
    assert.deepEqual(snapshot.performance, performance)
    assert.equal(snapshot.recentTurns[0]?.stepIndex, 15)
    assert.deepEqual(snapshot.composition, [{ kind: 'fileReads', tokens: 580, percent: 20 }])
    assert.deepEqual(calls.find(call => call.route === 'stats')?.body,
      { cwd: 'D:/dev', scope: 'conversation', conversationId: id, conversationConfirmed: true })
    assert.equal(worker.posts[0]?.event, 'monitor.updated')
    assert.match(JSON.stringify(host.callsOf('statusBar.update')[0]), /CTX 18% · Warm [67]m/)

    await worker.request('monitor.exemptions', { scope: 'conversation', conversationId: id, action: 'add', ext: 'LOG' })
    assert.deepEqual(calls.find(c => c.route === 'exemptions')?.body, {
      scope: 'conversation', conversationId: id, conversationConfirmed: true, cwd: 'D:/dev', action: 'add', ext: '.log'
    })
    await assert.rejects(worker.request('monitor.exemptions', { scope: 'conversation', action: 'reset' }))
    const remote = await worker.request('monitor.remoteNotify', { action: 'get' })
    assert.equal(remote.channel, 'bark')
    assert.ok(!('token' in remote))

    const cooled = await worker.request('monitor.toggle', { target: 'active', enabled: false })
    assert.equal(cooled.protection.active, false)
    assert.equal(calls.find(call => call.route === 'toggle-active')?.body.paused, true)
    assert.match(JSON.stringify(host.callsOf('statusBar.update').at(-1)), /agy-dart Paused/)
    assert.equal((await worker.request('monitor.setCutoff', { cutoffBytes: 8192 })).protection.cutoffBytes, 8192)
    assert.equal(calls.find(call => call.route === 'cutoff')?.body.cutoff, 8192)
    assert.deepEqual(await worker.request('monitor.search', { query: ' content ', scope: 'global' }), {
      hits: [{ sourceId: 'src-1', title: 'Readme', score: .125, snippet: 'content' }], totalMatches: 1
    })
    assert.equal(calls.find(call => call.route === 'search')?.body.scope, 'lifetime')
    assert.equal((await worker.request('monitor.sourceChunks', { sourceId: 'src-1' })).chunks[0]?.preview, 'body')
    assert.equal((await worker.request('monitor.handoff', { includeSafety: true })).markdown, '# Brief')
    assert.equal(calls.find(call => call.route === 'handoff')?.body.includeSafety, true)
    const doctor = await worker.request('monitor.doctor', {})
    assert.equal(doctor.healthy, true)
    assert.equal(doctor.eventLoop, undefined)
    assert.equal(doctor.schemaVersion, '4')
    assert.equal(doctor.walSizeBytes, 2048)
    assert.equal(doctor.reclaimableBytes, 1024)
    assert.equal(doctor.reclaimablePct, 25)
    assert.equal(doctor.lastVacuumAt, '2026-11-28T10:00:00Z')
    assert.deepEqual(await worker.request('monitor.maintenance', { action: 'compact', scope: 'global' }),
      { ok: true, deleted: 0, reclaimedBytes: 8192 })
    assert.deepEqual(await worker.request('monitor.maintenance', { action: 'maintenance', scope: 'global' }),
      { ok: true, deleted: 2, reclaimedBytes: 4096 })
    assert.equal((await worker.request('monitor.maintenance', { action: 'purge' })).error, 'SQLite busy')
    await worker.request('monitor.watchdogAction', { action: 'ack', conversationId: id })
    assert.equal(calls.find(call => call.route === 'watchdog/action')?.body.action, 'ack')
    await assert.rejects(worker.request('monitor.watchdogAction', { action: 'manualTtlKeepalive' }))
    const postCount = worker.posts.length
    await worker.command('agy-dart.refresh')
    assert.ok(worker.posts.length > postCount)
    assert.deepEqual(worker.refusals, [])
    main.setPerformanceReaderForTesting(() => { throw new Error('SQLite busy') })
    const noPerformance = await worker.request('monitor.snapshot', { forceRefresh: true })
    assert.equal(noPerformance.error, undefined)
    assert.deepEqual(noPerformance.performance, emptyPerformance)
  } finally {
    await worker.deactivate()
    main.setBridgeFactoryForTesting()
    main.setPerformanceReaderForTesting()
  }
  assert.equal(closed, 1)
})

test('uses the effective input window and distinguishes unreported cache reads from measured misses', () => {
  const base = { scope: 'conversation' as const, requestedConversationId: '', conversationId: id, pluginPath: '' }
  const diag = {
    currentContextTokens: 372_000, modelProfile: { windowTokens: 1_000_000, reservedOutputTokens: 256_000, effectiveInputWindowTokens: 744_000 },
    unreportedCacheTurns: 2, reportedCacheTurns: 0, weightedHitRate: 0,
    recentTurns: [{ cacheReadReported: false, hitRate: 0 }, { hitRate: null }]
  }
  const missing = normalizeSnapshot({ ...base, diag })
  assert.deepEqual(missing.context, { tokens: 372_000, windowTokens: 1_000_000, reservedOutputTokens: 256_000,
    effectiveWindowTokens: 744_000, percent: 50, model: '' })
  assert.equal(missing.cache.hitRatePct, null)
  assert.equal(missing.cache.unreportedTurns, 2)
  assert.equal(missing.cache.reportedTurns, 0)
  assert.deepEqual(missing.recentTurns.map(t => [t.hitRatePct, t.cacheReadReported]), [[null, false], [null, undefined]])
  assert.match(main.statusFor(missing).tooltip, /Context: 372,000 \/ 744,000 tokens\nKV cache: Cold · hit rate unreported/)
  const mixed = normalizeSnapshot({ ...base, diag: { ...diag, reportedCacheTurns: 1, weightedHitRate: .3,
    recentTurns: [{ cacheReadReported: true, hitRate: 0 }] } })
  assert.equal(mixed.cache.hitRatePct, 30)
  assert.equal(mixed.cache.reportedTurns, 1)
  assert.equal(mixed.recentTurns[0]?.hitRatePct, 0)
  assert.match(main.statusFor(mixed).tooltip, /30\.0% hit rate/)
})

test('persists validated greetings and refreshes the snapshot even without a selected conversation', async () => {
  const actions: Row[] = []
  let greeting: Row = { mode: 'baby', custom: '', source: 'default' }
  main.setBridgeFactoryForTesting(async () => ({
    version: '1.13.2', close() {}, listSources: async () => [],
    async request(route, body = {}) {
      if (route === 'watchdog/action') {
        actions.push(body)
        greeting = { mode: body.mode, custom: body.custom ?? greeting.custom, source: 'sqlite' }
      }
      return route.startsWith('watchdog') ? { handoffGreeting: greeting } : {}
    }
  }))
  const worker = await mountWorker(main, { host: mockHost() })
  try {
    assert.deepEqual((await worker.request('monitor.snapshot', {})).handoffGreeting, greeting)
    const custom = await worker.request('monitor.setHandoffGreeting', { mode: 'custom', custom: '小伙伴' })
    assert.deepEqual(custom, { mode: 'custom', custom: '小伙伴', source: 'sqlite' })
    assert.deepEqual((await worker.request('monitor.snapshot', {})).handoffGreeting, custom)
    await worker.request('monitor.setHandoffGreeting', { mode: 'none' })
    for (const input of [{ mode: 'bad' }, { mode: 'custom', custom: 2 }, { mode: 'custom', custom: 'x'.repeat(121) }]) {
      await assert.rejects(worker.request('monitor.setHandoffGreeting', input as never), /Invalid/)
    }
    assert.deepEqual(actions, [{ action: 'setHandoffGreeting', mode: 'custom', custom: '小伙伴' }, { action: 'setHandoffGreeting', mode: 'none' }])
    for (const invalid of [{ mode: 'invalid' }, { source: 'file' }, { custom: null }]) {
      greeting = { mode: 'baby', source: 'default', custom: '', ...invalid }
      assert.equal((await worker.request('monitor.snapshot', { forceRefresh: true })).handoffGreeting, undefined)
    }
  } finally {
    await worker.deactivate()
    main.setBridgeFactoryForTesting()
  }
})

test('normalizes optional event-loop samples and missing last slow phase', () => {
  const sample = { p50Ms: 1.2, p95Ms: 3.4, maxMs: 88, lastSlowMs: 80, lastSlowPhase: 'scan', lastSlowAt: '2026-11-29T12:00:00Z' }
  assert.deepEqual(normalizeDoctor({ eventLoop: sample }, '', '').eventLoop, sample)
  assert.deepEqual(normalizeDoctor({ eventLoop: { ...sample, lastSlowPhase: null, lastSlowAt: undefined } }, '', '').eventLoop,
    { ...sample, lastSlowPhase: '', lastSlowAt: '' })
})

test('falls back cleanly for a missing local installation', async () => {
  const host = mockHost({ settings: { agyDartPluginPath: '__nonexistent_agy_dart_path__' } })
  const worker = await mountWorker(main, { host })
  try {
    const data = await worker.request('monitor.snapshot', {})
    assert.equal(data.installed, false)
    assert.match(data.pluginPath, /__nonexistent_agy_dart_path__$/)
    assert.ok(data.error)
    assert.match(JSON.stringify(host.callsOf('statusBar.update')[0]), /agy-dart: Missing.*neutral/)
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
  }
})

test('prioritizes safety, context, stall, cache and paused state in the status bar', () => {
  const now = 1_790_000_000_000
  const render = (tokens: number, ttl: number, safety = 'none', paused = false, severity = 'none') =>
    main.statusFor(normalizeSnapshot({
      pluginPath: 'path', scope: 'conversation', requestedConversationId: '', conversationId: id, now,
      stats: { isPaused: paused, tokensKeptOut: 6000, savingsPercent: 24 },
      diag: { modelProfile: { windowTokens: 1_000_000 }, currentContextTokens: tokens, weightedHitRate: .8,
        ttlKeepalive: { estimatedExpireTs: now + ttl * 1000 } },
      safety: { severity: safety }, watchdog: { sessions: [{ conversationId: id, severity }] }
    }), now)
  const warm = render(180_000, 360)
  assert.equal(warm.text, 'CTX 18% · Warm 6m')
  assert.equal(warm.tone, 'success')
  assert.match(warm.tooltip, /180,000 \/ 1,000,000 tokens\nKV cache: Warm 6m · 80.0% hit rate\nSaved: 6,000 tokens/)
  assert.equal(render(700_000, 360).tone, 'warning')
  assert.equal(render(850_000, 360).tone, 'danger')
  assert.equal(render(180_000, 59).tone, 'warning')
  assert.equal(render(180_000, 360, 'medium').tone, 'warning')
  assert.equal(render(180_000, 360, 'critical').text, 'Burn Alert!')
  assert.equal(render(180_000, 360, 'high').tone, 'danger')
  assert.equal(render(180_000, 360, 'none', true).text, 'agy-dart Paused')
  assert.equal(render(180_000, 360, 'none', true).tone, 'warning')
  assert.equal(render(180_000, 360, 'none', false, 'stalled').tone, 'danger')
  assert.equal(render(180_000, -1).text, 'CTX 18% · Cold')
  assert.equal(render(0, -1).text, 'agy-dart Idle')
})

test('bounds every preview and snapshot payload', () => {
  const huge = '文'.repeat(6000)
  const escaped = '\\'.repeat(6000)
  const large = 1.2345678901234568e120
  const many = Array.from({ length: 75 }, (_, i) => ({
    id: escaped, conversationId: 's'.repeat(120) + i, label: escaped, convTitle: escaped,
    workspaceLabel: escaped, phase: escaped, triggerTool: escaped, reason: escaped, ts: escaped,
    model: escaped, turn: large, ctxTokens: large, hitRate: large, bytes_total: large, chunk_count: large,
    labelEn: escaped, labelZh: escaped, kind: escaped
  }))
  const snapshot = normalizeSnapshot({
    scope: 'global', pluginPath: escaped, requestedConversationId: '', conversationId: '', error: escaped, version: escaped,
    diag: { recentTurns: many, currentModel: escaped }, watchdog: { sessions: many },
    safety: { actions: many, recentHeavyEvents: many, summaryEn: escaped, summaryZh: escaped, status: escaped },
    sources: many, performance: {
      ...performance, turns: many.length,
      recentTurns: many.map((_, stepIndex) => ({ ...measuredTurn, stepIndex }))
    }
  })
  assert.equal(snapshot.recentTurns.length, 15)
  assert.equal(snapshot.performance.recentTurns.length, 15)
  assert.equal(snapshot.performance.recentTurns[0]?.stepIndex, 60)
  assert.equal(snapshot.sessions.length, 20)
  assert.equal(snapshot.safety.heavyEvents.length, 10)
  assert.equal(snapshot.sources.length, 25)
  const snapshotBytes = Buffer.byteLength(JSON.stringify(snapshot))
  assert.ok(snapshotBytes < 40 * 1024, String(snapshotBytes))
  const labelEn = 'Review each command before running it. '.repeat(7).trim()
  const labelZh = '请先检查命令再执行。'.repeat(12)
  const report = normalizeSnapshot({ scope: 'conversation', pluginPath: '', requestedConversationId: '', conversationId: id,
    safety: { actions: [...many.slice(0, 3), { labelEn, labelZh }] } })
  assert.deepEqual(report.safety.guidance[3], { en: labelEn, zh: labelZh })
  assert.equal(normalizeSearch({ hits: many.map(r => ({ ...r, snippet: huge })) }).hits.length, 30)
  assert.ok(Buffer.byteLength(normalizeHandoff({ markdown: huge }).markdown) < 16 * 1024)
})

test('coalesces context events, reloads the bridge for settings changes, and stops timers', async () => {
  const paths: string[] = []
  let reads = 0
  let closed = 0
  main.setBridgeFactoryForTesting(async path => {
    paths.push(path)
    return {
      version: '1.9.4',
      request: async route => {
        if (route === 'stats') reads++
        return route === 'cache-diag' ? { resolvedConversationId: id } : {}
      },
      listSources: async () => [],
      close: () => { closed++ }
    }
  })
  main.setPerformanceReaderForTesting(() => emptyPerformance)
  mock.timers.enable({ apis: ['setTimeout'] })
  const host = mockHost({ settings: { pollIntervalSec: 2 } })
  const worker = await mountWorker(main, { host })
  try {
    await worker.request('monitor.snapshot', {})
    const before = reads
    await worker.emit('workspace.changed', { context: null })
    await worker.emit('workspace.changed', { context: null })
    await worker.emit('agent.status.changed', { workspaceId: null, paneKey: 'a', state: 'working', receivedAt: 1 })
    mock.timers.tick(250)
    await setImmediate()
    assert.equal(reads, before + 1)

    // The settings service notifies the worker as it would from Orca's Settings UI.
    const settingsBridge = await mountWorker({
      default(orca) {
        orca.panels.handle('monitor.doctor', async () => {
          await orca.settings.set('agyDartPluginPath', './alternate-agy-dart')
          return { status: 'test', healthy: true, dbPath: '', pluginPath: '', version: '', sqliteVersion: '', schemaVersion: '',
            dbSizeBytes: 0, walSizeBytes: 0, reclaimableBytes: 0, reclaimablePct: 0, lastVacuumAt: '', trackedFileReads: 0, totalEvents: 0 }
        })
      }
    }, { host })
    try { await settingsBridge.request('monitor.doctor', {}) }
    finally { await settingsBridge.deactivate() }
    await setImmediate()
    assert.equal(paths.length, 2)
    assert.match(paths[1], /alternate-agy-dart$/)
    assert.equal(closed, 1)
    mock.timers.tick(2000)
    await setImmediate()
    assert.ok(reads > before + 2)
    await worker.emit('workspace.changed', { context: null })
  } finally {
    await worker.deactivate()
    main.setBridgeFactoryForTesting()
    main.setPerformanceReaderForTesting()
    const before = reads
    mock.timers.tick(120_000)
    await setImmediate()
    mock.timers.reset()
    assert.equal(reads, before)
  }
  assert.equal(closed, 2)
})

test('shares concurrent quota requests without blocking snapshots and persists fresh quota across activations', async () => {
  let executions = 0
  let resolve!: (quota: AntigravityQuota) => void
  const promise = new Promise<AntigravityQuota>(done => { resolve = done })
  const sample = { ...quotaSample, fetchedAt: Date.now() }
  main.setQuotaReaderForTesting(() => { executions++; return promise })
  main.setBridgeFactoryForTesting(async () => ({
    version: '1.9.4', request: async () => ({}), listSources: async () => [], close() {}
  }))
  const host = mockHost()
  let worker = await mountWorker(main, { host })
  try {
    const initial = worker.request('monitor.quota', { forceRefresh: false })
    const concurrent = worker.request('monitor.quota', { forceRefresh: true })
    const snapshot = await worker.request('monitor.snapshot', {})
    assert.equal(snapshot.installed, true)
    assert.equal(executions, 1)
    resolve(sample)
    assert.deepEqual(await Promise.all([initial, concurrent]), [sample, sample])
    assert.deepEqual(await worker.request('monitor.quota', {}), sample)
    assert.equal(executions, 1)
    assert.deepEqual(host.data().storage['antigravity.quota'], sample)
    assert.deepEqual(worker.refusals, [])

    await worker.deactivate()
    worker = await mountWorker(main, { host })
    assert.deepEqual(await worker.request('monitor.quota', {}), sample)
    assert.equal(executions, 1)
    const refreshed = { ...sample, fetchedAt: sample.fetchedAt + 100 }
    main.setQuotaReaderForTesting(() => { executions++; return refreshed })
    const cached = worker.request('monitor.quota', { forceRefresh: false })
    const forced = worker.request('monitor.quota', { forceRefresh: true })
    assert.deepEqual(await Promise.all([cached, forced]), [sample, refreshed])
    assert.equal(executions, 2)
    assert.deepEqual(host.data().storage['antigravity.quota'], refreshed)
    assert.deepEqual(worker.refusals, [])
  } finally {
    resolve(sample)
    await worker.deactivate()
    main.setBridgeFactoryForTesting()
    main.setQuotaReaderForTesting()
  }
})

test('refreshes expired quota and falls back to stored balances when the reader fails', async () => {
  const stale = { ...quotaSample, fetchedAt: Date.now() - 300_001 }
  main.setQuotaReaderForTesting(() => { throw new Error('Quota CLI timed out') })
  const host = mockHost({
    settings: { agyDartPluginPath: '__nonexistent_agy_dart_path__' }, storage: { 'antigravity.quota': stale }
  })
  const worker = await mountWorker(main, { host })
  try {
    assert.deepEqual(await worker.request('monitor.quota', {}), { ...stale, error: 'Quota CLI timed out' })
    assert.deepEqual(host.data().storage['antigravity.quota'], stale)
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    main.setQuotaReaderForTesting()
  }
})

test('returns quota reader errors with no cache and tolerates storage failures', async () => {
  const failStorage = () => { throw hostError('action_failed', 'Storage offline') }
  const host = mockHost({
    settings: { agyDartPluginPath: '__nonexistent_agy_dart_path__' },
    results: { 'storage.get': failStorage, 'storage.set': failStorage }
  })
  main.setQuotaReaderForTesting(() => ({ available: false, items: [], fetchedAt: 0, error: 'agy executable not found' }))
  const worker = await mountWorker(main, { host })
  try {
    assert.deepEqual(await worker.request('monitor.quota', {}), {
      available: false, items: [], fetchedAt: 0, error: 'agy executable not found'
    })
    main.setQuotaReaderForTesting(() => quotaSample)
    assert.deepEqual(await worker.request('monitor.quota', {}), quotaSample)
    assert.deepEqual(await worker.request('monitor.quota', {}), quotaSample)
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    main.setQuotaReaderForTesting()
  }
})

test('adds estimated cost to the status tooltip in each currency while preserving the label', () => {
  const state = normalizeSnapshot({ pluginPath: '', scope: 'conversation', requestedConversationId: '', conversationId: id,
    diag: { estimatedInputCostUsd: .42, estimatedSavedUsd: .2 } })
  const now = Date.now()
  const baseline = main.statusFor(state, now)
  assert.match(baseline.tooltip, /Est\. cost: ~\$0\.42 \(saved \$0\.20\)/)
  for (const [currency, line] of [
    ['USD', 'Est. cost: ~$0.42 (saved $0.20)'], ['CNY', 'Est. cost: ~¥3.36 (saved ¥1.60)']
  ] as const) {
    const status = main.statusFor(state, now, { currency, usdToCny: 8 })
    assert.equal(status.text, baseline.text)
    assert.ok(status.tooltip.split('\n').includes(line))
  }
})

test('refreshes FX in the background, shares requests and updates the tooltip when the rate arrives', async () => {
  let executions = 0
  let resolve!: (fx: ExchangeRate) => void
  const pending = new Promise<ExchangeRate>(done => { resolve = done })
  const sample = { usdToCny: 8, fetchedAt: Date.now(), source: 'live' } as const
  const refreshed = { ...sample, usdToCny: 9 }
  main.setExchangeRateReaderForTesting(() => ++executions === 1 ? pending : refreshed)
  main.setBridgeFactoryForTesting(async () => ({
    version: '1.9.4', close() {}, listSources: async () => [],
    request: async route => route === 'cache-diag' ? { estimatedInputCostUsd: .42 } : {}
  }))
  const host = mockHost({ settings: { currency: 'CNY' } })
  const worker = await mountWorker(main, { host })
  try {
    const snapshot = await worker.request('monitor.snapshot', {})
    assert.equal(snapshot.cost.totalUsd, .42)
    assert.match(JSON.stringify(host.callsOf('statusBar.update').at(-1)), /Est\. cost: ~¥3\.02/)
    const first = worker.request('monitor.exchangeRate', {})
    const concurrent = worker.request('monitor.exchangeRate', { forceRefresh: true })
    await setImmediate()
    assert.equal(executions, 1)
    resolve(sample)
    assert.deepEqual(await Promise.all([first, concurrent]), [sample, sample])
    await setImmediate()
    assert.match(JSON.stringify(host.callsOf('statusBar.update').at(-1)), /Est\. cost: ~¥3\.36/)
    assert.deepEqual(host.data().storage['fx.usdCny'], sample)
    assert.deepEqual(await worker.request('monitor.exchangeRate', {}), sample)
    assert.equal(executions, 1)
    await worker.deactivate()

    const restarted = await mountWorker(main, { host })
    try {
      assert.deepEqual(await restarted.request('monitor.exchangeRate', {}), sample)
      assert.equal(executions, 1)
      assert.deepEqual(await restarted.request('monitor.exchangeRate', { forceRefresh: true }), refreshed)
      assert.equal(executions, 2)
      assert.deepEqual(host.data().storage['fx.usdCny'], refreshed)
      assert.deepEqual(restarted.refusals, [])
    } finally {
      await restarted.deactivate()
    }
  } finally {
    resolve(sample)
    await worker.deactivate()
    main.setExchangeRateReaderForTesting(offlineFx)
    main.setBridgeFactoryForTesting()
  }
})

test('falls back to expired stored FX or the default and skips live FX in USD mode', async () => {
  const stale = { usdToCny: 6, fetchedAt: Date.now() - FX_TTL_MS - 1, source: 'live' } as const
  let executions = 0
  main.setExchangeRateReaderForTesting(() => {
    executions++
    throw new Error('Rate lookup failed')
  })
  try {
    for (const [currency, hasStored] of [['USD', true], ['CNY', true], ['CNY', false]] as const) {
      executions = 0
      const host = mockHost({ settings: { currency, agyDartPluginPath: '__nonexistent_agy_dart_path__' },
        storage: hasStored ? { 'fx.usdCny': stale } : {} })
      const worker = await mountWorker(main, { host })
      try {
        await worker.request('monitor.snapshot', {})
        const fx = await worker.request('monitor.exchangeRate', { forceRefresh: true })
        assert.deepEqual(fx, currency === 'USD' ? stale :
          hasStored ? { ...stale, error: 'Rate lookup failed' } : fallbackExchangeRate('Rate lookup failed'))
        assert.equal(executions === 0, currency === 'USD')
        assert.deepEqual(host.data().storage['fx.usdCny'], hasStored ? stale : undefined)
        assert.deepEqual(worker.refusals, [])
      } finally {
        await worker.deactivate()
      }
    }
  } finally {
    main.setExchangeRateReaderForTesting(offlineFx)
  }
})

test('supports v1.10.4 parent-workspace binding, cross-workspace unbound isolation, and compact version guard', async () => {
  assert.equal(workspaceConversation({
    sessions: [
      { conversationId: 'parent-1', cwd: 'D:/program/monorepo' },
      { conversationId: 'sub-1', cwd: 'D:/program/monorepo/apps/web', isSubagent: true }
    ]
  }, 'D:/program/monorepo/apps/web'), 'parent-1')
  assert.equal(workspaceConversation({
    sessions: [{ conversationId: 'root-1', cwd: 'D:/' }]
  }, 'D:/program/monorepo'), '')

  const seen: { route: string; body: Row }[] = []
  main.setBridgeFactoryForTesting(async () => ({
    version: '1.9.4', close() {}, listSources: async () => [],
    request: async (route, body = {}) => {
      seen.push({ route, body })
      if (route === 'watchdog') return { current: { conversationId: 'other-conv', cwd: 'D:/other-repo' }, sessions: [] }
      return {}
    }
  }))
  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'ws', branch: 'main', displayName: 'New', terminals: [] },
      'workspace.list': { workspaces: [{ id: 'ws', name: 'New', kind: 'folder', path: 'D:/unmatched-repo', branch: 'main', hostId: null }], truncated: false },
      'agents.list': { agents: [] }
    }
  })
  const worker = await mountWorker(main, { host })
  try {
    const snap = await worker.request('monitor.snapshot', {})
    assert.equal(snap.conversationId, '')
    assert.equal(seen.find(c => c.route === 'cache-diag')?.body.fromSidecarHost, true)
    assert.equal(seen.find(c => c.route === 'stats')?.body.fromSidecarHost, true)
    const compact = await worker.request('monitor.maintenance', { action: 'compact', scope: 'global' })
    assert.equal(compact.ok, false)
    assert.match(compact.error ?? '', /1\.10\.0/)
  } finally {
    await worker.deactivate()
    main.setBridgeFactoryForTesting()
  }
})

test('gates update options by upstream version and validates them before dispatch', async () => {
  for (const version of ['', 'unknown', '1.13.9', '1.14.0-rc.1']) assert.equal(supportsUpdateSource(version), false)
  for (const version of ['v1.14.0', '1.15.1', '2.0.0']) assert.equal(supportsUpdateSource(version), true)
  let installed = '1.13.9'
  let routeVersion = installed
  const calls: [string, Row][] = []
  main.setBridgeFactoryForTesting(async () => ({
    get version() { return installed }, get routeVersion() { return routeVersion },
    close() {}, listSources: async () => [], request: async () => ({}),
    async requestRaw(route, body = {}) {
      calls.push([route, body])
      return { status: route === 'version' ? 'current' : 'updated' }
    }
  }))
  const worker = await mountWorker(main, { host: mockHost({ settings: { updateSource: 'cn' } }) })
  try {
    await worker.request('monitor.checkVersion', { source: 'cn', lang: 'zh' })
    await worker.request('monitor.updateUpstream', { version: '1.14.0', source: 'cn', lang: 'zh' })
    installed = '1.14.0'
    await worker.request('monitor.checkVersion', { source: 'cn', lang: 'zh' })
    routeVersion = installed
    await worker.request('monitor.checkVersion', {})
    await worker.request('monitor.checkVersion', { source: 'auto', lang: 'en' })
    await worker.request('monitor.updateUpstream', { version: '1.15.1', source: 'official', lang: 'zh' })
    assert.equal((await worker.request('monitor.checkVersion', { lang: 'fr' as never })).status, 'error')
    assert.equal((await worker.request('monitor.updateUpstream', { version: '1.15.1', source: 'bad' as never })).ok, false)
    assert.deepEqual(calls, [
      ['version', { mode: 'manual', fresh: false }], ['update', { version: '1.14.0' }],
      ['version', { mode: 'manual', fresh: false }],
      ['version', { mode: 'manual', fresh: false, source: 'cn' }], ['version', { mode: 'manual', fresh: false, source: 'auto', lang: 'en' }],
      ['update', { version: '1.15.1', source: 'official', lang: 'zh' }]
    ])
  } finally {
    await worker.deactivate()
    main.setBridgeFactoryForTesting()
  }
})

test('checks upstream versions, toggles auto-update with background cycle, and runs in-place updates', async () => {
  let installed = '1.10.3'
  let autoEnabled = false
  let autoCycles = 0
  const calls: [string, Row][] = []
  main.setBridgeFactoryForTesting(async () => ({
    get version() { return installed },
    close() {}, listSources: async () => [],
    async refreshVersion() { return installed },
    async runAutoUpdateCycle() {
      autoCycles++
      return { ok: true, action: 'checked' }
    },
    async requestRaw(route, body = {}) {
      calls.push([route, body])
      if (route === 'version') {
        return {
          ok: true, status: 'update', currentVersion: installed, latestVersion: '1.10.4',
          releaseTag: 'v1.10.4', releaseUrl: 'https://github.com/zou172866/Antigravity-agy-dart/releases/tag/v1.10.4',
          assetName: 'agy-dart-1.10.4.tgz', assetSha256: 'a'.repeat(64)
        }
      }
      if (route === 'update') {
        installed = String(body.version)
        return { ok: true, status: 'updated', previousVersion: '1.10.3', version: installed, releaseTag: 'v' + installed }
      }
      return {}
    },
    async request(route, body = {}) {
      calls.push([route, body])
      if (route === 'auto-update') {
        if (typeof body.enabled === 'boolean') autoEnabled = body.enabled
        return { ok: true, autoUpdateInstall: { enabled: autoEnabled, source: 'sqlite' }, autoUpdateNotice: null }
      }
      if (route === 'stats') {
        return { version: installed, autoUpdateInstall: { enabled: autoEnabled, source: 'sqlite' }, autoUpdateNotice: null }
      }
      return {}
    }
  }))
  const prevEnv = process.env.AGY_DART_DISABLE_AUTO_UPDATE_CHECK
  delete process.env.AGY_DART_DISABLE_AUTO_UPDATE_CHECK
  const worker = await mountWorker(main, { host: mockHost() })
  try {
    const info = await worker.request('monitor.checkVersion', { mode: 'manual', fresh: true, source: 'cn', lang: 'zh' })
    assert.deepEqual(calls.find(([route]) => route === 'version'), ['version', { mode: 'manual', fresh: true }])
    assert.equal(info.status, 'update')
    assert.equal(info.latestVersion, '1.10.4')
    assert.equal(info.hasVerifiedAsset, true)

    const toggled = await worker.request('monitor.setAutoUpdate', { enabled: true })
    assert.equal(toggled.enabled, true)
    await setImmediate()
    assert.equal(autoCycles, 1)

    const updated = await worker.request('monitor.updateUpstream', { version: '1.10.4', source: 'official', lang: 'en' })
    assert.deepEqual(calls.find(([route]) => route === 'update'), ['update', { version: '1.10.4' }])
    assert.equal(updated.ok, true)
    assert.equal(updated.version, '1.10.4')
    assert.equal((await worker.request('monitor.snapshot', { forceRefresh: true })).version, '1.10.4')

    const bad = await worker.request('monitor.updateUpstream', { version: 'not-a-semver' })
    assert.equal(bad.ok, false)

    process.env.AGY_DART_DISABLE_AUTO_UPDATE_CHECK = '1'
    const skipped = await worker.request('monitor.checkVersion', { mode: 'auto' })
    assert.equal(skipped.status, 'idle')
  } finally {
    if (prevEnv === undefined) delete process.env.AGY_DART_DISABLE_AUTO_UPDATE_CHECK
    else process.env.AGY_DART_DISABLE_AUTO_UPDATE_CHECK = prevEnv
    await worker.deactivate()
    main.setBridgeFactoryForTesting()
  }
})

test('tracks most recently active same-workspace session without bouncing back to stale waiting sessions', async () => {
  assert.equal(workspaceConversation({
    current: { conversationId: 'older-conv', cwd: 'D:/dev', lastActivityTs: 1000 },
    sessions: [
      { conversationId: 'older-conv', cwd: 'D:/dev', lastActivityTs: 1000 },
      { conversationId: 'newer-conv', cwd: 'D:/dev', lastActivityTs: 2000 }
    ]
  }, 'D:/dev'), 'newer-conv')

  let agents = [
    { terminalId: 't1', title: 'Old Waiting', agent: 'antigravity', sessionId: 'conv-waiting', state: 'waiting' as const, stateStartedAt: 1000 },
    { terminalId: 't2', title: 'Recent Done', agent: 'antigravity', sessionId: 'conv-done', state: 'done' as 'done' | 'working', stateStartedAt: 2000 }
  ]
  main.setBridgeFactoryForTesting(async () => ({
    version: '1.12.1', close() {}, listSources: async () => [],
    request: async route => route === 'watchdog' ? {
      sessions: [
        { conversationId: 'other-ws', convTitle: 'Other WS', workspaceLabel: 'Other', cwd: 'D:/other', phase: 'IDLE' },
        { conversationId: 'conv-waiting', convTitle: 'Old Waiting', workspaceLabel: 'Dev', cwd: 'D:/dev', phase: 'IDLE' },
        { conversationId: 'conv-done', convTitle: 'Recent Done', workspaceLabel: 'Dev', cwd: 'D:/dev', phase: 'IDLE' }
      ]
    } : {}
  }))
  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'ws-dev', branch: 'main', displayName: 'Dev', terminals: [] },
      'workspace.list': { workspaces: [{ id: 'ws-dev', name: 'Dev', kind: 'folder', path: 'D:/dev', branch: 'main', hostId: null }], truncated: false },
      'agents.list': () => ({ agents })
    }
  })
  const worker = await mountWorker(main, { host })
  try {
    const snap = await worker.request('monitor.snapshot', { forceRefresh: true })
    assert.equal(snap.conversationId, 'conv-done')
    assert.equal(snap.workspaceId, 'ws-dev')
    assert.equal(snap.workspaceName, 'Dev')
    assert.deepEqual(snap.sessions.map(s => [s.id, s.inWorkspace]), [
      ['conv-waiting', true],
      ['conv-done', true],
      ['other-ws', false]
    ])

    await worker.emit('agent.status.changed', {
      workspaceId: 'ws-dev', paneKey: 't1', state: 'waiting', receivedAt: 3000, sessionId: 'conv-waiting'
    })
    const switched = await worker.request('monitor.snapshot', { forceRefresh: true })
    assert.equal(switched.conversationId, 'conv-waiting')

    agents = [
      { terminalId: 't1', title: 'Old Waiting', agent: 'antigravity', sessionId: 'conv-waiting', state: 'waiting', stateStartedAt: 1000 },
      { terminalId: 't2', title: 'Active Working', agent: 'antigravity', sessionId: 'conv-done', state: 'working', stateStartedAt: 2500 }
    ]
    const working = await worker.request('monitor.snapshot', { forceRefresh: true })
    assert.equal(working.conversationId, 'conv-done')
  } finally {
    await worker.deactivate()
    main.setBridgeFactoryForTesting()
  }
})

test('clears stored quota and backs off for 5 minutes on unavailable errors', async () => {
  let reads = 0
  let nextResult: AntigravityQuota = { available: false, unavailable: true, items: [], fetchedAt: 0, error: 'Account ineligible' }
  main.setQuotaReaderForTesting(() => {
    reads++
    return nextResult
  })
  mock.timers.enable({ apis: ['Date'] })
  mock.timers.setTime(1_790_000_000_000)
  const host = mockHost({
    settings: { agyDartPluginPath: '__nonexistent_agy_dart_path__' },
    storage: { 'antigravity.quota': { ...quotaSample, fetchedAt: 1_789_999_000_000 } }
  })
  const worker = await mountWorker(main, { host })
  try {
    const first = await worker.request('monitor.quota', {})
    assert.deepEqual(first, { available: false, unavailable: true, items: [], fetchedAt: 0, error: 'Account ineligible' })
    assert.equal(reads, 1)
    assert.equal(host.data().storage['antigravity.quota'], undefined)

    const backedOff = await worker.request('monitor.quota', {})
    assert.deepEqual(backedOff, first)
    assert.equal(reads, 1)

    nextResult = { ...quotaSample, fetchedAt: 1_790_000_010_000 }
    const forced = await worker.request('monitor.quota', { forceRefresh: true })
    assert.deepEqual(forced, nextResult)
    assert.equal(reads, 2)
    assert.deepEqual(host.data().storage['antigravity.quota'], nextResult)
  } finally {
    await worker.deactivate()
    main.setQuotaReaderForTesting()
    mock.timers.reset()
  }
})

test('normalizes compaction advice, idle wakeup guard, releaseChanged updates, and handoff prompt mode', async () => {
  const emptyNorm = normalizeSnapshot({
    scope: 'conversation', pluginPath: '', requestedConversationId: '', conversationId: id,
    diag: { compactAdvice: 'none', compactionCount: 0, idleWakeupProtection: { idleWakeupBlockedCount: 0 } }
  })
  assert.equal(emptyNorm.context.compactAdvice, undefined)
  assert.equal(emptyNorm.context.compactionCount, undefined)
  assert.equal(emptyNorm.savings.idleWakeup, undefined)

  const activeNorm = normalizeSnapshot({
    scope: 'conversation', pluginPath: '', requestedConversationId: '', conversationId: id,
    diag: {
      compactAdvice: 'handoff_fresh_window',
      compactionCount: 2,
      postCompactRetentionRatio: .486,
      idleWakeupProtection: {
        idleWakeupBlockedCount: 3,
        idleWakeupObservedCount: 1,
        idleWakeupSpinFallbackCount: 1,
        idleWakeupSavedTokens: 120_000,
        idleWakeupSavedUsd: .36,
        daemonPromotedCount: 2
      }
    }
  })
  assert.equal(activeNorm.context.compactAdvice, 'handoff_fresh_window')
  assert.equal(activeNorm.context.compactionCount, 2)
  assert.equal(activeNorm.context.postCompactRetentionPct, 48.6)
  assert.deepEqual(activeNorm.savings.idleWakeup, {
    blocked: 3, observed: 1, spinFallback: 1, savedTokens: 120_000, savedUsd: .36, daemonPromoted: 2
  })

  const relChanged = normalizeUpdateResult({
    ok: false, status: 'error', reason: 'releaseChanged', currentVersion: '1.20.6',
    latestRelease: { currentVersion: '1.20.6', latestVersion: '1.21.6', releaseTag: 'v1.21.6', releaseUrl: 'https://example.test/v1.21.6' }
  }, '1.20.6')
  assert.equal(relChanged.ok, false)
  assert.equal(relChanged.reason, 'releaseChanged')
  assert.equal(relChanged.latestRelease?.status, 'update')
  assert.equal(relChanged.latestRelease?.latestVersion, '1.21.6')

  const already = normalizeUpdateResult({ ok: false, status: 'error', reason: 'releaseChanged', alreadyCurrent: true }, '1.21.6')
  assert.equal(already.alreadyCurrent, true)
  assert.equal(already.currentVersion, '1.21.6')

  const huge = '文'.repeat(6000)
  const boundedPrompt = normalizeHandoff({ markdown: '# Brief', handoffPrompt: { zh: huge, en: 'Short EN' } }, 'prompt')
  assert.equal(boundedPrompt.mode, 'prompt')
  assert.equal(boundedPrompt.truncated, true)
  assert.ok(Buffer.byteLength(boundedPrompt.promptZh ?? '') < 16 * 1024)
  assert.equal(boundedPrompt.promptEn, 'Short EN')

  for (const version of ['', '1.21.0', '1.21.1-rc.1']) assert.equal(supportsHandoffPrompt(version), false)
  for (const version of ['v1.21.1', '1.21.6', '1.22.0', '2.0.0']) assert.equal(supportsHandoffPrompt(version), true)

  let installed = '1.21.0'
  let routeVersion = '1.21.0'
  const calls: Row[] = []
  main.setBridgeFactoryForTesting(async () => ({
    get version() { return installed },
    get routeVersion() { return routeVersion },
    close() {}, listSources: async () => [],
    request: async (route, body = {}) => {
      if (route === 'watchdog') return { current: { conversationId: id, cwd: 'D:/dev' }, sessions: [] }
      if (route === 'handoff') {
        calls.push(body)
        return {
          ok: true, markdown: '# Brief', summary: 'Done', truncated: false, hasSafetyContext: false,
          handoffPrompt: { zh: '中文交接指令', en: 'English handoff prompt' }
        }
      }
      return {}
    }
  }))
  const worker = await mountWorker(main, { host: mockHost({ results: focus }) })
  try {
    await assert.rejects(worker.request('monitor.handoff', { mode: 'bad' as never }), /Invalid handoff mode/)
    await assert.rejects(worker.request('monitor.handoff', { scope: 'global', mode: 'prompt' }), /active conversation/)
    await assert.rejects(worker.request('monitor.handoff', { mode: 'prompt' }), /1\.21\.1/)
    installed = '1.21.6'
    await assert.rejects(worker.request('monitor.handoff', { mode: 'prompt' }), /1\.21\.1/)
    routeVersion = '1.21.1'
    const promptRes = await worker.request('monitor.handoff', { mode: 'prompt', includeSafety: true })
    assert.equal(promptRes.mode, 'prompt')
    assert.equal(promptRes.promptZh, '中文交接指令')
    assert.equal(promptRes.promptEn, 'English handoff prompt')
    assert.deepEqual(calls.at(-1), {
      scope: 'conversation', conversationId: id, conversationConfirmed: true, cwd: 'D:/dev',
      mode: 'agent', includeHandoffPrompt: true, includeSafety: true, maxBytes: 15_000
    })
  } finally {
    await worker.deactivate()
    main.setBridgeFactoryForTesting()
  }
})

test('keeps manual-only quota locked across restarts until a successful manual retry', async () => {
  const calls: boolean[] = []
  const host = mockHost({ settings: { agyDartPluginPath: '__missing__' } })
  main.setQuotaReaderForTesting(manual => {
    calls.push(manual)
    return manual ? { ...quotaSample, fetchedAt: Date.now() }
      : { available: false, unavailable: true, manualOnly: true, authRequired: true, items: [], fetchedAt: 0 }
  })
  let worker = await mountWorker(main, { host })
  try {
    assert.ok((await worker.request('monitor.quota', {})).manualOnly)
    await worker.deactivate()
    worker = await mountWorker(main, { host })
    assert.ok((await worker.request('monitor.quota', {})).authRequired)
    assert.deepEqual(calls, [false])
    assert.ok((await worker.request('monitor.quota', { forceRefresh: true })).available)
    assert.ok((await worker.request('monitor.quota', {})).available)
    assert.deepEqual(calls, [false, true])
  } finally {
    await worker.deactivate()
    main.setQuotaReaderForTesting()
  }
})
