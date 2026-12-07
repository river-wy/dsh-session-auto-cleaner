/**
 * Host half of dsh-session-auto-cleaner.
 *
 * Pure script-driven two-stage session cleanup for DeepSeek Harness (no LLM calls):
 * 1. Soft-delete (move to trash) inactive sessions after N natural days (midnight boundary).
 * 2. Permanently purge archived sessions and trashed sessions after N natural days.
 * 3. Scheduled daily at local 00:00:00, with startup catch-up if midnight was missed.
 * 4. Full manual delete, restore, purge, dry-run preview, and config API.
 */
import { promises as fsp } from 'node:fs'
import { join, resolve, sep, basename, dirname, relative } from 'node:path'
import { homedir } from 'node:os'
import { randomBytes } from 'node:crypto'

export const name = 'dsh-session-auto-cleaner'
export const inject = ['connection']

const ROUTE = '/api/session-auto-cleaner'
const MAX_REQUEST_BYTES = 64 * 1024
const ID_PATTERN = /^session-[0-9A-Za-z._-]{1,120}$/u
const MAX_SCAN_ENTRIES = 4000
const MS_PER_DAY = 24 * 60 * 60 * 1000

export const DEFAULT_CONFIG = Object.freeze({
  autoSoftDeleteEnabled: true,
  inactiveDays: 7,
  autoPurgeArchivedEnabled: true,
  archivePurgeDays: 7,
  autoPurgeTrashEnabled: true,
  trashPurgeDays: 7,
  skipPinned: true,
})

const deletions = new Map()
let cleanupInFlight = null

// ---------------------------------------------------------------------------
// Natural-day & midnight helpers (local timezone)
// ---------------------------------------------------------------------------

export function startOfLocalDay(input = Date.now()) {
  const d = input instanceof Date ? input : new Date(input)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
}

export function localDateKey(input = Date.now()) {
  const d = input instanceof Date ? input : new Date(input)
  const y = String(d.getFullYear())
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

export function parseLocalDateKey(key) {
  if (typeof key !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(key)) return NaN
  const [y, m, d] = key.split('-').map(Number)
  return new Date(y, m - 1, d).getTime()
}

/**
 * Natural days elapsed between `fromMs` and `toMs` using local midnight boundaries.
 * Any partial day on `fromMs` counts as day 1 once midnight passes.
 */
export function naturalDaysBetween(fromMs, toMs = Date.now()) {
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) return 0
  return Math.round((startOfLocalDay(toMs) - startOfLocalDay(fromMs)) / MS_PER_DAY)
}

export function msUntilNextMidnight(now = new Date()) {
  const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 0, 500)
  return Math.max(1000, next.getTime() - now.getTime())
}

// ---------------------------------------------------------------------------
// Path & filesystem helpers
// ---------------------------------------------------------------------------

function expandHomePath(value) {
  if (value === '~') return homedir()
  if (value.startsWith('~/') || value.startsWith('~\\')) return join(homedir(), value.slice(2))
  return value
}

export function harnessHome() {
  const configured = process.env.DSH_HOME
  if (typeof configured === 'string' && configured.trim().length > 0) {
    return resolve(expandHomePath(configured.trim()))
  }
  return join(homedir(), '.dsh')
}

export function createPaths(home = harnessHome()) {
  const dataRoot = join(home, 'plugin-data', 'session-auto-cleaner')
  return {
    home,
    sessionsRoot: join(home, 'sessions'),
    cacheRoot: join(home, 'storages', 'session_projcache', 'sessions'),
    dataRoot,
    trashRoot: join(dataRoot, 'trash'),
    configFile: join(dataRoot, 'config.json'),
    stateFile: join(dataRoot, 'state.json'),
  }
}

function containedIn(root, candidate) {
  const base = resolve(root)
  const target = resolve(candidate)
  return target === base || target.startsWith(base.endsWith(sep) ? base : base + sep)
}

function assertInside(root, candidate, what) {
  if (!containedIn(root, candidate)) throw new Error(`${what} escapes its root: ${candidate}`)
  return candidate
}

function relativeInside(root, candidate) {
  const base = resolve(root)
  const target = resolve(candidate)
  if (target === base || !target.startsWith(base + sep)) return undefined
  return relative(base, target)
}

function resolveStoredPath(rel, absolute, root) {
  if (typeof rel === 'string' && rel.length > 0) {
    const candidate = resolve(root, rel)
    if (containedIn(root, candidate)) return candidate
  }
  if (typeof absolute === 'string' && absolute.length > 0 && containedIn(root, absolute)) return absolute
  return undefined
}

const exists = (file) => fsp.lstat(file).then(() => true, () => false)

async function writeJsonAtomic(file, value) {
  await fsp.mkdir(dirname(file), { recursive: true, mode: 0o700 })
  const temp = `${file}.${process.pid}.${Date.now()}.${randomBytes(3).toString('hex')}.tmp`
  await fsp.writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  await fsp.rename(temp, file)
}

async function readJsonSafe(file, fallback) {
  try {
    const raw = await fsp.readFile(file, 'utf8')
    return JSON.parse(raw)
  } catch {
    return fallback
  }
}

function stamp(date = new Date()) {
  return date.toISOString().replace(/[:.]/gu, '-').replace('T', '_').slice(0, 19)
}

function fileErrorCode(error) {
  const code = error?.code
  if (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') return 'file-busy'
  if (code === 'EXDEV') return 'cross-device'
  if (code === 'ENOENT') return 'gone'
  return 'io'
}

async function directoryStats(dir, budget = { files: MAX_SCAN_ENTRIES }, depth = 0) {
  if (budget.files <= 0 || depth > 4) return { bytes: 0, latestMtimeMs: 0 }
  let bytes = 0
  let latestMtimeMs = 0
  let entries
  try {
    const dirInfo = await fsp.stat(dir)
    latestMtimeMs = dirInfo.mtimeMs
    entries = await fsp.readdir(dir, { withFileTypes: true })
  } catch {
    return { bytes: 0, latestMtimeMs: 0 }
  }
  for (const entry of entries) {
    if (budget.files <= 0) break
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      const sub = await directoryStats(full, budget, depth + 1)
      bytes += sub.bytes
      if (sub.latestMtimeMs > latestMtimeMs) latestMtimeMs = sub.latestMtimeMs
      continue
    }
    if (!entry.isFile()) continue
    budget.files -= 1
    try {
      const info = await fsp.stat(full)
      bytes += info.size
      if (info.mtimeMs > latestMtimeMs) latestMtimeMs = info.mtimeMs
    } catch {
      // Ignore vanished files.
    }
  }
  return { bytes, latestMtimeMs }
}

async function locateSessionDir(sessionsRoot, sessionId) {
  if (!ID_PATTERN.test(sessionId)) return undefined
  let projects
  try {
    projects = await fsp.readdir(sessionsRoot, { withFileTypes: true })
  } catch {
    return undefined
  }
  for (const project of projects) {
    if (!project.isDirectory()) continue
    const candidate = join(sessionsRoot, project.name, sessionId)
    if (!containedIn(sessionsRoot, candidate)) continue
    try {
      const info = await fsp.stat(candidate)
      if (info.isDirectory()) return candidate
    } catch {
      // Not in this project.
    }
  }
  return undefined
}

async function scanAllSessionDirs(sessionsRoot) {
  const results = []
  let projects
  try {
    projects = await fsp.readdir(sessionsRoot, { withFileTypes: true })
  } catch {
    return results
  }
  for (const project of projects) {
    if (!project.isDirectory()) continue
    const projectDir = join(sessionsRoot, project.name)
    let sessions
    try {
      sessions = await fsp.readdir(projectDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of sessions) {
      if (!entry.isDirectory()) continue
      if (!ID_PATTERN.test(entry.name)) continue
      const full = join(projectDir, entry.name)
      if (!containedIn(sessionsRoot, full)) continue
      results.push({ sessionId: entry.name, logDir: full })
    }
  }
  return results
}

async function readSessionTitleFromCache(cacheFile) {
  const data = await readJsonSafe(cacheFile, undefined)
  if (!data || typeof data !== 'object') return null
  const rows = data.record?.rows
  const title =
    rows?.title?.val ??
    rows?.titleInput?.val?.first?.text ??
    data.title ??
    data.projections?.title ??
    data.summary?.title ??
    data.data?.title
  return typeof title === 'string' && title.trim().length > 0 ? title.trim() : null
}

// ---------------------------------------------------------------------------
// Config & State
// ---------------------------------------------------------------------------

function clampDays(value, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(1, Math.min(3650, Math.floor(n)))
}

export function normalizeConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  return {
    autoSoftDeleteEnabled: typeof src.autoSoftDeleteEnabled === 'boolean' ? src.autoSoftDeleteEnabled : DEFAULT_CONFIG.autoSoftDeleteEnabled,
    inactiveDays: clampDays(src.inactiveDays, DEFAULT_CONFIG.inactiveDays),
    autoPurgeArchivedEnabled: typeof src.autoPurgeArchivedEnabled === 'boolean' ? src.autoPurgeArchivedEnabled : DEFAULT_CONFIG.autoPurgeArchivedEnabled,
    archivePurgeDays: clampDays(src.archivePurgeDays, DEFAULT_CONFIG.archivePurgeDays),
    autoPurgeTrashEnabled: typeof src.autoPurgeTrashEnabled === 'boolean' ? src.autoPurgeTrashEnabled : DEFAULT_CONFIG.autoPurgeTrashEnabled,
    trashPurgeDays: clampDays(src.trashPurgeDays, DEFAULT_CONFIG.trashPurgeDays),
    skipPinned: typeof src.skipPinned === 'boolean' ? src.skipPinned : DEFAULT_CONFIG.skipPinned,
  }
}

export async function loadConfig(paths) {
  const raw = await readJsonSafe(paths.configFile, undefined)
  return normalizeConfig(raw)
}

export async function saveConfig(paths, raw) {
  const cfg = normalizeConfig(raw)
  await writeJsonAtomic(paths.configFile, cfg)
  return cfg
}

export async function loadState(paths) {
  const raw = await readJsonSafe(paths.stateFile, undefined)
  const src = raw && typeof raw === 'object' ? raw : {}
  return {
    lastRunDate: typeof src.lastRunDate === 'string' ? src.lastRunDate : null,
    lastRunAt: typeof src.lastRunAt === 'string' ? src.lastRunAt : null,
    lastSummary: src.lastSummary && typeof src.lastSummary === 'object' ? src.lastSummary : null,
    archiveSeen: src.archiveSeen && typeof src.archiveSeen === 'object' ? { ...src.archiveSeen } : {},
  }
}

export async function saveState(paths, state) {
  await writeJsonAtomic(paths.stateFile, state)
  return state
}

// ---------------------------------------------------------------------------
// Workspace & Session helpers
// ---------------------------------------------------------------------------

async function sessionActivity(ctx, sessionId) {
  if (typeof ctx?.waterfall !== 'function') return []
  try {
    const activity = await ctx.waterfall('workspace/session-activity', { sessionId }, () => Promise.resolve([]))
    return Array.isArray(activity) ? activity : []
  } catch {
    return []
  }
}

async function waitQuiet(ctx, sessionId, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const activity = await sessionActivity(ctx, sessionId)
    if (activity.length === 0) return true
    if (Date.now() > deadline) return false
    await new Promise((done) => setTimeout(done, 250))
  }
}

function findOwner(ctx, sessionId) {
  const registry = ctx?.get?.('workspaceRegistry')
  if (registry === undefined) return { registry: undefined, entity: undefined, workspaceId: undefined }
  let entities = []
  try {
    entities = registry.list() ?? []
  } catch {
    entities = []
  }
  for (const entity of entities) {
    let ids = []
    try {
      ids = Array.from(entity.sessionIds ?? [])
    } catch {
      ids = []
    }
    if (ids.includes(sessionId)) {
      return { registry, entity, workspaceId: entity.id }
    }
  }
  return { registry, entity: undefined, workspaceId: undefined }
}

function collectRegistrySets(ctx) {
  const archived = new Set()
  const pinned = new Set()
  const registry = ctx?.get?.('workspaceRegistry')
  if (registry === undefined) return { archived, pinned }

  try {
    const archivedIds = registry.archivedSessionIds ?? registry.listArchivedSessions?.()
    if (archivedIds) {
      for (const id of archivedIds) archived.add(id)
    }
  } catch {
    // Ignore optional API shape differences.
  }

  try {
    const pinnedIds = registry.pinnedSessionIds ?? registry.listPinnedSessions?.()
    if (pinnedIds) {
      for (const id of pinnedIds) pinned.add(id)
    }
  } catch {
    // Ignore optional API shape differences.
  }

  let entities = []
  try {
    entities = registry.list?.() ?? []
  } catch {
    entities = []
  }
  for (const entity of entities) {
    let ids = []
    try {
      ids = Array.from(entity.sessionIds ?? [])
    } catch {
      ids = []
    }
    for (const id of ids) {
      try {
        if (registry.isArchived?.(id) || registry.isSessionArchived?.(id)) archived.add(id)
      } catch {}
      try {
        if (registry.isPinned?.(id) || registry.isSessionPinned?.(id)) pinned.add(id)
      } catch {}
    }
  }
  return { archived, pinned }
}

async function releaseMembership(owner, sessionId) {
  const registry = owner.registry
  if (registry === undefined) return 'unavailable'
  try {
    await registry.unarchiveSession?.(sessionId)
  } catch {}
  try {
    await registry.unpinSession?.(sessionId)
  } catch {}
  if (owner.entity === undefined || typeof owner.entity.detachSession !== 'function') {
    return owner.workspaceId === undefined ? 'unavailable' : 'skipped'
  }
  await owner.entity.detachSession(sessionId)
  return 'applied'
}

// ---------------------------------------------------------------------------
// Trash operations (soft delete / restore / purge)
// ---------------------------------------------------------------------------

async function createTrashDir(paths, sessionId, now = new Date()) {
  await fsp.mkdir(paths.trashRoot, { recursive: true, mode: 0o700 })
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const suffix = randomBytes(4).toString('hex')
    const dir = join(paths.trashRoot, `${stamp(now)}--${sessionId}--${suffix}`)
    assertInside(paths.trashRoot, dir, 'trash directory')
    try {
      await fsp.mkdir(dir, { mode: 0o700 })
      return dir
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
    }
  }
  throw new Error('could not allocate a trash directory')
}

async function readManifest(trashDir) {
  return readJsonSafe(join(trashDir, 'manifest.json'), undefined)
}

export async function deleteProceed(ctx, payload, paths, sessionId, now = new Date()) {
  const allowLive = payload?.allowLive !== false
  if (!allowLive && ctx?.get?.('sessions')?.get?.(sessionId) !== undefined) {
    return {
      ok: false,
      code: 'live',
      live: true,
      message: 'Session is still live in this process; restart DSH and delete it again',
    }
  }

  const logDir = await locateSessionDir(paths.sessionsRoot, sessionId)
  const cacheFile = join(paths.cacheRoot, `${sessionId}.json`)
  if (logDir === undefined && !(await exists(cacheFile))) {
    return { ok: false, code: 'gone', message: 'Session is already gone' }
  }

  const owner = findOwner(ctx, sessionId)
  const activity = await sessionActivity(ctx, sessionId)
  if (activity.length > 0 && payload?.stopActivity !== true) {
    return { ok: false, code: 'busy', activity }
  }
  if (activity.length > 0) {
    try {
      await ctx.parallel?.('workspace/session-stop', { sessionId })
    } catch {}
    if (!(await waitQuiet(ctx, sessionId))) {
      return { ok: false, code: 'busy', activity: await sessionActivity(ctx, sessionId), message: 'the Session is still working' }
    }
  }

  if (!allowLive && ctx?.get?.('sessions')?.get?.(sessionId) !== undefined) {
    return { ok: false, code: 'live', live: true, message: 'Session became live during deletion' }
  }

  const cacheExists = await exists(cacheFile)
  if (logDir === undefined && !cacheExists) {
    return { ok: false, code: 'gone', message: 'Session is already gone' }
  }

  const title = typeof payload?.title === 'string' && payload.title.trim().length > 0
    ? payload.title.trim()
    : (cacheExists ? await readSessionTitleFromCache(cacheFile) : null)

  const trashDir = await createTrashDir(paths, sessionId, now)
  const stats = logDir === undefined ? { bytes: 0 } : await directoryStats(logDir)
  const manifest = {
    version: 3,
    id: sessionId,
    title,
    reason: typeof payload?.reason === 'string' ? payload.reason : 'manual',
    workspaceId: owner.workspaceId ?? null,
    deletedAt: now.toISOString(),
    bytes: stats.bytes,
    logDir: logDir ?? null,
    cacheFile: cacheExists ? cacheFile : null,
    logRel: logDir === undefined ? null : relativeInside(paths.sessionsRoot, logDir) ?? null,
    cacheRel: cacheExists ? relativeInside(paths.cacheRoot, cacheFile) ?? null : null,
  }
  try {
    await writeJsonAtomic(join(trashDir, 'manifest.json'), manifest)
  } catch (error) {
    await fsp.rm(trashDir, { recursive: true, force: true }).catch(() => {})
    return { ok: false, code: fileErrorCode(error), message: String(error?.message ?? error), retryable: true }
  }

  try {
    if (logDir !== undefined) {
      assertInside(paths.sessionsRoot, logDir, 'session directory')
      await fsp.rename(logDir, join(trashDir, 'log'))
    }
  } catch (error) {
    await fsp.rm(trashDir, { recursive: true, force: true }).catch(() => {})
    return { ok: false, code: fileErrorCode(error), message: String(error?.message ?? error), retryable: true }
  }

  let projection = 'absent'
  if (cacheExists) {
    try {
      await fsp.rename(cacheFile, join(trashDir, 'projection.json'))
      projection = 'moved'
    } catch {
      projection = 'left'
    }
  }

  const bookkeeping = await releaseMembership(owner, sessionId).catch(() => 'failed')
  try {
    ctx?.emit?.('api-session/removed', sessionId)
  } catch {}

  return {
    ok: true,
    trashId: basename(trashDir),
    bytes: stats.bytes,
    live: false,
    projection,
    bookkeeping,
  }
}

async function handleDelete(ctx, payload, paths) {
  const sessionId = payload?.sessionId
  if (typeof sessionId !== 'string' || !ID_PATTERN.test(sessionId)) {
    return { ok: false, code: 'bad-id', message: 'sessionId is not a Session identity' }
  }
  if (deletions.has(sessionId)) {
    return { ok: false, code: 'duplicate', message: 'Deletion is already in progress' }
  }
  const task = deleteProceed(ctx, payload, paths, sessionId)
  deletions.set(sessionId, task)
  try {
    return await task
  } finally {
    deletions.delete(sessionId)
  }
}

export async function handleRestore(payload, paths) {
  const trashId = payload?.trashId
  if (typeof trashId !== 'string' || !/^[0-9A-Za-z_.-]+$/u.test(trashId)) {
    return { ok: false, code: 'bad-id', message: 'trashId is not a trash entry' }
  }
  const trashDir = join(paths.trashRoot, trashId)
  assertInside(paths.trashRoot, trashDir, 'trash entry')
  const manifest = await readManifest(trashDir)
  if (manifest === undefined) return { ok: false, code: 'gone', message: 'Trash entry has no manifest' }

  const logExpected = manifest.logDir != null || manifest.logRel != null
  if (logExpected) {
    const logTarget = resolveStoredPath(manifest.logRel, manifest.logDir, paths.sessionsRoot)
    if (logTarget === undefined) {
      return { ok: false, code: 'outside-home', message: 'the recorded session directory is outside the current DSH home' }
    }
    const source = join(trashDir, 'log')
    const sourceExists = await exists(source)
    const targetExists = await exists(logTarget)
    if (!sourceExists && !targetExists) {
      return { ok: false, code: 'gone', message: 'the trash entry no longer holds the session log' }
    }
    if (sourceExists && targetExists) {
      return { ok: false, code: 'conflict', message: `the original location already holds a session directory: ${logTarget}` }
    }
    if (sourceExists) {
      try {
        await fsp.mkdir(dirname(logTarget), { recursive: true })
        await fsp.rename(source, logTarget)
      } catch (error) {
        return { ok: false, code: fileErrorCode(error), message: String(error?.message ?? error), retryable: true }
      }
    }
  }

  let projection = 'absent'
  if (manifest.cacheFile != null || manifest.cacheRel != null) {
    const cacheTarget = resolveStoredPath(manifest.cacheRel, manifest.cacheFile, paths.cacheRoot)
    const source = join(trashDir, 'projection.json')
    if (cacheTarget !== undefined && await exists(source)) {
      if (await exists(cacheTarget)) {
        projection = 'kept-current'
      } else {
        try {
          await fsp.mkdir(dirname(cacheTarget), { recursive: true })
          await fsp.rename(source, cacheTarget)
          projection = 'restored'
        } catch {
          projection = 'skipped'
        }
      }
    }
  }

  await fsp.rm(trashDir, { recursive: true, force: true }).catch(() => {})
  return {
    ok: true,
    sessionId: manifest.id,
    workspaceId: manifest.workspaceId ?? null,
    projection,
  }
}

async function reattach(ctx, result) {
  if (result?.ok !== true || typeof result.workspaceId !== 'string') return result
  const registry = ctx?.get?.('workspaceRegistry')
  const entity = registry?.get?.(result.workspaceId)
  if (entity === undefined || typeof entity.attachSession !== 'function') return result
  try {
    await entity.attachSession(result.sessionId)
    return { ...result, reattached: true }
  } catch {
    return { ...result, reattached: false }
  }
}

async function listTrash(paths, config, now = new Date()) {
  let entries
  try {
    entries = await fsp.readdir(paths.trashRoot, { withFileTypes: true })
  } catch {
    return { ok: true, entries: [] }
  }
  const nowMs = now.getTime()
  const rows = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const manifest = await readManifest(join(paths.trashRoot, entry.name))
    if (manifest === undefined) continue
    const deletedMs = Date.parse(manifest.deletedAt ?? '')
    const elapsedDays = Number.isFinite(deletedMs) ? Math.max(0, naturalDaysBetween(deletedMs, nowMs)) : 0
    const remainingDays = Math.max(0, config.trashPurgeDays - elapsedDays)
    rows.push({
      trashId: entry.name,
      sessionId: manifest.id,
      title: manifest.title,
      reason: manifest.reason ?? 'manual',
      deletedAt: manifest.deletedAt,
      bytes: manifest.bytes ?? 0,
      elapsedDays,
      remainingDays,
    })
  }
  rows.sort((left, right) => String(right.deletedAt).localeCompare(String(left.deletedAt)))
  return { ok: true, entries: rows }
}

function trashEntryPath(paths, value) {
  if (typeof value !== 'string' || !/^[0-9A-Za-z_.-]+$/u.test(value)) {
    throw new Error('trashId is not a trash entry')
  }
  const dir = join(paths.trashRoot, value)
  assertInside(paths.trashRoot, dir, 'trash entry')
  return dir
}

async function purgeEntry(payload, paths) {
  const dir = trashEntryPath(paths, payload?.trashId)
  const manifest = await readManifest(dir)
  if (manifest === undefined) return { ok: false, code: 'gone', message: 'Trash entry has no manifest' }
  await fsp.rm(dir, { recursive: true, force: true })
  return { ok: true, sessionId: manifest.id, bytes: manifest.bytes }
}

async function purgeAll(paths) {
  let freed = 0
  let failed = 0
  let removed = 0
  let entries
  try {
    entries = await fsp.readdir(paths.trashRoot, { withFileTypes: true })
  } catch {
    return { ok: true, removed: 0, failed: 0, bytes: 0 }
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const dir = join(paths.trashRoot, entry.name)
    if (!containedIn(paths.trashRoot, dir)) continue
    const manifest = await readManifest(dir)
    try {
      await fsp.rm(dir, { recursive: true, force: true })
      removed += 1
      if (typeof manifest?.bytes === 'number') freed += manifest.bytes
    } catch {
      failed += 1
    }
  }
  return { ok: failed === 0, removed, failed, bytes: freed }
}

// ---------------------------------------------------------------------------
// Two-stage automatic cleanup engine (pure script, natural-day midnight rules)
// ---------------------------------------------------------------------------

async function hardDeleteSession(ctx, paths, sessionId, logDir) {
  const owner = findOwner(ctx, sessionId)
  if (logDir !== undefined) {
    assertInside(paths.sessionsRoot, logDir, 'session directory')
    await fsp.rm(logDir, { recursive: true, force: true })
  }
  const cacheFile = join(paths.cacheRoot, `${sessionId}.json`)
  if (await exists(cacheFile)) {
    await fsp.rm(cacheFile, { force: true }).catch(() => {})
  }
  await releaseMembership(owner, sessionId).catch(() => {})
  try {
    ctx?.emit?.('api-session/removed', sessionId)
  } catch {}
}

export async function runTwoStageCleanup(ctx, paths, options = {}) {
  const dryRun = options.dryRun === true
  const now = options.now instanceof Date ? options.now : new Date()
  const nowMs = now.getTime()
  const todayKey = localDateKey(nowMs)

  const excludeSessionIds = new Set(Array.isArray(options.excludeSessionIds) ? options.excludeSessionIds : [])
  const excludeTrashIds = new Set(Array.isArray(options.excludeTrashIds) ? options.excludeTrashIds : [])

  const config = options.config ? normalizeConfig(options.config) : await loadConfig(paths)
  const state = await loadState(paths)
  const { archived, pinned } = collectRegistrySets(ctx)

  const summary = {
    dryRun,
    runDate: todayKey,
    runAt: now.toISOString(),
    softDeleted: [],
    purgedArchived: [],
    purgedTrash: [],
    skippedBusy: 0,
    errors: [],
  }

  // Track archive discovery dates for archived sessions
  const activeArchivedIds = new Set(archived)
  for (const id of Object.keys(state.archiveSeen)) {
    if (!activeArchivedIds.has(id)) delete state.archiveSeen[id]
  }
  for (const id of activeArchivedIds) {
    if (!state.archiveSeen[id]) state.archiveSeen[id] = todayKey
  }

  const allDirs = await scanAllSessionDirs(paths.sessionsRoot)
  const dirById = new Map(allDirs.map((item) => [item.sessionId, item.logDir]))

  // Stage 1: Auto soft-delete inactive unarchived sessions
  if (config.autoSoftDeleteEnabled) {
    for (const { sessionId, logDir } of allDirs) {
      if (archived.has(sessionId)) continue
      if (config.skipPinned && pinned.has(sessionId)) continue
      if (excludeSessionIds.has(sessionId)) continue

      const stats = await directoryStats(logDir)
      const cacheFile = join(paths.cacheRoot, `${sessionId}.json`)
      let latestMs = stats.latestMtimeMs
      try {
        const cacheInfo = await fsp.stat(cacheFile)
        if (cacheInfo.mtimeMs > latestMs) latestMs = cacheInfo.mtimeMs
      } catch {}

      if (latestMs <= 0) continue
      const idleDays = naturalDaysBetween(latestMs, nowMs)
      if (idleDays < config.inactiveDays) continue

      const activity = await sessionActivity(ctx, sessionId)
      if (activity.length > 0) {
        summary.skippedBusy += 1
        continue
      }

      const title = await readSessionTitleFromCache(cacheFile)
      const lastActiveDate = localDateKey(latestMs)
      if (dryRun) {
        summary.softDeleted.push({ sessionId, title, idleDays, lastActiveDate, bytes: stats.bytes })
      } else {
        const res = await deleteProceed(ctx, { title, reason: 'auto-inactive', allowLive: true }, paths, sessionId, now)
        if (res.ok) {
          summary.softDeleted.push({ sessionId, title, idleDays, lastActiveDate, bytes: res.bytes, trashId: res.trashId })
        } else {
          summary.errors.push({ stage: 'soft-delete', sessionId, code: res.code, message: res.message })
        }
      }
    }
  }

  // Stage 2a: Auto physically purge expired archived sessions
  if (config.autoPurgeArchivedEnabled) {
    for (const sessionId of activeArchivedIds) {
      if (!ID_PATTERN.test(sessionId)) continue
      if (excludeSessionIds.has(sessionId)) continue

      const seenMs = parseLocalDateKey(state.archiveSeen[sessionId])
      if (!Number.isFinite(seenMs)) continue
      const archivedDays = naturalDaysBetween(seenMs, nowMs)
      if (archivedDays < config.archivePurgeDays) continue

      const activity = await sessionActivity(ctx, sessionId)
      if (activity.length > 0) {
        summary.skippedBusy += 1
        continue
      }

      const logDir = dirById.get(sessionId)
      const cacheFile = join(paths.cacheRoot, `${sessionId}.json`)
      const title = await readSessionTitleFromCache(cacheFile)
      const stats = logDir ? await directoryStats(logDir) : { bytes: 0 }

      if (dryRun) {
        summary.purgedArchived.push({
          sessionId,
          title,
          archivedDays,
          archivedSince: state.archiveSeen[sessionId],
          bytes: stats.bytes,
        })
      } else {
        try {
          const archivedSince = state.archiveSeen[sessionId]
          await hardDeleteSession(ctx, paths, sessionId, logDir)
          delete state.archiveSeen[sessionId]
          summary.purgedArchived.push({
            sessionId,
            title,
            archivedDays,
            archivedSince,
            bytes: stats.bytes,
          })
        } catch (error) {
          summary.errors.push({ stage: 'purge-archived', sessionId, message: String(error?.message ?? error) })
        }
      }
    }
  }

  // Stage 2b: Auto physically purge expired trash entries
  if (config.autoPurgeTrashEnabled) {
    let entries = []
    try {
      entries = await fsp.readdir(paths.trashRoot, { withFileTypes: true })
    } catch {}
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (excludeTrashIds.has(entry.name)) continue
      const dir = join(paths.trashRoot, entry.name)
      if (!containedIn(paths.trashRoot, dir)) continue
      const manifest = await readManifest(dir)
      const deletedMs = Date.parse(manifest?.deletedAt ?? '')
      let refMs = deletedMs
      if (!Number.isFinite(refMs)) {
        const info = await fsp.stat(dir).catch(() => undefined)
        refMs = info?.mtimeMs ?? NaN
      }
      if (!Number.isFinite(refMs)) continue
      const trashedDays = naturalDaysBetween(refMs, nowMs)
      if (trashedDays < config.trashPurgeDays) continue

      const row = {
        trashId: entry.name,
        sessionId: manifest?.id ?? null,
        title: manifest?.title ?? null,
        trashedDays,
        deletedDate: localDateKey(refMs),
        bytes: manifest?.bytes ?? 0,
      }
      if (dryRun) {
        summary.purgedTrash.push(row)
      } else {
        try {
          await fsp.rm(dir, { recursive: true, force: true })
          summary.purgedTrash.push(row)
        } catch (error) {
          summary.errors.push({ stage: 'purge-trash', trashId: entry.name, message: String(error?.message ?? error) })
        }
      }
    }
  }

  if (!dryRun) {
    state.lastRunDate = todayKey
    state.lastRunAt = now.toISOString()
    state.lastSummary = {
      softDeleted: summary.softDeleted.length,
      purgedArchived: summary.purgedArchived.length,
      purgedTrash: summary.purgedTrash.length,
      skippedBusy: summary.skippedBusy,
      errors: summary.errors.length,
    }
    await saveState(paths, state)
  }

  return { ok: true, summary }
}

async function runCleanupSerialized(ctx, paths, options = {}) {
  if (options.dryRun === true) {
    if (cleanupInFlight) await cleanupInFlight.catch(() => {})
    return runTwoStageCleanup(ctx, paths, options)
  }
  if (cleanupInFlight) return cleanupInFlight
  cleanupInFlight = runTwoStageCleanup(ctx, paths, options).finally(() => {
    cleanupInFlight = null
  })
  return cleanupInFlight
}

// ---------------------------------------------------------------------------
// HTTP / RPC dispatcher
// ---------------------------------------------------------------------------

export async function dispatch(ctx, payload, paths) {
  const action = payload?.action
  try {
    if (action === 'get-state') {
      const config = await loadConfig(paths)
      const state = await loadState(paths)
      const nextRunAt = new Date(Date.now() + msUntilNextMidnight(new Date())).toISOString()
      return { ok: true, config, state, nextRunAt }
    }
    if (action === 'save-config') {
      const config = await saveConfig(paths, payload?.config)
      return { ok: true, config }
    }
    if (action === 'run-cleanup') {
      return await runCleanupSerialized(ctx, paths, {
        dryRun: payload?.dryRun === true,
        excludeSessionIds: payload?.excludeSessionIds,
        excludeTrashIds: payload?.excludeTrashIds,
      })
    }
    if (action === 'delete') return await handleDelete(ctx, payload, paths)
    if (action === 'restore') return await reattach(ctx, await handleRestore(payload, paths))
    if (action === 'list-trash') {
      const config = await loadConfig(paths)
      return await listTrash(paths, config)
    }
    if (action === 'purge') return await purgeEntry(payload, paths)
    if (action === 'purge-all') return await purgeAll(paths)
    return { ok: false, code: 'unknown-action', message: String(action) }
  } catch (error) {
    ctx?.logger?.warn?.(`session-auto-cleaner: ${String(action)} failed: ${String(error?.stack ?? error)}`)
    return { ok: false, code: 'internal', message: String(error?.message ?? error) }
  }
}

// ---------------------------------------------------------------------------
// Cordis plugin entry
// ---------------------------------------------------------------------------

export function apply(ctx) {
  const paths = createPaths(harnessHome())

  ctx.effect(() => ctx.connection.fetch.register({
    path: ROUTE,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const declared = Number(request.headers.get('content-length') ?? '0')
      if (Number.isFinite(declared) && declared > MAX_REQUEST_BYTES) {
        return Response.json(
          { ok: false, code: 'too-large', message: `request body exceeds ${MAX_REQUEST_BYTES} bytes` },
          { status: 413 },
        )
      }
      const payload = await request.json().catch(() => undefined)
      const result = await dispatch(ctx, payload, paths)
      return Response.json(result)
    },
  }), 'session-auto-cleaner: api route')

  // Daily midnight scheduler + startup catch-up if today's 00:00 run was missed
  ctx.effect(() => {
    let disposed = false
    let midnightTimer = null
    let startupTimer = null

    const scheduleNextMidnight = () => {
      if (disposed) return
      const delay = msUntilNextMidnight(new Date())
      midnightTimer = setTimeout(async () => {
        if (disposed) return
        await runCleanupSerialized(ctx, paths, { dryRun: false }).catch((err) => {
          ctx.logger?.warn?.(`session-auto-cleaner: midnight run failed: ${String(err)}`)
        })
        scheduleNextMidnight()
      }, delay)
      if (typeof midnightTimer.unref === 'function') midnightTimer.unref()
    }

    startupTimer = setTimeout(async () => {
      if (disposed) return
      try {
        const state = await loadState(paths)
        const today = localDateKey(new Date())
        if (state.lastRunDate !== today) {
          await runCleanupSerialized(ctx, paths, { dryRun: false })
        }
      } catch (err) {
        ctx.logger?.warn?.(`session-auto-cleaner: startup catch-up failed: ${String(err)}`)
      }
      scheduleNextMidnight()
    }, 5000)
    if (typeof startupTimer.unref === 'function') startupTimer.unref()

    return () => {
      disposed = true
      clearTimeout(startupTimer)
      clearTimeout(midnightTimer)
    }
  }, 'session-auto-cleaner: daily midnight scheduler')
}
