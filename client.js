/**
 * Client half of dsh-session-auto-cleaner.
 *
 * Registers:
 * - Plugins -> 会话自动清理 (Session Auto Cleaner) page: config form, dry-run preview,
 *   manual run, and soft-deleted sessions list with restore & permanent purge.
 * - Sidebar session row hover button + "..." menu item + confirmation/toast overlay.
 */
window.__ModuleLoader__.load({
  id: 'dsh-session-auto-cleaner',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    let DropdownMenuItem = null
    try {
      const primitives = require('@deepseek-ai/dsh-client-ui-primitives')
      DropdownMenuItem = primitives?.DropdownMenuItem ?? primitives?.MenuItem ?? null
    } catch {}

    const NS = 'sessionAutoCleaner'
    const ROUTE = '/api/session-auto-cleaner'
    const STYLE_ID = 'dsh-session-auto-cleaner-styles'

    const EN = {
      'menu.label': 'Delete conversation',
      'row.label': 'Delete conversation',
      'dialog.title': 'Move this conversation to trash?',
      'dialog.body': 'Its log and list cache will be soft-deleted and permanently purged after the configured retention days.',
      'dialog.workingTitle': 'Deleting…',
      'dialog.workingBody': 'Moving the conversation to trash.',
      'dialog.cancel': 'Cancel',
      'dialog.confirm': 'Move to trash',
      'busy.title': 'This conversation is still working',
      'busy.body': 'Deleting it stops the work it still runs.',
      'busy.confirm': 'Stop and delete',
      'toast.deleted': 'Conversation moved to trash',
      'toast.undo': 'Undo',
      'toast.undone': 'Conversation restored',
      'toast.gone': 'Already deleted elsewhere',
      'toast.busy': 'File is still held open — restart DSH and delete again',
      'toast.live': 'This conversation is still open in DSH — restart DSH, then delete it',
      'toast.inProgress': 'This conversation is already being deleted',
      'toast.restoredUnattached': 'Conversation restored, but not re-attached to its workspace',
      'toast.failed': 'Operation failed',
      'toast.saved': 'Configuration saved',
      'toast.runDone': 'Cleanup finished: {soft} soft-deleted, {arch} archived purged, {trash} trash purged',
      'toast.dismiss': 'Dismiss',
      'page.title': 'Session Auto Cleaner',
      'page.subtitle': 'Daily local 00:00 script (natural-day midnight math, no LLM).',
      'cfg.title': 'Cleanup Rules',
      'cfg.softDelete': 'Auto soft-delete inactive sessions after',
      'cfg.purgeArchived': 'Auto permanently delete archived sessions after',
      'cfg.purgeTrash': 'Auto permanently delete trashed sessions after',
      'cfg.days': 'natural days',
      'cfg.skipPinned': 'Skip pinned sessions during auto soft-delete',
      'cfg.save': 'Save settings',
      'cfg.saving': 'Saving…',
      'cfg.dryRun': 'Preview (Dry-run)',
      'cfg.runNow': 'Run now',
      'cfg.running': 'Running…',
      'cfg.lastRun': 'Last run: {when}',
      'cfg.neverRun': 'Last run: never',
      'cfg.nextRun': 'Next midnight run: {when}',
      'preview.title': 'Dry-run Preview',
      'preview.summary': 'Will soft-delete {soft} inactive, purge {arch} archived, purge {trash} trashed.',
      'preview.none': 'Nothing qualifies for cleanup right now.',
      'preview.groupSoft': 'Will soft-delete (inactive)',
      'preview.groupArch': 'Will permanently delete (archived)',
      'preview.groupTrash': 'Will permanently delete (trash)',
      'preview.idleMeta': 'Idle {days}d · last active {date} · {size}',
      'preview.archMeta': 'Archived {days}d · since {date} · {size}',
      'preview.trashMeta': 'In trash {days}d · deleted {date} · {size}',
      'preview.runSelected': 'Run selected ({count})',
      'trash.title': 'Soft-Deleted Sessions (Trash)',
      'trash.empty': 'No soft-deleted sessions.',
      'trash.untitled': 'Untitled conversation',
      'trash.loading': 'Loading…',
      'trash.failed': 'Could not load data',
      'trash.restore': 'Restore',
      'trash.purge': 'Delete permanently',
      'trash.purgeConfirm': 'Click again to confirm',
      'trash.purgeAll': 'Empty trash',
      'trash.purgeAllConfirm': 'Click again to empty',
      'trash.count': '{count} sessions · {size}',
      'trash.refresh': 'Refresh',
      'trash.restored': 'Conversation restored',
      'trash.purged': 'Removed permanently',
      'trash.purgedAll': 'Trash emptied',
      'trash.restoredUnattached': 'Restored, but not re-attached to its workspace',
      'trash.reasonAuto': 'Auto',
      'trash.reasonManual': 'Manual',
      'trash.remaining': '{days}d left',
    }

    const ZH = {
      'menu.label': '删除对话',
      'row.label': '删除对话',
      'dialog.title': '将这个对话移入回收站？',
      'dialog.body': '日志与列表缓存将被逻辑删除，超过设定自然天数后自动物理彻底清除。',
      'dialog.workingTitle': '正在删除…',
      'dialog.workingBody': '正在把对话移入回收站。',
      'dialog.cancel': '取消',
      'dialog.confirm': '移入回收站',
      'busy.title': '这个对话还在工作',
      'busy.body': '删除会一并停掉它正在运行的任务。',
      'busy.confirm': '停止并删除',
      'toast.deleted': '对话已移入回收站',
      'toast.undo': '撤销',
      'toast.undone': '对话已恢复',
      'toast.gone': '已经在别处删除了',
      'toast.busy': '文件仍被占用，请重启 DSH 后再删除',
      'toast.live': '这个对话仍在 DSH 中打开，请重启 DSH 后再删除',
      'toast.inProgress': '这个对话正在删除中',
      'toast.restoredUnattached': '对话已恢复，但未能重新挂回原工作区',
      'toast.failed': '操作失败',
      'toast.saved': '清理配置已保存',
      'toast.runDone': '清理完成：逻辑删除 {soft} 个，物理删除已归档 {arch} 个、回收站 {trash} 个',
      'toast.dismiss': '关闭',
      'page.title': '会话自动清理',
      'page.subtitle': '每日本地 0 点纯脚本自动执行（按自然日 0 点截断，不满一天按一天算，不调用 LLM）。',
      'cfg.title': '自动清理规则',
      'cfg.softDelete': '未激活会话自动逻辑删除（移入回收站）',
      'cfg.purgeArchived': '已归档会话自动物理彻底删除',
      'cfg.purgeTrash': '回收站（逻辑删除）会话自动物理彻底删除',
      'cfg.days': '个自然日',
      'cfg.skipPinned': '自动逻辑删除时跳过置顶（Pinned）会话',
      'cfg.save': '保存配置',
      'cfg.saving': '保存中…',
      'cfg.dryRun': '预览清理项',
      'cfg.runNow': '立即执行一次',
      'cfg.running': '执行中…',
      'cfg.lastRun': '上次执行：{when}',
      'cfg.neverRun': '上次执行：尚未执行',
      'cfg.nextRun': '下次 0 点执行：{when}',
      'preview.title': '清理预览（Dry-run）',
      'preview.summary': '预计逻辑删除 {soft} 个未激活会话，物理删除 {arch} 个已归档会话、{trash} 个回收站会话（可取消勾选排除）。',
      'preview.none': '当前没有满足清理条件的会话。',
      'preview.groupSoft': '将逻辑删除（未激活）',
      'preview.groupArch': '将物理删除（已归档）',
      'preview.groupTrash': '将物理删除（回收站）',
      'preview.idleMeta': '已闲置 {days} 天 · 最后活跃 {date} · {size}',
      'preview.archMeta': '已归档 {days} 天 · 归档于 {date} · {size}',
      'preview.trashMeta': '在回收站 {days} 天 · 删除于 {date} · {size}',
      'preview.runSelected': '执行已勾选清理（{count} 项）',
      'trash.title': '逻辑删除的会话（回收站）',
      'trash.empty': '暂无逻辑删除的会话。',
      'trash.untitled': '未命名对话',
      'trash.loading': '读取中…',
      'trash.failed': '读取数据失败',
      'trash.restore': '恢复会话',
      'trash.purge': '彻底删除',
      'trash.purgeConfirm': '再点一次确认',
      'trash.purgeAll': '清空回收站',
      'trash.purgeAllConfirm': '再点一次清空',
      'trash.count': '{count} 个会话 · {size}',
      'trash.refresh': '刷新',
      'trash.restored': '会话已恢复',
      'trash.purged': '已彻底删除',
      'trash.purgedAll': '回收站已清空',
      'trash.restoredUnattached': '已恢复，但未能重新挂回原工作区',
      'trash.reasonAuto': '自动清理',
      'trash.reasonManual': '手动删除',
      'trash.remaining': '剩余 {days} 天',
    }

    function text(key) {
      const zh = typeof navigator !== 'undefined' && /^zh/iu.test(navigator.language ?? '')
      return (zh ? ZH : EN)[key] ?? EN[key] ?? key
    }

    function pageText(t, key, params) {
      try {
        const value = typeof t === 'function' ? t(key, params) : undefined
        if (typeof value === 'string' && value.length > 0 && (params === undefined || value !== key)) return value
      } catch {}
      let raw = text(key)
      for (const [k, v] of Object.entries(params ?? {})) {
        raw = raw.split(`{${k}}`).join(String(v))
      }
      return raw
    }

    function formatBytes(bytes) {
      if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
      const units = ['B', 'KB', 'MB', 'GB']
      let value = bytes
      let unit = 0
      while (value >= 1024 && unit < units.length - 1) {
        value /= 1024
        unit += 1
      }
      return `${unit === 0 ? String(Math.round(value)) : value.toFixed(1)} ${units[unit]}`
    }

    function formatWhen(iso) {
      const time = Date.parse(iso ?? '')
      if (!Number.isFinite(time)) return ''
      try {
        return new Date(time).toLocaleString()
      } catch {
        return new Date(time).toISOString()
      }
    }

    const CSS = `
      .sac-page { display: flex; flex-direction: column; gap: 16px; padding: 4px 0; }
      .sac-card { border: 1px solid var(--dsw-border, rgba(128,128,128,0.22)); border-radius: 10px; padding: 14px 16px; background: var(--dsw-surface-elevated, transparent); display: flex; flex-direction: column; gap: 12px; }
      .sac-head { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
      .sac-title { margin: 0; font-size: 15px; font-weight: 600; }
      .sac-meta { font-size: 12px; opacity: 0.72; }
      .sac-spacer { flex: 1; }
      .sac-row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; font-size: 13px; }
      .sac-row label { display: inline-flex; align-items: center; gap: 8px; cursor: pointer; }
      .sac-num { width: 64px; padding: 4px 8px; border-radius: 6px; border: 1px solid var(--dsw-border, rgba(128,128,128,0.3)); background: transparent; color: inherit; font-size: 13px; text-align: center; }
      .sac-btn { padding: 6px 14px; border-radius: 8px; border: 1px solid var(--dsw-border, rgba(255,255,255,0.16)); background: rgba(255,255,255,0.05); color: inherit; font-size: 13px; font-weight: 500; cursor: pointer; transition: background-color 120ms ease, border-color 120ms ease; }
      .sac-btn:hover:not(:disabled) { background: rgba(255,255,255,0.12); }
      .sac-btn:disabled { opacity: 0.5; cursor: not-allowed; }
      .sac-btn[data-primary] { background: var(--dsw-accent, #2563eb); color: #fff; border-color: transparent; }
      .sac-btn[data-primary]:hover:not(:disabled) { filter: brightness(1.08); }
      .sac-btn[data-danger] { color: #f87171; background: rgba(239, 68, 68, 0.12); border-color: rgba(248, 113, 113, 0.4); }
      .sac-btn[data-danger]:hover:not(:disabled) { background: rgba(239, 68, 68, 0.22); color: #fca5a5; }
      .sac-btn[data-danger-solid] { background: #ef4444; color: #ffffff; border-color: transparent; }
      .sac-btn[data-danger-solid]:hover:not(:disabled) { background: #dc2626; }
      .sac-list { display: flex; flex-direction: column; gap: 8px; }
      .sac-item { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 10px 12px; border-radius: 8px; border: 1px solid var(--dsw-border, rgba(128,128,128,0.18)); }
      .sac-item-main { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
      .sac-item-title { font-size: 13px; font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .sac-item-sub { font-size: 12px; opacity: 0.7; display: flex; gap: 8px; flex-wrap: wrap; }
      .sac-badge { font-size: 11px; padding: 1px 6px; border-radius: 999px; border: 1px solid var(--dsw-border, rgba(128,128,128,0.3)); }
      .sac-actions { display: flex; gap: 8px; flex-shrink: 0; }
      .sac-preview { font-size: 12px; padding: 12px 14px; border-radius: 10px; background: rgba(128,128,128,0.1); border: 1px solid var(--dsw-border, rgba(255,255,255,0.1)); display: flex; flex-direction: column; gap: 10px; }
      .sac-preview-group { display: flex; flex-direction: column; gap: 6px; }
      .sac-preview-group-title { font-size: 12px; font-weight: 600; opacity: 0.85; }
      .sac-preview-item { display: flex; align-items: center; gap: 8px; padding: 6px 8px; border-radius: 6px; background: rgba(0,0,0,0.15); cursor: pointer; }
      .sac-preview-item:hover { background: rgba(255,255,255,0.06); }
      .sac-preview-item-text { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1; }
      .sac-preview-item-title { font-size: 13px; font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .sac-preview-item-sub { font-size: 11px; opacity: 0.72; }
      .sac-error { font-size: 12px; color: #dc2626; }
      .sac-backdrop { position: fixed; inset: 0; background: rgba(0,0,0,0.52); backdrop-filter: blur(4px); display: flex; align-items: center; justify-content: center; z-index: 9999; }
      .sac-dialog { width: min(420px, 90vw); border-radius: 14px; padding: 20px 22px; background: var(--dsw-surface, rgba(28, 28, 32, 0.94)); backdrop-filter: blur(18px); color: var(--dsw-text, #f4f4f5); border: 1px solid var(--dsw-border, rgba(255,255,255,0.12)); display: flex; flex-direction: column; gap: 14px; box-shadow: 0 20px 48px rgba(0,0,0,0.45); }
      .sac-toast { position: fixed; bottom: 20px; right: 20px; z-index: 9999; padding: 10px 14px; border-radius: 8px; background: var(--dsw-surface, #1e1e1e); color: var(--dsw-text, inherit); border: 1px solid var(--dsw-border, rgba(128,128,128,0.3)); box-shadow: 0 8px 24px rgba(0,0,0,0.3); display: flex; align-items: center; gap: 10px; font-size: 13px; }
      .sac-icon-btn { background: transparent; border: none; color: inherit; cursor: pointer; padding: 2px 4px; opacity: 0.75; display: inline-flex; align-items: center; }
      .sac-icon-btn:hover { opacity: 1; color: #f87171; }
      .sac-menu-item { display: flex; align-items: center; gap: 8px; width: 100%; padding: 7px 10px; margin: 0; border: none; border-radius: 8px; background: transparent; color: #f87171; font-size: 14px; line-height: 1.4; text-align: left; cursor: pointer; transition: background-color 120ms ease; box-sizing: border-box; }
      .sac-menu-item:hover { background: rgba(248, 113, 113, 0.14); color: #fca5a5; }
      .sac-menu-item svg { flex-shrink: 0; opacity: 0.92; }
    `

    function TrashIcon() {
      return h('svg', { width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' },
        h('path', { d: 'M3 6h18' }),
        h('path', { d: 'M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2' }),
        h('path', { d: 'M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6' }),
      )
    }

    return {
      name: 'dsh-session-auto-cleaner',
      inject: ['connection', 'slots', 'locale'],
      apply(ctx) {
        const call = async (action, payload = {}) => {
          const res = await globalThis.fetch(ROUTE, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action, ...payload }),
          })
          const data = await res.json().catch(() => null)
          if (!res.ok) {
            return data ?? { ok: false, code: `http-${res.status}`, message: res.statusText }
          }
          return data
        }

        const listeners = new Set()
        let overlayState = { dialog: null, toast: null }
        let toastTimer = null

        const notify = () => {
          for (const fn of listeners) fn(overlayState)
        }

        const setOverlay = (patch) => {
          overlayState = { ...overlayState, ...patch }
          notify()
        }

        const showToast = (message, undoTrashId) => {
          clearTimeout(toastTimer)
          setOverlay({ toast: { message, undoTrashId } })
          toastTimer = setTimeout(() => setOverlay({ toast: null }), 6000)
        }

        const requestDelete = (session) => {
          const sessionId = session?.id ?? session?.sessionId
          if (!sessionId) return
          setOverlay({ dialog: { mode: 'confirm', sessionId, title: session?.title ?? null } })
        }

        const executeDelete = async (sessionId, title, stopActivity) => {
          setOverlay({ dialog: { mode: 'working', sessionId, title } })
          try {
            const res = await call('delete', { sessionId, title, stopActivity })
            if (res?.ok) {
              setOverlay({ dialog: null })
              showToast(text('toast.deleted'), res.trashId)
              return
            }
            if (res?.code === 'busy' && !stopActivity) {
              setOverlay({ dialog: { mode: 'busy', sessionId, title } })
              return
            }
            setOverlay({ dialog: null })
            const keyMap = {
              live: 'toast.live',
              gone: 'toast.gone',
              duplicate: 'toast.inProgress',
              'file-busy': 'toast.busy',
            }
            showToast(text(keyMap[res?.code] ?? 'toast.failed'))
          } catch {
            setOverlay({ dialog: null })
            showToast(text('toast.failed'))
          }
        }

        function SessionMenuItem(props) {
          const { requestDelete: req, t } = props
          const menuOpen = typeof props.useMenuOpenState === 'function' ? props.useMenuOpenState() : undefined
          const setMenuOpen = Array.isArray(menuOpen) ? menuOpen[1] : undefined
          const target = props.session ?? {
            sessionId: props.sessionId ?? props.id,
            title: props.displayTitle ?? props.title ?? null,
          }
          const handleClick = () => {
            if (typeof setMenuOpen === 'function') setMenuOpen(false)
            props.dismiss?.()
            props.close?.()
            if (typeof document !== 'undefined') {
              document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
            }
            req(target)
          }
          if (DropdownMenuItem) {
            return h(DropdownMenuItem, {
              onSelect: handleClick,
              onClick: handleClick,
              style: { color: '#f87171', display: 'flex', alignItems: 'center', gap: '8px' },
            }, h(TrashIcon), h('span', null, pageText(t, 'menu.label')))
          }
          return h('button', {
            type: 'button',
            role: 'menuitem',
            className: 'sac-menu-item',
            onClick: handleClick,
          }, h(TrashIcon), h('span', null, pageText(t, 'menu.label')))
        }

        function SessionRowAction(props) {
          const { requestDelete: req, t } = props
          const target = props.session ?? {
            sessionId: props.sessionId ?? props.id,
            title: props.displayTitle ?? props.title ?? null,
          }
          return h('button', {
            type: 'button',
            className: 'sac-icon-btn',
            title: pageText(t, 'row.label'),
            onClick: (e) => {
              e.stopPropagation()
              req(target)
            },
          }, h(TrashIcon))
        }

        function Overlay({ t }) {
          const [state, setState] = React.useState(overlayState)
          React.useEffect(() => {
            listeners.add(setState)
            return () => listeners.delete(setState)
          }, [])

          const undo = async (trashId) => {
            setOverlay({ toast: null })
            const res = await call('restore', { trashId }).catch(() => null)
            if (res?.ok) {
              showToast(pageText(t, res.reattached === false ? 'toast.restoredUnattached' : 'toast.undone'))
            } else {
              showToast(pageText(t, 'toast.failed'))
            }
          }

          return h(React.Fragment, null,
            state.dialog ? h('div', { className: 'sac-backdrop', onClick: () => state.dialog.mode !== 'working' && setOverlay({ dialog: null }) },
              h('div', { className: 'sac-dialog', onClick: (e) => e.stopPropagation() },
                h('h4', { className: 'sac-title' },
                  state.dialog.mode === 'working'
                    ? pageText(t, 'dialog.workingTitle')
                    : state.dialog.mode === 'busy'
                      ? pageText(t, 'busy.title')
                      : pageText(t, 'dialog.title')),
                h('div', { className: 'sac-meta' },
                  state.dialog.mode === 'working'
                    ? pageText(t, 'dialog.workingBody')
                    : state.dialog.mode === 'busy'
                      ? pageText(t, 'busy.body')
                      : pageText(t, 'dialog.body')),
                state.dialog.mode === 'working' ? null : h('div', { className: 'sac-actions', style: { justifyContent: 'flex-end' } },
                  h('button', { type: 'button', className: 'sac-btn', onClick: () => setOverlay({ dialog: null }) }, pageText(t, 'dialog.cancel')),
                  h('button', {
                    type: 'button',
                    className: 'sac-btn',
                    'data-danger-solid': '',
                    onClick: () => void executeDelete(state.dialog.sessionId, state.dialog.title, state.dialog.mode === 'busy'),
                  }, state.dialog.mode === 'busy' ? pageText(t, 'busy.confirm') : pageText(t, 'dialog.confirm')),
                ),
              ),
            ) : null,
            state.toast ? h('div', { className: 'sac-toast' },
              h('span', null, state.toast.message),
              state.toast.undoTrashId ? h('button', { type: 'button', className: 'sac-btn', onClick: () => void undo(state.toast.undoTrashId) }, pageText(t, 'toast.undo')) : null,
              h('button', { type: 'button', className: 'sac-btn', onClick: () => setOverlay({ toast: null }) }, pageText(t, 'toast.dismiss')),
            ) : null,
          )
        }

        function CleanerPage({ t }) {
          const [config, setConfig] = React.useState(null)
          const [meta, setMeta] = React.useState({ state: null, nextRunAt: null })
          const [entries, setEntries] = React.useState(undefined)
          const [preview, setPreview] = React.useState(null)
          const [excludedSessions, setExcludedSessions] = React.useState(() => new Set())
          const [excludedTrash, setExcludedTrash] = React.useState(() => new Set())
          const [busy, setBusy] = React.useState(false)
          const [saving, setSaving] = React.useState(false)
          const [pendingId, setPendingId] = React.useState(undefined)
          const [confirming, setConfirming] = React.useState(undefined)
          const [failure, setFailure] = React.useState(undefined)

          const loadAll = React.useCallback(async () => {
            setFailure(undefined)
            try {
              const [st, tr] = await Promise.all([call('get-state'), call('list-trash')])
              if (st?.ok) {
                setConfig(st.config)
                setMeta({ state: st.state, nextRunAt: st.nextRunAt })
              } else {
                setFailure(st?.message ?? st?.code ?? 'error')
              }
              if (tr?.ok) {
                setEntries(tr.entries ?? [])
              } else {
                setEntries([])
                setFailure(tr?.message ?? tr?.code ?? 'error')
              }
            } catch (err) {
              setFailure(String(err?.message ?? err))
              setEntries([])
            }
          }, [])

          React.useEffect(() => {
            void loadAll()
          }, [loadAll])

          const saveCfg = async () => {
            if (!config) return
            setSaving(true)
            try {
              const res = await call('save-config', { config })
              if (res?.ok) {
                setConfig(res.config)
                showToast(pageText(t, 'toast.saved'))
                await loadAll()
              } else {
                showToast(pageText(t, 'toast.failed'))
              }
            } catch {
              showToast(pageText(t, 'toast.failed'))
            }
            setSaving(false)
          }

          const triggerCleanup = async (dryRun, useExclusions = false) => {
            setBusy(true)
            try {
              const payload = { dryRun }
              if (!dryRun && useExclusions) {
                payload.excludeSessionIds = Array.from(excludedSessions)
                payload.excludeTrashIds = Array.from(excludedTrash)
              }
              const res = await call('run-cleanup', payload)
              if (res?.ok && res.summary) {
                if (dryRun) {
                  setPreview(res.summary)
                  setExcludedSessions(new Set())
                  setExcludedTrash(new Set())
                } else {
                  setPreview(null)
                  setExcludedSessions(new Set())
                  setExcludedTrash(new Set())
                  showToast(pageText(t, 'toast.runDone', {
                    soft: res.summary.softDeleted.length,
                    arch: res.summary.purgedArchived.length,
                    trash: res.summary.purgedTrash.length,
                  }))
                  await loadAll()
                }
              } else {
                showToast(pageText(t, 'toast.failed'))
              }
            } catch {
              showToast(pageText(t, 'toast.failed'))
            }
            setBusy(false)
          }

          const toggleSessionExclude = (sessionId) => {
            setExcludedSessions((prev) => {
              const next = new Set(prev)
              if (next.has(sessionId)) next.delete(sessionId)
              else next.add(sessionId)
              return next
            })
          }

          const toggleTrashExclude = (trashId) => {
            setExcludedTrash((prev) => {
              const next = new Set(prev)
              if (next.has(trashId)) next.delete(trashId)
              else next.add(trashId)
              return next
            })
          }

          const restore = async (trashId) => {
            setPendingId(trashId)
            try {
              const res = await call('restore', { trashId })
              if (res?.ok) {
                showToast(pageText(t, res.reattached === false ? 'trash.restoredUnattached' : 'trash.restored'))
              } else {
                showToast(`${pageText(t, 'toast.failed')}: ${String(res?.message ?? res?.code ?? '')}`)
              }
            } catch (err) {
              showToast(`${pageText(t, 'toast.failed')}: ${String(err?.message ?? err)}`)
            }
            setPendingId(undefined)
            setConfirming(undefined)
            await loadAll()
          }

          const purge = async (trashId) => {
            if (confirming !== trashId) {
              setConfirming(trashId)
              return
            }
            setPendingId(trashId)
            try {
              const res = await call('purge', { trashId })
              showToast(res?.ok ? pageText(t, 'trash.purged') : pageText(t, 'toast.failed'))
            } catch {
              showToast(pageText(t, 'toast.failed'))
            }
            setPendingId(undefined)
            setConfirming(undefined)
            await loadAll()
          }

          const purgeAll = async () => {
            if (confirming !== '*') {
              setConfirming('*')
              return
            }
            setPendingId('*')
            try {
              const res = await call('purge-all')
              showToast(res?.ok ? pageText(t, 'trash.purgedAll') : pageText(t, 'toast.failed'))
            } catch {
              showToast(pageText(t, 'toast.failed'))
            }
            setPendingId(undefined)
            setConfirming(undefined)
            await loadAll()
          }

          const totalBytes = (entries ?? []).reduce((sum, e) => sum + (Number.isFinite(e.bytes) ? e.bytes : 0), 0)

          return h('div', { className: 'sac-page' },
            h('div', { className: 'sac-head' },
              h('div', null,
                h('h3', { className: 'sac-title' }, pageText(t, 'page.title')),
                h('div', { className: 'sac-meta' }, pageText(t, 'page.subtitle')),
              ),
              h('div', { className: 'sac-spacer' }),
              h('button', { type: 'button', className: 'sac-btn', disabled: busy, onClick: () => void loadAll() }, pageText(t, 'trash.refresh')),
            ),
            failure ? h('div', { className: 'sac-error' }, `${pageText(t, 'trash.failed')}: ${failure}`) : null,

            // Config Card
            config ? h('div', { className: 'sac-card' },
              h('div', { className: 'sac-head' },
                h('h4', { className: 'sac-title' }, pageText(t, 'cfg.title')),
                h('div', { className: 'sac-spacer' }),
                h('span', { className: 'sac-meta' },
                  meta.state?.lastRunAt
                    ? pageText(t, 'cfg.lastRun', { when: formatWhen(meta.state.lastRunAt) })
                    : pageText(t, 'cfg.neverRun')),
              ),
              h('div', { className: 'sac-row' },
                h('label', null,
                  h('input', {
                    type: 'checkbox',
                    checked: config.autoSoftDeleteEnabled,
                    onChange: (e) => setConfig({ ...config, autoSoftDeleteEnabled: e.target.checked }),
                  }),
                  pageText(t, 'cfg.softDelete'),
                ),
                h('input', {
                  type: 'number',
                  min: 1,
                  max: 3650,
                  className: 'sac-num',
                  value: config.inactiveDays,
                  onChange: (e) => setConfig({ ...config, inactiveDays: e.target.value === '' ? '' : Math.max(1, Number(e.target.value) || 1) }),
                  onBlur: () => setConfig((c) => ({ ...c, inactiveDays: Math.max(1, Number(c.inactiveDays) || 7) })),
                }),
                h('span', null, pageText(t, 'cfg.days')),
              ),
              h('div', { className: 'sac-row' },
                h('label', null,
                  h('input', {
                    type: 'checkbox',
                    checked: config.autoPurgeArchivedEnabled,
                    onChange: (e) => setConfig({ ...config, autoPurgeArchivedEnabled: e.target.checked }),
                  }),
                  pageText(t, 'cfg.purgeArchived'),
                ),
                h('input', {
                  type: 'number',
                  min: 1,
                  max: 3650,
                  className: 'sac-num',
                  value: config.archivePurgeDays,
                  onChange: (e) => setConfig({ ...config, archivePurgeDays: e.target.value === '' ? '' : Math.max(1, Number(e.target.value) || 1) }),
                  onBlur: () => setConfig((c) => ({ ...c, archivePurgeDays: Math.max(1, Number(c.archivePurgeDays) || 7) })),
                }),
                h('span', null, pageText(t, 'cfg.days')),
              ),
              h('div', { className: 'sac-row' },
                h('label', null,
                  h('input', {
                    type: 'checkbox',
                    checked: config.autoPurgeTrashEnabled,
                    onChange: (e) => setConfig({ ...config, autoPurgeTrashEnabled: e.target.checked }),
                  }),
                  pageText(t, 'cfg.purgeTrash'),
                ),
                h('input', {
                  type: 'number',
                  min: 1,
                  max: 3650,
                  className: 'sac-num',
                  value: config.trashPurgeDays,
                  onChange: (e) => setConfig({ ...config, trashPurgeDays: e.target.value === '' ? '' : Math.max(1, Number(e.target.value) || 1) }),
                  onBlur: () => setConfig((c) => ({ ...c, trashPurgeDays: Math.max(1, Number(c.trashPurgeDays) || 7) })),
                }),
                h('span', null, pageText(t, 'cfg.days')),
              ),
              h('div', { className: 'sac-row' },
                h('label', null,
                  h('input', {
                    type: 'checkbox',
                    checked: config.skipPinned,
                    onChange: (e) => setConfig({ ...config, skipPinned: e.target.checked }),
                  }),
                  pageText(t, 'cfg.skipPinned'),
                ),
              ),
              h('div', { className: 'sac-head' },
                h('button', { type: 'button', className: 'sac-btn', 'data-primary': '', disabled: saving, onClick: () => void saveCfg() },
                  saving ? pageText(t, 'cfg.saving') : pageText(t, 'cfg.save')),
                h('button', { type: 'button', className: 'sac-btn', disabled: busy, onClick: () => void triggerCleanup(true) },
                  busy ? pageText(t, 'cfg.running') : pageText(t, 'cfg.dryRun')),
                h('button', { type: 'button', className: 'sac-btn', 'data-danger': '', disabled: busy, onClick: () => void triggerCleanup(false) },
                  busy ? pageText(t, 'cfg.running') : pageText(t, 'cfg.runNow')),
                h('div', { className: 'sac-spacer' }),
                meta.nextRunAt ? h('span', { className: 'sac-meta' }, pageText(t, 'cfg.nextRun', { when: formatWhen(meta.nextRunAt) })) : null,
              ),
              preview ? (() => {
                const totalHits = preview.softDeleted.length + preview.purgedArchived.length + preview.purgedTrash.length
                const selectedCount =
                  preview.softDeleted.filter((x) => !excludedSessions.has(x.sessionId)).length +
                  preview.purgedArchived.filter((x) => !excludedSessions.has(x.sessionId)).length +
                  preview.purgedTrash.filter((x) => !excludedTrash.has(x.trashId)).length
                return h('div', { className: 'sac-preview' },
                  h('div', { className: 'sac-head' },
                    h('strong', null, pageText(t, 'preview.title')),
                    h('div', { className: 'sac-spacer' }),
                    totalHits > 0 ? h('button', {
                      type: 'button',
                      className: 'sac-btn',
                      'data-danger-solid': '',
                      disabled: busy || selectedCount === 0,
                      onClick: () => void triggerCleanup(false, true),
                    }, pageText(t, 'preview.runSelected', { count: selectedCount })) : null,
                  ),
                  totalHits === 0
                    ? h('span', null, pageText(t, 'preview.none'))
                    : h(React.Fragment, null,
                      h('span', null, pageText(t, 'preview.summary', {
                        soft: preview.softDeleted.length,
                        arch: preview.purgedArchived.length,
                        trash: preview.purgedTrash.length,
                      })),
                      preview.softDeleted.length > 0 ? h('div', { className: 'sac-preview-group' },
                        h('div', { className: 'sac-preview-group-title' }, `${pageText(t, 'preview.groupSoft')} (${preview.softDeleted.length})`),
                        preview.softDeleted.map((item) => h('label', { key: item.sessionId, className: 'sac-preview-item' },
                          h('input', {
                            type: 'checkbox',
                            checked: !excludedSessions.has(item.sessionId),
                            onChange: () => toggleSessionExclude(item.sessionId),
                          }),
                          h('div', { className: 'sac-preview-item-text' },
                            h('div', { className: 'sac-preview-item-title' }, item.title || pageText(t, 'trash.untitled')),
                            h('div', { className: 'sac-preview-item-sub' }, pageText(t, 'preview.idleMeta', {
                              days: item.idleDays,
                              date: item.lastActiveDate || '-',
                              size: formatBytes(item.bytes),
                            })),
                          ),
                        )),
                      ) : null,
                      preview.purgedArchived.length > 0 ? h('div', { className: 'sac-preview-group' },
                        h('div', { className: 'sac-preview-group-title' }, `${pageText(t, 'preview.groupArch')} (${preview.purgedArchived.length})`),
                        preview.purgedArchived.map((item) => h('label', { key: item.sessionId, className: 'sac-preview-item' },
                          h('input', {
                            type: 'checkbox',
                            checked: !excludedSessions.has(item.sessionId),
                            onChange: () => toggleSessionExclude(item.sessionId),
                          }),
                          h('div', { className: 'sac-preview-item-text' },
                            h('div', { className: 'sac-preview-item-title' }, item.title || pageText(t, 'trash.untitled')),
                            h('div', { className: 'sac-preview-item-sub' }, pageText(t, 'preview.archMeta', {
                              days: item.archivedDays,
                              date: item.archivedSince || '-',
                              size: formatBytes(item.bytes),
                            })),
                          ),
                        )),
                      ) : null,
                      preview.purgedTrash.length > 0 ? h('div', { className: 'sac-preview-group' },
                        h('div', { className: 'sac-preview-group-title' }, `${pageText(t, 'preview.groupTrash')} (${preview.purgedTrash.length})`),
                        preview.purgedTrash.map((item) => h('label', { key: item.trashId, className: 'sac-preview-item' },
                          h('input', {
                            type: 'checkbox',
                            checked: !excludedTrash.has(item.trashId),
                            onChange: () => toggleTrashExclude(item.trashId),
                          }),
                          h('div', { className: 'sac-preview-item-text' },
                            h('div', { className: 'sac-preview-item-title' }, item.title || pageText(t, 'trash.untitled')),
                            h('div', { className: 'sac-preview-item-sub' }, pageText(t, 'preview.trashMeta', {
                              days: item.trashedDays,
                              date: item.deletedDate || '-',
                              size: formatBytes(item.bytes),
                            })),
                          ),
                        )),
                      ) : null,
                    ),
                )
              })() : null,
            ) : null,

            // Trash Card
            h('div', { className: 'sac-card' },
              h('div', { className: 'sac-head' },
                h('h4', { className: 'sac-title' }, pageText(t, 'trash.title')),
                entries === undefined
                  ? h('span', { className: 'sac-meta' }, pageText(t, 'trash.loading'))
                  : h('span', { className: 'sac-meta' }, pageText(t, 'trash.count', { count: entries.length, size: formatBytes(totalBytes) })),
                h('div', { className: 'sac-spacer' }),
                entries && entries.length > 0 ? h('button', {
                  type: 'button',
                  className: 'sac-btn',
                  'data-danger': '',
                  disabled: pendingId !== undefined,
                  onClick: () => void purgeAll(),
                }, confirming === '*' ? pageText(t, 'trash.purgeAllConfirm') : pageText(t, 'trash.purgeAll')) : null,
              ),
              entries === undefined ? null : entries.length === 0
                ? h('div', { className: 'sac-meta' }, pageText(t, 'trash.empty'))
                : h('div', { className: 'sac-list' },
                  entries.map((item) => h('div', { key: item.trashId, className: 'sac-item' },
                    h('div', { className: 'sac-item-main' },
                      h('div', { className: 'sac-item-title' }, item.title || pageText(t, 'trash.untitled')),
                      h('div', { className: 'sac-item-sub' },
                        h('span', { className: 'sac-badge' }, item.reason === 'auto-inactive' ? pageText(t, 'trash.reasonAuto') : pageText(t, 'trash.reasonManual')),
                        h('span', null, formatWhen(item.deletedAt)),
                        h('span', null, pageText(t, 'trash.remaining', { days: item.remainingDays })),
                        h('span', null, formatBytes(item.bytes)),
                      ),
                    ),
                    h('div', { className: 'sac-actions' },
                      h('button', {
                        type: 'button',
                        className: 'sac-btn',
                        disabled: pendingId !== undefined,
                        onClick: () => void restore(item.trashId),
                      }, pageText(t, 'trash.restore')),
                      h('button', {
                        type: 'button',
                        className: 'sac-btn',
                        'data-danger': '',
                        disabled: pendingId !== undefined,
                        onClick: () => void purge(item.trashId),
                      }, confirming === item.trashId ? pageText(t, 'trash.purgeConfirm') : pageText(t, 'trash.purge')),
                    ),
                  )),
                ),
            ),
          )
        }

        ctx.effect(() => {
          if (typeof document === 'undefined') return () => {}
          let style = document.getElementById(STYLE_ID)
          if (style === null) {
            style = document.createElement('style')
            style.id = STYLE_ID
            document.head.appendChild(style)
          }
          style.textContent = CSS
          return () => style.remove()
        }, 'session-auto-cleaner: styles')

        try {
          ctx.effect(() => ctx.locale.register(NS, { en: EN, zh: ZH }), 'session-auto-cleaner: dictionaries')
        } catch {}

        ctx.slots.inject('sidebar.workspaces.session.menu.item', () => ctx.slots.register({
          name: 'sidebar.workspaces.session.menu.item',
          id: 'session-auto-cleaner.menu',
          order: 500,
          locale: NS,
          inject: () => ({ requestDelete }),
        }, SessionMenuItem))

        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'session-auto-cleaner.overlay',
          order: 900,
          locale: NS,
        }, Overlay))

        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config',
          key: 'dsh-session-auto-cleaner',
          locale: NS,
        }, CleanerPage))
      },
    }
  },
})
