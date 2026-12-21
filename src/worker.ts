
import type { OrcaWorkerApi, PluginEvents } from 'orca/worker'
import {
  openBridge, pluginRoot, scopeOf, sidecarTarget, supportsCompactDb, supportsHandoffPrompt, supportsUpdateSource,
  workspaceConversation, workspaceCwdMatch, type Bridge, type BridgeFactory
} from './agy-dart-bridge'
import { manualQuota, readQuota, storedQuota, unavailableQuota } from './antigravity-quota'
import { exemptionBody, remoteNotify } from './controls'
import { auditRules, globalFilters } from './rule-diagnostics'
import { readPerformance } from './antigravity-telemetry'
import { currencyMode, formatMoney } from './cost'
import { DEFAULT_USD_TO_CNY, fallbackExchangeRate, FX_TTL_MS, readExchangeRate, storedExchangeRate } from './exchange-rate'
import { conversation, emptyPerformance, errorText, normalizeAutoUpdate, normalizeChunks, normalizeDoctor, normalizeGreeting, normalizeHandoff, normalizeSearch, normalizeSnapshot, normalizeUpdateResult, normalizeVersionInfo, num, row, rows, type Row } from './normalize'
import { isGreetingMode, isUpdateSource, type UpdateOptions } from './protocol'
import type { AntigravityQuota, CurrencyMode, ExchangeRate, MonitorSnapshot, PerformanceSummary, SnapshotRequest, Target, Toggle } from './protocol'

const STATUS_ITEM = 'agy-dart-status'
const REFRESH_COMMAND = 'agy-dart.refresh'
const quotaStorageKey = 'antigravity.quota'
const quotaTtlMs = 300_000
const quotaUnavailableBackoffMs = 5 * 60 * 1000
const fxStorageKey = 'fx.usdCny'
const fxRetryMs = 15 * 60 * 1000
const autoUpdateInitialMs = 20_000
const autoUpdatePeriodMs = 6 * 60 * 60 * 1000
const semverRe = /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/
const toggleRoutes: Record<Toggle, string> = { active: 'toggle-active', cliFilter: 'cli-filter', readDedup: 'read-dedup' }

type Focus = { workspaceId: string; workspaceName: string; cwd: string; conversationId: string }
type Status = { id: string; text: string; tone: 'neutral' | 'success' | 'warning' | 'danger'; tooltip: string }
type ViewTarget = { scope: MonitorSnapshot['scope']; conversationId: string }
type Cached = { snapshot: MonitorSnapshot; signature: string; readAt: number }

let bridgeFactory: BridgeFactory = openBridge
let performanceReader: (id: string) => PerformanceSummary | Promise<PerformanceSummary> = readPerformance
let quotaReader: (manual: boolean) => AntigravityQuota | Promise<AntigravityQuota> = readQuota
let exchangeRateReader: () => ExchangeRate | Promise<ExchangeRate> = readExchangeRate
let stopWorker: (() => Promise<void>) | undefined

export function setBridgeFactoryForTesting(factory: BridgeFactory = openBridge): void {
  bridgeFactory = factory
}

export function setPerformanceReaderForTesting(reader: typeof performanceReader = readPerformance): void {
  performanceReader = reader
}

export function setQuotaReaderForTesting(reader: typeof quotaReader = readQuota): void {
  quotaReader = reader
}

export function setExchangeRateReaderForTesting(reader: typeof exchangeRateReader = readExchangeRate): void {
  exchangeRateReader = reader
}

export function statusFor(snapshot: MonitorSnapshot, now = Date.now(),
  { currency = 'USD', usdToCny = DEFAULT_USD_TO_CNY }: { currency?: CurrencyMode; usdToCny?: number } = {}
): Status {
  const { installed, error, safety, context, cache, savings, protection, sessions, cost } = snapshot
  const ttlSec = Math.ceil((cache.estimatedExpireTs - now) / 1000)
  const burn = safety.severity === 'critical' || safety.severity === 'high'
  const stalled = sessions.some(s => s.stall === 'stalled' || s.stall === 'spinning')
  const expiry = ttlSec > 0 ? ttlSec < 60 ? ttlSec + 's' : Math.ceil(ttlSec / 60) + 'm' : ''
  let tone: Status['tone'] = 'neutral'
  if (installed && !error) {
    if (burn || context.percent >= 85 || stalled) tone = 'danger'
    else if (safety.severity === 'medium' || context.percent >= 70 || !protection.active ||
      cache.warmth === 'expiring' || (cache.warmth === 'warm' && ttlSec > 0 && ttlSec < 60)) tone = 'warning'
    else if (cache.warmth === 'warm' && context.tokens > 0) tone = 'success'
  }

  const cacheLabel = cache.warmth === 'warm' ? 'Warm' : cache.warmth === 'expiring' ? 'Expiring' : 'Cold'
  const cacheText = cacheLabel + (cache.warmth !== 'cold' && expiry ? ' ' + expiry : '')
  let label = 'agy-dart Idle'
  if (!installed) label = 'agy-dart: Missing'
  else if (error) label = 'agy-dart Offline'
  else if (burn) label = 'Burn Alert!'
  else if (stalled) label = 'agy-dart Stalled'
  else if (!protection.active) label = 'agy-dart Paused'
  else if (context.tokens > 0 && context.windowTokens > 0) {
    label = 'CTX ' + Math.round(context.percent) + '% · ' + cacheText
  }

  const count = (n: number) => n.toLocaleString('en-US')
  const money = (n: number) => formatMoney(n, currency, usdToCny)
  const tooltip = [
    label,
    ...(!installed || error ? [error || snapshot.pluginPath] : [
      'Context: ' + count(context.tokens) + ' / ' + count(context.effectiveWindowTokens ?? context.windowTokens) + ' tokens',
      'KV cache: ' + cacheText + ' · ' + (cache.hitRatePct === null ? 'hit rate unreported' : cache.hitRatePct.toFixed(1) + '% hit rate'),
      savings.ledger
        ? 'Tool output ' + (savings.ledger.net < 0 ? 'increased by ' : 'reduced by ') + count(Math.abs(savings.ledger.net)) + ' B'
        : 'Saved: ' + count(savings.tokens) + ' tokens · ' + savings.percent.toFixed(1) + '%',
      'Safety: ' + (safety.severity === 'none' ? safety.status || 'No active alert' : safety.severity),
      ...(cost.available ? ['Est. cost: ~' + money(cost.totalUsd) +
        (cost.savedUsd > 0 ? ' (saved ' + money(cost.savedUsd) + ')' : '')] : [])
    ]),
    'Click to refresh'
  ].join('\n')
  return { id: STATUS_ITEM, text: label, tone, tooltip }
}

function requestedTarget(input?: Target): ViewTarget {
  const id = conversation(input?.conversationId)
  if (input?.conversationId && !id) throw new Error('Invalid conversation ID')
  return { scope: scopeOf(input?.scope), conversationId: id }
}

function watchKey(target: ViewTarget): string {
  return target.scope + ':' + target.conversationId
}

const defaultTarget: ViewTarget = { scope: 'conversation', conversationId: '' }
const defaultKey = watchKey(defaultTarget)

export default function activate(orca: OrcaWorkerApi): void {
  let stopped = false
  let queue: Promise<unknown> = Promise.resolve()
  let timer: ReturnType<typeof setTimeout> | undefined
  let debounce: ReturnType<typeof setTimeout> | undefined
  let pollInFlight = false
  let pendingPoll: 'refresh' | 'configure' | undefined
  let intervalMs = 5000
  let path = pluginRoot('')
  let bridge: Bridge | undefined
  let safety: Row = {}
  let safetyReadAt = 0
  let lastStatus = ''
  const feeds = new Map<string, ViewTarget>()
  const cache = new Map<string, Cached>()
  const recentWorkspaceAgent = new Map<string, { conversationId: string; at: number }>()
  let cachedQuota: AntigravityQuota | undefined
  let quotaUnavailableUntil = 0
  let lastUnavailableQuota: AntigravityQuota | undefined
  let quotaHydration: Promise<void> | undefined
  let quotaFlight: Promise<AntigravityQuota> | undefined
  let currency: CurrencyMode = 'USD'
  let cachedFx: ExchangeRate | undefined
  let fxHydration: Promise<void> | undefined
  let fxFlight: Promise<ExchangeRate> | undefined
  let fxAttemptedAt = -Infinity
  let autoUpdateTimer: ReturnType<typeof setTimeout> | undefined
  let autoUpdateFlight: Promise<void> | undefined

  async function loadStoredQuota(): Promise<void> {
    try {
      const saved = await orca.storage.get(quotaStorageKey)
      if (row(saved).manualOnly === true) lastUnavailableQuota = manualQuota(row(saved).authRequired === true)
      else cachedQuota = storedQuota(saved)
    }
    catch { /* Quota still works without storage. */ }
  }

  async function refreshQuota(manual: boolean): Promise<AntigravityQuota> {
    let result: AntigravityQuota
    try { result = await quotaReader(manual) }
    catch (error) { result = unavailableQuota(errorText(error)) }
    if (result.available) {
      quotaUnavailableUntil = 0
      lastUnavailableQuota = undefined
      cachedQuota = result
      if (!stopped) {
        try { await orca.storage.set(quotaStorageKey, result) }
        catch { /* Keep the in-memory result if persistence is unavailable. */ }
      }
      return result
    }
    if (result.unavailable === true) {
      quotaUnavailableUntil = Date.now() + quotaUnavailableBackoffMs
      lastUnavailableQuota = result
      cachedQuota = undefined
      if (!stopped) {
        if (result.manualOnly) await orca.storage.set(quotaStorageKey, result).catch(() => {})
        else await orca.storage.delete(quotaStorageKey).catch(() => {})
      }
      return result
    }
    return cachedQuota ? { ...cachedQuota, error: result.error || 'Could not refresh Antigravity quota' } : result
  }

  function enqueue<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const next = queue.then(() => {
      if (stopped || signal?.aborted) throw new Error('Monitor request ended')
      return work()
    })
    queue = next.catch(() => undefined)
    return next
  }

  async function updateStatus(state = cache.get(defaultKey)?.snapshot): Promise<void> {
    if (!state || stopped) return
    const status = statusFor(state, Date.now(), { currency, usdToCny: cachedFx?.usdToCny })
    const signature = JSON.stringify(status)
    if (signature === lastStatus) return
    try {
      await orca.host.call('statusBar.update', status, { signal: AbortSignal.timeout(1500) })
      lastStatus = signature
    } catch { /* Orca can be disconnected or headless. */ }
  }

  async function loadStoredFx(): Promise<void> {
    try { cachedFx = storedExchangeRate(await orca.storage.get(fxStorageKey)) }
    catch { /* FX still works without storage. */ }
    if (cachedFx) void enqueue(() => updateStatus()).catch(() => undefined)
  }

  async function refreshFx(): Promise<ExchangeRate> {
    fxAttemptedAt = Date.now()
    let result: ExchangeRate
    try { result = await exchangeRateReader() }
    catch (error) { result = fallbackExchangeRate(errorText(error)) }
    if (result.source === 'live') {
      cachedFx = result
      if (!stopped) {
        void enqueue(() => updateStatus()).catch(() => undefined)
        try { await orca.storage.set(fxStorageKey, result) }
        catch { /* Keep the in-memory result if persistence is unavailable. */ }
      }
      return result
    }
    return cachedFx ? { ...cachedFx, error: result.error || 'Could not refresh exchange rate' } : result
  }

  async function exchangeRate(force = false, background = false): Promise<ExchangeRate> {
    if (background && (currency === 'USD' || fxFlight || Date.now() - fxAttemptedAt < fxRetryMs ||
      (cachedFx && Date.now() - cachedFx.fetchedAt < FX_TTL_MS))) return cachedFx ?? fallbackExchangeRate()
    await (fxHydration ??= loadStoredFx())
    const mode = currencyMode(await orca.settings.get('currency').catch(() => currency))
    if (stopped || mode === 'USD') return cachedFx ?? fallbackExchangeRate()
    if (fxFlight) return fxFlight
    if (!force && cachedFx && Date.now() - cachedFx.fetchedAt < FX_TTL_MS) return cachedFx
    if (background && Date.now() - fxAttemptedAt < fxRetryMs) return cachedFx ?? fallbackExchangeRate()
    fxFlight = refreshFx().finally(() => { fxFlight = undefined })
    return fxFlight
  }

  async function readFocus(): Promise<Focus> {
    const workspace = await orca.host.call('workspace.readContext', undefined, { signal: AbortSignal.timeout(1500) })
      .catch(() => null)
    const [workspaces, agents] = await Promise.all([
      workspace?.workspaceId
        ? orca.host.call('workspace.list', undefined, { signal: AbortSignal.timeout(1500) }).catch(() => null)
        : null,
      orca.host.call('agents.list', undefined, { signal: AbortSignal.timeout(1500) }).catch(() => null)
    ])
    const workspaceId = workspace?.workspaceId || ''
    const current = workspaces?.workspaces.find(w => w.id === workspaceId)
    const workspaceName = current?.name || workspace?.displayName || ''
    if (current?.hostId && current.hostId !== 'local') {
      return { workspaceId, workspaceName, cwd: '', conversationId: '' }
    }
    const recent = workspaceId ? recentWorkspaceAgent.get(workspaceId) : undefined
    const candidates = (agents?.agents ?? [])
      .filter(a => /^(agy|antigravity)([-_. ]|$)/i.test(a.agent || '') && conversation(a.sessionId))
      .sort((a, b) => {
        const workingDiff = Number(b.state === 'working') - Number(a.state === 'working')
        if (workingDiff) return workingDiff
        const aAt = recent && conversation(a.sessionId) === recent.conversationId
          ? Math.max(a.stateStartedAt, recent.at) : a.stateStartedAt
        const bAt = recent && conversation(b.sessionId) === recent.conversationId
          ? Math.max(b.stateStartedAt, recent.at) : b.stateStartedAt
        return bAt - aAt
      })
    return {
      workspaceId,
      workspaceName,
      cwd: current?.path || '',
      conversationId: conversation(candidates[0]?.sessionId)
    }
  }

  async function getBridge(): Promise<Bridge> {
    return bridge ??= await bridgeFactory(path)
  }

  async function configure(): Promise<void> {
    const settings = await orca.settings.get().catch(() => null)
    if (settings) currency = currencyMode(settings.currency)
    const updatedPath = pluginRoot(settings?.agyDartPluginPath)
    const sec = typeof settings?.pollIntervalSec === 'number' && Number.isFinite(settings.pollIntervalSec)
      ? Math.max(2, Math.min(60, settings.pollIntervalSec)) : 5
    intervalMs = sec * 1000
    if (updatedPath !== path) {
      const previous = bridge
      bridge = undefined
      path = updatedPath
      safety = {}
      safetyReadAt = 0
      cache.clear()
      await previous?.close()
    }
  }

  async function readSafety(source: Bridge, force: boolean): Promise<Row> {
    const now = Date.now()
    if (force || now - safetyReadAt >= 15_000) {
      safetyReadAt = now
      try { safety = await source.request('safety-audit', { forceRefresh: force }) }
      catch (error) { orca.log('agy-dart safety audit: ' + errorText(error)) }
    }
    return safety
  }

  async function snapshot(target: ViewTarget, focus: Focus, force = false, cachedForMs = 0): Promise<MonitorSnapshot> {
    const key = watchKey(target)
    const prior = cache.get(key)
    if (!force && prior && Date.now() - prior.readAt < cachedForMs) return prior.snapshot
    const base = { pluginPath: path, scope: target.scope, requestedConversationId: target.conversationId }
    let next: MonitorSnapshot
    let source: Bridge | undefined
    try {
      source = await getBridge()
      let id = target.conversationId || focus.conversationId
      const watchdog = await source.request('watchdog', sidecarTarget(target.scope, id, focus.cwd))
      id ||= workspaceConversation(watchdog, focus.cwd)
      const unbound = target.scope === 'conversation' && !id && Boolean(focus.cwd) &&
        [row(watchdog.current), ...rows(watchdog.sessions, 40)].some(s =>
          s.isSubagent !== true && typeof s.cwd === 'string' && s.cwd.trim() !== '')
      const rawDiag = await source.request('cache-diag', sidecarTarget(target.scope, id, focus.cwd, unbound))
      // Do not expose commands or error lines from the sidecar's fallback transcript.
      const diag = id && !unbound ? rawDiag : { ...rawDiag, checkStatus: undefined }
      id ||= conversation(diag.resolvedConversationId) ||
        (unbound ? '' : conversation(row(watchdog.ttlKeepalive).conversationId) || conversation(row(watchdog.current).conversationId))
      const stats = await source.request('stats', sidecarTarget(target.scope, id, focus.cwd, unbound && !id))
      const report = await readSafety(source, force)
      const sources = await source.listSources(target.scope, stats).catch(error => {
        orca.log('agy-dart indexed sources: ' + errorText(error))
        return []
      })
      let performance = emptyPerformance
      if (id) {
        try { performance = await performanceReader(id) }
        catch { /* Optional telemetry must not interrupt the snapshot. */ }
      }
      const matchesWorkspace = focus.cwd ? (sessionCwd: string) => workspaceCwdMatch(focus.cwd, sessionCwd) !== 'none' : undefined
      next = normalizeSnapshot({
        ...base, conversationId: id, workspaceId: focus.workspaceId, workspaceName: focus.workspaceName, matchesWorkspace,
        stats, diag, watchdog, safety: report, sources, performance, version: source.version
      })
      if (source.remoteSupported !== undefined) next.remoteSupported = source.remoteSupported
    } catch (error) {
      next = normalizeSnapshot({ ...base, conversationId: target.conversationId, workspaceId: focus.workspaceId,
        workspaceName: focus.workspaceName, installed: source !== undefined,
        version: source?.version, error: errorText(error) })
    }

    if (stopped) return next
    const signature = JSON.stringify(next)
    if (key === defaultKey || [...feeds.values()].some(feed => watchKey(feed) === key)) {
      cache.set(key, { snapshot: next, signature, readAt: Date.now() })
    }
    if (force || signature !== prior?.signature) orca.panels.post('monitor.updated', next)
    if (key === defaultKey) await updateStatus(next)
    return next
  }

  async function refreshAll(force = false): Promise<void> {
    const focus = await readFocus()
    await snapshot(defaultTarget, focus, force)
    const refreshed = new Set([defaultKey])
    for (const target of feeds.values()) {
      const key = watchKey(target)
      if (refreshed.has(key)) continue
      refreshed.add(key)
      await snapshot(target, focus, false)
    }
  }

  function autoUpdateDisabled(): boolean {
    return process.env.AGY_DART_DISABLE_AUTO_UPDATE_CHECK === '1'
  }

  function scheduleAutoUpdate(delayMs: number): void {
    clearTimeout(autoUpdateTimer)
    if (stopped || autoUpdateDisabled()) return
    autoUpdateTimer = setTimeout(() => {
      void runAutoUpdate().finally(() => scheduleAutoUpdate(autoUpdatePeriodMs))
    }, delayMs)
    autoUpdateTimer.unref?.()
  }

  async function runAutoUpdate(): Promise<void> {
    if (stopped || autoUpdateDisabled()) return
    if (autoUpdateFlight) return autoUpdateFlight
    autoUpdateFlight = (async () => {
      try {
        const source = await getBridge()
        if (!source.runAutoUpdateCycle) return
        const result = await source.runAutoUpdateCycle()
        if (result?.action === 'updated' && !stopped) {
          await source.refreshVersion?.()
          await enqueue(() => refreshAll(true))
        }
      } catch (error) {
        if (!stopped) orca.log('agy-dart auto-update: ' + errorText(error))
      }
    })().finally(() => { autoUpdateFlight = undefined })
    return autoUpdateFlight
  }

  function requestRaw(source: Bridge, route: string, input: Row = {}): Promise<Row> {
    return source.requestRaw ? source.requestRaw(route, input) : source.request(route, input)
  }

  async function updateOptions(bridge: Bridge, { source, lang }: UpdateOptions = {}): Promise<UpdateOptions> {
    if (source !== undefined && !isUpdateSource(source)) throw new Error('Invalid update source')
    if (lang !== undefined && lang !== 'zh' && lang !== 'en') throw new Error('Invalid update language')
    if (!supportsUpdateSource(bridge.version) || (bridge.routeVersion !== undefined && !supportsUpdateSource(bridge.routeVersion))) return {}
    const selected = source ?? await orca.settings.get('updateSource').catch(() => 'auto')
    return { source: isUpdateSource(selected) ? selected : 'auto', ...(lang === undefined ? {} : { lang }) }
  }

  function schedule(): void {
    clearTimeout(timer)
    if (!stopped) timer = setTimeout(() => kick(), intervalMs)
  }

  function kick(reconfigure = false): void {
    if (stopped) return
    if (pollInFlight) {
      pendingPoll = reconfigure || pendingPoll === 'configure' ? 'configure' : 'refresh'
      return
    }
    pollInFlight = true
    clearTimeout(timer)
    void enqueue(async () => {
      if (reconfigure) await configure()
      void exchangeRate(false, true)
      await refreshAll()
    }).catch(error => {
      if (!stopped) orca.log('agy-dart refresh: ' + errorText(error))
    }).finally(() => {
      pollInFlight = false
      const pending = pendingPoll
      pendingPoll = undefined
      if (pending) kick(pending === 'configure')
      else schedule()
    })
  }

  function onContextChange(): void {
    clearTimeout(debounce)
    debounce = setTimeout(() => kick(), 250)
  }

  function onAgentStatusChanged(payload: PluginEvents['agent.status.changed']): void {
    const cid = conversation(payload?.sessionId)
    const wsIds = [payload?.workspaceListId, payload?.workspaceId]
      .filter((id): id is string => typeof id === 'string' && id.trim() !== '')
    if (cid && wsIds.length > 0) {
      const at = typeof payload.receivedAt === 'number' && Number.isFinite(payload.receivedAt) ? payload.receivedAt : Date.now()
      for (const wsId of wsIds) {
        recentWorkspaceAgent.delete(wsId)
        recentWorkspaceAgent.set(wsId, { conversationId: cid, at })
      }
      while (recentWorkspaceAgent.size > 32) {
        const oldest = recentWorkspaceAgent.keys().next().value
        if (oldest === undefined) break
        recentWorkspaceAgent.delete(oldest)
      }
    }
    onContextChange()
  }

  function watch(panel: string, target: ViewTarget): void {
    feeds.delete(panel)
    if (watchKey(target) !== defaultKey) feeds.set(panel, target)
    while (feeds.size > 4) {
      const oldest = feeds.keys().next().value
      if (oldest === undefined) break
      feeds.delete(oldest)
    }
    const keep = new Set([defaultKey, ...Array.from(feeds.values(), watchKey)])
    for (const key of cache.keys()) if (!keep.has(key)) cache.delete(key)
  }

  async function targeted(input: Target) {
    const target = requestedTarget(input)
    const focus = await readFocus()
    const state = await snapshot(target, focus, false, 1000)
    if (state.error) throw new Error(state.error)
    if (target.scope === 'conversation' && !state.conversationId) {
      throw new Error('No Antigravity conversation is available. Choose App or Global scope.')
    }
    return { target, focus, body: sidecarTarget(target.scope, state.conversationId, focus.cwd), source: await getBridge() }
  }

  async function mutate(input: Target, route: string, data: Row): Promise<MonitorSnapshot> {
    const { target, focus, body, source } = await targeted(input)
    await source.request(route, { ...body, ...data })
    const result = await snapshot(target, focus, true)
    if (watchKey(target) !== defaultKey) await snapshot(defaultTarget, focus)
    return result
  }

  const subscriptions = [
    orca.commands.register(REFRESH_COMMAND, () => enqueue(() => refreshAll(true))),
    orca.events.on('workspace.changed', onContextChange),
    orca.events.on('agent.status.changed', onAgentStatusChanged),
    orca.settings.onDidChange(change => {
      if (change.key === 'pollIntervalSec' || change.key === 'agyDartPluginPath' || change.key === 'currency') kick(true)
    }),
    orca.panels.handle('monitor.snapshot', (input: SnapshotRequest, ctx) => enqueue(async () => {
      const target = requestedTarget(input)
      watch(ctx.panel.id, target)
      return snapshot(target, await readFocus(), input?.forceRefresh === true, 1000)
    }, ctx.signal)),
    orca.panels.handle('monitor.quota', async input => {
      await (quotaHydration ??= loadStoredQuota())
      if (quotaFlight) return quotaFlight
      if (input?.forceRefresh !== true) {
        if (lastUnavailableQuota && (lastUnavailableQuota.manualOnly || Date.now() < quotaUnavailableUntil)) return lastUnavailableQuota
        if (cachedQuota && Date.now() - cachedQuota.fetchedAt < quotaTtlMs) return cachedQuota
      }
      quotaFlight = refreshQuota(input?.forceRefresh === true).finally(() => { quotaFlight = undefined })
      return quotaFlight
    }),
    orca.panels.handle('monitor.exchangeRate', input => exchangeRate(input?.forceRefresh === true)),
    orca.panels.handle('monitor.toggle', (input, ctx) => enqueue(async () => {
      if (!Object.hasOwn(toggleRoutes, input.target) || (input.enabled !== undefined && typeof input.enabled !== 'boolean')) {
        throw new Error('Invalid protection setting')
      }
      const data = input.enabled === undefined ? {} : input.target === 'active'
        ? { paused: !input.enabled } : { enabled: input.enabled }
      return mutate(input, toggleRoutes[input.target], data)
    }, ctx.signal)),
    orca.panels.handle('monitor.exemptions', (input, ctx) => enqueue(async () => {
      if (!['conversation', 'app', 'global'].includes(input.scope ?? '') ||
          (input.scope === 'conversation' && !conversation(input.conversationId))) throw new Error('Invalid exemption scope')
      return mutate(input, 'exemptions', exemptionBody(input))
    }, ctx.signal)),
    orca.panels.handle('monitor.remoteNotify', async input => remoteNotify(await getBridge(), input)),
    orca.panels.handle('monitor.audit', async () => auditRules(path, (await readFocus()).cwd)),
    orca.panels.handle('monitor.setCutoff', (input, ctx) => enqueue(async () => {
      if (!Number.isSafeInteger(input.cutoffBytes) || input.cutoffBytes < 0 || input.cutoffBytes > 64 * 1024 * 1024) {
        throw new Error('Invalid cutoff in bytes')
      }
      return mutate(input, 'cutoff', { cutoff: input.cutoffBytes })
    }, ctx.signal)),
    orca.panels.handle('monitor.search', (input, ctx) => enqueue(async () => {
      const query = typeof input.query === 'string' ? input.query.trim().slice(0, 512) : ''
      if (!query) return { hits: [], totalMatches: 0 }
      const { body, source } = await targeted(input)
      return normalizeSearch(await source.request('search', { ...body, query, sourceId: input.sourceId }))
    }, ctx.signal)),
    orca.panels.handle('monitor.sourceChunks', (input, ctx) => enqueue(async () => {
      if (typeof input.sourceId !== 'string' || !input.sourceId.trim() || input.sourceId.length > 128) throw new Error('Invalid source ID')
      return normalizeChunks(await (await getBridge()).request('source-chunks', { sourceId: input.sourceId }))
    }, ctx.signal)),
    orca.panels.handle('monitor.handoff', (input, ctx) => enqueue(async () => {
      if (input.mode !== undefined && input.mode !== 'full' && input.mode !== 'prompt') {
        throw new Error('Invalid handoff mode')
      }
      const { target, body, source } = await targeted(input)
      if (input.mode === 'prompt') {
        if (target.scope !== 'conversation') {
          throw new Error('Handoff Prompt requires an active conversation.')
        }
        if (!supportsHandoffPrompt(source.version) ||
            (source.routeVersion !== undefined && !supportsHandoffPrompt(source.routeVersion))) {
          throw new Error('Handoff Prompt requires agy-dart 1.21.1 or newer.')
        }
        return normalizeHandoff(await source.request('handoff', {
          ...body, mode: 'agent', includeHandoffPrompt: true, includeSafety: input.includeSafety === true, maxBytes: 15_000
        }), 'prompt')
      }
      return normalizeHandoff(await source.request('handoff', {
        ...body, includeSafety: input.includeSafety === true, maxBytes: 15_000
      }))
    }, ctx.signal)),
    orca.panels.handle('monitor.setHandoffGreeting', (input, ctx) => enqueue(async () => {
      const { mode, custom } = input
      if (!isGreetingMode(mode)) throw new Error('Invalid handoff greeting mode')
      if (custom !== undefined && (typeof custom !== 'string' || custom.length > 120)) throw new Error('Invalid custom greeting')
      const source = await getBridge()
      const result = await source.request('watchdog/action', { action: 'setHandoffGreeting', mode, ...(custom === undefined ? {} : { custom }) })
      const greeting = normalizeGreeting(result.handoffGreeting)
      if (!greeting) throw new Error('Missing handoff greeting in agy-dart response')
      await refreshAll(true)
      return greeting
    }, ctx.signal)),
    orca.panels.handle('monitor.maintenance', (input, ctx) => enqueue(async () => {
      if (input.action !== 'purge' && input.action !== 'maintenance' && input.action !== 'compact') {
        throw new Error('Invalid maintenance action')
      }
      try {
        if (input.action === 'compact') {
          const source = await getBridge()
          if (!supportsCompactDb(source.version)) {
            return { ok: false, deleted: 0, reclaimedBytes: 0, error: 'Lossless DB compaction requires agy-dart 1.10.0 or newer.' }
          }
          const result = await source.request('maintenance', { action: 'vacuum_only' })
          await refreshAll(true)
          return { ok: true, deleted: 0, reclaimedBytes: num(result.reclaimedBytes) }
        }
        const { target, focus, body, source } = await targeted(input)
        const result = await source.request(input.action, input.action === 'maintenance' ? { action: 'prune' } : body)
        await snapshot(target, focus, true)
        if (watchKey(target) !== defaultKey) await snapshot(defaultTarget, focus)
        const deleted = ['deletedSources', 'deletedEvents', 'deletedFileReads', 'deletedFileSnapshots',
          'deletedGhostInterceptions', 'deletedCheckpoints', 'deletedOutlineCache']
          .reduce((count, field) => count + num(result[field]), 0)
        return { ok: true, deleted, reclaimedBytes: num(result.reclaimedBytes) }
      } catch (error) {
        return { ok: false, deleted: 0, reclaimedBytes: 0, error: errorText(error) }
      }
    }, ctx.signal)),
    orca.panels.handle('monitor.watchdogAction', (input, ctx) => enqueue(async () => {
      if (!['ack', 'snooze', 'clear', 'markIdle'].includes(input.action)) throw new Error('Invalid watchdog action')
      return mutate(input, 'watchdog/action', { action: input.action })
    }, ctx.signal)),
    orca.panels.handle('monitor.doctor', (_input, ctx) => enqueue(async () => {
      const source = await getBridge()
      const report = normalizeDoctor(await source.request('doctor'), path, source.version)
      const filters = await globalFilters(path)
      return filters ? { ...report, filters } : report
    }, ctx.signal)),
    orca.panels.handle('monitor.checkVersion', async input => {
      const mode = input?.mode === 'auto' ? 'auto' : 'manual'
      const source = await getBridge()
      if (mode === 'auto' && autoUpdateDisabled()) {
        return normalizeVersionInfo({ status: 'idle', currentVersion: source.version }, source.version)
      }
      try {
        const result = await requestRaw(source, 'version', { mode, fresh: input?.fresh === true, ...await updateOptions(source, input) })
        return normalizeVersionInfo(result, source.version)
      } catch (error) {
        return normalizeVersionInfo({ status: 'error', currentVersion: source.version, error: errorText(error) }, source.version)
      }
    }),
    orca.panels.handle('monitor.setAutoUpdate', (input, ctx) => enqueue(async () => {
      const body: Row = {}
      if (typeof input?.enabled === 'boolean') body.enabled = input.enabled
      if (input?.dismissNotice === true) body.dismissNotice = true
      if (!Object.keys(body).length) throw new Error('Expected enabled or dismissNotice')
      const source = await getBridge()
      const result = await source.request('auto-update', body)
      await refreshAll(true)
      if (body.enabled === true) void runAutoUpdate()
      return normalizeAutoUpdate(result)
    }, ctx.signal)),
    orca.panels.handle('monitor.updateUpstream', async input => {
      const version = typeof input?.version === 'string' ? input.version.trim().replace(/^v/i, '') : ''
      if (!semverRe.test(version)) {
        return normalizeUpdateResult({ ok: false, status: 'error', error: 'Invalid version string' })
      }
      const source = await getBridge()
      const previous = source.version
      try {
        const result = await requestRaw(source, 'update', { version, ...await updateOptions(source, input) })
        const normalized = normalizeUpdateResult(result, previous)
        if (normalized.ok) {
          await source.refreshVersion?.()
          await enqueue(() => refreshAll(true))
        }
        return normalized
      } catch (error) {
        return normalizeUpdateResult({ ok: false, status: 'error', error: errorText(error) }, previous)
      }
    })
  ]

  stopWorker = async () => {
    stopped = true
    clearTimeout(timer)
    clearTimeout(debounce)
    clearTimeout(autoUpdateTimer)
    for (const sub of subscriptions) sub.dispose()
    await queue
    await bridge?.close()
  }

  kick(true)
  scheduleAutoUpdate(autoUpdateInitialMs)
}

export async function deactivate(): Promise<void> {
  const stop = stopWorker
  stopWorker = undefined
  await stop?.()
}
