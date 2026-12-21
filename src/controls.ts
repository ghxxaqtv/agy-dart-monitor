import type { Bridge } from './agy-dart-bridge'
import { row, type Row } from './normalize'
import { alertEvents, channels, type ExemptionChange, type RemoteRequest, type RemoteSettings } from './protocol'

export function exemptionBody(input: ExemptionChange): Row {
  const { action } = input
  if (action === 'reset') return { action }
  if (action === 'toggleCategory' && typeof input.enabled === 'boolean' &&
      ['images', 'documents', 'code', 'models3d', 'music', 'video', 'archives'].includes(input.category)) {
    return { action, category: input.category, enabled: input.enabled }
  }
  if ((action === 'add' || action === 'remove') && typeof input.ext === 'string') {
    const ext = input.ext.trim().toLowerCase().replace(/^\.?/, '.')
    if (/^\.[a-z0-9][a-z0-9._+-]{0,31}$/.test(ext)) return { action, ext }
  }
  throw new Error('Invalid exemption category or extension')
}

function remoteBody(input: RemoteRequest): Row {
  const { action } = input
  if (action === 'get' || action === 'test') return { action }
  if (input.action !== 'save' || !channels.includes(input.channel) || typeof input.enabled !== 'boolean' ||
      !Array.isArray(input.events) || input.events.length > alertEvents.length ||
      !input.events.every(event => alertEvents.includes(event))) throw new Error('Invalid notification settings')
  const body: Row = { action, channel: input.channel, enabled: input.enabled, events: input.events }
  if (input.clear === true) return { ...body, enabled: false, clearUrl: true, clearTarget: true, clearToken: true }
  const limits = { url: 512, token: 256, target: 128 }
  for (const key of ['url', 'token', 'target'] as const) {
    const value = input[key]
    if (value === undefined || value === '') continue
    if (typeof value !== 'string' || value.length > limits[key] || /[\x00-\x1f\x7f]/.test(value)) {
      throw new Error('Invalid notification field')
    }
    if (value.trim()) body[key] = value.trim()
  }
  return body
}

export async function remoteNotify(source: Bridge, input: RemoteRequest): Promise<RemoteSettings> {
  const body = remoteBody(input)
  // Keep credentials, previews and raw delivery errors out of the panel and logs.
  const request = async (payload: Row) => {
    const response = await source.request('remote-notify', payload).catch(() => null)
    const cfg = row(response?.remoteNotify)
    if (!response || response.ok === false || !channels.some(c => c === cfg.channel)) {
      throw new Error('Remote notification request failed')
    }
    return cfg
  }
  if (input.action === 'save' && (await request({ action: 'get' })).envLocked === true) {
    throw new Error('Notification settings are managed by the environment')
  }
  const cfg = await request(body)
  const events = cfg.events
  return {
    channel: channels.find(c => c === cfg.channel)!, enabled: cfg.enabled === true,
    events: alertEvents.filter(e => Array.isArray(events) && events.includes(e)),
    envLocked: cfg.envLocked === true, configured: cfg.configured === true,
    hasUrl: cfg.hasUrl === true, hasToken: cfg.hasToken === true, hasTarget: cfg.hasTarget === true
  }
}
