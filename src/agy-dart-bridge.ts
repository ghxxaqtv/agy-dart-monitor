
import { access, readFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, join, parse, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Scope } from './protocol'
import { conversation, num, row, rows, text, type Row } from './normalize'

type Route = (input: Row) => unknown
type Watchdog = {
  remoteDispatcher?: { send(alert: Row, options: Row): Promise<Row> }
}
type Sidecar = {
  registerSidecarRoutes(
    app: { config: Row; api(path: string, route: Route): void },
    options?: { safetyAuditOptions?: { disableDesktopNotify?: boolean; disableRemoteNotify?: boolean; persistState?: boolean } }
  ): void
  getWatchdogMonitor?(options: { notifyFn: () => { ok: boolean }; remoteNotifyFn?: (event?: Row) => Row | Promise<Row> }): Watchdog | undefined
  runAutoUpdateCycle?(options?: Row): Promise<Row>
  closeRuntimeStore?(): void
  stopWatchdogMonitor?(): void
}
export type Bridge = {
  version: string
  routeVersion?: string
  remoteSupported?: boolean
  request(route: string, input?: Row): Promise<Row>
  requestRaw?(route: string, input?: Row): Promise<Row>
  runAutoUpdateCycle?(): Promise<Row>
  refreshVersion?(): Promise<string>
  listSources(scope: Scope, stats: Row): Promise<Row[]>
  close(): void | Promise<void>
}
export type BridgeFactory = (pluginPath: string) => Promise<Bridge>

export function pluginRoot(configured: unknown): string {
  const path = typeof configured === 'string' ? configured.trim() : ''
  if (!path) return join(homedir(), '.gemini', 'config', 'plugins', 'agy-dart')
  return /^~[/\\]/.test(path) ? resolve(homedir(), path.slice(2)) : resolve(path)
}

export function bindRawRoutes(server: Sidecar, persistState = true): Bridge['request'] {
  const routes = new Map<string, Route>()
  server.registerSidecarRoutes({
    config: {},
    api: (path, route) => routes.set(path, route)
  }, { safetyAuditOptions: { disableDesktopNotify: true, disableRemoteNotify: true, persistState } })
  return async (route, input = {}) => {
    const handler = routes.get('/api/' + route)
    if (!handler) throw new Error('agy-dart is missing /api/' + route)
    return row(await handler(input))
  }
}

export function bindRoutes(server: Sidecar, persistState = true): Bridge['request'] {
  const requestRaw = bindRawRoutes(server, persistState)
  return async (route, input = {}) => {
    const result = await requestRaw(route, input)
    if (result.ok === false) throw new Error(text(result.error, 500) || text(result.reason, 120) || 'agy-dart rejected ' + route)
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
    const requestRaw = bindRawRoutes(server, persistSafetyState)
    const request: Bridge['request'] = async (route, input = {}) => {
      const result = await requestRaw(route, input)
      if (result.ok === false) throw new Error(text(result.error, 500) || text(result.reason, 120) || 'agy-dart rejected ' + route)
      return result
    }
    // The upstream sidecar owns OS notifications, remote push alerts, and keepalive delivery.
    const monitor: Watchdog | undefined = server.getWatchdogMonitor?.({
      notifyFn: () => ({ ok: false }),
      remoteNotifyFn(event) {
        // Route only the explicit test through upstream's validated delivery path.
        if (event?.isTest !== true || event.eventType !== 'test') return { ok: false }
        const { config, isTest, ...alert } = event
        return monitor?.remoteDispatcher?.send(alert, { config, isTest }) ?? { ok: false }
      }
    })
    const readPackageVersion = () => readFile(join(pluginPath, 'package.json'), 'utf8')
      .then(data => text(row(JSON.parse(data)).version)).catch(() => '')
    let currentVersion = await readPackageVersion()
    let dbPath = ''

    return {
      get version() { return currentVersion },
      // An in-place update changes the installed version while these handlers remain loaded.
      routeVersion: currentVersion,
      remoteSupported: typeof monitor?.remoteDispatcher?.send === 'function',
      request, requestRaw, close,
      runAutoUpdateCycle: server.runAutoUpdateCycle ? async () => row(await server.runAutoUpdateCycle?.()) : undefined,
      async refreshVersion() {
        const next = await readPackageVersion()
        if (next) currentVersion = next
        return currentVersion
      },
      async listSources(scope, stats) {
        if (num(stats.sourcesCount) <= 0) return []
        dbPath ||= text((await request('doctor')).dbPath, 4096)
        if (!dbPath) return []

        // agy-dart 1.9.4 exposes chunks by source ID and has no source-list route.
        const { DatabaseSync } = await import('node:sqlite')
        const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1000 })
        try {
          const suffix = 'ORDER BY created_ts DESC, id LIMIT 25'
          const select = 'SELECT id, label, kind, bytes_total, chunk_count FROM sources'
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

export function sidecarTarget(scope: Scope, conversationId: string, cwd: string, unbound = false): Row {
  return {
    scope: scope === 'global' ? 'lifetime' : scope,
    ...(conversationId ? { conversationId, conversationConfirmed: true }
      : unbound && scope === 'conversation' ? { fromSidecarHost: true } : {}),
    ...(cwd ? { cwd } : {})
  }
}

export function supportsCompactDb(version: string): boolean {
  const match = version.trim().replace(/^v/i, '').match(/^(\d+)\.(\d+)/)
  if (!match) return false
  const major = Number(match[1])
  const minor = Number(match[2])
  return major > 1 || (major === 1 && minor >= 10)
}

function supportsSemverAtLeast(version: string, minMajor: number, minMinor: number, minPatch: number): boolean {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(-[\w.-]+)?(?:\+[\w.-]+)?$/i.exec(version.trim())
  if (!match) return false
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  const prerelease = match[4]
  if (major !== minMajor) return major > minMajor
  if (minor !== minMinor) return minor > minMinor
  return patch > minPatch || (patch === minPatch && !prerelease)
}

export function supportsUpdateSource(version: string): boolean {
  return supportsSemverAtLeast(version, 1, 14, 0)
}

export function supportsHandoffPrompt(version: string): boolean {
  return supportsSemverAtLeast(version, 1, 21, 1)
}

function isShallowRoot(dir: string): boolean {
  const resolved = resolve(dir)
  if (parse(resolved).root === resolved) return true
  const norm = (value: string) => process.platform === 'win32' ? resolve(value).toLowerCase() : resolve(value)
  const target = norm(resolved)
  return target === norm(homedir()) || target === norm(tmpdir())
}

export function workspaceCwdMatch(workspaceCwd: string, sessionCwd: string): 'direct' | 'parent' | 'none' {
  if (!workspaceCwd || !sessionCwd.trim()) return 'none'
  const delta = relative(workspaceCwd, sessionCwd)
  if (!delta || (!delta.startsWith('..') && !isAbsolute(delta))) return 'direct'
  if (isShallowRoot(sessionCwd)) return 'none'
  const up = relative(sessionCwd, workspaceCwd)
  if (up && !up.startsWith('..') && !isAbsolute(up)) return 'parent'
  return 'none'
}

function sessionActivityTs(session: Row): number {
  return num(session.lastActivityTs) || num(session.updatedAt) || num(session.lastUserTurnTs)
}

export function workspaceConversation(watchdog: Row, cwd: string): string {
  if (!cwd) return ''
  const current = row(watchdog.current)
  const seen = new Set<string>()
  const sessions: { id: string; match: 'direct' | 'parent'; activityTs: number; index: number }[] = []
  const candidates = [current, ...rows(watchdog.sessions, 40)]
  for (let index = 0; index < candidates.length; index++) {
    const s = candidates[index]
    if (s.isSubagent === true || typeof s.cwd !== 'string' || !s.cwd.trim()) continue
    const id = conversation(s.conversationId)
    if (!id || seen.has(id)) continue
    seen.add(id)
    const match = workspaceCwdMatch(cwd, s.cwd)
    if (match === 'none') continue
    sessions.push({ id, match, activityTs: sessionActivityTs(s), index })
  }
  sessions.sort((a, b) =>
    Number(a.match !== 'direct') - Number(b.match !== 'direct') ||
    b.activityTs - a.activityTs ||
    a.index - b.index
  )
  return sessions[0]?.id ?? ''
}
