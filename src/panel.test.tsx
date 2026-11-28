
import { assert, mockHost, mount, test, type TestPanel } from 'orca/testing'
import * as panel from './panel'
import type { MonitorSnapshot } from './protocol'

const snapshot: MonitorSnapshot = {
  installed: true, pluginPath: 'C:/agy-dart', version: '1.9.4', scope: 'conversation',
  requestedConversationId: '', conversationId: 'live-123',
  protection: { active: true, cliFilter: true, readDedup: true, cutoffBytes: 46080 },
  context: { tokens: 120_000, windowTokens: 1_000_000, percent: 12, model: 'Gemini Pro' },
  cache: { warmth: 'warm', estimatedExpireTs: Date.now() + 360_000, hitRatePct: 84.5, tailReprocessTokens: 2000 },
  savings: { bytes: 8192, tokens: 2048, percent: 24, cliFilterBytes: 2048, readDedupBytes: 2000, fastToolsBytes: 1024, interceptions: 4, sources: 1, chunks: 2 },
  composition: [{ kind: 'fileReads', tokens: 1024, percent: 40 }],
  recentTurns: [{ turn: 3, tokens: 120_000, hitRatePct: 80, tool: 'read_file', bust: false }],
  sessions: [
    { id: 'live-123', title: 'Main session', workspace: 'Dev', phase: 'IDLE', contextPct: 12, cache: 'warm', stall: 'none' },
    { id: 'other-123', title: 'Other session', workspace: 'Dev', phase: 'LLM', contextPct: 40, cache: 'expiring', stall: 'none' }
  ],
  safety: { severity: 'none', status: 'ok', summaryEn: '', summaryZh: '', guidance: [], prechecks: 3, heavyReviews: 0, recentHeavyReviews: 0, rateLimits: 0, heavyEvents: [] },
  sources: [{ id: 'source-1', title: 'Workspace notes', bytes: 8192, chunks: 2 }]
}

async function dispose(view: TestPanel) {
  try {
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.refusals, [])
    assert.deepEqual(view.warnings, [])
  } finally {
    await view.unmount()
  }
}

const tabs = { label: 'Monitor sections' }

test('shows overview, changes tabs, switches conversations and requests scoped controls', async () => {
  const calls: [string, unknown][] = []
  let data = snapshot
  const host = mockHost({
    results: { 'files.saveAs': { status: 'saved' } },
    requests: {
      'monitor.snapshot': input => {
        calls.push(['snapshot', input])
        return { ...data, scope: input.scope ?? 'conversation', requestedConversationId: input.conversationId ?? '',
          conversationId: input.conversationId || data.conversationId }
      },
      'monitor.toggle': input => {
        calls.push(['toggle', input])
        data = { ...data, requestedConversationId: input.conversationId ?? '', conversationId: input.conversationId || data.conversationId,
          protection: { ...data.protection, cliFilter: Boolean(input.enabled) } }
        return data
      },
      'monitor.setCutoff': input => {
        calls.push(['cutoff', input])
        data = { ...data, protection: { ...data.protection, cutoffBytes: input.cutoffBytes } }
        return data
      },
      'monitor.search': input => {
        calls.push(['search', input])
        return { hits: [{ sourceId: 'source-1', title: 'Notes match', score: .125, snippet: 'matching text' }], totalMatches: 1 }
      },
      'monitor.sourceChunks': input => {
        calls.push(['chunks', input])
        return { sourceId: input.sourceId, chunks: [{ ordinal: 0, preview: 'The chunk', title: 'First chunk' }], totalChunks: 1 }
      },
      'monitor.handoff': input => {
        calls.push(['handoff', input])
        return { markdown: '# Session brief', summary: '', truncated: false, hasSafetyContext: input.includeSafety === true }
      },
      'monitor.doctor': () => ({
        healthy: true, status: 'HEALTHY', sqliteVersion: '3.50', dbSizeBytes: 4096, walSizeBytes: 2048,
        schemaVersion: '4', trackedFileReads: 5, totalEvents: 24, dbPath: 'ctx.db', pluginPath: data.pluginPath, version: data.version
      }),
      'monitor.maintenance': input => {
        calls.push(['cleanup', input])
        return { ok: true, deleted: 2, reclaimedBytes: 512 }
      }
    }
  })
  const view = await mount(panel, { host })
  try {
    assert.equal(view.valueOf(tabs), 'overview')
    assert.ok(view.find({ text: '120,000 / 1,000,000 tokens' }))
    assert.ok(view.find({ type: 'Badge', text: 'Warm' }))
    assert.equal(view.find({ type: 'Progress' })?.props.value, 12)
    assert.match(JSON.stringify(view.tree()), /Estimated tokens saved.*2,048/)
    await view.toggle({ label: 'Recent Cache Turns' })
    assert.deepEqual(view.rowsOf({ type: 'Table', label: 'Recent Cache Turns' }), ['0'])

    await view.select(tabs, 'sessions')
    assert.equal(view.valueOf(tabs), 'sessions')
    await view.press({ label: 'Other session' })
    assert.deepEqual(calls.at(-1), ['snapshot', { scope: 'conversation', conversationId: 'other-123', forceRefresh: false }])
    await view.press({ text: 'Generate Handoff Brief' })
    assert.equal(view.find({ label: 'Handoff Brief' })?.props.code, '# Session brief')
    assert.deepEqual(calls.at(-1), ['handoff', { scope: 'conversation', conversationId: 'other-123', includeSafety: false }])
    await view.press({ text: 'Save Handoff (.md)' })
    assert.deepEqual(host.callsOf('files.saveAs'), [{ data: '# Session brief', suggestedName: 'agy-dart-handoff.md', mimeType: 'text/markdown' }])

    await view.select(tabs, 'search')
    assert.equal(view.valueOf(tabs), 'search')
    await view.type({ label: 'Search indexed content' }, 'notes')
    await view.press({ text: 'Search' })
    assert.deepEqual(calls.at(-1), ['search', { scope: 'conversation', conversationId: 'other-123', query: 'notes' }])
    assert.ok(view.find({ label: 'Notes match' }))
    await view.press({ label: 'Workspace notes' })
    assert.deepEqual(calls.at(-1), ['chunks', { sourceId: 'source-1' }])
    assert.equal(view.find({ type: 'CodeView' })?.props.code, 'The chunk')

    await view.select(tabs, 'controls')
    assert.equal(view.valueOf(tabs), 'controls')
    assert.match(JSON.stringify(view.tree()), /SQLite version.*3.50/)
    await view.toggle({ label: 'CLI Output Filter' })
    assert.deepEqual(calls.at(-1), ['toggle', { scope: 'conversation', conversationId: 'other-123', target: 'cliFilter', enabled: false }])
    assert.equal(view.valueOf({ label: 'CLI Output Filter' }), false)
    await view.select({ label: 'Cutoff preset' }, '8192')
    assert.deepEqual(calls.at(-1), ['cutoff', { scope: 'conversation', conversationId: 'other-123', cutoffBytes: 8192 }])
    assert.equal(view.valueOf({ label: 'Cutoff preset' }), '8192')

    const before = calls.length
    await view.press({ text: 'Purge' })
    assert.equal(calls.length, before)
    await view.press({ text: 'Cancel' })
    assert.equal(view.find({ type: 'Button', text: 'Confirm Purge' }), null)
    await view.press({ text: 'Purge' })
    await view.press({ type: 'Button', text: 'Confirm Purge' })
    assert.deepEqual(calls.at(-1), ['cleanup', { scope: 'conversation', conversationId: 'other-123', action: 'purge' }])
  } finally {
    await dispose(view)
  }
})

test('renders safety alerts with guidance and opens a safety handoff', async () => {
  const host = mockHost({
    requests: {
      'monitor.snapshot': snapshot,
      'monitor.handoff': input => ({ markdown: '# Safety brief', summary: '', truncated: false, hasSafetyContext: input.includeSafety === true })
    }
  })
  const view = await mount(panel, { host })
  try {
    assert.equal(view.find({ type: 'Callout', label: 'Safety Monitor Alert' }), null)
    for (const severity of ['high', 'critical'] as const) {
      await view.post('monitor.updated', {
        ...snapshot, safety: { ...snapshot.safety, severity, summaryEn: 'Background review surge', heavyReviews: 8,
          guidance: [{ en: 'Pause parallel CLI tasks', zh: '暂停并行 CLI 任务' }] }
      })
      assert.equal(view.find({ type: 'Callout', label: 'Safety Monitor Alert' })?.props.tone, 'danger')
      assert.ok(view.find({ text: 'Pause parallel CLI tasks' }))
    }
    await view.press({ text: 'Generate Safety Handoff' })
    assert.equal(view.valueOf(tabs), 'sessions')
    assert.equal(view.find({ type: 'CodeView' })?.props.code, '# Safety brief')
    await view.post('monitor.updated', snapshot)
    assert.equal(view.find({ type: 'Callout', label: 'Safety Monitor Alert' }), null)
  } finally {
    await dispose(view)
  }
})

test('renders a localized installation empty state', async () => {
  const view = await mount(panel, {
    locale: 'zh-SG',
    host: mockHost({
      settings: { locale: 'auto' },
      requests: { 'monitor.snapshot': { ...snapshot, installed: false, error: 'Missing file' } }
    })
  })
  try {
    assert.ok(view.find({ type: 'Heading', text: 'agy-dart 上下文' }))
    assert.ok(view.find({ type: 'EmptyState', label: '未安装 agy-dart' }))
    assert.equal(view.find({ type: 'Tabs' }), null)
  } finally {
    await dispose(view)
  }
})
