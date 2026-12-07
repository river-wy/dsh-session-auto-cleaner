import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fsp } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  createPaths,
  naturalDaysBetween,
  runTwoStageCleanup,
  handleRestore,
  saveState,
} from '../index.js'

async function makeTempHome() {
  return fsp.mkdtemp(join(tmpdir(), 'dsh-cleaner-test-'))
}

async function seedSession(paths, sessionId, mtimeDate, title = 'Test Session') {
  const dir = join(paths.sessionsRoot, '--project--', sessionId)
  await fsp.mkdir(dir, { recursive: true })
  const logFile = join(dir, 'session.v3.jsonl')
  await fsp.writeFile(logFile, '{"type":"header"}\n', 'utf8')
  await fsp.utimes(logFile, mtimeDate, mtimeDate)
  await fsp.utimes(dir, mtimeDate, mtimeDate)

  await fsp.mkdir(paths.cacheRoot, { recursive: true })
  const cacheFile = join(paths.cacheRoot, `${sessionId}.json`)
  await fsp.writeFile(
    cacheFile,
    JSON.stringify({ version: 7, record: { rows: { title: { ver: 1, seq: 1, val: title } } } }),
    'utf8',
  )
  await fsp.utimes(cacheFile, mtimeDate, mtimeDate)
  return { dir, cacheFile }
}

function makeFakeCtx({ liveIds = [], archivedIds = [], pinnedIds = [] } = {}) {
  const archived = new Set(archivedIds)
  const pinned = new Set(pinnedIds)
  const live = new Set(liveIds)
  const detached = []
  return {
    detached,
    get(key) {
      if (key === 'sessions') {
        return { get: (id) => (live.has(id) ? { id } : undefined) }
      }
      if (key === 'workspaceRegistry') {
        return {
          archivedSessionIds: archived,
          pinnedSessionIds: pinned,
          list: () => [{
            id: 'ws-1',
            sessionIds: [...archived, ...pinned, 'session-old', 'session-fresh'],
            detachSession: async (id) => { detached.push(id) },
            attachSession: async () => {},
          }],
          get: () => ({ attachSession: async () => {} }),
          unarchiveSession: async (id) => { archived.delete(id) },
          unpinSession: async (id) => { pinned.delete(id) },
        }
      }
      return undefined
    },
    emit() {},
    waterfall: async () => [],
  }
}

test('naturalDaysBetween uses local midnight boundaries (partial day counts as 1)', () => {
  const dec1Late = new Date(2026, 11, 1, 23, 59, 59).getTime()
  const dec7Late = new Date(2026, 11, 7, 23, 59, 59).getTime()
  const dec8Midnight = new Date(2026, 11, 8, 0, 0, 0).getTime()

  assert.equal(naturalDaysBetween(dec1Late, dec7Late), 6)
  assert.equal(naturalDaysBetween(dec1Late, dec8Midnight), 7)
})

test('stage 1 soft-deletes inactive sessions >= 7 natural days, skips pinned & live, and supports restore', async () => {
  const home = await makeTempHome()
  const paths = createPaths(home)
  const now = new Date(2026, 11, 8, 0, 0, 1)

  const oldDate = new Date(2026, 11, 1, 23, 30, 0) // 7 natural days ago
  const freshDate = new Date(2026, 11, 2, 0, 1, 0) // 6 natural days ago

  const oldS = await seedSession(paths, 'session-old', oldDate, 'Old Session')
  const freshS = await seedSession(paths, 'session-fresh', freshDate, 'Fresh Session')
  const pinnedS = await seedSession(paths, 'session-pinned', oldDate, 'Pinned Session')
  const liveS = await seedSession(paths, 'session-live', oldDate, 'Live Session')

  const ctx = makeFakeCtx({ liveIds: ['session-live'], pinnedIds: ['session-pinned'] })

  // Dry-run first
  const dry = await runTwoStageCleanup(ctx, paths, { dryRun: true, now })
  assert.equal(dry.summary.softDeleted.length, 1)
  assert.equal(dry.summary.softDeleted[0].sessionId, 'session-old')
  assert.equal(dry.summary.skippedLive, 1)

  // Real run
  const real = await runTwoStageCleanup(ctx, paths, { dryRun: false, now })
  assert.equal(real.summary.softDeleted.length, 1)
  const trashId = real.summary.softDeleted[0].trashId
  assert.ok(trashId)

  // Old session moved out, others remain
  await assert.rejects(fsp.stat(oldS.dir))
  await assert.doesNotReject(fsp.stat(freshS.dir))
  await assert.doesNotReject(fsp.stat(pinnedS.dir))
  await assert.doesNotReject(fsp.stat(liveS.dir))

  // Manual restore puts it back
  const restored = await handleRestore({ trashId }, paths)
  assert.equal(restored.ok, true)
  await assert.doesNotReject(fsp.stat(oldS.dir))
  await assert.doesNotReject(fsp.stat(oldS.cacheFile))

  await fsp.rm(home, { recursive: true, force: true })
})

test('stage 2 permanently purges archived sessions and trashed sessions after 7 natural days', async () => {
  const home = await makeTempHome()
  const paths = createPaths(home)
  const oldDate = new Date(2026, 11, 1, 18, 0, 0)
  const now = new Date(2026, 11, 8, 0, 0, 1)

  const archS = await seedSession(paths, 'session-arch', oldDate, 'Archived Session')
  await saveState(paths, {
    lastRunDate: '2026-12-07',
    lastRunAt: new Date(2026, 11, 7, 0, 0, 1).toISOString(),
    lastSummary: null,
    archiveSeen: { 'session-arch': '2026-12-01' },
  })

  // Also seed an expired trash entry from Dec 1
  const trashDir = join(paths.trashRoot, '2026-12-01_10-00-00--session-trashed--abcd')
  await fsp.mkdir(trashDir, { recursive: true })
  await fsp.writeFile(
    join(trashDir, 'manifest.json'),
    JSON.stringify({ id: 'session-trashed', title: 'Trashed', deletedAt: oldDate.toISOString(), bytes: 12 }),
    'utf8',
  )

  const ctx = makeFakeCtx({ archivedIds: ['session-arch'] })
  const res = await runTwoStageCleanup(ctx, paths, { dryRun: false, now })

  assert.equal(res.summary.purgedArchived.length, 1)
  assert.equal(res.summary.purgedArchived[0].sessionId, 'session-arch')
  assert.equal(res.summary.purgedTrash.length, 1)
  assert.equal(res.summary.purgedTrash[0].sessionId, 'session-trashed')

  await assert.rejects(fsp.stat(archS.dir))
  await assert.rejects(fsp.stat(trashDir))

  await fsp.rm(home, { recursive: true, force: true })
})
