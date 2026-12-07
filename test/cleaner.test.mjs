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
  loadState,
  dispatch,
} from '../index.js'

async function makeTempHome() {
  return fsp.mkdtemp(join(tmpdir(), 'dsh-cleaner-test-'))
}

async function seedSession(paths, sessionId, mtimeDate, title = '测试会话') {
  const dir = join(paths.sessionsRoot, '--project--', sessionId)
  await fsp.mkdir(dir, { recursive: true })
  const logFile = join(dir, 'session.v3.jsonl')
  await fsp.writeFile(logFile, '{"type":"header"}\n{"type":"user/message"}\n', 'utf8')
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

function makeFakeCtx({ liveIds = [], archivedIds = [], pinnedIds = [], busyIds = [], workspaceIds = [] } = {}) {
  const archived = new Set(archivedIds)
  const pinned = new Set(pinnedIds)
  const live = new Set(liveIds)
  const busy = new Set(busyIds)
  const wsSessions = new Set([...archived, ...pinned, ...workspaceIds])
  const detached = []
  const attached = []
  const emitted = []
  const stopped = []

  return {
    detached,
    attached,
    emitted,
    stopped,
    archived,
    pinned,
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
            sessionIds: wsSessions,
            detachSession: async (id) => {
              wsSessions.delete(id)
              detached.push(id)
            },
            attachSession: async (id) => {
              wsSessions.add(id)
              attached.push(id)
            },
          }],
          get: (id) => (id === 'ws-1'
            ? {
              attachSession: async (sid) => {
                wsSessions.add(sid)
                attached.push(sid)
              },
            }
            : undefined),
          unarchiveSession: async (id) => { archived.delete(id) },
          unpinSession: async (id) => { pinned.delete(id) },
        }
      }
      return undefined
    },
    emit(event, payload) {
      emitted.push({ event, payload })
    },
    waterfall: async (event, { sessionId }) => {
      if (event === 'workspace/session-activity' && busy.has(sessionId)) {
        return [{ kind: 'turn' }]
      }
      return []
    },
    parallel: async (event, { sessionId }) => {
      if (event === 'workspace/session-stop') {
        stopped.push(sessionId)
        busy.delete(sessionId)
      }
    },
  }
}

// 1. 自然日 0 点边界计算
test('1. naturalDaysBetween uses local midnight boundaries (partial day counts as 1)', () => {
  const dec1Morning = new Date(2026, 11, 1, 0, 0, 1).getTime()
  const dec1Late = new Date(2026, 11, 1, 23, 59, 59).getTime()
  const dec2Midnight = new Date(2026, 11, 2, 0, 0, 0).getTime()
  const dec7Late = new Date(2026, 11, 7, 23, 59, 59).getTime()
  const dec8Midnight = new Date(2026, 11, 8, 0, 0, 0).getTime()

  assert.equal(naturalDaysBetween(dec1Morning, dec1Late), 0)
  assert.equal(naturalDaysBetween(dec1Late, dec2Midnight), 1)
  assert.equal(naturalDaysBetween(dec1Late, dec7Late), 6)
  assert.equal(naturalDaysBetween(dec1Late, dec8Midnight), 7)
})

// 2. 配置读写与非法值规范化
test('2. config persistence & clamping via dispatch(save-config / get-state)', async () => {
  const home = await makeTempHome()
  const paths = createPaths(home)
  const ctx = makeFakeCtx()

  const saved = await dispatch(ctx, {
    action: 'save-config',
    config: {
      autoSoftDeleteEnabled: true,
      inactiveDays: 0, // should clamp to 1
      autoPurgeArchivedEnabled: false,
      archivePurgeDays: 99999, // should clamp to 3650
      autoPurgeTrashEnabled: true,
      trashPurgeDays: 14.9, // should floor to 14
      skipPinned: false,
    },
  }, paths)

  assert.equal(saved.ok, true)
  assert.equal(saved.config.inactiveDays, 1)
  assert.equal(saved.config.archivePurgeDays, 3650)
  assert.equal(saved.config.trashPurgeDays, 14)
  assert.equal(saved.config.autoPurgeArchivedEnabled, false)
  assert.equal(saved.config.skipPinned, false)

  const stateRes = await dispatch(ctx, { action: 'get-state' }, paths)
  assert.equal(stateRes.ok, true)
  assert.equal(stateRes.config.trashPurgeDays, 14)
  assert.ok(Date.parse(stateRes.nextRunAt) > Date.now())

  await fsp.rm(home, { recursive: true, force: true })
})

// 3. 手动单个删除（逻辑删除）
test('3. manual single delete moves log & cache to trash, detaches workspace, emits event', async () => {
  const home = await makeTempHome()
  const paths = createPaths(home)
  const s = await seedSession(paths, 'session-manual-1', new Date(2026, 11, 5, 10, 0, 0), '手动删除测试')
  const ctx = makeFakeCtx({ workspaceIds: ['session-manual-1'] })

  const res = await dispatch(ctx, { action: 'delete', sessionId: 'session-manual-1' }, paths)
  assert.equal(res.ok, true)
  assert.ok(res.trashId)
  assert.equal(res.projection, 'moved')
  assert.equal(res.bookkeeping, 'applied')

  // Original files removed
  await assert.rejects(fsp.stat(s.dir))
  await assert.rejects(fsp.stat(s.cacheFile))

  // Trash entry complete
  const trashDir = join(paths.trashRoot, res.trashId)
  const manifest = JSON.parse(await fsp.readFile(join(trashDir, 'manifest.json'), 'utf8'))
  assert.equal(manifest.id, 'session-manual-1')
  assert.equal(manifest.title, '手动删除测试')
  assert.equal(manifest.reason, 'manual')
  await assert.doesNotReject(fsp.stat(join(trashDir, 'log', 'session.v3.jsonl')))
  await assert.doesNotReject(fsp.stat(join(trashDir, 'projection.json')))

  // Workspace detached & event emitted
  assert.deepEqual(ctx.detached, ['session-manual-1'])
  assert.equal(ctx.emitted.some((e) => e.event === 'api-session/removed' && e.payload === 'session-manual-1'), true)

  await fsp.rm(home, { recursive: true, force: true })
})

// 4. 手动删除安全保护（live / busy / stopActivity / gone / bad-id）
test('4. manual delete guards: rejects live, busy, gone, bad-id; stops busy when stopActivity=true', async () => {
  const home = await makeTempHome()
  const paths = createPaths(home)
  const liveS = await seedSession(paths, 'session-live-1', new Date(), '打开中')
  const busyS = await seedSession(paths, 'session-busy-1', new Date(), '运行中')
  const ctx = makeFakeCtx({
    liveIds: ['session-live-1'],
    busyIds: ['session-busy-1'],
    workspaceIds: ['session-live-1', 'session-busy-1'],
  })

  // bad-id
  const bad = await dispatch(ctx, { action: 'delete', sessionId: '../escape' }, paths)
  assert.equal(bad.ok, false)
  assert.equal(bad.code, 'bad-id')

  // gone
  const gone = await dispatch(ctx, { action: 'delete', sessionId: 'session-nonexistent' }, paths)
  assert.equal(gone.ok, false)
  assert.equal(gone.code, 'gone')

  // live is allowed by default (Plan B), refused only when allowLive=false
  const liveRefused = await dispatch(ctx, { action: 'delete', sessionId: 'session-live-1', allowLive: false }, paths)
  assert.equal(liveRefused.ok, false)
  assert.equal(liveRefused.code, 'live')
  await assert.doesNotReject(fsp.stat(liveS.dir))

  const liveAllowed = await dispatch(ctx, { action: 'delete', sessionId: 'session-live-1' }, paths)
  assert.equal(liveAllowed.ok, true)
  await assert.rejects(fsp.stat(liveS.dir))

  // busy without stopActivity
  const busyRes = await dispatch(ctx, { action: 'delete', sessionId: 'session-busy-1' }, paths)
  assert.equal(busyRes.ok, false)
  assert.equal(busyRes.code, 'busy')
  await assert.doesNotReject(fsp.stat(busyS.dir))

  // busy with stopActivity=true
  const stoppedRes = await dispatch(ctx, { action: 'delete', sessionId: 'session-busy-1', stopActivity: true }, paths)
  assert.equal(stoppedRes.ok, true)
  assert.deepEqual(ctx.stopped, ['session-busy-1'])
  await assert.rejects(fsp.stat(busyS.dir))

  await fsp.rm(home, { recursive: true, force: true })
})

// 5. 手动恢复（含正常恢复 + 路径冲突保护）
test('5. manual restore puts files back, re-attaches workspace, and guards against path conflict', async () => {
  const home = await makeTempHome()
  const paths = createPaths(home)
  const s = await seedSession(paths, 'session-restore-1', new Date(), '可恢复会话')
  const ctx = makeFakeCtx({ workspaceIds: ['session-restore-1'] })

  const del = await dispatch(ctx, { action: 'delete', sessionId: 'session-restore-1' }, paths)
  assert.equal(del.ok, true)

  // Normal restore
  const restored = await dispatch(ctx, { action: 'restore', trashId: del.trashId }, paths)
  assert.equal(restored.ok, true)
  assert.equal(restored.reattached, true)
  assert.deepEqual(ctx.attached, ['session-restore-1'])
  await assert.doesNotReject(fsp.stat(s.dir))
  await assert.doesNotReject(fsp.stat(s.cacheFile))
  await assert.rejects(fsp.stat(join(paths.trashRoot, del.trashId)))

  // Conflict guard: delete again, recreate directory at original path, restore must refuse
  const del2 = await dispatch(ctx, { action: 'delete', sessionId: 'session-restore-1' }, paths)
  await fsp.mkdir(s.dir, { recursive: true })
  const conflict = await dispatch(ctx, { action: 'restore', trashId: del2.trashId }, paths)
  assert.equal(conflict.ok, false)
  assert.equal(conflict.code, 'conflict')
  // Trash entry must remain intact
  await assert.doesNotReject(fsp.stat(join(paths.trashRoot, del2.trashId, 'log')))

  await fsp.rm(home, { recursive: true, force: true })
})

// 6. 回收站列表查询（排序、来源区分、剩余自然日）
test('6. list-trash returns sorted entries with reason and remaining natural days', async () => {
  const home = await makeTempHome()
  const paths = createPaths(home)
  const ctx = makeFakeCtx()

  await seedSession(paths, 'session-m1', new Date(), '手动项')
  await dispatch(ctx, { action: 'delete', sessionId: 'session-m1' }, paths)

  const list = await dispatch(ctx, { action: 'list-trash' }, paths)
  assert.equal(list.ok, true)
  assert.equal(list.entries.length, 1)
  assert.equal(list.entries[0].sessionId, 'session-m1')
  assert.equal(list.entries[0].reason, 'manual')
  assert.equal(list.entries[0].remainingDays, 7)

  await fsp.rm(home, { recursive: true, force: true })
})

// 7. 单个彻底删除（purge）与清空回收站（purge-all）
test('7. single purge removes one entry; purge-all empties remaining entries', async () => {
  const home = await makeTempHome()
  const paths = createPaths(home)
  const ctx = makeFakeCtx()

  await seedSession(paths, 'session-p1', new Date(), '待彻底删除1')
  await seedSession(paths, 'session-p2', new Date(), '待彻底删除2')
  await seedSession(paths, 'session-p3', new Date(), '待彻底删除3')

  const d1 = await dispatch(ctx, { action: 'delete', sessionId: 'session-p1' }, paths)
  const d2 = await dispatch(ctx, { action: 'delete', sessionId: 'session-p2' }, paths)
  const d3 = await dispatch(ctx, { action: 'delete', sessionId: 'session-p3' }, paths)

  // Single purge d1
  const p1 = await dispatch(ctx, { action: 'purge', trashId: d1.trashId }, paths)
  assert.equal(p1.ok, true)
  await assert.rejects(fsp.stat(join(paths.trashRoot, d1.trashId)))
  await assert.doesNotReject(fsp.stat(join(paths.trashRoot, d2.trashId)))

  // Purge all remaining (d2, d3)
  const all = await dispatch(ctx, { action: 'purge-all' }, paths)
  assert.equal(all.ok, true)
  assert.equal(all.removed, 2)
  assert.equal(all.failed, 0)
  assert.ok(all.bytes > 0)
  await assert.rejects(fsp.stat(join(paths.trashRoot, d2.trashId)))
  await assert.rejects(fsp.stat(join(paths.trashRoot, d3.trashId)))

  await fsp.rm(home, { recursive: true, force: true })
})

// 8. 定时两重清理 Dry-run 预览（零副作用）
test('8. two-stage dry-run accurately reports all buckets with zero filesystem or state mutations', async () => {
  const home = await makeTempHome()
  const paths = createPaths(home)
  const now = new Date(2026, 11, 8, 0, 0, 1)
  const oldDate = new Date(2026, 11, 1, 23, 30, 0) // 7 natural days ago
  const freshDate = new Date(2026, 11, 2, 0, 5, 0) // 6 natural days ago

  const oldS = await seedSession(paths, 'session-old', oldDate, '过期普通')
  const freshS = await seedSession(paths, 'session-fresh', freshDate, '未过期普通')
  const pinS = await seedSession(paths, 'session-pin', oldDate, '过期置顶')
  const liveS = await seedSession(paths, 'session-live', oldDate, '过期打开中')
  const busyS = await seedSession(paths, 'session-busy', oldDate, '过期忙碌')
  const archOldS = await seedSession(paths, 'session-arch-old', oldDate, '过期归档')
  const archFreshS = await seedSession(paths, 'session-arch-fresh', freshDate, '未过期归档')

  await saveState(paths, {
    lastRunDate: '2026-12-07',
    lastRunAt: new Date(2026, 11, 7, 0, 0, 1).toISOString(),
    lastSummary: null,
    archiveSeen: {
      'session-arch-old': '2026-12-01',
      'session-arch-fresh': '2026-12-02',
    },
  })

  const expiredTrash = join(paths.trashRoot, '2026-12-01_10-00-00--session-tr-old--aaaa')
  const freshTrash = join(paths.trashRoot, '2026-12-05_10-00-00--session-tr-fresh--bbbb')
  await fsp.mkdir(expiredTrash, { recursive: true })
  await fsp.mkdir(freshTrash, { recursive: true })
  await fsp.writeFile(join(expiredTrash, 'manifest.json'), JSON.stringify({ id: 'session-tr-old', deletedAt: oldDate.toISOString(), bytes: 10 }))
  await fsp.writeFile(join(freshTrash, 'manifest.json'), JSON.stringify({ id: 'session-tr-fresh', deletedAt: freshDate.toISOString(), bytes: 10 }))

  const ctx = makeFakeCtx({
    liveIds: ['session-live'],
    busyIds: ['session-busy'],
    pinnedIds: ['session-pin'],
    archivedIds: ['session-arch-old', 'session-arch-fresh'],
    workspaceIds: ['session-old', 'session-fresh', 'session-pin', 'session-live', 'session-busy'],
  })

  const dry = await runTwoStageCleanup(ctx, paths, { dryRun: true, now })
  assert.equal(dry.ok, true)
  assert.equal(dry.summary.dryRun, true)
  // Plan B: expired live session is included alongside expired cold session
  assert.deepEqual(dry.summary.softDeleted.map((x) => x.sessionId).sort(), ['session-live', 'session-old'])
  assert.equal(dry.summary.softDeleted[0].lastActiveDate, '2026-12-01')
  assert.deepEqual(dry.summary.purgedArchived.map((x) => x.sessionId), ['session-arch-old'])
  assert.deepEqual(dry.summary.purgedTrash.map((x) => x.sessionId), ['session-tr-old'])
  assert.equal(dry.summary.skippedBusy, 1)

  // Verify zero side effects
  for (const dir of [oldS.dir, freshS.dir, pinS.dir, liveS.dir, busyS.dir, archOldS.dir, archFreshS.dir, expiredTrash, freshTrash]) {
    await assert.doesNotReject(fsp.stat(dir))
  }
  const st = await loadState(paths)
  assert.equal(st.lastRunDate, '2026-12-07')

  await fsp.rm(home, { recursive: true, force: true })
})

// 9. 定时第一重 + 第二重真实执行 & 自动删除后的手动恢复
test('9. two-stage real execution soft-deletes inactive, purges expired archived/trash, records state, and allows restore', async () => {
  const home = await makeTempHome()
  const paths = createPaths(home)
  const now = new Date(2026, 11, 8, 0, 0, 1)
  const oldDate = new Date(2026, 11, 1, 20, 0, 0)

  const oldS = await seedSession(paths, 'session-auto-old', oldDate, '自动清理目标')
  const archOldS = await seedSession(paths, 'session-arch-7d', oldDate, '归档满7天')
  const archNewS = await seedSession(paths, 'session-arch-new', oldDate, '首次发现归档')

  await saveState(paths, {
    lastRunDate: '2026-12-07',
    lastRunAt: new Date(2026, 11, 7, 0, 0, 1).toISOString(),
    lastSummary: null,
    archiveSeen: { 'session-arch-7d': '2026-12-01' },
  })

  const expiredTrash = join(paths.trashRoot, '2026-12-01_10-00-00--session-tr-7d--cccc')
  await fsp.mkdir(expiredTrash, { recursive: true })
  await fsp.writeFile(join(expiredTrash, 'manifest.json'), JSON.stringify({ id: 'session-tr-7d', deletedAt: oldDate.toISOString(), bytes: 20 }))

  const ctx = makeFakeCtx({
    archivedIds: ['session-arch-7d', 'session-arch-new'],
    workspaceIds: ['session-auto-old'],
  })

  const res = await runTwoStageCleanup(ctx, paths, { dryRun: false, now })
  assert.equal(res.ok, true)
  assert.equal(res.summary.softDeleted.length, 1)
  assert.equal(res.summary.purgedArchived.length, 1)
  assert.equal(res.summary.purgedTrash.length, 1)

  // Archived 7d & expired trash physically gone; newly seen archive kept & recorded
  await assert.rejects(fsp.stat(archOldS.dir))
  await assert.rejects(fsp.stat(expiredTrash))
  await assert.doesNotReject(fsp.stat(archNewS.dir))

  const st = await loadState(paths)
  assert.equal(st.lastRunDate, '2026-12-08')
  assert.equal(st.archiveSeen['session-arch-new'], '2026-12-08')
  assert.equal(st.archiveSeen['session-arch-7d'], undefined)

  // Restore the auto-soft-deleted session
  const trashId = res.summary.softDeleted[0].trashId
  const restored = await handleRestore({ trashId }, paths)
  assert.equal(restored.ok, true)
  await assert.doesNotReject(fsp.stat(oldS.dir))
  await assert.doesNotReject(fsp.stat(oldS.cacheFile))

  await fsp.rm(home, { recursive: true, force: true })
})

// 10. 独立开关控制（skipPinned=false 与关闭某阶段开关）
test('10. feature switches control each stage independently', async () => {
  const home = await makeTempHome()
  const paths = createPaths(home)
  const now = new Date(2026, 11, 8, 0, 0, 1)
  const oldDate = new Date(2026, 11, 1, 12, 0, 0)

  const pinS = await seedSession(paths, 'session-pin-del', oldDate, '可删置顶')
  const ctx = makeFakeCtx({ pinnedIds: ['session-pin-del'] })

  // With autoSoftDeleteEnabled=false -> nothing deleted
  const disabled = await runTwoStageCleanup(ctx, paths, {
    dryRun: false,
    now,
    config: { autoSoftDeleteEnabled: false, skipPinned: false },
  })
  assert.equal(disabled.summary.softDeleted.length, 0)
  await assert.doesNotReject(fsp.stat(pinS.dir))

  // With autoSoftDeleteEnabled=true & skipPinned=false -> pinned session soft-deleted
  const enabled = await runTwoStageCleanup(ctx, paths, {
    dryRun: false,
    now,
    config: { autoSoftDeleteEnabled: true, skipPinned: false, inactiveDays: 7 },
  })
  assert.equal(enabled.summary.softDeleted.length, 1)
  await assert.rejects(fsp.stat(pinS.dir))

  await fsp.rm(home, { recursive: true, force: true })
})

// 11. 预览勾选排除（excludeSessionIds & excludeTrashIds）
test('11. runTwoStageCleanup respects excludeSessionIds and excludeTrashIds from preview selection', async () => {
  const home = await makeTempHome()
  const paths = createPaths(home)
  const now = new Date(2026, 11, 8, 0, 0, 1)
  const oldDate = new Date(2026, 11, 1, 12, 0, 0)

  const keepS = await seedSession(paths, 'session-keep', oldDate, '手动排除不删')
  const delS = await seedSession(paths, 'session-del', oldDate, '保留勾选删除')

  const keepTrashId = '2026-12-01_10-00-00--session-tr-keep--1111'
  const delTrashId = '2026-12-01_10-00-00--session-tr-del--2222'
  await fsp.mkdir(join(paths.trashRoot, keepTrashId), { recursive: true })
  await fsp.mkdir(join(paths.trashRoot, delTrashId), { recursive: true })
  await fsp.writeFile(join(paths.trashRoot, keepTrashId, 'manifest.json'), JSON.stringify({ id: 'session-tr-keep', deletedAt: oldDate.toISOString(), bytes: 10 }))
  await fsp.writeFile(join(paths.trashRoot, delTrashId, 'manifest.json'), JSON.stringify({ id: 'session-tr-del', deletedAt: oldDate.toISOString(), bytes: 10 }))

  const ctx = makeFakeCtx()
  const res = await runTwoStageCleanup(ctx, paths, {
    dryRun: false,
    now,
    excludeSessionIds: ['session-keep'],
    excludeTrashIds: [keepTrashId],
  })

  assert.deepEqual(res.summary.softDeleted.map((x) => x.sessionId), ['session-del'])
  assert.deepEqual(res.summary.purgedTrash.map((x) => x.trashId), [delTrashId])

  await assert.doesNotReject(fsp.stat(keepS.dir))
  await assert.rejects(fsp.stat(delS.dir))
  await assert.doesNotReject(fsp.stat(join(paths.trashRoot, keepTrashId)))
  await assert.rejects(fsp.stat(join(paths.trashRoot, delTrashId)))

  await fsp.rm(home, { recursive: true, force: true })
})
