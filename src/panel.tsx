
import {
  atom, Badge, Button, Callout, Card, CodeView, Collapsible, EmptyState, Heading, IconButton,
  Input, KeyValue, List, ListItem, Progress, RelativeTime, Row, Select, Spinner, Stack, Switch,
  Tab, Table, Tabs, Text, env, files, plugin, read, set, settings, type PanelContext, type Tone
} from 'orca'
import { currencyMode, formatMoney, formatMoneyRange } from './cost'
import { DEFAULT_USD_TO_CNY } from './exchange-rate'
import type {
  AntigravityQuota, CacheWarmth, CostSummary, CurrencyMode, DoctorResponse, ExchangeRate, HandoffResponse, MonitorSnapshot, Scope, SearchResponse,
  SourceChunksResponse, Toggle
} from './protocol'

const state = atom<MonitorSnapshot | null>(null)
const scope = atom<Scope>('conversation')
const selected = atom('')
const automaticOption = '@auto'
const tab = atom('overview')
const locale = atom('auto')
const currency = atom<CurrencyMode>('both')
const exchangeRate = atom<ExchangeRate | null>(null)
const busy = atom('')
const quota = atom<AntigravityQuota | null>(null)
const quotaBusy = atom(false)
const quotaError = atom('')
const error = atom('')
const notice = atom('')
const query = atom('')
const results = atom<SearchResponse | null>(null)
const chunks = atom<SourceChunksResponse | null>(null)
const handoff = atom<HandoffResponse | null>(null)
const doctor = atom<DoctorResponse | null>(null)
const confirm = atom<'maintenance' | 'purge' | null>(null)

function language(): 'zh-CN' | 'en' {
  const value = read(locale)
  return value === 'zh-CN' || (value === 'auto' && env.locale.toLowerCase().startsWith('zh')) ? 'zh-CN' : 'en'
}

const l = (en: string, zh: string) => language() === 'zh-CN' ? zh : en
const count = (n: number) => n.toLocaleString(language())
const pct = (n: number) => n.toLocaleString(language(), { maximumFractionDigits: 1 }) + '%'
const decimal = (n: number) => n.toLocaleString(language(), { minimumFractionDigits: 1, maximumFractionDigits: 1 })
const duration = (ms: number | null) => ms === null ? '—' : decimal(ms / 1000) + 's'
const rate = (tokensPerSec: number | null) => tokensPerSec === null ? '—' : decimal(tokensPerSec) + ' tok/s'
const withAverage = (latest: string, avg: string) => latest + (avg === '—' ? '' : l(' (avg ', '（平均 ') + avg + l(')', '）'))
const bytes = (n: number) => n >= 1024 ** 2
  ? (n / 1024 ** 2).toLocaleString(language(), { maximumFractionDigits: 1 }) + ' MiB'
  : n >= 1024 ? (n / 1024).toLocaleString(language(), { maximumFractionDigits: 1 }) + ' KiB' : count(n) + ' B'

function warmth(value: CacheWarmth | null): string {
  if (!value) return '—'
  return value === 'warm' ? l('Warm', '热缓存') : value === 'expiring' ? l('Expiring', '即将过期') : l('Cold', '冷缓存')
}

const warmthTone = (value: CacheWarmth): Tone => value === 'warm' ? 'success' : value === 'expiring' ? 'warning' : 'neutral'

function target(): { scope: Scope; conversationId?: string } {
  const id = read(selected)
  return { scope: read(scope), ...(id ? { conversationId: id } : {}) }
}

function operationTarget() {
  const chosen = target()
  const id = read(state)?.conversationId
  return chosen.scope === 'conversation' && id ? { ...chosen, conversationId: id } : chosen
}

function updateSnapshot(next: MonitorSnapshot): void {
  if (next.scope !== read(scope) || next.requestedConversationId !== read(selected)) return
  const previous = read(state)
  if (previous?.pluginPath !== next.pluginPath) set(doctor, null)
  if (previous?.pluginPath !== next.pluginPath ||
      (next.scope === 'conversation' && previous?.conversationId !== next.conversationId)) {
    set(handoff, null)
    set(results, null)
    set(chunks, null)
    set(confirm, null)
  }
  set(state, next)
}

function updateMutation(next: MonitorSnapshot): void {
  if (next.scope === 'conversation' && read(state)?.conversationId !== next.conversationId) return
  updateSnapshot({ ...next, requestedConversationId: read(selected) })
}

const refresh = async (forceRefresh = false) => {
  updateSnapshot(await plugin.request('monitor.snapshot', { ...target(), forceRefresh }))
}

function showError(cause: unknown): void {
  set(error, cause instanceof Error ? cause.message : String(cause))
}

async function run(name: string, action: () => Promise<void>): Promise<void> {
  if (read(busy)) return
  set(busy, name)
  set(error, '')
  set(notice, '')
  try { await action() }
  catch (cause) { showError(cause) }
  finally { set(busy, '') }
}

async function refreshQuota(forceRefresh: boolean, signal?: AbortSignal): Promise<void> {
  if (read(quotaBusy)) return
  set(quotaBusy, true)
  set(quotaError, '')
  try {
    const next = await plugin.request('monitor.quota', { forceRefresh }, { signal, timeoutMs: 35_000 })
    if (signal?.aborted) return
    if (next.available || !read(quota)?.available) set(quota, next)
    set(quotaError, next.error ?? '')
  } catch (cause) {
    if (!signal?.aborted) set(quotaError, cause instanceof Error ? cause.message : String(cause))
  } finally {
    if (!signal?.aborted) set(quotaBusy, false)
  }
}

export function setup(ctx: PanelContext): void {
  const updateLocale = async () => {
    const next = await settings.get('locale').catch(() => 'auto')
    if (!ctx.signal.aborted) set(locale, next === 'zh-CN' || next === 'en' ? next : 'auto')
  }
  let currencyRead = 0
  const updateCurrency = async () => {
    const request = ++currencyRead
    const mode = currencyMode(await settings.get('currency').catch(() => undefined))
    if (ctx.signal.aborted || request !== currencyRead) return
    set(currency, mode)
    if (mode === 'USD') return
    const fx = await plugin.request('monitor.exchangeRate', { forceRefresh: false }, { signal: ctx.signal, timeoutMs: 15_000 })
      .catch(() => null)
    if (!ctx.signal.aborted && request === currencyRead && fx) set(exchangeRate, fx)
  }
  ctx.subscriptions.push(plugin.on('monitor.updated', updateSnapshot))
  ctx.subscriptions.push(settings.onDidChange(change => {
    if (change.key === 'locale') void updateLocale()
    if (change.key === 'currency') void updateCurrency()
  }))
  void updateLocale()
  void updateCurrency()
  void run('refresh', async () => {
    const next = await plugin.request('monitor.snapshot', target(), { signal: ctx.signal })
    if (!ctx.signal.aborted) updateSnapshot(next)
  })
  void refreshQuota(false, ctx.signal)
}

function selectTarget(nextScope: Scope, id = '') {
  return run('refresh', async () => {
    set(scope, nextScope)
    set(selected, id)
    set(state, null)
    set(handoff, null)
    set(results, null)
    set(chunks, null)
    set(confirm, null)
    await refresh()
  })
}

function changeToggle(kind: Toggle, enabled: boolean) {
  return run('protection', async () => {
    updateMutation(await plugin.request('monitor.toggle', { ...operationTarget(), target: kind, enabled }))
  })
}

function generateHandoff(includeSafety = false) {
  set(tab, 'sessions')
  return run('handoff', async () => {
    set(handoff, null)
    const chosen = operationTarget()
    const briefTarget = chosen.scope === 'conversation' && !read(state)?.conversationId ? { scope: 'global' } : chosen
    set(handoff, await plugin.request('monitor.handoff', { ...briefTarget, includeSafety }))
  })
}

function saveHandoff() {
  const brief = read(handoff)
  if (!brief) return
  return run('save', async () => {
    const result = await files.saveAs({ suggestedName: 'agy-dart-handoff.md', data: brief.markdown, mimeType: 'text/markdown' })
    if (result.status === 'saved') set(notice, l('Handoff saved.', '交接简报已保存。'))
  })
}

function executeSearch(value = read(query)) {
  const term = value.trim()
  if (!term) return
  return run('search', async () => {
    set(chunks, null)
    set(results, null)
    set(results, await plugin.request('monitor.search', { ...operationTarget(), query: term }))
  })
}

function inspectSource(sourceId: string) {
  return run('chunks', async () => {
    set(chunks, null)
    set(chunks, await plugin.request('monitor.sourceChunks', { sourceId }))
  })
}

function refreshDoctor() {
  return run('doctor', async () => set(doctor, await plugin.request('monitor.doctor', {})))
}

function compactDb() {
  set(confirm, null)
  return run('compact', async () => {
    const response = await plugin.request('monitor.maintenance', { scope: 'global', action: 'compact' })
    if (!response.ok) throw new Error(response.error || l('Compaction failed.', '无损压缩失败。'))
    set(doctor, await plugin.request('monitor.doctor', {}).catch(() => null))
    set(notice, response.reclaimedBytes > 0
      ? l('Compacted DB · reclaimed ' + bytes(response.reclaimedBytes) + '.', '无损压缩完成 · 回收 ' + bytes(response.reclaimedBytes) + '。')
      : l('Database compacted.', '数据库无损压缩完成。'))
  })
}

function cleanup(action: 'maintenance' | 'purge') {
  if (read(confirm) !== action) {
    set(confirm, action)
    return
  }
  set(confirm, null)
  return run(action, async () => {
    const chosen = action === 'maintenance' ? { scope: 'global' } : operationTarget()
    const response = await plugin.request('monitor.maintenance', { ...chosen, action })
    if (!response.ok) throw new Error(response.error || l('Maintenance failed.', '维护失败。'))
    set(results, null)
    set(chunks, null)
    set(doctor, null)
    set(notice, action === 'purge' ? l('Purge complete.', '清理完成。') :
      l(count(response.deleted) + ' expired records removed.', '已删除 ' + count(response.deleted) + ' 条过期记录。'))
  })
}

function Alerts({ data }: { data: MonitorSnapshot }) {
  const { safety, sessions } = data
  const stalled = sessions.filter(s => s.stall !== 'none')
  const incident = stalled[0]
  const danger = safety.severity === 'high' || safety.severity === 'critical'
  const busyNow = Boolean(read(busy))
  return (
    <Stack gap="sm">
      {safety.severity !== 'none' && (
        <Callout title={l('Safety Monitor Alert', '后台安全审查告警')} tone={danger ? 'danger' : 'warning'} icon="warning">
          <Stack gap="xs">
            <Text>{l(safety.summaryEn, safety.summaryZh) || l('Background safety review activity detected.', '检测到后台安全复审活动。')}</Text>
            <KeyValue items={[
              { label: l('Pre-checks', '预检'), value: count(safety.prechecks) },
              { label: l('Heavy reviews (last 5 min)', '复审（近 5 分钟）'), value: count(safety.heavyReviews) + ' (' + count(safety.recentHeavyReviews) + ')' },
              { label: l('429s and escalations', '429 与降级'), value: count(safety.rateLimits) }
            ]} />
            {safety.guidance.map((item, i) => <Text key={i} size="xs">{l(item.en, item.zh)}</Text>)}
            {safety.heavyEvents.length > 0 && <Collapsible title={l('Recent heavy reviews', '近期重型复审')}>
              <KeyValue items={safety.heavyEvents.map(event => ({
                label: event.model, value: count(event.chars) + l(' chars', ' 字符') + ' · ' + event.reason
              }))} />
            </Collapsible>}
            <Button size="sm" disabled={busyNow} onPress={() => generateHandoff(true)}>{l('Generate Safety Handoff', '生成安全审查交接简报')}</Button>
          </Stack>
        </Callout>
      )}
      {incident && (
        <Callout title={l('Stall Watchdog', '卡顿监视器')} tone={incident.stall === 'suspect' ? 'warning' : 'danger'} icon="warning">
          <Stack gap="xs">
            <Text>{incident.title} · {stallLabel(incident.stall)}{stalled.length > 1 ? ' +' + (stalled.length - 1) : ''}</Text>
            <Row wrap gap="xs">
              {(['ack', 'clear'] as const).map(action => (
                <Button key={action} disabled={busyNow} size="sm" variant="outline" onPress={() => run(action, async () => {
                  await plugin.request('monitor.watchdogAction', { scope: 'conversation', conversationId: incident.id, action })
                  await refresh(true)
                })}>{action === 'ack' ? l('Acknowledge', '确认告警') : l('Clear stall', '清除卡顿')}</Button>
              ))}
            </Row>
          </Stack>
        </Callout>
      )}
    </Stack>
  )
}

function stallLabel(stall: MonitorSnapshot['sessions'][number]['stall']) {
  if (stall === 'suspect') return l('Suspected stall', '疑似卡顿')
  if (stall === 'spinning') return l('Spinning', '重复循环')
  if (stall === 'stalled') return l('Stalled', '已卡顿')
  return ''
}

function QuotaCard() {
  const data = read(quota)
  const loading = read(quotaBusy)
  const problem = read(quotaError)
  return (
    <Card title={l('Antigravity Quota', 'Antigravity 额度用量')}>
      <Stack gap="xs">
        <Row gap="xs" wrap align="center" justify="between">
          <Button size="sm" variant="outline" icon="refresh" disabled={loading} onPress={() => refreshQuota(true)}>
            {loading ? l('Refreshing…', '刷新中…') : l('Refresh', '刷新')}
          </Button>
          {!!data?.fetchedAt && <Text muted size="xs">{l('Updated', '已更新')} <RelativeTime at={data.fetchedAt} /></Text>}
        </Row>
        {data?.items.map((item, index) => {
          const group = item.group === 'Claude and GPT models' ? 'Claude & GPT' : item.group
          const window = item.windowKind === 'five_hour' ? l('5 hours', '5小时') : item.windowKind === 'weekly' ? l('Weekly', '每周') : item.window
          const label = group + ' · ' + window
          return (
            <Stack gap="xs" key={index}>
              <Row gap="xs" wrap align="center" justify="between">
                <Text size="sm" weight="medium">{label}</Text>
                <Badge tone={item.remainingPct >= 50 ? 'success' : item.remainingPct >= 20 ? 'warning' : 'danger'}>{pct(item.remainingPct) + l(' left', ' 剩余')}</Badge>
              </Row>
              <Progress label={label + l(' remaining', '剩余')} labelHidden value={item.remainingPct} />
              <Text muted size="xs">{item.resetAtTs ? <>{l('Resets', '重置')} <RelativeTime at={item.resetAtTs} /></> : l('Not started', '未开始')}</Text>
            </Stack>
          )
        })}
        {!data?.items.length && (loading ? <Spinner label={l('Loading quota…', '正在加载额度…')} />
          : <Text muted>{l('Antigravity quota is unavailable.', '暂无 Antigravity 额度数据。')}</Text>)}
        {problem && <Text size="xs" muted>{l('Quota refresh failed', '额度刷新失败')} · {problem}</Text>}
      </Stack>
    </Card>
  )
}

function EstimatedCost({ cost }: { cost: CostSummary }) {
  const mode = read(currency)
  const fx = read(exchangeRate)
  const usdToCny = fx?.usdToCny ?? DEFAULT_USD_TO_CNY
  const money = (usd: number) => formatMoney(usd, mode, usdToCny)
  const moneyRange = (low: number, high: number) => formatMoneyRange(low, high, mode, usdToCny)
  const usage = (usd: number, tokens: number) => money(usd) + ' · ' + count(tokens)
  const total = cost.available ? '~' + money(cost.totalUsd) : '—'
  const thinking = cost.thinkingTokens > 0
    ? l(' (' + count(cost.thinkingTokens) + ' thinking)', '（含推理 ' + count(cost.thinkingTokens) + '）') : ''
  const basis = cost.pricingBasis === 'estimated' ? l(' (blended estimate)', '（混合估算）')
    : cost.pricingBasis === 'fallback' ? l(' (default pricing)', '（默认定价）') : ''
  const price = (usd: number) => '$' + usd.toLocaleString(language(), { maximumFractionDigits: 2 })
  return (
    <Collapsible title={l('Estimated Cost', '费用估算')} description={total} defaultOpen={false}>
      {cost.available ? <Stack gap="xs">
        <KeyValue items={[
          { label: l('Total estimated cost', '总估算费用'), value: total },
          { label: l('Uncached input', '未缓存输入'), value: usage(cost.uncachedInputUsd, cost.uncachedInputTokens) },
          { label: l('Cache read', '缓存读取'), value: usage(cost.cacheReadUsd, cost.cacheReadTokens) },
          ...(cost.cacheWriteTokens > 0 || cost.cacheWriteUsd > 0
            ? [{ label: l('Cache write', '缓存写入'), value: usage(cost.cacheWriteUsd, cost.cacheWriteTokens) }] : []),
          { label: l('Output / Thinking', '输出 / 推理'), value: usage(cost.outputUsd, cost.outputTokens) + thinking },
          { label: l('Saved by cache', '缓存节省'), value: money(cost.savedUsd) + ' · ' + pct(cost.savedPct),
            tone: cost.savedUsd > 0 ? 'success' : 'neutral' },
          { label: l('Saved by plugin', '插件节省'),
            value: cost.pluginSavedTokens > 0
              ? '~' + moneyRange(cost.pluginSavedLowUsd, cost.pluginSavedHighUsd) + ' · ' + count(cost.pluginSavedTokens) : '—',
            tone: cost.pluginSavedLowUsd > 0 ? 'success' : 'neutral' },
          ...(cost.pluginSavedTokens > 0 ? [{ label: l('Est. without plugin', '未装插件约花费'),
            value: '~' + moneyRange(cost.totalUsd + cost.pluginSavedLowUsd, cost.totalUsd + cost.pluginSavedHighUsd) }] : []),
          ...(cost.wastedUsd > 0
            ? [{ label: l('Cache bust waste', '缓存失效浪费'), value: money(cost.wastedUsd), tone: 'warning' as const }] : [])
        ]} />
        <Text size="xs" muted>
          {l('Reference API pricing', '参考 API 定价') + ' · ' + price(cost.inputPer1M) + ' / ' +
            price(cost.outputPer1M) + l(' per 1M', ' / 百万词元') + basis}
        </Text>
        {cost.pluginSavedTokens > 0 && <Text size="xs" muted>
          {l('Plugin savings range: 1× uncached input to multi-turn cache replay.', '插件节省口径：首次未缓存输入（下限）~ 按当前缓存复用率估算的多轮节省（上限）。')}
        </Text>}
        {mode !== 'USD' && <Text size="xs" muted>{'1 USD = ' + usdToCny + ' CNY · '}
          {fx?.fetchedAt ? <RelativeTime at={fx.fetchedAt} /> : l('Fallback rate', '备用汇率')}
        </Text>}
      </Stack> : <Text muted>{l('No token usage recorded yet.', '暂无词元用量记录。')}</Text>}
    </Collapsible>
  )
}

function Overview({ data }: { data: MonitorSnapshot }) {
  const { context, cache, performance, savings } = data
  const latest = performance.latest
  const labels: Record<string, string> = {
    user: l('User input', '用户输入'), thinking: l('Reasoning', '推理'),
    assistant: l('Assistant', '助手'), toolCalls: l('Tool calls', '工具调用'),
    fileReads: l('File reads', '文件读取'), toolResults: l('Tool output', '工具输出'),
    media: l('Media', '媒体'), subagents: l('Subagent traffic', '子代理流量')
  }
  const perfByStep = new Map(performance.recentTurns.map(turn => [turn.stepIndex, turn]))
  const turnRows = data.recentTurns.length > 0
    ? data.recentTurns.map((turn, index) => {
        const perf = turn.stepIndex === undefined ? undefined : perfByStep.get(turn.stepIndex)
        return {
          key: String(index),
          cells: {
            turn: turn.turn,
            hit: pct(turn.hitRatePct) + (turn.bust ? ' !' : ''),
            tokens: count(turn.tokens),
            ttft: duration(perf?.ttftMs ?? null),
            speed: rate(perf?.genTokensPerSec ?? null),
            total: duration(perf?.totalMs ?? null),
            tool: turn.tool
          }
        }
      })
    : performance.recentTurns.map(perf => ({
        key: 'step-' + perf.stepIndex,
        cells: {
          turn: '#' + perf.stepIndex,
          hit: '—',
          tokens: '—',
          ttft: duration(perf.ttftMs),
          speed: rate(perf.genTokensPerSec),
          total: duration(perf.totalMs),
          tool: ''
        }
      }))
  return (
    <Stack gap="sm">
      <Card title={l('Context Window & KV Cache', '上下文窗口与 KV 缓存')}>
        <Stack gap="xs">
          <Row gap="xs" wrap justify="between">
            <Text weight="semibold">{context.windowTokens > 0
              ? count(context.tokens) + ' / ' + count(context.windowTokens) + l(' tokens', ' 词元')
              : l('No context reported', '暂无上下文数据')}</Text>
            {context.windowTokens > 0 && <Badge tone={context.percent >= 85 ? 'danger' : context.percent >= 70 ? 'warning' : 'accent'}>{pct(context.percent)}</Badge>}
          </Row>
          <Progress label={l('Context usage', '上下文用量')} labelHidden value={context.percent} />
          <Row gap="xs" wrap align="center">
            <Badge tone={warmthTone(cache.warmth)}>{warmth(cache.warmth)}</Badge>
            {cache.estimatedExpireTs > 0 && (
              <Text size="xs" muted>{cache.warmth === 'cold' ? l('Expiry', '到期时间') : l('Expires', '到期')} <RelativeTime at={cache.estimatedExpireTs} /></Text>
            )}
          </Row>
          <KeyValue items={[
            { label: l('Model', '模型'), value: context.model || '—' },
            { label: l('Cache hit rate', '缓存命中率'), value: pct(cache.hitRatePct) },
            { label: l('Tail reprocess tokens', '尾部重处理词元'), value: count(cache.tailReprocessTokens) },
            ...(cache.shortGapColdCount > 0 || cache.shortGapChurn || cache.shortCliffSkipped ? [{
              label: l('Short-gap cold cliff', '短间隔冷崖'),
              value: count(cache.shortGapColdCount) + (cache.shortCliffSkipped
                ? l(' · Auto-keepalive paused', ' · 已暂停自动保活')
                : cache.shortGapChurn ? l(' · Recent churn', ' · 近期抖动') : ''),
              tone: (cache.shortCliffSkipped || cache.shortGapChurn ? 'warning' : 'neutral') as 'warning' | 'neutral'
            }] : [])
          ]} />
        </Stack>
      </Card>
      <EstimatedCost cost={data.cost} />
      <Card title={l('Session Performance', '会话性能')}>
        {performance.available && latest ? <KeyValue items={[
          { label: l('TTFT', '首字延迟'), value: withAverage(duration(latest.ttftMs), duration(performance.avgTtftMs)) },
          { label: l('Generation Speed', '生成速度'), value: withAverage(rate(latest.genTokensPerSec), rate(performance.avgGenTokensPerSec)) },
          { label: l('End-to-End Speed', '端到端速度'), value: withAverage(rate(latest.effectiveTokensPerSec), rate(performance.avgEffectiveTokensPerSec)) },
          { label: l('Turn Duration', '轮次耗时'), value: withAverage(duration(latest.totalMs), duration(performance.avgTurnMs)) },
          { label: l('Output / Thinking', '输出 / 推理词元'), value: count(performance.totalOutputTokens) + ' / ' + count(performance.totalThinkingTokens) }
        ]} /> : <Text muted>{l('No session performance data yet.', '暂无本会话性能数据。')}</Text>}
      </Card>
      <QuotaCard />
      <Card title={l('Token & Noise Savings', '词元节省与降噪')}>
        <KeyValue items={[
          { label: l('Kept out of context', '已拦截上下文'), value: bytes(savings.bytes) },
          { label: l('Estimated tokens saved', '估算节省词元'), value: count(savings.tokens) },
          { label: l('Savings', '节省比例'), value: pct(savings.percent) },
          { label: l('CLI filter', 'CLI 过滤'), value: bytes(savings.cliFilterBytes) },
          { label: l('Read dedup', '读取去重'), value: bytes(savings.readDedupBytes) },
          { label: l('Fast tools', '快速工具'), value: bytes(savings.fastToolsBytes) },
          { label: l('Interceptions', '拦截次数'), value: count(savings.interceptions) },
          { label: l('Indexed sources / chunks', '索引源 / 分片'), value: count(savings.sources) + ' / ' + count(savings.chunks) }
        ]} />
      </Card>
      <Collapsible title={l('Context Composition', '上下文组成')}>
        {data.composition.length > 0 ? <KeyValue items={data.composition.map(c => ({
          label: labels[c.kind] || c.kind, value: count(c.tokens) + ' · ' + pct(c.percent)
        }))} /> : <Text muted>{l('No composition data yet.', '暂无组成数据。')}</Text>}
      </Collapsible>
      <Collapsible title={l('Recent Cache Turns', '近期缓存轮次')} description={count(turnRows.length)}>
        <Table maxHeight="sm" label={l('Recent Cache Turns', '近期缓存轮次')} emptyText={l('No turns recorded.', '暂无轮次记录。')}
          columns={[
            { key: 'turn', label: l('Turn', '轮次'), width: 'xs' },
            { key: 'hit', label: l('Hit', '命中率'), width: 'xs' },
            { key: 'tokens', label: l('Context', '上下文'), width: 'auto' },
            { key: 'ttft', label: l('TTFT', '首字'), width: 'xs' },
            { key: 'speed', label: l('Speed', '速度'), width: 'sm' },
            { key: 'total', label: l('Total', '耗时'), width: 'xs', hideBelow: 'sm' },
            { key: 'tool', label: l('Tool', '工具'), hideBelow: 'md' }
          ]}
          rows={turnRows} />
      </Collapsible>
    </Stack>
  )
}

function Sessions({ data }: { data: MonitorSnapshot }) {
  const brief = read(handoff)
  const disabled = Boolean(read(busy))
  return (
    <Stack gap="sm">
      <Card title={l('Tracked Sessions', '跟踪中的会话')}>
        {data.sessions.length > 0 ? (
          <List label={l('Tracked Sessions', '跟踪中的会话')}>
            {data.sessions.map(s => (
              <ListItem key={s.id} title={s.title} current={s.id === data.conversationId} disabled={disabled}
                description={[s.workspace, s.phase, s.contextPct === null ? '' : pct(s.contextPct), warmth(s.cache), stallLabel(s.stall)].filter(Boolean).join(' · ')}
                onPress={() => selectTarget('conversation', s.id)} />
            ))}
          </List>
        ) : <Text muted>{l('No sessions tracked yet.', '暂无跟踪中的会话。')}</Text>}
      </Card>
      <Card title={l('Handoff & Rescue', '交接与抢救')}>
        <Stack gap="xs">
          <Row wrap gap="xs">
            <Button disabled={disabled} onPress={() => generateHandoff()}>{l('Generate Handoff Brief', '生成交接简报')}</Button>
            {brief?.markdown && <Button disabled={disabled} icon="download" variant="outline" onPress={saveHandoff}>{l('Save Handoff (.md)', '保存交接简报 (.md)')}</Button>}
          </Row>
          {brief && (
            <>
              {brief.truncated && <Text muted size="xs">{l('The brief was shortened to fit.', '简报已按长度上限截短。')}</Text>}
              <CodeView code={brief.markdown} language="markdown" label={l('Handoff Brief', '交接简报')} maxHeight="md" wrap />
            </>
          )}
        </Stack>
      </Card>
    </Stack>
  )
}

function Search({ data }: { data: MonitorSnapshot }) {
  const found = read(results)
  const inspected = read(chunks)
  const disabled = Boolean(read(busy))
  return (
    <Stack gap="sm">
      <Card title={l('FTS5 Search', 'FTS5 全文检索')}>
        <Stack gap="xs">
          <Input type="search" label={l('Search indexed content', '搜索索引内容')} value={read(query)}
            maxLength={512} disabled={disabled} onChange={value => set(query, value)} onSubmit={executeSearch} />
          <Button icon="search" disabled={disabled || !read(query).trim()} onPress={() => executeSearch()}>{l('Search', '搜索')}</Button>
          {found && (
            found.hits.length ? <List label={l('Matching Chunks', '匹配分片')}>
              {found.hits.map((hit, index) => (
                <ListItem key={index} title={hit.title || hit.sourceId} disabled={disabled || !hit.sourceId}
                  description={'RRF ' + hit.score.toFixed(4) + ' · ' + hit.snippet}
                  onPress={() => inspectSource(hit.sourceId)} />
              ))}
            </List> : <Text muted>{l('No matching chunks.', '没有匹配的分片。')}</Text>
          )}
        </Stack>
      </Card>
      <Card title={l('Indexed Sources', '索引源')}>
        {data.sources.length ? <List label={l('Indexed Sources', '索引源')}>
          {data.sources.map(source => (
            <ListItem key={source.id} title={source.title} disabled={disabled} current={inspected?.sourceId === source.id}
              description={bytes(source.bytes) + ' · ' + count(source.chunks) + l(' chunks', ' 个分片')}
              onPress={() => inspectSource(source.id)} />
          ))}
        </List> : <Text muted>{l('No indexed sources in this scope.', '当前范围没有索引源。')}</Text>}
      </Card>
      {inspected && <Card title={l('Source Chunks', '源分片')}>
        <Stack gap="xs">
          <Text muted>{count(inspected.chunks.length)} / {count(inspected.totalChunks)}</Text>
          {inspected.chunks.map((chunk, i) => (
            <Collapsible key={i} title={chunk.title || l('Chunk ', '分片 ') + (chunk.ordinal + 1)} defaultOpen={i === 0}>
              <CodeView code={chunk.preview} maxHeight="sm" wrap />
            </Collapsible>
          ))}
        </Stack>
      </Card>}
    </Stack>
  )
}

function Controls({ data }: { data: MonitorSnapshot }) {
  const diagnostic = read(doctor)
  const armed = read(confirm)
  const disabled = Boolean(read(busy))
  const scopedDisabled = disabled || (data.scope === 'conversation' && !data.conversationId)
  const purgeTarget = data.scope === 'conversation'
    ? data.sessions.find(session => session.id === data.conversationId)?.title || data.conversationId
    : data.scope === 'app' ? l('App session', '应用会话') : l('Global', '全局')
  const cutoffOptions = [
    { label: '45 KiB (host-45k)', value: '46080' }, { label: '32 KiB (fast-32k)', value: '32768' },
    { label: '16 KiB (balanced-16k)', value: '16384' }, { label: '8 KiB (strict-8k)', value: '8192' }
  ]
  const cutoff = String(data.protection.cutoffBytes)
  if (!cutoffOptions.some(option => option.value === cutoff)) {
    cutoffOptions.unshift({ value: cutoff, label: l('Current: ', '当前值：') + bytes(data.protection.cutoffBytes) })
  }
  return (
    <Stack gap="sm">
      <Card title={l('Context Protection', '上下文保护')}>
        <Stack gap="xs">
          <Switch label={l('Protection Active', '启用上下文保护')} checked={data.protection.active} disabled={scopedDisabled}
            onChange={enabled => changeToggle('active', enabled)} />
          <Switch label={l('CLI Output Filter', 'CLI 输出过滤')} checked={data.protection.cliFilter} disabled={scopedDisabled}
            onChange={enabled => changeToggle('cliFilter', enabled)} />
          <Switch label={l('Read Dedup', '读取去重')} checked={data.protection.readDedup} disabled={scopedDisabled}
            onChange={enabled => changeToggle('readDedup', enabled)} />
          <Select label={l('Cutoff preset', '截断阈值预设')} value={cutoff} options={cutoffOptions} disabled={scopedDisabled}
            onChange={value => run('cutoff', async () => {
              updateMutation(await plugin.request('monitor.setCutoff', { ...operationTarget(), cutoffBytes: Number(value) }))
            })} />
        </Stack>
      </Card>
      <Card title={l('Maintenance', '维护')}>
        <Stack gap="xs">
          {armed && <Callout tone={armed === 'purge' ? 'danger' : 'warning'} title={l('Confirm cleanup', '确认清理')}>
            <Text>{armed === 'purge'
              ? l('Permanently remove records from ', '永久删除此范围中的记录：') + purgeTarget
              : l('Maintenance prunes expired records across all sessions.', '维护会删除所有会话中的过期记录。')}</Text>
          </Callout>}
          <Row wrap gap="xs">
            <Button variant="outline" disabled={disabled || Boolean(armed)} onPress={compactDb}>{l('Compact DB', '无损压缩')}</Button>
            <Button variant="outline" tone={armed === 'maintenance' ? 'warning' : 'neutral'} disabled={disabled || armed === 'purge'}
              onPress={() => cleanup('maintenance')}>{armed === 'maintenance' ? l('Confirm Maintenance', '确认维护') : l('Prune Expired Records', '删除过期记录')}</Button>
            <Button variant="outline" tone="danger" disabled={scopedDisabled || armed === 'maintenance'}
              onPress={() => cleanup('purge')}>{armed === 'purge' ? l('Confirm Purge', '确认清理') : l('Purge', '清理')}</Button>
            {armed && <Button variant="ghost" onPress={() => set(confirm, null)}>{l('Cancel', '取消')}</Button>}
          </Row>
        </Stack>
      </Card>
      <Card title={l('Doctor & Health', '诊断与健康状态')}>
        <Stack gap="xs">
          <KeyValue items={[
            { label: l('Health', '健康状态'), value: diagnostic?.healthy ? l('Healthy', '健康') : diagnostic?.status || '—', tone: diagnostic ? diagnostic.healthy ? 'success' : 'warning' : 'neutral' },
            { label: l('SQLite version', 'SQLite 版本'), value: diagnostic?.sqliteVersion || '—' },
            { label: l('DB / WAL size', 'DB / WAL 大小'), value: diagnostic ? bytes(diagnostic.dbSizeBytes) + ' / ' + bytes(diagnostic.walSizeBytes) : '—' },
            { label: l('Reclaimable space', '碎片可回收'), value: diagnostic ? bytes(diagnostic.reclaimableBytes) + ' (' + pct(diagnostic.reclaimablePct) + ')' : '—' },
            { label: l('Schema version', '架构版本'), value: diagnostic?.schemaVersion || '—' },
            { label: l('Tracked file reads', '跟踪的文件读取'), value: diagnostic ? count(diagnostic.trackedFileReads) : '—' },
            { label: l('Total events', '事件总数'), value: diagnostic ? count(diagnostic.totalEvents) : '—' },
            { label: l('agy-dart version', 'agy-dart 版本'), value: diagnostic?.version || data.version || '—' },
            { label: l('Plugin path', '插件路径'), value: diagnostic?.pluginPath || data.pluginPath, code: true }
          ]} />
          <Button icon="refresh" variant="outline" disabled={disabled} onPress={refreshDoctor}>{l('Refresh Doctor', '刷新诊断')}</Button>
        </Stack>
      </Card>
    </Stack>
  )
}

export default function Panel() {
  const data = read(state)
  const waiting = read(busy)
  const disabled = Boolean(waiting)
  const currentScope = read(scope)
  const canToggle = data?.installed && !data.error && (currentScope !== 'conversation' || Boolean(data.conversationId))
  const status = data?.installed === false ? l('Not Installed', '未安装')
    : !data || data.error ? l('Offline', '离线')
    : data.protection.active ? l('Active', '保护中') : l('Paused', '已暂停')
  const tabValue = read(tab)
  return (
    <Stack gap="sm">
      <Row gap="xs" wrap align="center">
        <Heading level={2}>{l('agy-dart Context', 'agy-dart 上下文')}</Heading>
        <Badge tone={data?.installed && !data.error ? (data.protection.active ? 'success' : 'warning') : 'neutral'}>{status}</Badge>
        {data?.version && <Badge>v{data.version.replace(/^v/, '')}</Badge>}
      </Row>
      <Row gap="xs" wrap align="end">
        <Select label={l('Scope', '范围')} value={currentScope} disabled={disabled}
          options={[
            { value: 'conversation', label: l('Conversation', '当前会话') },
            { value: 'app', label: l('App session', '应用会话') },
            { value: 'global', label: l('Global', '全局') }
          ]}
          onChange={value => selectTarget(value as Scope, value === 'conversation' ? read(selected) : '')} />
        {data && currentScope === 'conversation' && (data.sessions.length > 1 || read(selected)) && (
          <Select label={l('Conversation', '会话')} value={read(selected) || automaticOption} disabled={disabled}
            options={[
              { value: automaticOption, label: l('Automatic', '自动选择') },
              ...data.sessions.map(session => ({ value: session.id, label: session.title })),
              ...(read(selected) && !data.sessions.some(s => s.id === read(selected)) ? [{ value: read(selected), label: read(selected) }] : [])
            ]}
            onChange={id => selectTarget('conversation', id === automaticOption ? '' : id)} />
        )}
        <IconButton label={l('Refresh', '刷新')} icon="refresh" disabled={disabled} onPress={() => run('refresh', () => refresh(true))} />
        {data?.installed && !data.error && (
          <Button size="sm" icon={data.protection.active ? 'pause' : 'play'} variant="outline"
            disabled={disabled || !canToggle} onPress={() => changeToggle('active', !data.protection.active)}>
            {data.protection.active ? l('Pause', '暂停') : l('Resume', '恢复')}
          </Button>
        )}
      </Row>
      {waiting && <Spinner label={l('Working…', '处理中…')} />}
      {read(error) && <Callout tone="danger" title={l('Request failed', '请求失败')}><Text>{read(error)}</Text></Callout>}
      {read(notice) && <Callout tone="success"><Text>{read(notice)}</Text></Callout>}
      {data?.installed === false && (
        <EmptyState icon="plug" title={l('agy-dart is not installed', '未安装 agy-dart')}
          description={l('Expected at ~/.gemini/config/plugins/agy-dart. To use another installation, set agyDartPluginPath in Settings.',
            '默认路径为 ~/.gemini/config/plugins/agy-dart。若安装在其他位置，请在设置中配置 agyDartPluginPath。')}>
          <Text size="xs" muted>{data.error}</Text>
        </EmptyState>
      )}
      {data?.installed && data.error && <EmptyState icon="error" title={l('agy-dart is offline', 'agy-dart 离线')} description={data.error} />}
      {data?.installed && !data.error && (
        <>
          <Alerts data={data} />
          <Tabs label={l('Monitor sections', '监控页面')} value={tabValue} onChange={value => {
            set(tab, value)
            set(confirm, null)
            if (value === 'controls' && !read(doctor)) void refreshDoctor()
          }}>
            <Tab value="overview" label={l('Overview', '概览')}><Overview data={data} /></Tab>
            <Tab value="sessions" label={l('Sessions', '会话与抢救')}><Sessions data={data} /></Tab>
            <Tab value="search" label={l('Search', '检索')}><Search data={data} /></Tab>
            <Tab value="controls" label={l('Controls', '控制与诊断')}><Controls data={data} /></Tab>
          </Tabs>
        </>
      )}
    </Stack>
  )
}
