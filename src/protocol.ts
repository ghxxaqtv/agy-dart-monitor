
export type Scope = 'conversation' | 'app' | 'global'
export type Target = { scope?: string; conversationId?: string }
export type SnapshotRequest = { scope?: Scope; conversationId?: string; forceRefresh?: boolean }
export type CacheWarmth = 'warm' | 'expiring' | 'cold'
export type SafetySeverity = 'none' | 'medium' | 'high' | 'critical'
export type Toggle = 'active' | 'cliFilter' | 'readDedup'
export type CurrencyMode = 'USD' | 'CNY'
export type UpdateSource = 'auto' | 'official' | 'cn'
export type UpdateOptions = { source?: UpdateSource; lang?: 'zh' | 'en' }
export function isUpdateSource(value: unknown): value is UpdateSource {
  return value === 'auto' || value === 'official' || value === 'cn'
}
export type HandoffGreetingMode = 'baby' | 'partner' | 'wingman' | 'none' | 'custom'
export type HandoffGreeting = { mode: HandoffGreetingMode; custom: string; source: 'default' | 'sqlite' }
export function isGreetingMode(value: unknown): value is HandoffGreetingMode {
  return value === 'baby' || value === 'partner' || value === 'wingman' || value === 'none' || value === 'custom'
}
export type ExchangeRate = { usdToCny: number; fetchedAt: number; source: 'live' | 'fallback'; error?: string }
export type UpstreamVersionInfo = {
  status: 'idle' | 'current' | 'update' | 'error'
  currentVersion: string
  latestVersion: string
  releaseTag: string
  releaseUrl: string
  publishedAt: string
  hasVerifiedAsset: boolean
  reason: string
  error: string
}
export type UpstreamAutoUpdateNotice = {
  version: string
  previousVersion: string
  updatedAt: string
  releaseUrl: string
}
export type UpstreamAutoUpdate = {
  checkEnabled: boolean
  enabled: boolean
  source: string
  notice: UpstreamAutoUpdateNotice | null
}
export type CompactAdvice =
  | 'none'
  | 'delay_hot_cache'
  | 'opportunistic_cold_compact'
  | 'high_reasoning_purify'
  | 'critical_compact'
  | 'handoff_fresh_window'
export type HandoffMode = 'full' | 'prompt'
export type IdleWakeupSummary = {
  blocked: number
  observed: number
  spinFallback: number
  savedTokens: number
  savedUsd: number
  daemonPromoted: number
}
export type UpstreamUpdateResult = {
  ok: boolean
  status: 'updated' | 'error'
  previousVersion: string
  version: string
  releaseTag: string
  releaseUrl: string
  reason?: string
  currentVersion?: string
  alreadyCurrent?: boolean
  latestRelease?: UpstreamVersionInfo
  error?: string
}
export type CostSummary = {
  available: boolean
  uncachedInputTokens: number; cacheReadTokens: number; cacheWriteTokens: number
  outputTokens: number; thinkingTokens: number
  uncachedInputUsd: number; cacheReadUsd: number; cacheWriteUsd: number
  inputTotalUsd: number; outputUsd: number; totalUsd: number
  thinkingUsd: number; thinkingCostSharePct: number; thinkingBurn: boolean
  savedUsd: number; savedPct: number; wastedUsd: number
  pluginSavedTokens: number; pluginSavedLowUsd: number; pluginSavedHighUsd: number
  inputPer1M: number; outputPer1M: number
  pricingBasis: 'model' | 'estimated' | 'fallback'
}

export type Session = {
  id: string
  title: string
  workspace: string
  phase: string
  contextPct: number | null
  cache: CacheWarmth | null
  stall: 'none' | 'suspect' | 'stalled' | 'spinning'
  inWorkspace?: boolean
}

export type IndexedSource = { id: string; title: string; kind?: string; bytes: number; chunks: number }
export type PerformanceTurn = {
  stepIndex: number
  at: number
  ttftMs: number | null
  genMs: number | null
  totalMs: number
  outputTokens: number
  thinkingTokens: number
  responseTokens: number
  genTokensPerSec: number | null
  effectiveTokensPerSec: number | null
}
export type PerformanceSummary = {
  available: boolean
  turns: number
  latest: PerformanceTurn | null
  avgTtftMs: number | null
  p50TtftMs: number | null
  avgGenTokensPerSec: number | null
  avgEffectiveTokensPerSec: number | null
  avgTurnMs: number | null
  totalOutputTokens: number
  totalThinkingTokens: number
  recentTurns: PerformanceTurn[]
}
export type QuotaItem = {
  models?: string
  group: string
  window: string
  windowKind: 'five_hour' | 'weekly' | 'other'
  remainingPct: number
  usedPct: number
  resetAtTs: number | null
}
export type AntigravityQuota = { available: boolean; manualOnly?: boolean; authRequired?: boolean; unavailable?: boolean; items: QuotaItem[]; fetchedAt: number; error?: string }

export type CheckRecord = {
  command: string; outcome: string; exitCode: number | null; firstError: string; stale: boolean
}
export type OutputLedger = {
  raw: number; returned: number; net: number; indexed: number; retrieved: number
  dedups: number; legacy: number; incomplete: number; bypasses: number; retries: number
}
export type ExemptionChange =
  | { action: 'toggleCategory'; category: string; enabled: boolean }
  | { action: 'add' | 'remove'; ext: string }
  | { action: 'reset' }
export const channels = ['webhook', 'feishu', 'dingtalk', 'telegram', 'bark', 'ntfy'] as const
export type Channel = typeof channels[number]
export const alertEvents = ['stall', 'safety_monitor', 'watermark_critical', 'keepalive_exhausted'] as const
export type AlertEvent = typeof alertEvents[number]
export type RemoteSettings = {
  channel: Channel; enabled: boolean; events: AlertEvent[]; configured: boolean
  envLocked: boolean; hasUrl: boolean; hasToken: boolean; hasTarget: boolean
}
export type RemoteRequest = { action: 'get' | 'test' } | {
  action: 'save'; channel: Channel; enabled: boolean; events: AlertEvent[]
  url?: string; token?: string; target?: string; clear?: boolean
}
export type FilterStatus = { path: string; exists: boolean; loaded: number; rejected: number; error: string }
export type RuleAudit = { mode: 'upstream'; report: string } |
  { mode: 'basic'; report: string; files: number; repeated: number; skipped: number }

export type MonitorSnapshot = {
  checks?: { latest?: CheckRecord; failures: CheckRecord[]; total: number }
  remoteSupported?: boolean
  exemptions?: { categories: { id: string; name: string; enabled: boolean }[]; custom: string[] }
  installed: boolean
  pluginPath: string
  error?: string
  version: string
  scope: Scope
  requestedConversationId: string
  conversationId: string
  workspaceId?: string
  workspaceName?: string
  protection: { active: boolean; cliFilter: boolean; readDedup: boolean; cutoffBytes: number }
  context: {
    tokens: number; windowTokens: number; effectiveWindowTokens?: number; reservedOutputTokens?: number; percent: number; model: string
    compactAdvice?: CompactAdvice; compactionCount?: number; postCompactRetentionPct?: number
  }
  cache: {
    warmth: CacheWarmth; estimatedExpireTs: number; hitRatePct: number | null; tailReprocessTokens: number
    unreportedTurns?: number; reportedTurns?: number
    shortGapColdCount: number; shortGapChurn: boolean; shortCliffSkipped: boolean
  }
  performance: PerformanceSummary
  cost: CostSummary
  savings: {
    bytes: number; tokens: number; percent: number
    cliFilterBytes: number; readDedupBytes: number; fastToolsBytes: number
    interceptions: number; sources: number; chunks: number
    ledger?: OutputLedger
    idleWakeup?: IdleWakeupSummary
  }
  composition: { kind: string; tokens: number; percent: number }[]
  recentTurns: { turn: number; stepIndex?: number; tokens: number; hitRatePct: number | null; cacheReadReported?: boolean; tool: string; bust: boolean }[]
  handoffGreeting?: HandoffGreeting
  sessions: Session[]
  safety: {
    severity: SafetySeverity
    status: string
    summaryEn: string
    summaryZh: string
    guidance: { en: string; zh: string }[]
    prechecks: number
    heavyReviews: number
    recentHeavyReviews: number
    rateLimits: number
    heavyEvents: { at: string; model: string; reason: string; chars: number }[]
  }
  sources: IndexedSource[]
  autoUpdate: UpstreamAutoUpdate
}

export type SearchResponse = {
  hits: { sourceId: string; title: string; score: number; snippet: string }[]
  totalMatches: number
}
export type SourceChunksResponse = {
  sourceId: string
  chunks: { ordinal: number; title: string; preview: string }[]
  totalChunks: number
}
export type HandoffResponse = {
  markdown: string
  summary: string
  truncated: boolean
  hasSafetyContext: boolean
  mode?: HandoffMode
  promptZh?: string
  promptEn?: string
}
export type ActionResponse = { ok: boolean; error?: string; deleted: number; reclaimedBytes: number }
export type DoctorResponse = {
  filters?: FilterStatus
  eventLoop?: { p50Ms: number; p95Ms: number; maxMs: number; lastSlowPhase: string; lastSlowMs: number; lastSlowAt: string }
  status: string
  healthy: boolean
  sqliteVersion: string
  dbSizeBytes: number
  walSizeBytes: number
  reclaimableBytes: number
  reclaimablePct: number
  lastVacuumAt: string
  schemaVersion: string
  trackedFileReads: number
  totalEvents: number
  dbPath: string
  pluginPath: string
  version: string
}

declare module 'orca' {
  interface PluginRequests {
    'monitor.snapshot': { input: SnapshotRequest; output: MonitorSnapshot }
    'monitor.quota': { input: { forceRefresh?: boolean }; output: AntigravityQuota }
    'monitor.exchangeRate': { input: { forceRefresh?: boolean }; output: ExchangeRate }
    'monitor.toggle': { input: Target & { target: Toggle; enabled?: boolean }; output: MonitorSnapshot }
    'monitor.exemptions': { input: Target & ExemptionChange; output: MonitorSnapshot }
    'monitor.remoteNotify': { input: RemoteRequest; output: RemoteSettings }
    'monitor.audit': { input: Record<string, never>; output: RuleAudit }
    'monitor.setCutoff': { input: Target & { cutoffBytes: number }; output: MonitorSnapshot }
    'monitor.search': { input: Target & { query: string; sourceId?: string }; output: SearchResponse }
    'monitor.sourceChunks': { input: { sourceId: string }; output: SourceChunksResponse }
    'monitor.handoff': { input: Target & { includeSafety?: boolean; mode?: HandoffMode }; output: HandoffResponse }
    'monitor.setHandoffGreeting': { input: { mode: HandoffGreetingMode; custom?: string }; output: HandoffGreeting }
    'monitor.maintenance': { input: Target & { action: 'purge' | 'maintenance' | 'compact' }; output: ActionResponse }
    'monitor.watchdogAction': { input: Target & { action: string }; output: MonitorSnapshot }
    'monitor.doctor': { input: Record<string, never>; output: DoctorResponse }
    'monitor.checkVersion': { input: UpdateOptions & { mode?: 'auto' | 'manual'; fresh?: boolean }; output: UpstreamVersionInfo }
    'monitor.setAutoUpdate': { input: { enabled?: boolean; dismissNotice?: boolean }; output: UpstreamAutoUpdate }
    'monitor.updateUpstream': { input: UpdateOptions & { version: string }; output: UpstreamUpdateResult }
  }
  interface PluginPanelEvents {
    'monitor.updated': MonitorSnapshot
  }
}
