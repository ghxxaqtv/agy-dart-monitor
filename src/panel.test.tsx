
import { setImmediate } from 'node:timers/promises'
import { Button, Stack, settings } from 'orca'
import { assert, mockHost, mount, test, type TestPanel } from 'orca/testing'
import { parseQuota } from './antigravity-quota'
import { computeCost } from './cost'
import { fallbackExchangeRate } from './exchange-rate'
import { emptyCost, emptyPerformance } from './normalize'
import * as panel from './panel'
import type { AntigravityQuota, CurrencyMode, HandoffResponse, MonitorSnapshot, PerformanceTurn } from './protocol'

const performanceTurn: PerformanceTurn = {
  stepIndex: 37, at: Date.now(), ttftMs: 6900, genMs: 10_000, totalMs: 16_900, outputTokens: 1508,
  thinkingTokens: 432, responseTokens: 1076, genTokensPerSec: 150.8, effectiveTokensPerSec: 89.2
}
const quota: AntigravityQuota = {
  available: true, fetchedAt: Date.now(), items: parseQuota([
    'Gemini Models\tFive Hour Limit Remaining\t84%\t2026-11-28T05:26:10Z',
    'Gemini Models\tWeekly Limit Remaining\t20%\t2026-12-03T07:03:44Z',
    'Claude and GPT models\tWeekly Limit Remaining\t19%\t1970-01-01T00:00:00Z'
  ].join('\n'))
}
const noQuota: AntigravityQuota = { available: false, items: [], fetchedAt: 0 }
const fallbackFx = fallbackExchangeRate()
const idleVersion = {
  status: 'idle' as const, currentVersion: '1.10.4', latestVersion: '', releaseTag: '',
  releaseUrl: '', publishedAt: '', hasVerifiedAsset: false, reason: '', error: ''
}

const snapshot: MonitorSnapshot = {
  installed: true, pluginPath: 'C:/agy-dart', version: '1.9.4', scope: 'conversation',
  requestedConversationId: '', conversationId: 'live-123',
  protection: { active: true, cliFilter: true, readDedup: true, cutoffBytes: 46080 },
  context: { tokens: 120_000, windowTokens: 1_000_000, percent: 12, model: 'Gemini Pro' },
  cache: { warmth: 'warm', estimatedExpireTs: Date.now() + 360_000, hitRatePct: 84.5, tailReprocessTokens: 2000,
    shortGapColdCount: 0, shortGapChurn: false, shortCliffSkipped: false },
  cost: computeCost({
    currentModel: 'claude-sonnet', uncachedInputTokensTotal: 100_000, cachedTokensTotal: 200_000,
    cacheCreationTokensTotal: 10_000, outputTokensTotal: 1500, thinkingTokensTotal: 500,
    estimatedSavedUsd: .5, estimatedWastedUsd: .01, estimatedCostSavingsPct: 54
  }, 'conversation', emptyPerformance, 2048),
  performance: {
    available: true, turns: 2, latest: performanceTurn, recentTurns: [performanceTurn], avgTtftMs: 7100,
    p50TtftMs: 7100, avgGenTokensPerSec: 165.2, avgEffectiveTokensPerSec: 95, avgTurnMs: 15_500,
    totalOutputTokens: 3000, totalThinkingTokens: 700
  },
  savings: { bytes: 8192, tokens: 2048, percent: 24, cliFilterBytes: 2048, readDedupBytes: 2000, fastToolsBytes: 1024, interceptions: 4, sources: 1, chunks: 2 },
  composition: [{ kind: 'fileReads', tokens: 1024, percent: 40 }],
  recentTurns: [{ turn: 3, stepIndex: 37, tokens: 120_000, hitRatePct: 80, tool: 'read_file', bust: false }],
  sessions: [
    { id: 'live-123', title: 'Main session', workspace: 'Dev', phase: 'IDLE', contextPct: 12, cache: 'warm', stall: 'none' },
    { id: 'other-123', title: 'Other session', workspace: 'Dev', phase: 'LLM', contextPct: 40, cache: 'expiring', stall: 'none' }
  ],
  safety: { severity: 'none', status: 'ok', summaryEn: '', summaryZh: '', guidance: [], prechecks: 3, heavyReviews: 0, recentHeavyReviews: 0, rateLimits: 0, heavyEvents: [] },
  sources: [{ id: 'source-1', title: 'Workspace notes', bytes: 8192, chunks: 2 }],
  autoUpdate: { checkEnabled: true, enabled: false, source: 'default', notice: null }
}

async function dispose(view: TestPanel) {
  await view.unmount()
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  assert.deepEqual(view.warnings, [])
}

const tabs = { label: 'Monitor sections' }

test('shows overview, changes tabs, switches conversations and requests scoped controls', async () => {
  const calls: [string, unknown][] = []
  let data = snapshot
  const host = mockHost({
    results: { 'files.saveAs': { status: 'saved' } },
    requests: {
      'monitor.quota': noQuota,
      'monitor.exchangeRate': fallbackFx,
      'monitor.checkVersion': idleVersion,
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
        reclaimableBytes: 1024, reclaimablePct: 25, lastVacuumAt: '',
        schemaVersion: '4', trackedFileReads: 5, totalEvents: 24, dbPath: 'ctx.db', pluginPath: data.pluginPath, version: data.version
      }),
      'monitor.maintenance': input => {
        calls.push(['cleanup', input])
        return { ok: true, deleted: input.action === 'compact' ? 0 : 2, reclaimedBytes: input.action === 'compact' ? 2048 : 512 }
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
    assert.equal(view.find({ label: 'Handoff greeting' }), null)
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
    assert.ok(!JSON.stringify(view.tree()).includes('Event-loop lag'))
    assert.match(JSON.stringify(view.tree()), /Reclaimable space.*1 KiB \(25%\)/)
    await view.press({ text: 'Compact DB' })
    assert.deepEqual(calls.at(-1), ['cleanup', { scope: 'global', action: 'compact' }])
    assert.ok(view.find({ text: 'Compacted DB · reclaimed 2 KiB.' }))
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
      'monitor.quota': noQuota,
      'monitor.exchangeRate': fallbackFx,
      'monitor.checkVersion': idleVersion,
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
      requests: { 'monitor.snapshot': { ...snapshot, installed: false, error: 'Missing file' },
        'monitor.quota': noQuota, 'monitor.exchangeRate': fallbackFx, 'monitor.checkVersion': idleVersion }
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

test('shows session measurements, merges performance into recent cache turns, and handles empty performance', async () => {
  const view = await mount(panel, { host: mockHost({ requests: {
    'monitor.snapshot': snapshot, 'monitor.quota': noQuota, 'monitor.exchangeRate': fallbackFx, 'monitor.checkVersion': idleVersion
  } }) })
  try {
    assert.ok(view.find({ type: 'Card', label: 'Session Performance' }))
    const overview = JSON.stringify(view.tree())
    assert.match(overview, /TTFT.*6\.9s \(avg 7\.1s\)/)
    assert.match(overview, /Generation Speed.*150\.8 tok\/s \(avg 165\.2 tok\/s\)/)
    assert.match(overview, /End-to-End Speed.*89\.2 tok\/s \(avg 95\.0 tok\/s\)/)
    assert.match(overview, /Turn Duration.*16\.9s \(avg 15\.5s\)/)
    assert.match(overview, /Output \/ Thinking.*3,000 \/ 700/)
    assert.equal(view.find({ type: 'Collapsible', label: 'Recent Performance Turns' }), null)
    assert.equal(view.find({ type: 'Collapsible', label: 'Recent Cache Turns' })?.props.description, '1')
    await view.toggle({ label: 'Recent Cache Turns' })
    const table = { type: 'Table', label: 'Recent Cache Turns' }
    assert.deepEqual(view.rowsOf(table), ['0'])
    assert.deepEqual(view.find(table)?.props.rows, [{ key: '0', cells: {
      turn: 3, hit: '80%', tokens: '120,000', ttft: '6.9s', speed: '150.8 tok/s', total: '16.9s', tool: 'read_file'
    } }])
    await view.post('monitor.updated', { ...snapshot, recentTurns: [] })
    assert.deepEqual(view.find(table)?.props.rows, [{ key: 'step-37', cells: {
      turn: '#37', hit: '—', tokens: '—', ttft: '6.9s', speed: '150.8 tok/s', total: '16.9s', tool: ''
    } }])
    await view.post('monitor.updated', { ...snapshot, performance: emptyPerformance })
    assert.ok(view.find({ text: 'No session performance data yet.' }))
    assert.deepEqual(view.find(table)?.props.rows, [{ key: '0', cells: {
      turn: 3, hit: '80%', tokens: '120,000', ttft: '—', speed: '—', total: '—', tool: 'read_file'
    } }])
  } finally {
    await dispose(view)
  }
})

test('displays effective input capacity, reserved output and unreported cache turns', async () => {
  const data: MonitorSnapshot = {
    ...snapshot, context: { ...snapshot.context, tokens: 372_000, effectiveWindowTokens: 744_000, reservedOutputTokens: 256_000, percent: 50 },
    cache: { ...snapshot.cache, hitRatePct: null, unreportedTurns: 2, reportedTurns: 0 },
    recentTurns: [{ ...snapshot.recentTurns[0]!, hitRatePct: null, cacheReadReported: false, bust: true }]
  }
  const view = await mount(panel, { host: mockHost({ requests: {
    'monitor.snapshot': data, 'monitor.quota': noQuota, 'monitor.checkVersion': idleVersion
  } }) })
  try {
    assert.ok(view.find({ text: '372,000 / 744,000 tokens' }))
    assert.ok(view.find({ text: 'Window: 1,000,000 (256,000 reserved for output)' }))
    assert.equal(view.find({ type: 'Progress', label: 'Context usage' })?.props.value, 50)
    assert.match(JSON.stringify(view.tree()), /Cache hit rate.*— \(2 unreported\)/)
    await view.toggle({ label: 'Recent Cache Turns' })
    const table = view.find({ type: 'Table', label: 'Recent Cache Turns' })
    assert.equal((table?.props.rows as { cells: { hit: string } }[])[0]?.cells.hit, '—')
    await view.post('monitor.updated', { ...data, cache: { ...data.cache, hitRatePct: 0, reportedTurns: 1 } })
    assert.match(JSON.stringify(view.tree()), /Cache hit rate.*0% \(2 unreported excluded\)/)
  } finally { await dispose(view) }
})

test('changes handoff presets, submits custom greetings and clears obsolete briefs', async () => {
  const calls: unknown[] = []
  const data: MonitorSnapshot = { ...snapshot, handoffGreeting: { mode: 'baby', custom: '', source: 'default' } }
  const view = await mount(panel, { host: mockHost({ requests: {
    'monitor.snapshot': data, 'monitor.quota': noQuota, 'monitor.checkVersion': idleVersion,
    'monitor.handoff': { markdown: '# Brief', summary: '', truncated: false, hasSafetyContext: false },
    'monitor.setHandoffGreeting': input => {
      calls.push(input)
      return { mode: input.mode, custom: input.custom ?? '', source: 'sqlite' }
    }
  } }) })
  try {
    await view.select(tabs, 'sessions')
    const picker = { label: 'Handoff greeting' }, input = { label: 'Custom greeting' }
    assert.equal(view.valueOf(picker), 'baby')
    await view.press({ text: 'Generate Handoff Brief' })
    assert.ok(view.find({ label: 'Handoff Brief' }))
    await view.select(picker, 'partner')
    assert.equal(view.valueOf(picker), 'partner')
    assert.equal(view.find({ label: 'Handoff Brief' }), null)
    await view.select(picker, 'custom')
    assert.equal(view.find(input)?.props.maxLength, 24)
    await view.type(input, 'Teammate')
    await view.submit(input)
    assert.equal(view.valueOf(input), 'Teammate')
    await view.type(input, '', { replace: true })
    await view.press({ text: 'Save' })
    await view.select(picker, 'none')
    assert.equal(view.find(input), null)
    assert.deepEqual(calls, [{ mode: 'partner' }, { mode: 'custom' }, { mode: 'custom', custom: 'Teammate' },
      { mode: 'custom', custom: '' }, { mode: 'none' }])
  } finally { await dispose(view) }
})

test('loads quota on setup and retains balances on a failed refresh', async () => {
  const requests: { forceRefresh?: boolean }[] = []
  let finishRefresh!: () => void
  const quotaInFlight = new Promise<void>(resolve => { finishRefresh = resolve })
  const host = mockHost({ requests: {
    'monitor.snapshot': snapshot,
    'monitor.exchangeRate': fallbackFx,
    'monitor.checkVersion': idleVersion,
    'monitor.quota': async input => {
      requests.push(input)
      if (input.forceRefresh) {
        await quotaInFlight
        throw new Error('Quota CLI timed out')
      }
      return quota
    }
  } })
  const view = await mount(panel, { host })
  try {
    assert.ok(view.find({ type: 'Card', label: 'Antigravity Quota' }))
    assert.ok(view.find({ type: 'Card', label: 'Session Performance' }))
    assert.equal(view.find({ type: 'Spinner', label: 'Working…' }), null)
    assert.deepEqual(requests, [{ forceRefresh: false }])
    assert.ok(view.find({ text: 'Gemini Models · 5 hours' }))
    assert.ok(view.find({ text: 'Claude & GPT · Weekly' }))
    assert.equal(view.find({ type: 'Badge', text: '84% left' })?.props.tone, 'success')
    assert.equal(view.find({ type: 'Badge', text: '20% left' })?.props.tone, 'warning')
    assert.equal(view.find({ type: 'Badge', text: '19% left' })?.props.tone, 'danger')
    assert.equal(view.find({ type: 'Progress', label: 'Gemini Models · 5 hours remaining' })?.props.value, 84)
    assert.ok(view.find({ text: 'Not started' }))
    assert.ok(view.findAll({ type: 'RelativeTime' }).some(el => el.props.at === quota.fetchedAt))
    const refresh = view.press({ type: 'Button', text: 'Refresh' })
    try {
      await setImmediate()
      assert.equal(view.find({ type: 'Button', text: 'Refreshing…' })?.disabled, true)
      assert.ok(view.find({ type: 'Badge', text: '84% left' }))
    } finally {
      finishRefresh()
      await refresh
    }
    assert.deepEqual(requests, [{ forceRefresh: false }, { forceRefresh: true }])
    assert.ok(view.find({ text: 'Quota refresh failed · Quota CLI timed out' }))
    assert.ok(view.find({ type: 'Badge', text: '84% left' }))
    assert.equal(view.find({ type: 'Button', text: 'Refresh' })?.disabled, false)
    assert.equal(view.find({ type: 'Spinner', label: 'Loading quota…' }), null)
  } finally {
    await dispose(view)
  }
})

test('localizes performance and quota, including unavailable quota and unstarted windows', async () => {
  const view = await mount(panel, {
    host: mockHost({
      settings: { locale: 'zh-CN' },
      requests: {
        'monitor.snapshot': snapshot,
        'monitor.exchangeRate': fallbackFx,
        'monitor.checkVersion': idleVersion,
        'monitor.quota': input => input.forceRefresh ? quota : { ...noQuota, error: 'agy executable not found' }
      }
    })
  })
  try {
    assert.ok(view.find({ type: 'Card', label: '会话性能' }))
    const zhOverview = JSON.stringify(view.tree())
    assert.match(zhOverview, /首字延迟.*6\.9s（平均 7\.1s）/)
    assert.match(zhOverview, /生成速度.*150\.8 tok\/s（平均 165\.2 tok\/s）/)
    assert.equal(view.find({ type: 'Collapsible', label: '近期性能轮次' }), null)
    assert.ok(view.find({ type: 'Collapsible', label: '近期缓存轮次' }))
    assert.ok(view.find({ type: 'Card', label: 'Antigravity 额度用量' }))
    assert.ok(view.find({ text: '暂无 Antigravity 额度数据。' }))
    assert.ok(view.find({ text: '额度刷新失败 · agy executable not found' }))
    await view.press({ type: 'Button', text: '刷新' })
    assert.ok(view.find({ text: 'Gemini Models · 5小时' }))
    assert.ok(view.find({ text: 'Claude & GPT · 每周' }))
    assert.ok(view.find({ type: 'Badge', text: '84% 剩余' }))
    assert.ok(view.find({ text: '未开始' }))
    await view.post('monitor.updated', { ...snapshot, performance: emptyPerformance })
    assert.ok(view.find({ text: '暂无本会话性能数据。' }))
  } finally {
    await dispose(view)
  }
})

test('shows collapsed cost totals, expands the breakdown and toggles USD/CNY in-panel', async () => {
  const fetchedAt = Date.now()
  let requests = 0
  const host = mockHost({ settings: { locale: 'en', currency: 'USD' }, requests: {
    'monitor.snapshot': snapshot, 'monitor.quota': noQuota, 'monitor.checkVersion': idleVersion,
    'monitor.exchangeRate': input => {
      assert.deepEqual(input, { forceRefresh: false })
      requests++
      return { usdToCny: 8, fetchedAt, source: 'live' }
    }
  } })
  const view = await mount(panel, { host })
  const section = { type: 'Collapsible', label: 'Estimated Cost' }
  try {
    assert.equal(view.find(section)?.props.description, '~$0.42')
    assert.equal(view.find(section)?.props.defaultOpen, false)
    assert.equal(requests, 0)
    await view.toggle(section)
    const usdTree = JSON.stringify(view.tree())
    assert.match(usdTree, /Total estimated cost.*~\$0\.42/)
    assert.match(usdTree, /Uncached input.*\$0\.30 · 100,000/)
    assert.match(usdTree, /Cache read.*\$0\.06 · 200,000/)
    assert.match(usdTree, /Cache write.*\$0\.04 · 10,000/)
    assert.match(usdTree, /Output \/ Thinking.*\$0\.02 · 1,500 \(500 thinking\)/)
    assert.match(usdTree, /Thinking cost.*\$0\.0075 · 1\.8%.*neutral/)
    assert.equal(view.find({ type: 'Callout', label: 'High Thinking Cost' }), null)
    assert.match(usdTree, /Saved by cache.*\$0\.50 · 54%.*success/)
    assert.match(usdTree, /Saved by plugin.*~\$0\.0061–\$0\.0073 · 2,048.*success/)
    assert.match(usdTree, /Est\. without plugin.*~\$0\.43/)
    assert.match(usdTree, /Plugin savings range: 1× uncached input to multi-turn cache replay\./)
    assert.match(usdTree, /Cache bust waste.*\$0\.01.*warning/)
    assert.match(usdTree, /Reference API pricing.*\$3.*\/ \$15 per 1M/)
    assert.equal(usdTree.includes('1 USD = 8 CNY'), false)
    assert.equal(/~¥|¥\d/.test(usdTree), false)

    await view.press({ type: 'Button', text: 'CNY (¥)' })
    assert.equal(view.find(section)?.props.description, '~¥3.36')
    assert.ok(requests >= 1)
    const cnyTree = JSON.stringify(view.tree())
    assert.match(cnyTree, /Thinking cost.*¥0\.06 · 1\.8%/)
    assert.match(cnyTree, /Uncached input.*¥2\.40 · 100,000/)
    assert.match(cnyTree, /Saved by plugin.*~¥0\.05–¥0\.06 · 2,048/)
    assert.match(cnyTree, /1 USD = 8 CNY/)
    assert.ok(view.findAll({ type: 'RelativeTime' }).some(el => el.props.at === fetchedAt))

    await view.press({ type: 'Button', text: 'USD ($)' })
    assert.equal(view.find(section)?.props.description, '~$0.42')
    assert.equal(JSON.stringify(view.tree()).includes('1 USD = 8 CNY'), false)

    await view.post('monitor.updated', { ...snapshot, cost: { ...snapshot.cost, cacheWriteTokens: 0,
      cacheWriteUsd: 0, wastedUsd: 0, pluginSavedTokens: 0, pluginSavedLowUsd: 0, pluginSavedHighUsd: 0, pricingBasis: 'estimated' } })
    assert.equal(/Cache write|Cache bust waste|Est\. without plugin/.test(JSON.stringify(view.tree())), false)
    assert.match(JSON.stringify(view.tree()), /Saved by plugin.*—/)
    assert.match(JSON.stringify(view.tree()), /blended estimate/)
    await view.post('monitor.updated', { ...snapshot, cost: emptyCost })
    assert.equal(view.find(section)?.props.description, '—')
    assert.ok(view.find({ text: 'No token usage recorded yet.' }))
  } finally {
    await dispose(view)
  }
})

test('labels high thinking costs and Memory Bank sources in both panel languages', async () => {
  const cost = computeCost({ currentModel: 'claude-opus-5.5', thinkingTokensTotal: 30_000, outputTokensTotal: 50_000 },
    'conversation', emptyPerformance)
  const sources = [...snapshot.sources, { id: 'memory-1', title: 'Preferences', kind: 'memory', bytes: 8192, chunks: 2 }]
  for (const [locale, sectionLabel, cue, warning, rowLabel, advice, tabLabel, memory, chunks] of [
    ['en', 'Estimated Cost', 'High thinking', 'High Thinking Cost', 'Thinking cost', 'lighter model', 'Monitor sections', 'Memory Bank', '2 chunks'],
    ['zh-CN', '费用估算', '高推理占比', '高推理成本占比', '推理费用', '更轻量的模型', '监控页面', '记忆库', '2 个分片']
  ]) {
    const view = await mount(panel, { host: mockHost({ settings: { locale, currency: 'USD' }, requests: {
      'monitor.snapshot': { ...snapshot, cost, sources }, 'monitor.quota': noQuota, 'monitor.checkVersion': idleVersion,
      'monitor.exchangeRate': fallbackFx
    } }) })
    try {
      const section = { type: 'Collapsible', label: sectionLabel }
      assert.equal(view.find(section)?.props.defaultOpen, false)
      assert.equal(view.find(section)?.props.description, '~$1.00 · ' + cue)
      await view.toggle(section)
      const callout = view.find({ type: 'Callout', label: warning })
      assert.equal(callout?.props.tone, 'warning')
      assert.match(JSON.stringify(callout), /30,000.*\$0\.60.*60%/)
      assert.ok(JSON.stringify(callout).includes(advice))
      assert.match(JSON.stringify(view.tree()), new RegExp(rowLabel + '.*\\$0\\.60 · 60%.*warning'))
      await view.select({ label: tabLabel }, 'search')
      assert.equal(view.find({ label: 'Workspace notes' })?.props.description, '8 KiB · ' + chunks)
      assert.equal(view.find({ label: 'Preferences' })?.props.description, memory + ' · 8 KiB · ' + chunks)
    } finally { await dispose(view) }
  }
})

test('localizes the cost details, empty state and upstream update controls', async () => {
  let current = { ...snapshot, version: '1.10.3' }
  const updateCalls: [string, unknown][] = []
  const host = mockHost({ settings: { locale: 'zh-CN', currency: 'CNY', updateSource: 'cn' }, requests: {
    'monitor.snapshot': () => current,
    'monitor.quota': noQuota,
    'monitor.exchangeRate': fallbackFx,
    'monitor.doctor': () => ({
      healthy: true, status: 'HEALTHY', sqliteVersion: '3.50', dbSizeBytes: 4096, walSizeBytes: 2048,
      reclaimableBytes: 0, reclaimablePct: 0, lastVacuumAt: '', schemaVersion: '4',
      eventLoop: { p50Ms: 5, p95Ms: 12, maxMs: 80, lastSlowPhase: 'scan', lastSlowMs: 76, lastSlowAt: '' },
      trackedFileReads: 5, totalEvents: 24, dbPath: 'ctx.db', pluginPath: current.pluginPath, version: current.version
    }),
    'monitor.checkVersion': input => {
      updateCalls.push(['check', input])
      return {
        status: 'update', currentVersion: current.version, latestVersion: '1.10.4',
        releaseTag: 'v1.10.4', releaseUrl: '', publishedAt: '', hasVerifiedAsset: true, reason: '', error: ''
      }
    },
    'monitor.setAutoUpdate': input => {
      updateCalls.push(['auto', input])
      const next = { checkEnabled: true, enabled: input.enabled === true, source: 'sqlite', notice: null }
      current = { ...current, autoUpdate: next }
      return next
    },
    'monitor.updateUpstream': input => {
      updateCalls.push(['update', input])
      current = { ...current, version: input.version }
      return { ok: true, status: 'updated', previousVersion: '1.10.3', version: input.version, releaseTag: 'v' + input.version, releaseUrl: '' }
    }
  } })
  const view = await mount(panel, { host })
  const section = { type: 'Collapsible', label: '费用估算' }
  try {
    assert.deepEqual(updateCalls[0], ['check', { mode: 'auto', fresh: false, source: 'cn', lang: 'zh' }])
    assert.equal(view.find(section)?.props.description, '~¥3.02')
    assert.equal(view.find(section)?.props.defaultOpen, false)
    assert.ok(view.find({ type: 'Callout', label: '发现 agy-dart 新版本' }))
    await view.toggle(section)
    const tree = JSON.stringify(view.tree())
    for (const label of ['总估算费用', '未缓存输入', '缓存读取', '缓存写入', '输出 / 推理', '含推理 500', '缓存节省',
      '插件节省', '未装插件约花费', '插件节省口径', '缓存失效浪费', '参考 API 定价', '1 USD = 7.2 CNY', '备用汇率']) {
      assert.ok(tree.includes(label), label)
    }
    await view.post('monitor.updated', { ...current, cost: emptyCost })
    assert.equal(view.find(section)?.props.description, '—')
    assert.ok(view.find({ text: '暂无词元用量记录。' }))
    await view.post('monitor.updated', { ...current, cache: { ...current.cache, shortGapColdCount: 2, shortGapChurn: true, shortCliffSkipped: true } })
    assert.match(JSON.stringify(view.tree()), /短间隔冷崖.*2 · 已暂停自动保活.*warning/)

    await view.select({ label: '监控页面' }, 'controls')
    assert.match(JSON.stringify(view.tree()), /事件循环延迟.*p50 \/ p95 \/ max: 5 \/ 12 \/ 80 ms · 最近：scan 76 ms/)
    assert.equal(view.valueOf({ label: '更新来源' }), 'cn')
    await view.select({ label: '更新来源' }, 'official')
    assert.equal(host.data().settings.updateSource, 'official')
    await view.press({ text: '检查更新' })
    assert.deepEqual(updateCalls.at(-1), ['check', { mode: 'manual', fresh: true, source: 'official', lang: 'zh' }])
    await view.toggle({ label: '自动更新 agy-dart' })
    assert.deepEqual(updateCalls.at(-1), ['auto', { enabled: true }])
    await view.press({ text: '更新至 v1.10.4' })
    assert.deepEqual(updateCalls.at(-1), ['update', { version: '1.10.4', source: 'official', lang: 'zh' }])
    assert.ok(view.find({ type: 'Callout', label: 'agy-dart 已更新至 v1.10.4' }))
  } finally {
    await dispose(view)
  }
})

test('shows auto-followed title, offers auto-follow reset when pinned, and unpins on workspace switch', async () => {
  const requests: unknown[] = []
  const wsOne: MonitorSnapshot = {
    ...snapshot,
    workspaceId: 'ws-1',
    workspaceName: 'Dev',
    sessions: [
      { id: 'live-123', title: 'Main session', workspace: 'Dev', phase: 'IDLE', contextPct: 12, cache: 'warm', stall: 'none', inWorkspace: true },
      { id: 'other-123', title: 'Other session', workspace: 'Dev', phase: 'LLM', contextPct: 40, cache: 'expiring', stall: 'none', inWorkspace: true },
      { id: 'ws2-conv', title: 'Second repo', workspace: 'RepoB', phase: 'IDLE', contextPct: 8, cache: 'cold', stall: 'none', inWorkspace: false }
    ]
  }
  const wsTwo: MonitorSnapshot = {
    ...wsOne,
    workspaceId: 'ws-2',
    workspaceName: 'RepoB',
    conversationId: 'ws2-conv',
    sessions: [
      { id: 'ws2-conv', title: 'Second repo', workspace: 'RepoB', phase: 'IDLE', contextPct: 8, cache: 'cold', stall: 'none', inWorkspace: true },
      { id: 'other-123', title: 'Other session', workspace: 'Dev', phase: 'LLM', contextPct: 40, cache: 'expiring', stall: 'none', inWorkspace: false }
    ]
  }
  let active = wsOne
  const view = await mount(panel, {
    host: mockHost({
      settings: { locale: 'en' },
      requests: {
        'monitor.quota': noQuota,
        'monitor.exchangeRate': fallbackFx,
        'monitor.checkVersion': idleVersion,
        'monitor.snapshot': input => {
          requests.push(input)
          return {
            ...active,
            scope: input.scope ?? 'conversation',
            requestedConversationId: input.conversationId ?? '',
            conversationId: input.conversationId || active.conversationId
          }
        }
      }
    })
  })
  try {
    const picker = { type: 'Select', label: 'Conversation' } as const
    const options = view.find(picker)?.props.options as { value: string; label: string }[]
    assert.equal(options[0]?.label, 'Auto: Main session')
    assert.equal(options.find(o => o.value === 'ws2-conv')?.label, 'Second repo · RepoB')
    assert.equal(view.find({ type: 'Button', text: 'Auto-follow' }), null)

    await view.select(picker, 'other-123')
    assert.ok(view.find({ type: 'Button', text: 'Auto-follow' }))
    await view.press({ type: 'Button', text: 'Auto-follow' })
    assert.equal(view.find({ type: 'Button', text: 'Auto-follow' }), null)
    assert.deepEqual(requests.at(-1), { scope: 'conversation', forceRefresh: false })

    await view.select(picker, 'other-123')
    assert.ok(view.find({ type: 'Button', text: 'Auto-follow' }))
    active = wsTwo
    await view.post('monitor.updated', {
      ...wsTwo,
      requestedConversationId: 'other-123',
      conversationId: 'other-123'
    })
    await setImmediate()
    assert.equal(view.find({ type: 'Button', text: 'Auto-follow' }), null)
    assert.deepEqual(requests.at(-1), { scope: 'conversation', forceRefresh: false })
  } finally {
    await dispose(view)
  }
})

test('renders compaction advice, idle wake-up guard savings, handoff prompts, and unavailable quota clearing', async () => {
  const handoffCalls: unknown[] = []
  let handoffResponse: HandoffResponse = {
    markdown: '# Brief', summary: '', truncated: false, hasSafetyContext: false,
    mode: 'prompt', promptZh: '中文交接指令', promptEn: 'English handoff prompt'
  }
  let quotaCalls = 0
  const richSnapshot: MonitorSnapshot = {
    ...snapshot,
    context: { ...snapshot.context, compactAdvice: 'handoff_fresh_window', compactionCount: 2, postCompactRetentionPct: 48.5 },
    savings: {
      ...snapshot.savings,
      idleWakeup: { blocked: 4, observed: 1, spinFallback: 1, savedTokens: 80_000, savedUsd: .25, daemonPromoted: 2 }
    }
  }
  const view = await mount(panel, {
    host: mockHost({
      settings: { locale: 'en', currency: 'USD' },
      results: { 'files.saveAs': { status: 'saved' } },
      requests: {
        'monitor.snapshot': richSnapshot,
        'monitor.quota': input => {
          quotaCalls++
          return input.forceRefresh
            ? { available: false, unavailable: true, items: [], fetchedAt: 0, error: 'Eligibility check failed' }
            : quota
        },
        'monitor.exchangeRate': { usdToCny: 8, fetchedAt: Date.now(), source: 'live' },
        'monitor.checkVersion': idleVersion,
        'monitor.handoff': input => {
          handoffCalls.push(input)
          return handoffResponse
        }
      }
    })
  })
  try {
    const overviewTree = JSON.stringify(view.tree())
    assert.match(overviewTree, /Compactions.*2 · retained 48\.5%/)
    assert.match(overviewTree, /Idle wake-up guard.*4 blocked · 80,000 tokens · ~\$0\.25 · 2 daemon · 1 cooldown/)
    assert.ok(view.find({ type: 'Callout', label: 'Fresh Window Recommended' }))

    await view.toggle({ type: 'Collapsible', label: 'Estimated Cost' })
    await view.press({ type: 'Button', text: 'CNY (¥)' })
    assert.match(JSON.stringify(view.tree()), /Idle wake-up guard.*~¥2\.00/)

    await view.press({ type: 'Button', text: 'Refresh' })
    assert.equal(quotaCalls, 2)
    assert.equal(view.find({ type: 'Badge', text: '84% left' }), null)
    assert.ok(view.find({ text: 'Antigravity quota is unavailable.' }))
    assert.ok(view.find({ text: 'Quota refresh failed · Eligibility check failed' }))

    await view.press({ type: 'Button', text: 'Open Handoff' })
    assert.equal(view.valueOf(tabs), 'sessions')
    await view.press({ type: 'Button', text: 'Generate Handoff Prompt' })
    assert.deepEqual(handoffCalls.at(-1), { scope: 'conversation', conversationId: 'live-123', includeSafety: false, mode: 'prompt' })
    assert.equal(view.find({ label: 'Handoff Prompt' })?.props.code, 'English handoff prompt')
    await view.press({ type: 'Button', text: 'Save Prompt (.md)' })

    handoffResponse = { markdown: '# Fallback Brief', summary: '', truncated: false, hasSafetyContext: false, mode: 'prompt' }
    await view.press({ type: 'Button', text: 'Generate Handoff Prompt' })
    assert.ok(view.find({ text: /No confirmed session anchors yet/ }))
    assert.equal(view.find({ label: 'Handoff Brief' })?.props.code, '# Fallback Brief')

    await view.post('monitor.updated', { ...richSnapshot, context: { ...richSnapshot.context, compactAdvice: 'high_reasoning_purify' } })
    await view.select(tabs, 'overview')
    assert.ok(view.find({ type: 'Callout', label: 'High-Reasoning Context Cleanup' }))

    await view.post('monitor.updated', { ...richSnapshot, context: { ...richSnapshot.context, compactAdvice: 'delay_hot_cache' } })
    assert.match(JSON.stringify(view.tree()), /Compaction advice.*Hot cache · delay \/compact.*success/)
  } finally {
    await dispose(view)
  }
})

test('recovers in-place from releaseChanged updates and rechecks on update source change', async () => {
  let checkCount = 0
  let updateMode: 'latest' | 'current' | 'bare' = 'latest'
  const calls: [string, unknown][] = []
  const view = await mount(panel, {
    host: mockHost({
      settings: { locale: 'en', updateSource: 'auto' },
      requests: {
        'monitor.snapshot': { ...snapshot, version: '1.20.6' },
        'monitor.quota': noQuota,
        'monitor.exchangeRate': fallbackFx,
        'monitor.checkVersion': input => {
          checkCount++
          calls.push(['check', input])
          return {
            status: 'update', currentVersion: '1.20.6', latestVersion: checkCount === 1 ? '1.21.5' : '1.21.6',
            releaseTag: checkCount === 1 ? 'v1.21.5' : 'v1.21.6', releaseUrl: '', publishedAt: '', hasVerifiedAsset: true, reason: '', error: ''
          }
        },
        'monitor.updateUpstream': input => {
          calls.push(['update', input])
          if (updateMode === 'latest') {
            return {
              ok: false, status: 'error', previousVersion: '1.20.6', version: '', releaseTag: '', releaseUrl: '',
              reason: 'releaseChanged', error: 'releaseChanged',
              latestRelease: {
                status: 'update', currentVersion: '1.20.6', latestVersion: '1.21.6',
                releaseTag: 'v1.21.6', releaseUrl: '', publishedAt: '', hasVerifiedAsset: false, reason: '', error: ''
              }
            }
          }
          if (updateMode === 'current') {
            return {
              ok: false, status: 'error', previousVersion: '1.20.6', version: '', releaseTag: '', releaseUrl: '',
              reason: 'releaseChanged', alreadyCurrent: true, currentVersion: '1.20.6', error: 'releaseChanged'
            }
          }
          return {
            ok: false, status: 'error', previousVersion: '1.20.6', version: '', releaseTag: '', releaseUrl: '',
            reason: 'releaseChanged', error: 'releaseChanged'
          }
        }
      }
    })
  })
  try {
    assert.ok(view.find({ type: 'Button', text: 'Update to v1.21.5' }))
    await view.select(tabs, 'controls')
    await view.select({ label: 'Update source' }, 'cn')
    assert.deepEqual(calls.at(-1), ['check', { mode: 'manual', fresh: true, source: 'cn', lang: 'en' }])
    assert.ok(view.find({ type: 'Button', text: 'Update to v1.21.6' }))

    await view.press({ type: 'Button', text: 'Update to v1.21.6' })
    assert.ok(view.find({ text: /Newer release v1\.21\.6 is available/ }))
    assert.equal(view.find({ type: 'Callout', label: 'Request failed' }), null)

    updateMode = 'current'
    await view.press({ type: 'Button', text: 'Update to v1.21.6' })
    assert.ok(view.find({ text: 'agy-dart is already up to date.' }))
    assert.match(JSON.stringify(view.tree()), /Update status.*Up to date.*success/)

    updateMode = 'bare'
    await view.press({ type: 'Button', text: 'Check for Updates' })
    await view.press({ type: 'Button', text: 'Update to v1.21.6' })
    assert.equal(calls.at(-1)?.[0], 'check')
    assert.match(JSON.stringify(view.tree()), /Update status.*v1\.21\.6 available/)
  } finally {
    await dispose(view)
  }
})

test('shows scoped failures, a net increase, precise pooled quota and localized verification errors', async () => {
  const latest = { command: 'npm test', outcome: 'fail', firstError: 'Missing fixture', exitCode: 1, stale: false }
  const data = { ...snapshot, checks: { latest, failures: [latest], total: 1 },
    savings: { ...snapshot.savings, tokens: 0, bytes: 0, ledger: {
      raw: 128, returned: 256, net: -128, indexed: 1024, retrieved: 200, dedups: 4, legacy: 7, incomplete: 1, bypasses: 2, retries: 9
    } } }
  const view = await mount(panel, { host: mockHost({
    settings: { locale: 'en' },
    requests: {
      'monitor.snapshot': data, 'monitor.exchangeRate': fallbackFx,
      'monitor.checkVersion': { ...idleVersion, status: 'error', reason: 'noVerifiedAsset' },
      'monitor.quota': input => input.forceRefresh
        ? { ...noQuota, unavailable: true, authRequired: true, manualOnly: true }
        : { ...quota, items: [{ ...quota.items[0]!, models: 'Neon, Carbon', remainingPct: 85.5 }] },
      'monitor.doctor': { status: 'ok', healthy: true, sqliteVersion: '', dbSizeBytes: 0, walSizeBytes: 0,
        reclaimableBytes: 0, reclaimablePct: 0, lastVacuumAt: '', schemaVersion: '', trackedFileReads: 0,
        totalEvents: 0, dbPath: '', pluginPath: '', version: '' }
    }
  }) })
  try {
    await view.toggle({ label: 'Session checks' })
    assert.ok(view.find({ text: 'Missing fixture' }))
    assert.match(JSON.stringify(view.tree()), /Net increase.*128 B.*Deduplicated reads.*4/)
    await view.toggle({ label: 'Estimated Cost' })
    assert.ok(!JSON.stringify(view.tree()).includes('Saved by plugin'))
    assert.ok(view.find({ text: '85.5% left' }))
    assert.ok(view.find({ text: 'Neon, Carbon' }))
    await view.press({ type: 'Button', text: 'Refresh' })
    assert.match(JSON.stringify(view.tree()), /Run agy login/)
    await view.select(tabs, 'controls')
    assert.match(JSON.stringify(view.tree()), /No verified update package/)
  } finally { await dispose(view) }
})

test('edits scoped exemptions and remote settings, sends an explicit test and opens a rule audit', async () => {
  const calls: unknown[] = []
  const data = { ...snapshot, remoteSupported: true, exemptions: { categories: [{ id: 'code', name: 'Source Code', enabled: false }], custom: ['.bin'] } }
  const view = await mount(panel, { host: mockHost({
    settings: { locale: 'en' },
    requests: {
      'monitor.snapshot': data, 'monitor.quota': noQuota, 'monitor.checkVersion': idleVersion, 'monitor.exchangeRate': fallbackFx,
      'monitor.doctor': { status: 'ok', healthy: true, sqliteVersion: '', dbSizeBytes: 0, walSizeBytes: 0,
        reclaimableBytes: 0, reclaimablePct: 0, lastVacuumAt: '', schemaVersion: '', trackedFileReads: 0,
        totalEvents: 0, dbPath: '', pluginPath: '', version: '',
        filters: { exists: true, path: 'filters.json', error: '', loaded: 3, rejected: 1 } },
      'monitor.exemptions': input => { calls.push(input); return data },
      'monitor.remoteNotify': input => {
        calls.push(input)
        return { enabled: false, configured: true, envLocked: false, channel: input.action === 'get' ? 'webhook' : 'telegram',
          events: ['stall'], hasUrl: false, hasToken: true, hasTarget: true }
      },
      'monitor.audit': { mode: 'basic', files: 2, report: 'AGENTS.md · 100 B · ×1', repeated: 1, skipped: 0 }
    }
  }) })
  try {
    await view.select(tabs, 'controls')
    await view.toggle({ label: 'Read cutoff exemptions' })
    await view.toggle({ label: 'Source Code' })
    assert.deepEqual(calls.at(-1), { action: 'toggleCategory', scope: 'conversation', conversationId: 'live-123',
      category: 'code', enabled: true })
    await view.type({ label: 'Custom extension' }, '.log')
    await view.press({ text: 'Add extension' })
    assert.deepEqual(calls.at(-1), { action: 'add', scope: 'conversation', conversationId: 'live-123', ext: '.log' })
    await view.toggle({ label: 'Remote notifications' })
    await setImmediate()
    assert.deepEqual(calls.at(-1), { action: 'get' })
    await view.select({ label: 'Channel' }, 'telegram')
    await view.type({ label: 'Bot token' }, 'test-key')
    await view.type({ label: 'Chat ID' }, '1234')
    await view.press({ text: 'Save alerts' })
    assert.deepEqual(calls.at(-1), { action: 'save', channel: 'telegram', url: '', token: 'test-key',
      target: '1234', enabled: false, events: ['stall'] })
    assert.ok(!JSON.stringify(view.tree()).includes('test-key'))
    await view.press({ text: 'Send test' })
    assert.deepEqual(calls.at(-1), { action: 'test' })
    await view.toggle({ label: 'Rules and skills' })
    assert.match(JSON.stringify(view.tree()), /3 loaded · 1 rejected/)
    await view.press({ text: 'Audit workspace rules' })
    assert.match(JSON.stringify(view.tree()), /2 files · 1 repeated line/)
  } finally { await dispose(view) }
})
