
import type {
  CacheWarmth, CheckRecord, CompactAdvice, DoctorResponse, HandoffMode, HandoffResponse, IdleWakeupSummary, MonitorSnapshot,
  PerformanceSummary, SafetySeverity, Scope, SearchResponse, Session, SourceChunksResponse, UpstreamAutoUpdate,
  UpstreamUpdateResult, UpstreamVersionInfo
} from './protocol'
import { computeCost } from './cost'
import { isGreetingMode, type HandoffGreeting } from './protocol'

export type Row = Record<string, unknown>

export function row(value: unknown): Row {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Row : {}
}

export function rows(value: unknown, max: number, latest = false): Row[] {
  if (!Array.isArray(value)) return []
  return (latest ? value.slice(-max) : value.slice(0, max)).map(row)
}

export function num(value: unknown): number {
  const n = typeof value === 'number' || typeof value === 'string' ? Number(value) : 0
  return Number.isFinite(n) ? n : 0
}

export function text(value: unknown, max = 128): string {
  if (typeof value !== 'string') return ''
  const clean = value.slice(0, max + 1).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim()
  const encoded = Buffer.from(clean, 'utf8')
  return encoded.length > max ? encoded.subarray(0, max - 3).toString('utf8').replace(/\uFFFD$/, '') + '…'
    : encoded.toString('utf8')
}

export function errorText(error: unknown): string {
  return text(error instanceof Error ? error.message : String(error), 500) || 'agy-dart is unavailable'
}

export function conversation(value: unknown): string {
  const id = typeof value === 'string' ? value.trim() : ''
  return /^[\w.-]{1,128}$/.test(id) && id !== '.' && !id.includes('..') &&
    !/^(default|all|lifetime|app|__unbound__|unknown|null|undefined|none)$/i.test(id) ? id : ''
}

const percent = (value: number) => Math.min(100, Math.max(0, value))

export function contextPercent(tokens: number, window: number): number {
  return window > 0 ? percent(tokens / window * 100) : 0
}

function warmth(status: unknown, expiry: number, now: number): CacheWarmth {
  if (status === 'cold' || status === 'expired') return 'cold'
  if (expiry > 0) {
    if (expiry <= now) return 'cold'
    return expiry - now < 60_000 ? 'expiring' : 'warm'
  }
  return status === 'warm' || status === 'expiring' ? status : 'cold'
}

function severity(value: unknown): SafetySeverity {
  if (value === 'high' || value === 'critical') return value
  return value === 'warn' || value === 'warning' || value === 'medium' ? 'medium' : 'none'
}

function expiryFor(diag: Row): number {
  const plannerTs = typeof diag.lastPlannerAt === 'string' ? Date.parse(diag.lastPlannerAt) : NaN
  const ttlMs = num(diag.cacheTtlSec) * 1000
  return Number.isFinite(plannerTs) && ttlMs > 0
    ? plannerTs + ttlMs : num(row(diag.ttlKeepalive).estimatedExpireTs)
}

const validCompactAdvices = new Set<CompactAdvice>([
  'delay_hot_cache', 'opportunistic_cold_compact', 'high_reasoning_purify', 'critical_compact', 'handoff_fresh_window'
])

function compactAdviceOf(value: unknown): CompactAdvice | undefined {
  return typeof value === 'string' && validCompactAdvices.has(value as CompactAdvice)
    ? value as CompactAdvice : undefined
}

export const recentPerformanceLimit = 15
export const emptyPerformance: PerformanceSummary = {
  available: false, turns: 0, latest: null, avgTtftMs: null, p50TtftMs: null,
  avgGenTokensPerSec: null, avgEffectiveTokensPerSec: null, avgTurnMs: null,
  totalOutputTokens: 0, totalThinkingTokens: 0, recentTurns: []
}
export const emptyCost = computeCost({}, 'conversation', emptyPerformance)

function snapshotText(value: unknown, max = 128): string {
  const clean = text(value, max)
  // Repeated quotes or backslashes can double the serialized size of a bounded string.
  return Buffer.byteLength(JSON.stringify(clean)) <= max + 2 ? clean : text(clean, Math.floor(max / 2))
}

export function normalizeGreeting(value: unknown): HandoffGreeting | undefined {
  const { mode, custom, source } = row(value)
  if (isGreetingMode(mode) && typeof custom === 'string' && (source === 'default' || source === 'sqlite')) {
    return { mode, custom: snapshotText(custom, 120), source }
  }
}

function checkRecord(value: unknown): CheckRecord | undefined {
  const entry = row(value)
  const outcome = snapshotText(entry.outcome, 32)
  if (!outcome) return
  return {
    outcome, command: snapshotText(entry.command || entry.name || entry.summaryHeader, 160),
    exitCode: typeof entry.exitCode === 'number' && Number.isSafeInteger(entry.exitCode) ? entry.exitCode : null,
    firstError: snapshotText(entry.firstErrorLine || entry.errorExcerpt, 192).split(/\r?\n/)[0] || '',
    stale: entry.stale === true
  }
}

function sessionChecks(diag: Row, id: string): MonitorSnapshot['checks'] {
  if (!id || diag.transcriptFound === false || diag.conversationConfirmed === false ||
      (diag.resolvedConversationId && diag.resolvedConversationId !== id) ||
      (diag.conversationId && diag.conversationId !== id)) return
  const status = row(diag.checkStatus)
  const latest = checkRecord(status.latestCheck)
  const failures = rows(status.unresolvedFailures, 5).flatMap(record => checkRecord(record) ?? [])
  const total = Array.isArray(status.unresolvedFailures) ? status.unresolvedFailures.length : 0
  if (latest || failures.length) return { ...(latest ? { latest } : {}), failures, total }
}

function exemptions(stats: Row): MonitorSnapshot['exemptions'] {
  const active = stats.exemptCategories
  if (!Array.isArray(active) || !Array.isArray(stats.fileCategories)) return
  const categories = rows(stats.fileCategories, 12).map(c => ({
    id: snapshotText(c.id, 32), name: snapshotText(c.name, 48), enabled: active.includes(c.id)
  })).filter(c => c.id)
  const custom = Array.isArray(stats.customExtensions)
    ? stats.customExtensions.slice(0, 48).map(ext => snapshotText(ext, 33)).filter(Boolean) : []
  return { categories, custom }
}

export function normalizeSnapshot({
  pluginPath, scope, requestedConversationId, conversationId, workspaceId = '', workspaceName = '',
  matchesWorkspace, stats = {}, diag = {},
  watchdog = {}, safety = {}, sources = [], performance = emptyPerformance,
  version = '', installed = true, error, now = Date.now()
}: {
  pluginPath: string; scope: Scope; requestedConversationId: string; conversationId: string
  workspaceId?: string; workspaceName?: string; matchesWorkspace?: (sessionCwd: string) => boolean
  stats?: Row; diag?: Row; watchdog?: Row; safety?: Row; sources?: Row[]; version?: string
  performance?: PerformanceSummary; installed?: boolean; error?: string; now?: number
}): MonitorSnapshot {
  const selected = [row(watchdog.current), ...rows(watchdog.sessions, 20)]
    .find(s => conversation(s.conversationId) === conversationId && conversationId)
  const profile = row(diag.modelProfile)
  const windowTokens = num(profile.windowTokens) || num(selected?.windowTokens)
  const reservedOutputTokens = num(profile.reservedOutputTokens)
  const effectiveWindowTokens = num(profile.effectiveInputWindowTokens)
  const hasReservation = reservedOutputTokens > 0 && effectiveWindowTokens > 0 && effectiveWindowTokens < windowTokens
  const unreportedTurns = num(diag.unreportedCacheTurns)
  const reportedTurns = num(diag.reportedCacheTurns)
  const handoffGreeting = normalizeGreeting(watchdog.handoffGreeting)
  const tokens = num(diag.currentContextTokens) || num(selected?.contextTokens)
  const expiry = expiryFor(diag)
  const cacheWarmth = warmth(diag.ttlStatus, expiry, now)
  const breakdown = row(stats.breakdown)
  const safetyWindow = row(safety.window)
  const sessions: Session[] = []
  const seen = new Set<string>()
  for (const s of [...rows(watchdog.alertingSessions, 20), ...rows(watchdog.sessions, 20), row(watchdog.current)]) {
    const id = conversation(s.conversationId)
    if (!id || seen.has(id) || sessions.length >= 20) continue
    seen.add(id)
    const stall = s.rawSeverity === 'spinning' || s.severity === 'spinning' ? 'spinning'
      : s.severity === 'stalled' ? 'stalled'
      : s.severity === 'suspect' ? 'suspect' : 'none'
    const sessionExpiry = num(s.estimatedExpireTs)
    const ka = row(watchdog.ttlKeepalive)
    const knownExpiry = sessionExpiry || (id === ka.conversationId ? num(ka.estimatedExpireTs) : 0)
    const sessionCache = s.ttlStatus ?? s.cacheTemperature
    const sessionCwd = typeof s.cwd === 'string' ? s.cwd.trim() : ''
    const inWorkspace = matchesWorkspace && sessionCwd ? matchesWorkspace(sessionCwd) : undefined
    sessions.push({
      id, title: snapshotText(s.convTitle, 100) || id, workspace: snapshotText(s.workspaceLabel, 64),
      phase: snapshotText(s.phase, 32),
      contextPct: num(s.windowTokens) > 0 ? contextPercent(num(s.contextTokens), num(s.windowTokens)) : null,
      cache: id === conversationId && diag.transcriptFound === true ? cacheWarmth
        : knownExpiry || sessionCache ? warmth(sessionCache, knownExpiry, now) : null,
      stall,
      ...(inWorkspace === undefined ? {} : { inWorkspace })
    })
  }
  if (matchesWorkspace) {
    sessions.sort((a, b) =>
      Number(b.stall !== 'none') - Number(a.stall !== 'none') ||
      Number(b.inWorkspace === true) - Number(a.inWorkspace === true)
    )
  }

  const composition = row(diag.contextComposition)
  const subagents = row(diag.subagentBreakdown)
  const compositionRows = ['user', 'thinking', 'assistant', 'toolCalls', 'fileReads', 'toolResults', 'media']
    .map(kind => ({ kind, tokens: num(row(composition[kind]).estTokens), percent: num(row(composition[kind]).pct) }))
    .filter(entry => entry.tokens > 0)
  if (num(subagents.subagentTrafficEstTokens) > 0) {
    compositionRows.push({ kind: 'subagents', tokens: num(subagents.subagentTrafficEstTokens), percent: num(subagents.subagentSharePct) })
  }

  const ledger = typeof stats.netBytes === 'number' || stats.tokenEstimate !== undefined ? {
    raw: num(stats.totalRawBytes), returned: num(stats.totalReturnedBytes),
    net: typeof stats.netBytes === 'number' ? num(stats.netBytes) : num(stats.totalRawBytes) - num(stats.totalReturnedBytes),
    indexed: num(breakdown.indexedBytes), retrieved: num(breakdown.retrievedBytes),
    dedups: num(breakdown.dedups), legacy: num(breakdown.legacyCalls), incomplete: num(breakdown.incompleteCalls),
    bypasses: num(breakdown.bypasses), retries: num(breakdown.guardRetries)
  } : undefined
  const checks = scope === 'conversation' ? sessionChecks(diag, conversationId) : undefined
  const exempt = exemptions(stats)
  const saved = ledger ? Math.max(0, ledger.net) : stats.keptOutBytes === undefined
    ? Math.max(0, num(stats.totalRawBytes) - num(stats.totalReturnedBytes)) : num(stats.keptOutBytes)
  const savedTokens = ledger && ledger.net <= 0 ? 0 : stats.tokensKeptOut === undefined ? Math.round(saved / 4) : num(stats.tokensKeptOut)
  const shortGap = row(diag.shortGapColdSummary)
  const keepalive = row(diag.ttlKeepalive)
  const wdKeepalive = row(watchdog.ttlKeepalive)
  const compactAdvice = compactAdviceOf(diag.compactAdvice)
  const compactionCount = Math.max(0, Math.floor(num(diag.compactionCount)))
  const postCompactRetentionPct = compactionCount > 0 && typeof diag.postCompactRetentionRatio === 'number' &&
    Number.isFinite(diag.postCompactRetentionRatio) && diag.postCompactRetentionRatio >= 0 && diag.postCompactRetentionRatio <= 1
    ? Math.round(diag.postCompactRetentionRatio * 1000) / 10 : undefined
  const idle = row(diag.idleWakeupProtection)
  const idleWakeup: IdleWakeupSummary = {
    blocked: Math.max(0, Math.round(num(idle.idleWakeupBlockedCount))),
    observed: Math.max(0, Math.round(num(idle.idleWakeupObservedCount))),
    spinFallback: Math.max(0, Math.round(num(idle.idleWakeupSpinFallbackCount))),
    savedTokens: Math.max(0, Math.round(num(idle.idleWakeupSavedTokens))),
    savedUsd: Math.max(0, num(idle.idleWakeupSavedUsd)),
    daemonPromoted: Math.max(0, Math.round(num(idle.daemonPromotedCount)))
  }
  const hasIdleWakeup = idleWakeup.blocked > 0 || idleWakeup.observed > 0 || idleWakeup.spinFallback > 0 ||
    idleWakeup.savedTokens > 0 || idleWakeup.savedUsd > 0 || idleWakeup.daemonPromoted > 0
  return {
    installed, pluginPath: snapshotText(pluginPath, 1024), ...(error ? { error: snapshotText(error, 500) } : {}),
    scope, requestedConversationId, conversationId, version: snapshotText(stats.version) || snapshotText(version),
    ...(workspaceId ? { workspaceId: snapshotText(workspaceId, 160) } : {}),
    ...(workspaceName ? { workspaceName: snapshotText(workspaceName, 64) } : {}),
    protection: {
      active: installed && stats.isPaused !== true,
      cliFilter: installed && stats.cliFilterEnabled !== false,
      readDedup: installed && stats.readDedupEnabled !== false,
      cutoffBytes: stats.cutoffBytes === undefined ? 45 * 1024 : num(stats.cutoffBytes)
    },
    ...(handoffGreeting ? { handoffGreeting } : {}),
    context: {
      tokens, windowTokens, ...(hasReservation ? { effectiveWindowTokens, reservedOutputTokens } : {}),
      percent: contextPercent(tokens, hasReservation ? effectiveWindowTokens : windowTokens),
      model: snapshotText(diag.currentModel) || snapshotText(profile.id) || snapshotText(selected?.model),
      ...(compactAdvice ? { compactAdvice } : {}),
      ...(compactionCount > 0 ? { compactionCount } : {}),
      ...(postCompactRetentionPct === undefined ? {} : { postCompactRetentionPct })
    },
    cache: {
      warmth: cacheWarmth, estimatedExpireTs: expiry,
      hitRatePct: unreportedTurns > 0 && reportedTurns === 0 ? null : percent(num(diag.weightedHitRate) * 100),
      ...(unreportedTurns > 0 ? { unreportedTurns } : {}),
      ...(diag.reportedCacheTurns === undefined ? {} : { reportedTurns }),
      tailReprocessTokens: num(keepalive.tailReprocessTokens) || num(wdKeepalive.tailReprocessTokens),
      shortGapColdCount: num(shortGap.count),
      shortGapChurn: shortGap.recentChurn === true,
      shortCliffSkipped: Boolean(keepalive.shortCliffSkip || wdKeepalive.shortCliffSkip)
    },
    performance: { ...performance, recentTurns: performance.recentTurns.slice(-recentPerformanceLimit) },
    ...(checks ? { checks } : {}),
    ...(exempt ? { exemptions: exempt } : {}),
    cost: computeCost(diag, scope, performance, ledger ? null : savedTokens),
    savings: {
      ...(ledger ? { ledger } : {}),
      bytes: saved,
      tokens: savedTokens,
      percent: percent(stats.savingsPercent === undefined ? contextPercent(saved, num(stats.totalRawBytes)) : num(stats.savingsPercent)),
      cliFilterBytes: num(breakdown.cliFilterSavedBytes), readDedupBytes: num(breakdown.dedupSavedBytes),
      fastToolsBytes: num(breakdown.fastToolSavedBytes), interceptions: num(breakdown.interceptions),
      sources: num(stats.sourcesCount), chunks: num(stats.chunksCount),
      ...(hasIdleWakeup ? { idleWakeup } : {})
    },
    composition: compositionRows,
    recentTurns: rows(diag.recentTurns, 15, true).map(t => {
      const stepIndex = typeof t.stepIndex === 'number' && Number.isFinite(t.stepIndex) ? t.stepIndex : undefined
      return {
        turn: num(t.turn), ...(stepIndex === undefined ? {} : { stepIndex }),
        tokens: num(t.ctxTokens), hitRatePct: t.cacheReadReported === false || t.hitRate === null ? null : percent(num(t.hitRate) * 100),
        ...(typeof t.cacheReadReported === 'boolean' ? { cacheReadReported: t.cacheReadReported } : {}),
        tool: snapshotText(t.triggerTool, 48), bust: t.isBust === true
      }
    }),
    sessions,
    safety: {
      severity: severity(safety.severity), status: snapshotText(safety.status, 48),
      summaryEn: snapshotText(safety.summaryEn, 400), summaryZh: snapshotText(safety.summaryZh, 400),
      guidance: rows(safety.actions, 4).map(a => ({ en: snapshotText(a.labelEn, 400), zh: snapshotText(a.labelZh, 400) })),
      prechecks: num(safetyWindow.precheckCount), heavyReviews: num(safetyWindow.heavyReviewCount),
      recentHeavyReviews: num(safetyWindow.recentHeavyBurst5m),
      rateLimits: num(safetyWindow.rateLimit429Count) + num(safetyWindow.fallbackEscalationCount),
      heavyEvents: rows(safety.recentHeavyEvents, 10, true).map(e => ({
        at: snapshotText(e.ts, 32), model: snapshotText(e.model, 48), reason: snapshotText(e.reason, 64), chars: num(e.chars)
      }))
    },
    sources: sources.slice(0, 25).flatMap(s => {
      const id = text(s.id, 96)
      const kind = snapshotText(s.kind, 32)
      return id ? [{ id, title: snapshotText(s.label, 96) || id, ...(kind ? { kind } : {}), bytes: num(s.bytes_total), chunks: num(s.chunk_count) }] : []
    }),
    autoUpdate: normalizeAutoUpdate(stats)
  }
}

export function normalizeAutoUpdate(data: Row): UpstreamAutoUpdate {
  const install = row(data.autoUpdateInstall)
  const notice = row(data.autoUpdateNotice)
  const version = text(notice.version, 48)
  return {
    checkEnabled: data.autoUpdateCheckEnabled !== false,
    enabled: install.enabled === true,
    source: text(install.source, 48) || 'default',
    notice: version ? {
      version,
      previousVersion: text(notice.previousVersion, 48),
      updatedAt: text(notice.updatedAt, 48),
      releaseUrl: text(notice.releaseUrl, 256)
    } : null
  }
}

export function normalizeVersionInfo(data: Row, fallbackCurrent = ''): UpstreamVersionInfo {
  const rawStatus = text(data.status, 32)
  const status: UpstreamVersionInfo['status'] = rawStatus === 'current' || rawStatus === 'update' || rawStatus === 'error'
    ? rawStatus : 'idle'
  return {
    status: data.reason === 'noVerifiedAsset' ? 'error' : status,
    currentVersion: text(data.currentVersion, 48) || text(fallbackCurrent, 48),
    latestVersion: text(data.latestVersion, 48),
    releaseTag: text(data.releaseTag, 48),
    releaseUrl: text(data.releaseUrl, 256),
    publishedAt: text(data.publishedAt, 48),
    hasVerifiedAsset: Boolean(text(data.assetSha256, 128) && text(data.assetName, 128)),
    reason: text(data.reason, 64),
    error: text(data.error, 300)
  }
}

export function normalizeUpdateResult(data: Row, fallbackPrevious = ''): UpstreamUpdateResult {
  const ok = data.status === 'updated' && data.ok !== false
  const reason = text(data.reason, 64)
  const currentVersion = text(data.currentVersion, 48) || text(fallbackPrevious, 48)
  const latestRow = row(data.latestRelease)
  const latestVersion = text(latestRow.latestVersion, 48)
  return {
    ok,
    status: ok ? 'updated' : 'error',
    previousVersion: text(data.previousVersion, 48) || text(fallbackPrevious, 48),
    version: text(data.version, 48),
    releaseTag: text(data.releaseTag, 48),
    releaseUrl: text(data.releaseUrl, 256),
    ...(ok ? {} : {
      ...(reason ? { reason } : {}),
      ...(data.alreadyCurrent === true ? { alreadyCurrent: true, currentVersion } : {}),
      ...(latestVersion ? { latestRelease: normalizeVersionInfo({ status: 'update', ...latestRow }, currentVersion) } : {}),
      error: text(data.error, 300) || reason || 'Update failed'
    })
  }
}

export function normalizeSearch(data: Row): SearchResponse {
  return {
    hits: rows(data.hits, 30).map(h => ({
      sourceId: text(h.sourceId, 96), title: text(h.title, 100),
      score: num(h.rrfScore), snippet: text(h.snippet, 320)
    })),
    totalMatches: num(data.totalMatches)
  }
}

export function normalizeChunks(data: Row): SourceChunksResponse {
  return {
    sourceId: text(data.sourceId, 96), totalChunks: Array.isArray(data.chunks) ? data.chunks.length : 0,
    chunks: rows(data.chunks, 25).map(c => ({ ordinal: num(c.ord), title: text(c.title, 100), preview: text(c.body, 380) }))
  }
}

function boundedBlock(value: unknown, maxBytes = 15_500): { content: string; capped: boolean } {
  const supplied = typeof value === 'string' ? value : ''
  const bytes = Buffer.from(supplied.slice(0, maxBytes + 1), 'utf8')
  const capped = bytes.length > maxBytes
  const content = capped ? bytes.subarray(0, maxBytes).toString('utf8').replace(/\uFFFD$/, '') + '\n…' : supplied
  return { content, capped }
}

export function normalizeHandoff(data: Row, mode?: HandoffMode): HandoffResponse {
  const md = boundedBlock(data.markdown)
  const rawPrompt = row(data.handoffPrompt)
  const hasPromptObj = Object.keys(rawPrompt).length > 0
  if (mode !== 'prompt' && !hasPromptObj) {
    return {
      markdown: md.content, summary: text(data.summary, 240),
      truncated: md.capped || data.truncated === true, hasSafetyContext: data.hasSafetyContext === true
    }
  }
  const zh = boundedBlock(rawPrompt.zh)
  const en = boundedBlock(rawPrompt.en)
  return {
    markdown: md.content, summary: text(data.summary, 240),
    truncated: md.capped || zh.capped || en.capped || data.truncated === true,
    hasSafetyContext: data.hasSafetyContext === true,
    ...(mode ? { mode } : {}),
    ...(zh.content ? { promptZh: zh.content } : {}),
    ...(en.content ? { promptEn: en.content } : {})
  }
}

export function normalizeDoctor(data: Row, pluginPath: string, version: string): DoctorResponse {
  const health = row(data.storageHealth)
  const loop = row(data.eventLoop)
  return {
    ...(Object.keys(loop).length ? { eventLoop: {
      p50Ms: num(loop.p50Ms), p95Ms: num(loop.p95Ms), maxMs: num(loop.maxMs),
      lastSlowPhase: text(loop.lastSlowPhase), lastSlowMs: num(loop.lastSlowMs), lastSlowAt: text(loop.lastSlowAt, 48)
    } } : {}),
    status: text(data.status, 80) || 'Unknown', healthy: data.allOk === true,
    sqliteVersion: text(data.sqliteVersion, 48), schemaVersion: text(String(data.schemaVersion ?? ''), 48),
    dbSizeBytes: num(health.dbSizeBytes ?? data.dbSizeBytes), walSizeBytes: num(health.walSizeBytes ?? data.walSizeBytes),
    reclaimableBytes: num(health.reclaimableBytes ?? data.reclaimableBytes),
    reclaimablePct: percent(num(health.reclaimablePct ?? data.reclaimablePct)),
    lastVacuumAt: text(health.lastVacuumAt ?? data.lastVacuumAt, 48),
    trackedFileReads: num(data.trackedFileReads), totalEvents: num(data.totalEvents),
    dbPath: text(data.dbPath, 1024), pluginPath: text(pluginPath, 1024), version
  }
}
