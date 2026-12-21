import { lstat, readdir, readFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { num, row, text } from './normalize'
import type { FilterStatus, RuleAudit } from './protocol'

export async function globalFilters(root: string): Promise<FilterStatus | undefined> {
  try {
    const rules = await import(pathToFileURL(join(root, 'hooks', 'filter-rules.mjs')).href)
    if (typeof rules.inspectGlobalFilterRules !== 'function') return
    const result = row(rules.inspectGlobalFilterRules())
    return { path: text(result.path, 512), exists: result.exists === true, loaded: num(result.loadedCount),
      rejected: num(result.rejectedCount), error: text(result.error, 160) }
  } catch { return undefined }
}

export async function auditRules(root: string, workspace: string): Promise<RuleAudit> {
  if (!isAbsolute(workspace) || !(await lstat(workspace)).isDirectory()) throw new Error('Select a local workspace first')
  const file = join(root, 'scripts', 'harness-audit.mjs')
  if (await lstat(file).then(s => s.isFile(), () => false)) {
    const audit = await import(pathToFileURL(file).href)
    const report = audit.auditHarness({ workspace, workspaceOnly: true })
    return { mode: 'upstream', report: text(audit.formatHarnessAuditMarkdown(report, { maxBytes: 6144 }), 6200) }
  }
  return basicAudit(workspace)
}

// Release bundles may omit the CLI auditor. Report file sizes and duplicate
// instructions without importing workspace code or returning document contents.
async function basicAudit(workspace: string): Promise<RuleAudit> {
  const names = ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md']
  let skipped = 0
  for (const base of ['', '.agents', '.gemini', '.claude']) {
    if (base && !(await lstat(join(workspace, base)).catch(() => null))?.isDirectory()) continue
    for (const kind of ['rules', 'skills']) {
      const dir = join(workspace, base, kind)
      if (!(await lstat(dir).catch(() => null))?.isDirectory()) continue
      const entries = await readdir(dir, { withFileTypes: true })
      skipped += Math.max(0, entries.length - 64)
      for (const entry of entries.slice(0, 64)) {
        if (kind === 'skills' && entry.isDirectory()) names.push(join(base, kind, entry.name, 'SKILL.md'))
        if (kind === 'rules' && entry.isFile() && /\.md$/i.test(entry.name)) names.push(join(base, kind, entry.name))
      }
    }
  }
  const seen = new Set<string>()
  const files: string[] = []
  let repeated = 0
  for (const name of names.slice(0, 96)) {
    const path = join(workspace, name)
    const stat = await lstat(path).catch(() => null)
    if (!stat?.isFile()) continue
    if (stat.size > 128 * 1024) { skipped++; continue }
    const content = await readFile(path, 'utf8').catch(() => null)
    if (content === null) { skipped++; continue }
    let duplicates = 0
    for (const line of content.split(/\r?\n/)) {
      const rule = line.trim().replace(/\s+/g, ' ')
      if (rule.length < 32) continue
      if (seen.has(rule)) duplicates++
      else seen.add(rule)
    }
    repeated += duplicates
    files.push(name + ' · ' + stat.size + ' B · ×' + duplicates)
  }
  return { mode: 'basic', files: files.length, repeated, skipped: skipped + Math.max(0, names.length - 96),
    report: text(files.join('\n'), 4096) }
}
