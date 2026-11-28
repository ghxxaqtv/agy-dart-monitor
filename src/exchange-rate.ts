import type { ExchangeRate } from './protocol'

export type { ExchangeRate } from './protocol'

export const DEFAULT_USD_TO_CNY = 7.2
export const FX_TTL_MS = 24 * 60 * 60 * 1000

function validRate(value: unknown): value is number {
  return typeof value === 'number' && value >= 1 && value <= 100
}

export function storedExchangeRate(value: unknown): ExchangeRate | undefined {
  if (!value || typeof value !== 'object') return
  const { usdToCny, fetchedAt, source, error } = value as Partial<ExchangeRate>
  if (!validRate(usdToCny) || typeof fetchedAt !== 'number' || !Number.isFinite(fetchedAt) || fetchedAt <= 0 ||
      (source !== 'live' && source !== 'fallback')) return
  return { usdToCny, fetchedAt, source, ...(typeof error === 'string' ? { error } : {}) }
}

export function fallbackExchangeRate(error?: string): ExchangeRate {
  return { usdToCny: DEFAULT_USD_TO_CNY, fetchedAt: 0, source: 'fallback', ...(error ? { error } : {}) }
}

export async function readExchangeRate(fetchImpl: typeof fetch = fetch): Promise<ExchangeRate> {
  if (process.env.AGY_DART_DISABLE_FX_FETCH === '1') {
    return fallbackExchangeRate('Exchange rate fetch disabled in check mode')
  }
  let error = ''
  for (const url of [
    'https://api.frankfurter.dev/v1/latest?base=USD&symbols=CNY',
    'https://open.er-api.com/v6/latest/USD'
  ]) {
    try {
      const response = await fetchImpl(url, { signal: AbortSignal.timeout(5000) })
      if (!response.ok) throw new Error('Exchange rate request failed (HTTP ' + response.status + ')')
      const data = await response.json()
      const rate: unknown = data?.rates?.CNY
      if (!validRate(rate)) throw new Error('Invalid USD to CNY rate')
      return { usdToCny: Math.round(rate * 10_000) / 10_000, fetchedAt: Date.now(), source: 'live' }
    } catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause)
    }
  }
  return fallbackExchangeRate(error)
}
