
import { access, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, relative, resolve, isAbsolute } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Scope } from './protocol'
import { conversation, num, row, rows, text, type Row } from './normalize'

type Route = (input: Row) => unknown
type Sidecar = {
  registerSidecarRoutes(
    app: { config: Row; api(path: string, route: Route): void },
    options?: { safetyAuditOptions?: { disableDesktopNotify?: boolean; persistState?: boolean } }
  ): void
  getWatchdogMonitor?(options: { notifyFn: () => { ok: boolean } }): unknown
  closeRuntimeStore?(): void
  stopWatchdogMonitor?(): void
}
export type Bridge = {
  version: string
  request(route: string, input?: Row): Promise<Row>
  listSources(scope: Scope, stats: Row): Promise<Row[]>
  close(): void | Promise<void>
}
export type BridgeFactory = (pluginPath: string) => Promise<Bridge>

export function pluginRoot(configured: unknown): string {
  const path = typeof configured === 'string' ? configured.trim() : ''
  if (!path) return join(homedir(), '.gemini', 'config', 'plugins', 'agy-dart')
  return /^~[/\\]/.test(path) ? resolve(homedir(), path.slice(2)) : resolve(path)
}

export function bindRoutes(server: Sidecar, persistState = true): Bridge['request'] {
  const routes = new Map<string, Route>()
  server.registerSidecarRoutes({
    config: {},
    api: (path, route) => routes.set(path, route)
  }, { safetyAuditOptions: { disableDesktopNotify: true, persistState } })
  return async (route, input = {}) => {
    const handler = routes.get('/api/' + route)
    if (!handler) throw new Error('agy-dart is missing /api/' + route)
    const result = row(await handler(input))
    if (result.ok === false) throw new Error(text(result.error, 500) || 'agy-dart rejected ' + route)
    return result
  }
}

export async function openBridge(pluginPath: string, persistSafetyState = true): Promise<Bridge> {
  const filename = join(pluginPath, 'sidecars', 'dashboard', 'server.mjs')
  await access(filename)
  const server: Sidecar = await import(pathToFileURL(filename).href)
  const close = () => {
    try { server.stopWatchdogMonitor?.() }
    finally { server.closeRuntimeStore?.() }
  }
  try {
    const request = bindRoutes(server, persistSafetyState)
    // The upstream sidecar owns OS notifications and keepalive delivery.
    server.getWatchdogMonitor?.({ notifyFn: () => ({ ok: false }) })
    const version = await readFile(join(pluginPath, 'package.json'), 'utf8')
      .then(data => text(row(JSON.parse(data)).version)).catch(() => '')
    let dbPath = ''

    return {
      version, request, close,
      async listSources(scope, stats) {
        if (num(stats.sourcesCount) <= 0) return []
        dbPath ||= text((await request('doctor')).dbPath, 4096)
        if (!dbPath) return []

        // agy-dart 1.9.4 exposes chunks by source ID and has no source-list route.
        const { DatabaseSync } = await import('node:sqlite')
        const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1000 })
        try {
          const suffix = 'ORDER BY created_ts DESC, id LIMIT 25'
          const select = 'SELECT id, label, bytes_total, chunk_count FROM sources'
          if (scope === 'global') return db.prepare(select + ' ' + suffix).all()
          if (scope === 'app') {
            return db.prepare(select + ' WHERE created_ts >= ? ' + suffix).all(num(stats.appStartTime))
          }
          return db.prepare(select + ' WHERE session_id = ? OR origin_session_id = ? ' + suffix)
            .all(text(stats.sessionId), text(stats.conversationId))
        } finally {
          db.close()
        }
      }
    }
  } catch (error) {
    close()
    throw error
  }
}

export function scopeOf(scope: unknown): Scope {
  return scope === 'app' || scope === 'global' ? scope : 'conversation'
}

export function sidecarTarget(scope: Scope, conversationId: string, cwd: string): Row {
  return {
    scope: scope === 'global' ? 'lifetime' : scope,
    ...(conversationId ? { conversationId, conversationConfirmed: true } : {}),
    ...(cwd ? { cwd } : {})
  }
}

export function workspaceConversation(watchdog: Row, cwd: string): string {
  if (!cwd) return ''
  const current = row(watchdog.current)
  const sessions = [current, ...rows(watchdog.sessions, 40)]
  for (const session of sessions) {
    if (session.isSubagent === true || typeof session.cwd !== 'string' || !session.cwd) continue
    const delta = relative(cwd, session.cwd)
    if (!delta || (!delta.startsWith('..') && !isAbsolute(delta))) return conversation(session.conversationId)
  }
  return ''
}
