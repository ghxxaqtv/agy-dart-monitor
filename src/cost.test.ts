import { assert, test } from 'orca/testing'
import { computeCost, currencyMode, formatMoney, formatMoneyRange } from './cost'
import { DEFAULT_USD_TO_CNY, fallbackExchangeRate, readExchangeRate, storedExchangeRate } from './exchange-rate'
import { emptyCost, emptyPerformance } from './normalize'

const near = (actual: number, expected: number) => assert.ok(Math.abs(actual - expected) < 1e-10, actual + ' ≈ ' + expected)

test('matches reference prices, cache discounts and write multipliers for supported models', () => {
  const cases = [
    ['claude-fable-5.2', 8, 40, .975, 1.25], ['claude-opus-5.5', 4, 20, .95, 1.25],
    ['orchestrator-opus-5.5', 4, 20, .95, 1.25], ['claude-opus-5', 5, 25, .9, 1.25],
    ['claude-opus-4.7', 5, 25, .9, 1.25], ['claude-opus-4.8', 5, 25, .9, 1.25],
    ['claude-sonnet-5.5', 2, 10, .95, 1.25], ['claude-haiku-5.5', .1, .5, .9, 1.25],
    ['claude-opus-4-5', 5, 25, .9, 1.25], ['claude_opus_4_5_thinking', 5, 25, .9, 1.25], ['claude-4.6-opus', 5, 25, .9, 1.25],
    ['claude-opus-4', 15, 75, .9, 1.25], ['claude-haiku-4.5', 1, 5, .9, 1.25],
    ['Claude Sonnet', 3, 15, .9, 1.25], ['claude-1m', 3, 15, .9, 1.25],
    ['gemini-4-flash', .3, 2.5, .9, 1], ['gemini-4-carbon', 4, 20, .95, 1],
    ['models/argon.2', 4, 20, .95, 1], ['Gemini 4 Neon (High)', 3, 15, .95, 1], ['hydrogen', 1.5, 7.5, .95, 1],
    ['gemini-4_512k', 2, 12, .95, 1], ['gemini-3.5', 2, 12, .9, 1],
    ['gemini-pro-orchestrator', 4, 20, .95, 1], ['gemini-flash-worker-agy', 1.5, 7.5, .95, 1],
    ['helix', .3, 2.5, .95, 1], ['gemini-3.6-flash-low', .3, 2.5, .9, 1],
    ['gemini-3.6-flash', .75, 3.75, .9, 1], ['gemini-3.7-flash', .75, 3.75, .9, 1],
    ['gemini-3.8-flash', .75, 3.75, .9, 1], ['gemini-3.5-flash', 1.5, 9, .9, 1],
    ['gemini-3.5-flash-lite', .3, 2.5, .9, 1], ['gemini-2.5-flash-lite', .1, .4, .9, 1],
    ['gemini-2.5-flash', .3, 2.5, .9, 1], ['gpt-5.4', 2.5, 15, .9, 1],
    ['gemini-2.5-pro', 1.25, 10, .75, 1], ['gemini-2', 1.25, 10, .75, 1],
    ['gemini-1.5', 1.25, 10, .75, 1], ['gemini-pro', 2, 12, .9, 1],
    ['gpt-5_mini', 1.25, 10, .9, 1], ['gpt-4.1-mini', 2, 8, .75, 1],
    ['gpt-4o', 2.5, 10, .5, 1], ['openai/o1', 2, 8, .75, 1], ['o3-mini', 2, 8, .75, 1],
    ['openai-o4', 2, 8, .75, 1], ['deepseek-v3', .28, .42, .9, 1],
    ['qwen-coder', .8, 2.4, .8, 1], ['qwen3', .8, 2.4, .8, 1], ['qwen-256k', .8, 2.4, .8, 1],
    ['qwen', .4, 1.2, .8, 1], ['unknown', 2.5, 10, .9, 1]
  ] as const
  for (const [currentModel, input, output, discount, write] of cases) {
    const cost = computeCost({
      currentModel, uncachedInputTokensTotal: 1e6, cachedTokensTotal: 1e6, cacheCreationTokensTotal: 1e6, outputTokensTotal: 1e6
    }, 'conversation', emptyPerformance)
    near(cost.uncachedInputUsd, input)
    near(cost.cacheReadUsd, input * (1 - discount))
    near(cost.cacheWriteUsd, input * write)
    near(cost.outputUsd, output)
    near(cost.savedUsd, input * 3 - cost.inputTotalUsd)
    near(cost.savedPct, cost.savedUsd / (input * 3) * 100)
    assert.equal(cost.pricingBasis, currentModel === 'unknown' ? 'fallback' : 'model')
  }
})

test('scales input components to authoritative upstream cost and counts inclusive output once', () => {
  const diag = {
    currentModel: 'claude-opus-4-6', modelProfile: { inputPer1M: 10, cacheWriteMultiplier: 2, cacheDiscountRate: .8 },
    inputPricePer1M: 8, uncachedInputTokensTotal: 1e6, cachedTokensTotal: 1e6, cacheCreationTokensTotal: 1e6,
    estimatedInputCostUsd: 12.8, estimatedSavedUsd: -1, estimatedCostSavingsPct: -7, estimatedWastedUsd: .3,
    outputTokensTotal: 300, thinkingTokensTotal: 500
  }
  const perf = { totalOutputTokens: 600, totalThinkingTokens: 120 }
  const cost = computeCost(diag, 'conversation', perf)
  assert.equal(cost.inputPer1M, 8)
  near(cost.uncachedInputUsd, 4)
  near(cost.cacheReadUsd, .8)
  near(cost.cacheWriteUsd, 8)
  near(cost.totalUsd, 12.815)
  near(cost.thinkingUsd, .0125)
  near(cost.thinkingCostSharePct, .0125 / 12.815 * 100)
  assert.equal(cost.thinkingTokens, 500)
  assert.equal(cost.outputTokens, 600)
  assert.equal(cost.savedUsd, -1)
  assert.equal(cost.savedPct, -7)
  assert.equal(cost.wastedUsd, .3)
  assert.equal(computeCost({ ...diag, estimatedInputCostUsd: 0 }, 'conversation', perf).cacheWriteUsd, 0)
  assert.equal(computeCost({ ...diag, estimatedInputCostUsd: NaN }, 'conversation', perf).cacheWriteUsd, 16)
  assert.equal(computeCost({ ...diag, inputPricePer1M: undefined }, 'conversation', perf).inputPer1M, 10)
  assert.equal(computeCost({}, 'conversation', perf).thinkingTokens, 120)
  assert.equal(computeCost(diag, 'app', perf).outputTokens, 500)
  assert.deepEqual(computeCost({}, 'global', perf), emptyCost)
  for (const field of ['estimatedInputCostUsd', 'estimatedSavedUsd', 'estimatedWastedUsd']) {
    assert.ok(computeCost({ [field]: 1 }, 'conversation', emptyPerformance).available)
  }
})

test('flags high reasoning only for conversations meeting both thinking thresholds', () => {
  const diag = { currentModel: 'claude-opus-5.5', thinkingTokensTotal: 30_000, outputTokensTotal: 50_000 }
  const cost = computeCost(diag, 'conversation', emptyPerformance)
  assert.equal(cost.totalUsd, 1)
  assert.equal(cost.thinkingUsd, .6)
  assert.equal(cost.thinkingCostSharePct, 60)
  assert.equal(cost.thinkingBurn, true)
  for (const override of [{ thinkingTokensTotal: 29_999, outputTokensTotal: 29_999 }, { outputTokensTotal: 50_001 },
    { estimatedInputCostUsd: .01 }, { currentModel: 'claude-sonnet' }, { currentModel: 'claude-opus-5.5 (low)' },
    { currentModel: 'thinking/medium' }, { currentModel: 'o3-med' }, { currentModel: 'fable_minimal' }]) {
    assert.equal(computeCost({ ...diag, ...override }, 'conversation', emptyPerformance).thinkingBurn, false)
  }
  for (const scope of ['app', 'global'] as const) {
    assert.equal(computeCost(diag, scope, emptyPerformance).thinkingBurn, false)
  }
  for (const currentModel of ['model-high', 'gpt-5.4 (xhigh)', 'thinking', 'openai/o4', 'deepseek-r1',
    'claude-fable-5.2', 'Gemini 4 Argon', 'orchestrator.neon']) {
    assert.equal(computeCost({ ...diag, currentModel, outputTokensTotal: 30_000 }, 'conversation', emptyPerformance).thinkingBurn, true, currentModel)
  }
  assert.equal(emptyCost.thinkingCostSharePct, 0)
})

test('infers blended pricing for app and global scopes with aggregate baseline data', () => {
  const diag = { cachedTokensTotal: 750_000, uncachedInputTokensTotal: 250_000, cacheWriteMultiplier: 2,
    estimatedInputCostUsd: 1, estimatedSavedUsd: 1.345, outputTokensTotal: 1e6 }
  for (const scope of ['app', 'global'] as const) {
    const cost = computeCost(diag, scope, emptyPerformance)
    assert.equal(cost.pricingBasis, 'estimated')
    near(cost.inputPer1M, 2.345)
    near(cost.outputUsd, 11.73)
    near(cost.cacheReadUsd + cost.uncachedInputUsd, 1)
    near(cost.totalUsd, 12.73)
  }
  assert.equal(computeCost(diag, 'conversation', emptyPerformance).pricingBasis, 'fallback')
  assert.equal(computeCost({ ...diag, estimatedSavedUsd: undefined }, 'app', emptyPerformance).pricingBasis, 'fallback')
  assert.equal(computeCost({ ...diag, estimatedSavedUsd: -1 }, 'app', emptyPerformance).pricingBasis, 'fallback')
  assert.equal(computeCost({ ...diag, modelProfile: { id: 'openai-o-200k' } }, 'global', emptyPerformance).outputUsd, 8)
  assert.equal(computeCost({ currentModel: 'custom-gateway', modelProfile: { id: 'gemini-4-512k' }, outputTokensTotal: 1e6 },
    'conversation', emptyPerformance).outputUsd, 12)
})

test('formats USD and CNY amounts and recognizes supported display modes', () => {
  assert.equal(currencyMode(null), 'USD')
  assert.equal(currencyMode('both'), 'USD')
  assert.equal(currencyMode('usd'), 'USD')
  assert.equal(currencyMode('USD'), 'USD')
  assert.equal(currencyMode('CNY'), 'CNY')
  assert.equal(formatMoney(0, 'USD', 7.2), '$0.00')
  assert.equal(formatMoney(-1e-6, 'CNY', 7.2), '¥0.00')
  assert.equal(formatMoney(1e-6, 'USD', 7.2), '$0.00')
  assert.equal(formatMoney(NaN, 'USD', 7.2), '$0.00')
  assert.equal(formatMoney(.42, 'USD', 7.2), '$0.42')
  assert.equal(formatMoney(.42, 'CNY', 7.2), '¥3.02')
  assert.equal(formatMoney(.0024, 'USD', 7.2), '$0.0024')
  assert.equal(formatMoney(.001, 'CNY', 7.2), '¥0.0072')
  assert.equal(formatMoney(-.02, 'USD', 7.2), '-$0.02')
  assert.equal(formatMoney(-.02, 'CNY', 7.2), '-¥0.14')
  assert.equal(formatMoneyRange(.27, .67, 'USD', 7.2), '$0.27–$0.67')
  assert.equal(formatMoneyRange(.27, .67, 'CNY', 7.2), '¥1.94–¥4.82')
  assert.equal(formatMoneyRange(.27, .27, 'USD', 7.2), '$0.27')
  assert.equal(formatMoneyRange(.27, .27, 'CNY', 7.2), '¥1.94')
  assert.equal(formatMoneyRange(.421, .424, 'USD', 7.2), '$0.42')
})

test('estimates plugin savings from single uncached ingest to capped multi-turn cache replay', () => {
  const cost = computeCost({
    currentModel: 'Gemini 4 Neon (High)', uncachedInputTokensTotal: 337_618, cachedTokensTotal: 10_188_400
  }, 'conversation', emptyPerformance, 88_969)
  assert.equal(cost.pluginSavedTokens, 88_969)
  near(cost.pluginSavedLowUsd, 88_969 * 3 / 1e6)
  near(cost.pluginSavedHighUsd, cost.pluginSavedLowUsd * (1 + (10_188_400 / 337_618) * .05))
  const singleTurn = computeCost({ currentModel: 'claude-sonnet', uncachedInputTokensTotal: 10_000 },
    'conversation', emptyPerformance, 50_000)
  near(singleTurn.pluginSavedLowUsd, .15)
  near(singleTurn.pluginSavedHighUsd, .15)
  const capped = computeCost({ currentModel: 'claude-sonnet', uncachedInputTokensTotal: 100, cachedTokensTotal: 100_000 },
    'conversation', emptyPerformance, 100_000)
  near(capped.pluginSavedLowUsd, .3)
  near(capped.pluginSavedHighUsd, .3 * (1 + 40 * .1))
  const idle = computeCost({}, 'conversation', emptyPerformance, 6000)
  assert.equal(idle.available, false)
  assert.equal(idle.pluginSavedTokens, 6000)
})

test('validates stored rates and tries primary then backup with isolated fetch stubs', async () => {
  const saved = { usdToCny: 7.1235, fetchedAt: Date.now(), source: 'live' } as const
  assert.deepEqual(storedExchangeRate(saved), saved)
  for (const value of [null, {}, { ...saved, usdToCny: NaN }, { ...saved, usdToCny: '7' },
    { ...saved, usdToCny: .99 }, { ...saved, usdToCny: 101 }, { ...saved, fetchedAt: 0 }, { ...saved, fetchedAt: Infinity }]) {
    assert.equal(storedExchangeRate(value), undefined)
  }
  const envKey = 'AGY_DART_DISABLE_FX_FETCH'
  const previous = process.env[envKey]
  const urls: string[] = []
  const fetchRates = (results: Response[]): typeof fetch => async (url, options) => {
    urls.push(String(url))
    assert.ok(options?.signal instanceof AbortSignal)
    assert.equal(options?.method ?? 'GET', 'GET')
    assert.equal(options?.body, undefined)
    assert.equal(options?.headers, undefined)
    return results.shift() ?? new Response(null, { status: 500 })
  }
  try {
    delete process.env[envKey]
    const live = await readExchangeRate(fetchRates([Response.json({ rates: { CNY: 7.123456 } })]))
    assert.equal(live.usdToCny, 7.1235)
    assert.equal(live.source, 'live')
    assert.ok(live.fetchedAt >= saved.fetchedAt)
    const primary = 'https://api.frankfurter.dev/v1/latest?base=USD&symbols=CNY'
    const backup = 'https://open.er-api.com/v6/latest/USD'
    assert.deepEqual(urls.splice(0), [primary])
    const recovered = await readExchangeRate(fetchRates([new Response(null, { status: 503 }), Response.json({ rates: { CNY: 8 } })]))
    assert.equal(recovered.usdToCny, 8)
    assert.equal(recovered.source, 'live')
    assert.deepEqual(urls.splice(0), [primary, backup])
    const invalid = await readExchangeRate(fetchRates([Response.json({ rates: { CNY: '7' } }), Response.json({ rates: { CNY: 150 } })]))
    assert.deepEqual(invalid, fallbackExchangeRate('Invalid USD to CNY rate'))
    assert.equal(invalid.usdToCny, DEFAULT_USD_TO_CNY)
    assert.deepEqual(urls.splice(0), [primary, backup])
    process.env[envKey] = '1'
    assert.deepEqual(await readExchangeRate(fetchRates([])), fallbackExchangeRate('Exchange rate fetch disabled in check mode'))
    assert.deepEqual(urls, [])
  } finally {
    if (previous === undefined) delete process.env[envKey]
    else process.env[envKey] = previous
  }
})

test('adopts valid upstream cross-model thinkingCostSharePct and validates fallbacks', () => {
  const base = {
    currentModel: 'claude-opus-5.5',
    estimatedInputCostUsd: 2,
    thinkingTokensTotal: 30_000,
    outputTokensTotal: 40_000
  }
  const crossModel = computeCost({ ...base, thinkingCostSharePct: 65.4 }, 'conversation', emptyPerformance)
  assert.equal(crossModel.thinkingCostSharePct, 65.4)
  assert.equal(crossModel.thinkingBurn, true)

  const localFallback = computeCost({ ...base, thinkingCostSharePct: 105 }, 'conversation', emptyPerformance)
  near(localFallback.thinkingCostSharePct, .6 / 2.8 * 100)
  assert.equal(localFallback.thinkingBurn, false)

  const perfOnly = computeCost({ thinkingCostSharePct: 0 }, 'conversation', { totalOutputTokens: 100, totalThinkingTokens: 50 })
  assert.equal(perfOnly.thinkingCostSharePct, 50)
})
