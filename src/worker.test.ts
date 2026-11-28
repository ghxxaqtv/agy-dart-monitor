
import { mock } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { bindRoutes } from './agy-dart-bridge'
import { normalizeHandoff, normalizeSearch, normalizeSnapshot, type Row } from './normalize'
import * as main from './worker'

const id = 'agy-session-1'
const cooldown = 360_000
const focus = {
  'workspace.readContext': { workspaceId: 'ws', branch: 'main', displayName: 'Dev', terminals: [] },
  'workspace.list': { workspaces: [{ id: 'ws', name: 'Dev', kind: 'folder', path: 'D:/dev', branch: 'main', hostId: null }], truncated: false },
  'agents.list': { agents: [
    { terminalId: null, title: 'Codex', agent: 'codex', sessionId: 'unrelated', state: 'working', stateStartedAt: 10 },
    { terminalId: null, title: 'AGY', agent: 'antigravity', sessionId: id, state: 'working', stateStartedAt: 5 }
  ] }
}

test('dispatches the sidecar adapter and normalizes route data through the worker', async () => {
  const calls: { route: string; body: Row }[] = []
  let closed = 0
  let paused = false
  let cutoff = 46080
  const request = bindRoutes({
    registerSidecarRoutes(app) {
      assert.deepEqual(app.config, {})
      const add = (route: string, data: (input: Row) => unknown) => app.api('/api/' + route, input => {
        calls.push({ route, body: input })
        return data(input)
      })
      add('watchdog', () => ({ sessions: [{ conversationId: id, convTitle: 'AGY', phase: 'IDLE', contextTokens: 180_000, windowTokens: 1_000_000 }] }))
      add('cache-diag', () => ({
        transcriptFound: true, resolvedConversationId: id, currentContextTokens: 180_000,
        modelProfile: { id: 'gemini', windowTokens: 1_000_000 }, weightedHitRate: .87,
        ttlKeepalive: { estimatedExpireTs: Date.now() + cooldown, tailReprocessTokens: 2100 },
        ttlStatus: 'warm', recentTurns: [{ turn: 8, ctxTokens: 180_000, hitRate: .9, triggerTool: 'read_file' }],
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
      add('search', () => ({ totalMatches: 1, hits: [{ sourceId: 'src-1', title: 'Readme', rrfScore: .125, snippet: 'content' }] }))
      add('source-chunks', () => ({ ok: true, sourceId: 'src-1', chunks: [{ ord: 0, body: 'body', title: 'Readme' }] }))
      add('handoff', () => ({ ok: true, markdown: '# Brief', hasSafetyContext: true }))
      add('watchdog/action', () => ({ ok: true }))
      add('maintenance', () => ({ ok: true, deletedEvents: 2, reclaimedBytes: 4096 }))
      add('purge', () => ({ ok: false, error: 'SQLite busy' }))
      add('doctor', () => ({ status: 'HEALTHY', allOk: true, sqliteVersion: '3.50', schemaVersion: 4, dbSizeBytes: 4096, walSizeBytes: 2048, trackedFileReads: 2, totalEvents: 4 }))
    }
  })
  main.setBridgeFactoryForTesting(async () => ({
    version: '1.9.4', request,
    listSources: async () => [{ id: 'src-1', label: 'Readme', bytes_total: 4000, chunk_count: 1 }],
    close: () => { closed++ }
  }))
  const host = mockHost({ results: focus })
  const worker = await mountWorker(main, { host })
  try {
    const snapshot = await worker.request('monitor.snapshot', {})
    assert.equal(snapshot.installed, true)
    assert.equal(snapshot.conversationId, id)
    assert.equal(snapshot.context.percent, 18)
    assert.equal(snapshot.cache.warmth, 'warm')
    assert.equal(snapshot.cache.hitRatePct, 87)
    assert.equal(snapshot.savings.tokens, 6000)
    assert.equal(snapshot.sources[0]?.title, 'Readme')
    assert.deepEqual(snapshot.composition, [{ kind: 'fileReads', tokens: 580, percent: 20 }])
    assert.deepEqual(calls.find(call => call.route === 'stats')?.body,
      { cwd: 'D:/dev', scope: 'conversation', conversationId: id, conversationConfirmed: true })
    assert.equal(worker.posts[0]?.event, 'monitor.updated')
    assert.match(JSON.stringify(host.callsOf('statusBar.update')[0]), /CTX 18% · Warm [67]m/)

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
    assert.equal(doctor.schemaVersion, '4')
    assert.equal(doctor.walSizeBytes, 2048)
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
  } finally {
    await worker.deactivate()
    main.setBridgeFactoryForTesting()
  }
  assert.equal(closed, 1)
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
  const many = Array.from({ length: 75 }, (_, i) => ({ id: 'source-' + i, conversationId: 'session-' + i, label: huge, convTitle: huge, triggerTool: huge, reason: huge }))
  const snapshot = normalizeSnapshot({
    scope: 'global', pluginPath: huge, requestedConversationId: '', conversationId: '',
    diag: { recentTurns: many }, watchdog: { sessions: many }, safety: { recentHeavyEvents: many, summaryZh: huge },
    sources: many
  })
  assert.equal(snapshot.recentTurns.length, 15)
  assert.equal(snapshot.sessions.length, 20)
  assert.equal(snapshot.safety.heavyEvents.length, 10)
  assert.equal(snapshot.sources.length, 25)
  assert.ok(Buffer.byteLength(JSON.stringify(snapshot)) < 40 * 1024)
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
            dbSizeBytes: 0, walSizeBytes: 0, trackedFileReads: 0, totalEvents: 0 }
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
    const before = reads
    mock.timers.tick(120_000)
    await setImmediate()
    mock.timers.reset()
    assert.equal(reads, before)
  }
  assert.equal(closed, 2)
})
