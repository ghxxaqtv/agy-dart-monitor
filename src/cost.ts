import type { CostSummary, CurrencyMode, PerformanceSummary, Scope } from './protocol'

export type { CurrencyMode } from './protocol'

// Order follows the upstream profile matching, with the price variants first.
const prices: [RegExp, number, number, number, number?][] = [
  [/claude.*haiku/i, 1, 5, .9, 1.25],
  [/claude.*opus.*(?<!\d)4[._-][56](?!\d)|claude.*(?<!\d)4[._-][56](?!\d).*opus/i, 5, 25, .9, 1.25],
  [/claude.*opus/i, 15, 75, .9, 1.25],
  [/claude/i, 3, 15, .9, 1.25],
  [/gemini.*flash/i, .30, 2.50, .9],
  [/(?:^|[-_/\s.])(?:carbon|argon)(?=$|[-_/\s.\d])/i, 4, 20, .95],
  [/(?:^|[-_/\s.])neon(?=$|[-_/\s.\d])/i, 3, 15, .95],
  [/(?:^|[-_/\s.])hydrogen(?=$|[-_/\s.\d])/i, 1.50, 7.50, .95],
  [/gemini[-_/\s]?4(?:\.\d+)?(?!\d)/i, 2, 12, .95],
  [/gemini[-_/\s]?3(?:\.\d+)?(?!\d)/i, 2, 12, .9],
  [/gemini[-_/\s]?(?:2(?:\.\d+)?|1\.5)(?!\d)/i, 1.25, 10, .75],
  [/gemini/i, 2, 12, .9],
  [/gpt[-_]?5(?:\.\d+)?(?!\d)/i, 1.25, 10, .9],
  [/gpt[-_]?4\.1(?!\d)/i, 2, 8, .75],
  [/gpt[-_]?4o(?![a-z0-9])/i, 2.50, 10, .50],
  [/(?:^|[-_/\s])o[134](?:[-_/\s.]|$)|^openai-o-200k$/i, 2, 8, .75],
  [/deepseek/i, .28, .42, .9],
  [/qwen.*(?:coder|256k|(?<!\d)3(?!\d))/i, .80, 2.40, .80],
  [/qwen/i, .40, 1.20, .80]
]
const fallback = [null, 2.50, 10, .9, 1] as const
const million = 1_000_000
const finite = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : undefined
const nonnegative = (value: unknown) => {
  const n = finite(value)
  return n !== undefined && n >= 0 ? n : undefined
}
const discount = (value: unknown) => {
  const n = nonnegative(value)
  return n !== undefined && n <= 1 ? n : undefined
}
const tokens = (value: unknown) => nonnegative(typeof value === 'string' ? Number(value) : value) ?? 0

export function computeCost(
  diag: Record<string, unknown>, scope: Scope, performance: Pick<PerformanceSummary, 'totalOutputTokens' | 'totalThinkingTokens'>,
  savedTokens = 0
): CostSummary {
  const profile = diag.modelProfile && typeof diag.modelProfile === 'object'
    ? diag.modelProfile as Record<string, unknown> : {}
  const model = typeof diag.currentModel === 'string' ? diag.currentModel.trim() : ''
  const profileId = typeof profile.id === 'string' ? profile.id : ''
  const matched = (model ? prices.find(([pattern]) => pattern.test(model)) : undefined) ??
    (profileId ? prices.find(([pattern]) => pattern.test(profileId)) : undefined)
  const [, modelInput, modelOutput, modelDiscount, modelWrite = 1] = matched ?? fallback
  let pricingBasis: CostSummary['pricingBasis'] = matched ? 'model' : 'fallback'
  let inputPer1M = nonnegative(diag.inputPricePer1M) ?? nonnegative(profile.inputPer1M) ?? modelInput
  let outputPer1M = modelOutput
  const cacheDiscountRate = discount(diag.cacheDiscountRate) ?? discount(profile.cacheDiscountRate) ?? modelDiscount
  const cacheWriteMultiplier = nonnegative(diag.cacheWriteMultiplier) ?? nonnegative(profile.cacheWriteMultiplier) ?? modelWrite

  const uncachedInputTokens = tokens(diag.uncachedInputTokensTotal)
  const cacheReadTokens = tokens(diag.cachedTokensTotal)
  const cacheWriteTokens = tokens(diag.cacheCreationTokensTotal)
  const totalInputAll = uncachedInputTokens + cacheReadTokens + cacheWriteTokens
  const upstreamInput = nonnegative(diag.estimatedInputCostUsd)
  const upstreamSaved = finite(diag.estimatedSavedUsd)
  if (scope !== 'conversation' && !model && !Object.keys(profile).length &&
      totalInputAll > 0 && upstreamInput !== undefined && upstreamSaved !== undefined) {
    const effective = (upstreamInput + upstreamSaved) / totalInputAll * million
    const outputCents = effective * 500
    if (effective > 0 && Number.isFinite(outputCents)) {
      inputPer1M = effective
      outputPer1M = Math.round(outputCents + outputCents * Number.EPSILON) / 100
      pricingBasis = 'estimated'
    }
  }

  const inputRate = inputPer1M / million
  const uncached = uncachedInputTokens * inputRate
  const read = cacheReadTokens * inputRate * (1 - cacheDiscountRate)
  const write = cacheWriteTokens * inputRate * cacheWriteMultiplier
  const rawInputSum = uncached + read + write
  const inputTotalUsd = upstreamInput ?? rawInputSum
  const split = (amount: number) => upstreamInput !== undefined && rawInputSum > 0
    ? amount / rawInputSum * upstreamInput : amount
  const savedUsd = upstreamSaved ?? totalInputAll * inputRate - inputTotalUsd
  const baselineUsd = inputTotalUsd + savedUsd
  const savedPct = finite(diag.estimatedCostSavingsPct) ?? (baselineUsd > 0 ? savedUsd / baselineUsd * 100 : 0)
  const wastedUsd = nonnegative(diag.estimatedWastedUsd) ?? 0

  const outputTokens = Math.max(tokens(diag.outputTokensTotal), tokens(diag.thinkingTokensTotal),
    scope === 'conversation' ? performance.totalOutputTokens : 0)
  const thinkingTokens = tokens(diag.thinkingTokensTotal) || (scope === 'conversation' ? performance.totalThinkingTokens : 0)
  const outputUsd = outputTokens * outputPer1M / million
  const totalUsd = inputTotalUsd + outputUsd
  const pluginSavedTokens = tokens(savedTokens)
  const freshInputTokens = uncachedInputTokens + cacheWriteTokens
  const replayTurns = freshInputTokens > 0 && cacheReadTokens > 0
    ? Math.min(cacheReadTokens / freshInputTokens, 40) : 0
  const pluginSavedLowUsd = pluginSavedTokens * inputRate
  const pluginSavedHighUsd = pluginSavedLowUsd * (1 + replayTurns * (1 - cacheDiscountRate))
  return {
    available: totalInputAll + outputTokens > 0 || totalUsd > 0 || savedUsd > 0 || wastedUsd > 0,
    uncachedInputTokens, cacheReadTokens, cacheWriteTokens, outputTokens, thinkingTokens,
    uncachedInputUsd: split(uncached), cacheReadUsd: split(read), cacheWriteUsd: split(write),
    inputTotalUsd, outputUsd, totalUsd, savedUsd, savedPct, wastedUsd,
    pluginSavedTokens, pluginSavedLowUsd, pluginSavedHighUsd, inputPer1M, outputPer1M, pricingBasis
  }
}

export function currencyMode(value: unknown): CurrencyMode {
  return value === 'USD' || value === 'CNY' ? value : 'both'
}

function amount(value: number, symbol: string): string {
  if (!Number.isFinite(value)) return symbol + '0.00'
  const abs = Math.abs(value)
  const digits = abs > 0 && abs < .01 ? 4 : 2
  const text = abs.toFixed(digits)
  const zero = digits === 4 ? text === '0.0000' : text === '0.00'
  return (value < 0 && !zero ? '-' : '') + symbol + (zero ? '0.00' : text)
}

function range(low: number, high: number, symbol: string): string {
  const a = amount(low, symbol)
  const b = amount(Math.max(low, high), symbol)
  return a === b ? a : a + '–' + b
}

export function formatMoney(usd: number, mode: CurrencyMode, usdToCny: number): string {
  if (mode === 'USD') return amount(usd, '$')
  const cny = amount(usd * usdToCny, '¥')
  return mode === 'CNY' ? cny : amount(usd, '$') + ' · ' + cny
}

export function formatMoneyRange(lowUsd: number, highUsd: number, mode: CurrencyMode, usdToCny: number): string {
  if (mode === 'USD') return range(lowUsd, highUsd, '$')
  const cny = range(lowUsd * usdToCny, highUsd * usdToCny, '¥')
  return mode === 'CNY' ? cny : range(lowUsd, highUsd, '$') + ' · ' + cny
}
