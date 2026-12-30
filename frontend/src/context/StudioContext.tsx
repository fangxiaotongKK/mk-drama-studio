import { AlertTriangle, Bell, CheckCircle2, X, XCircle } from 'lucide-react'
import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { api } from '../api/client'
import type { ModelProvider, PinnedModelsMap, StudioTask } from '../types'
import { subscribeStudioSync } from '../utils/crossTabSync'
import {
  isSoundAlertEnabled,
  playTaskAlertSound,
  requestDesktopNotificationPermission,
  sendDesktopNotification,
  setSoundAlertEnabled,
  unlockAudioContext,
} from '../utils/taskAlert'

export type StudioTheme = 'light' | 'dark'

interface ToastItem {
  id: number
  type: 'info' | 'success' | 'error'
  text: string
}

interface CompletionPopupItem {
  id: string
  taskId: string
  kind: 'success' | 'error'
  title: string
  detail: string
  durationLabel: string
}

export interface ConfirmDeleteOptions {
  title: string
  message: string
  confirmLabel?: string
}

interface StudioContextValue {
  theme: StudioTheme
  toggleTheme: () => void
  soundAlertEnabled: boolean
  toggleSoundAlert: () => void
  providers: ModelProvider[]
  pinnedModels: PinnedModelsMap
  togglePinModel: (capability: 'image' | 'video', modelKey: string) => Promise<boolean>
  refreshPinnedModels: () => Promise<void>
  tasks: StudioTask[]
  activeTaskCount: number
  taskDrawerOpen: boolean
  setTaskDrawerOpen: (open: boolean) => void
  refreshProviders: () => Promise<void>
  refreshTasks: () => Promise<void>
  notify: (text: string, type?: 'info' | 'success' | 'error') => void
  confirmDelete: (options: ConfirmDeleteOptions) => Promise<boolean>
  taskVersion: number
  assetSyncVersion: number
  dataSyncVersion: number
  splitCanvasOpen: boolean
  setSplitCanvasOpen: React.Dispatch<React.SetStateAction<boolean>>
  splitCanvasMaximized: boolean
  setSplitCanvasMaximized: React.Dispatch<React.SetStateAction<boolean>>
  splitLeftPct: number
  setSplitLeftPct: React.Dispatch<React.SetStateAction<number>>
}

function formatPopupElapsed(startIso?: string | null, endIso?: string | null): string {
  if (!startIso || !endIso) return ''
  const s = new Date(startIso).getTime()
  const e = new Date(endIso).getTime()
  if (Number.isNaN(s) || Number.isNaN(e) || e <= s) return ''
  const sec = Math.round((e - s) / 1000)
  if (sec < 60) return `耗时 ${sec} 秒`
  const m = Math.floor(sec / 60)
  const rem = sec % 60
  return rem > 0 ? `耗时 ${m} 分 ${rem} 秒` : `耗时 ${m} 分钟`
}

const StudioContext = createContext<StudioContextValue | null>(null)

export function StudioProvider({ children }: { children: React.ReactNode }) {
  const [theme, setTheme] = useState<StudioTheme>(() => {
    const saved = localStorage.getItem('mk_studio_theme')
    return saved === 'light' || saved === 'dark' ? saved : 'dark'
  })
  const [soundAlertEnabled, setSoundAlertState] = useState<boolean>(() => isSoundAlertEnabled())
  const soundAlertRef = useRef<boolean>(soundAlertEnabled)
  soundAlertRef.current = soundAlertEnabled
  const [providers, setProviders] = useState<ModelProvider[]>([])
  const [pinnedModels, setPinnedModels] = useState<PinnedModelsMap>({ image: [], video: [] })
  const [tasks, setTasks] = useState<StudioTask[]>([])
  const [taskDrawerOpen, setTaskDrawerOpen] = useState(false)
  const [toasts, setToasts] = useState<ToastItem[]>([])
  const [completionPopups, setCompletionPopups] = useState<CompletionPopupItem[]>([])
  const [taskVersion, setTaskVersion] = useState(0)
  const [assetSyncVersion, setAssetSyncVersion] = useState(0)
  const [dataSyncVersion, setDataSyncVersion] = useState(0)
  const [splitCanvasOpen, setSplitCanvasOpen] = useState<boolean>(() => {
    try {
      return localStorage.getItem('mk_split_canvas_open') === '1'
    } catch {
      return false
    }
  })
  const [splitCanvasMaximized, setSplitCanvasMaximized] = useState<boolean>(false)
  const [splitLeftPct, setSplitLeftPct] = useState<number>(() => {
    try {
      const raw = Number(localStorage.getItem('mk_split_left_pct'))
      if (Number.isFinite(raw) && raw >= 26 && raw <= 74) return Math.round(raw)
    } catch {
      // ignore
    }
    return 50
  })

  useEffect(() => {
    try {
      localStorage.setItem('mk_split_canvas_open', splitCanvasOpen ? '1' : '0')
    } catch {
      // ignore
    }
  }, [splitCanvasOpen])

  useEffect(() => {
    try {
      localStorage.setItem('mk_split_left_pct', String(splitLeftPct))
    } catch {
      // ignore
    }
  }, [splitLeftPct])
  const [confirmState, setConfirmState] = useState<ConfirmDeleteOptions | null>(null)
  const confirmResolverRef = useRef<((ok: boolean) => void) | null>(null)
  const prevTaskStatusRef = useRef<Map<string, string>>(new Map())
  const hasSeededTasksRef = useRef<boolean>(false)
  const popupTimersRef = useRef<Map<string, number>>(new Map())

  const dismissCompletionPopup = useCallback((popupId: string) => {
    const timer = popupTimersRef.current.get(popupId)
    if (timer) {
      window.clearTimeout(timer)
      popupTimersRef.current.delete(popupId)
    }
    setCompletionPopups((prev) => prev.filter((p) => p.id !== popupId))
  }, [])

  const pushCompletionPopup = useCallback(
    (item: Omit<CompletionPopupItem, 'id'>) => {
      const id = `${item.taskId}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
      setCompletionPopups((prev) => [{ ...item, id }, ...prev].slice(0, 4))
      const timer = window.setTimeout(() => {
        popupTimersRef.current.delete(id)
        setCompletionPopups((prev) => prev.filter((p) => p.id !== id))
      }, 12000)
      popupTimersRef.current.set(id, timer)
    },
    [],
  )

  useEffect(() => {
    const onFirstInteract = () => {
      unlockAudioContext()
    }
    window.addEventListener('pointerdown', onFirstInteract, { once: true })
    window.addEventListener('keydown', onFirstInteract, { once: true })
    return () => {
      window.removeEventListener('pointerdown', onFirstInteract)
      window.removeEventListener('keydown', onFirstInteract)
    }
  }, [])

  const toggleSoundAlert = useCallback(() => {
    setSoundAlertState((prev) => {
      const next = !prev
      setSoundAlertEnabled(next)
      if (next) {
        unlockAudioContext()
        playTaskAlertSound('success')
      }
      return next
    })
  }, [])

  const confirmDelete = useCallback((options: ConfirmDeleteOptions): Promise<boolean> => {
    return new Promise((resolve) => {
      if (confirmResolverRef.current) {
        confirmResolverRef.current(false)
      }
      confirmResolverRef.current = resolve
      setConfirmState(options)
    })
  }, [])

  const closeConfirm = useCallback((confirmed: boolean) => {
    setConfirmState(null)
    const resolver = confirmResolverRef.current
    confirmResolverRef.current = null
    resolver?.(confirmed)
  }, [])

  useEffect(() => {
    if (!confirmState) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        closeConfirm(false)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [confirmState, closeConfirm])

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme)
    localStorage.setItem('mk_studio_theme', theme)
  }, [theme])

  const toggleTheme = useCallback(() => {
    setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'))
  }, [])

  const notify = useCallback((text: string, type: 'info' | 'success' | 'error' = 'info') => {
    const id = Date.now() + Math.random()
    setToasts((prev) => [...prev, { id, type, text }])
    setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id))
    }, 3400)
  }, [])

  const refreshProviders = useCallback(async () => {
    try {
      const list = await api.listProviders()
      setProviders(list)
    } catch {
      // ignore during startup
    }
  }, [])

  const refreshPinnedModels = useCallback(async () => {
    try {
      const res = await api.getPinnedModels()
      setPinnedModels({
        image: Array.isArray(res?.image) ? res.image : [],
        video: Array.isArray(res?.video) ? res.video : [],
      })
    } catch {
      // ignore during startup
    }
  }, [])

  const togglePinModel = useCallback(
    async (capability: 'image' | 'video', modelKey: string): Promise<boolean> => {
      if (!modelKey) return false
      let optimisticPinned = false
      setPinnedModels((prev) => {
        const cur = prev[capability] || []
        const exists = cur.includes(modelKey)
        optimisticPinned = !exists
        const next = exists ? cur.filter((k) => k !== modelKey) : [...cur, modelKey]
        return { ...prev, [capability]: next }
      })
      try {
        const res = await api.togglePinnedModel(capability, modelKey)
        setPinnedModels({
          image: Array.isArray(res?.image) ? res.image : [],
          video: Array.isArray(res?.video) ? res.video : [],
        })
        return Boolean(res?.pinned)
      } catch (e: any) {
        await refreshPinnedModels()
        notify(e?.message || '更新置顶状态失败', 'error')
        return !optimisticPinned
      }
    },
    [notify, refreshPinnedModels],
  )

  const refreshTasks = useCallback(async () => {
    try {
      const list = await api.listTasks()
      const newlyFinished: StudioTask[] = []

      if (!hasSeededTasksRef.current) {
        hasSeededTasksRef.current = true
        prevTaskStatusRef.current = new Map(list.map((t) => [t.id, t.status]))
      } else {
        const prevMap = prevTaskStatusRef.current
        const nowMs = Date.now()
        for (const t of list) {
          const oldSt = prevMap.get(t.id)
          const wasActive = oldSt === 'queued' || oldSt === 'running'
          const isFastNewDone =
            !oldSt &&
            (t.status === 'succeeded' || t.status === 'failed') &&
            t.created_at &&
            nowMs - new Date(t.created_at).getTime() < 45_000
          if ((wasActive || isFastNewDone) && (t.status === 'succeeded' || t.status === 'failed')) {
            newlyFinished.push(t)
          }
        }
        prevTaskStatusRef.current = new Map(list.map((t) => [t.id, t.status]))
      }

      if (list.some((t) => t.status === 'queued' || t.status === 'running')) {
        requestDesktopNotificationPermission()
      }

      if (newlyFinished.length > 0) {
        const hasSuccess = newlyFinished.some((t) => t.status === 'succeeded')
        if (soundAlertRef.current) {
          playTaskAlertSound(hasSuccess ? 'success' : 'error')
        }
        for (const t of newlyFinished) {
          const elapsed = formatPopupElapsed(t.created_at, t.updated_at)
          if (t.status === 'failed') {
            const detail = t.error_message || '请查看任务队列详情'
            pushCompletionPopup({
              taskId: t.id,
              kind: 'error',
              title: `${t.title} 失败`,
              detail,
              durationLabel: elapsed,
            })
            sendDesktopNotification(`MK 短剧工坊 · ${t.title} 失败`, detail)
          } else {
            const autoHeads = Number((t.result as any)?.auto_masked_heads || 0)
            const detail =
              autoHeads > 0
                ? `生成已完成，并自动去小头 ${autoHeads} 处，可立即预览`
                : '生成已完成并自动放回对应位置，可立即预览'
            pushCompletionPopup({
              taskId: t.id,
              kind: 'success',
              title: `${t.title} 已完成`,
              detail,
              durationLabel: elapsed,
            })
            sendDesktopNotification(`MK 短剧工坊 · ${t.title} 已完成`, detail)
          }
        }
        setTaskVersion((v) => v + 1)
      }

      setTasks((prev) => {
        const prevFinished = prev.filter((t) => t.status === 'succeeded' || t.status === 'failed').length
        const nextFinished = list.filter((t) => t.status === 'succeeded' || t.status === 'failed').length
        if (newlyFinished.length === 0 && nextFinished > prevFinished) {
          setTaskVersion((v) => v + 1)
        }
        // Avoid triggering full-app React re-renders every few seconds when task list hasn't changed
        if (
          prev.length === list.length &&
          prev.every((pt, i) => {
            const nt = list[i]
            return (
              pt.id === nt.id &&
              pt.status === nt.status &&
              pt.progress === nt.progress &&
              pt.updated_at === nt.updated_at &&
              pt.error_message === nt.error_message
            )
          })
        ) {
          return prev
        }
        return list
      })
    } catch {
      // ignore
    }
  }, [pushCompletionPopup])

  useEffect(() => {
    refreshProviders()
    refreshPinnedModels()
    refreshTasks()
  }, [refreshProviders, refreshPinnedModels, refreshTasks])

  const activeTaskCount = tasks.filter((t) => t.status === 'queued' || t.status === 'running').length

  useEffect(() => {
    const interval = setInterval(
      () => {
        refreshTasks()
      },
      activeTaskCount > 0 ? 1200 : 4500,
    )
    return () => clearInterval(interval)
  }, [activeTaskCount, refreshTasks])

  // Real-time cross-tab sync (BroadcastChannel + localStorage fallback) & cross-browser focus sync
  useEffect(() => {
    let assetTimer: number | null = null
    let dataTimer: number | null = null
    const bumpAssets = () => {
      if (assetTimer) window.clearTimeout(assetTimer)
      assetTimer = window.setTimeout(() => {
        assetTimer = null
        setAssetSyncVersion((v) => v + 1)
      }, 120)
    }
    const bumpData = () => {
      if (dataTimer) window.clearTimeout(dataTimer)
      dataTimer = window.setTimeout(() => {
        dataTimer = null
        setDataSyncVersion((v) => v + 1)
      }, 140)
    }

    const unsub = subscribeStudioSync((evt) => {
      if (evt.scope === 'canvas') {
        // Handled directly by InfiniteCanvasStudio per canvasId without reloading shot lists
        return
      }
      if (evt.scope === 'providers') {
        refreshProviders()
        refreshPinnedModels()
        return
      }
      if (evt.scope === 'assets') {
        bumpAssets()
      } else if (evt.scope === 'all') {
        bumpAssets()
        bumpData()
      } else {
        bumpData()
      }
    })

    // Cross-browser fallback (e.g. Chrome + Edge side by side): silently refresh assets/voices when returning to window
    let blurredAt = 0
    const onBlur = () => {
      blurredAt = Date.now()
    }
    const onFocusOrVisible = () => {
      if (document.visibilityState === 'hidden') return
      if (blurredAt > 0 && Date.now() - blurredAt >= 1200) {
        blurredAt = 0
        bumpAssets()
        refreshPinnedModels()
      }
    }
    window.addEventListener('blur', onBlur)
    window.addEventListener('focus', onFocusOrVisible)
    document.addEventListener('visibilitychange', onFocusOrVisible)

    return () => {
      unsub()
      if (assetTimer) window.clearTimeout(assetTimer)
      if (dataTimer) window.clearTimeout(dataTimer)
      window.removeEventListener('blur', onBlur)
      window.removeEventListener('focus', onFocusOrVisible)
      document.removeEventListener('visibilitychange', onFocusOrVisible)
    }
  }, [refreshProviders, refreshPinnedModels])

  const contextValue = useMemo<StudioContextValue>(
    () => ({
      theme,
      toggleTheme,
      soundAlertEnabled,
      toggleSoundAlert,
      providers,
      pinnedModels,
      togglePinModel,
      refreshPinnedModels,
      tasks,
      activeTaskCount,
      taskDrawerOpen,
      setTaskDrawerOpen,
      refreshProviders,
      refreshTasks,
      notify,
      confirmDelete,
      taskVersion,
      assetSyncVersion,
      dataSyncVersion,
      splitCanvasOpen,
      setSplitCanvasOpen,
      splitCanvasMaximized,
      setSplitCanvasMaximized,
      splitLeftPct,
      setSplitLeftPct,
    }),
    [
      theme,
      toggleTheme,
      soundAlertEnabled,
      toggleSoundAlert,
      providers,
      pinnedModels,
      togglePinModel,
      refreshPinnedModels,
      tasks,
      activeTaskCount,
      taskDrawerOpen,
      refreshProviders,
      refreshTasks,
      notify,
      confirmDelete,
      taskVersion,
      assetSyncVersion,
      dataSyncVersion,
      splitCanvasOpen,
      splitCanvasMaximized,
      splitLeftPct,
    ],
  )

  return (
    <StudioContext.Provider value={contextValue}>
      {children}

      {/* Global Delete Confirmation Modal (Safe-Default: Cancel focused, Esc cancels) */}
      {confirmState && (
        <div
          className="fixed inset-0 z-[120] flex items-center justify-center p-4"
          style={{
            backgroundColor: 'var(--bg-overlay)',
            backdropFilter: 'blur(8px)',
            WebkitBackdropFilter: 'blur(8px)',
          }}
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) closeConfirm(false)
          }}
        >
          <div
            role="alertdialog"
            aria-modal="true"
            style={{
              backgroundColor: 'var(--bg-elevated)',
              boxShadow: 'var(--shadow-modal)',
            }}
            className="w-full max-w-[360px] rounded-3xl px-6 pt-6 pb-5 text-center"
          >
            <div className="flex flex-col items-center">
              <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-[var(--danger-soft)] text-[var(--danger)]">
                <AlertTriangle className="h-5 w-5" />
              </div>
              <h3 className="mt-3.5 text-[15px] font-semibold leading-snug text-[var(--text-primary)] break-words max-w-full">
                {confirmState.title}
              </h3>
              <p className="mt-1.5 text-xs leading-relaxed text-[var(--text-secondary)] break-words max-w-full">
                {confirmState.message}
              </p>
            </div>
            <div className="mt-5 grid grid-cols-2 gap-2.5">
              <button
                type="button"
                autoFocus
                onClick={() => closeConfirm(false)}
                className="studio-btn w-full justify-center py-2 text-xs"
              >
                取消
              </button>
              <button
                type="button"
                onClick={() => closeConfirm(true)}
                className="inline-flex w-full items-center justify-center rounded-2xl bg-rose-600 py-2 text-xs font-medium text-white shadow-sm hover:bg-rose-500 active:scale-[0.98] transition cursor-pointer"
              >
                {confirmState.confirmLabel || '确认删除'}
              </button>
            </div>
          </div>
        </div>
      )}
      {/* Generation Completion Mini-Popup Notifications (Top-Right) */}
      {completionPopups.length > 0 && (
        <div className="fixed top-16 right-5 z-[110] flex w-[348px] max-w-[calc(100vw-2.5rem)] flex-col gap-2.5 pointer-events-none">
          {completionPopups.map((p) => {
            const isSuccess = p.kind === 'success'
            return (
              <div
                key={p.id}
                role="status"
                style={{
                  backgroundColor: 'var(--bg-elevated)',
                  boxShadow: 'var(--shadow-modal)',
                }}
                className={`pointer-events-auto overflow-hidden rounded-2xl border p-3.5 transition ${
                  isSuccess
                    ? 'border-emerald-500/35'
                    : 'border-rose-500/40'
                }`}
              >
                <div className="flex items-start gap-3">
                  <div
                    className={`mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-xl ${
                      isSuccess
                        ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
                        : 'bg-rose-500/15 text-rose-600 dark:text-rose-400'
                    }`}
                  >
                    {isSuccess ? (
                      <CheckCircle2 className="h-4.5 w-4.5" />
                    ) : (
                      <XCircle className="h-4.5 w-4.5" />
                    )}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate text-[13px] font-semibold text-[var(--text-primary)]">
                        {p.title}
                      </span>
                      <button
                        type="button"
                        onClick={() => dismissCompletionPopup(p.id)}
                        className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] transition cursor-pointer shrink-0"
                        aria-label="关闭提醒"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </div>
                    <p className="mt-0.5 line-clamp-2 text-[11.5px] leading-relaxed text-[var(--text-secondary)]">
                      {p.detail}
                    </p>
                    <div className="mt-2 flex items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1 text-[10.5px] text-[var(--text-muted)]">
                        <Bell className="h-3 w-3 opacity-70" />
                        {p.durationLabel || '刚刚完成'}
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          dismissCompletionPopup(p.id)
                          setTaskDrawerOpen(true)
                        }}
                        className="rounded-lg bg-[var(--accent-soft)] px-2 py-0.5 text-[11px] font-medium text-[var(--accent-text)] hover:opacity-90 transition cursor-pointer"
                      >
                        查看队列
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            )
          })}
        </div>
      )}

      {/* Frosted Floating Toasts */}
      <div className="fixed bottom-6 right-6 z-[100] flex flex-col gap-2 pointer-events-none">
        {toasts.map((t) => (
          <div
            key={t.id}
            style={{
              backgroundColor: 'var(--bg-elevated)',
              boxShadow: 'var(--shadow-modal)',
            }}
            className="pointer-events-auto flex items-center gap-2.5 rounded-2xl px-4 py-2.5 text-[13px] font-medium text-[var(--text-primary)] backdrop-blur-xl"
          >
            <span
              className="h-2 w-2 shrink-0 rounded-full"
              style={{
                backgroundColor:
                  t.type === 'error'
                    ? 'var(--danger)'
                    : t.type === 'success'
                      ? 'var(--success)'
                      : 'var(--accent)',
              }}
            />
            <span>{t.text}</span>
          </div>
        ))}
      </div>
    </StudioContext.Provider>
  )
}

export function useStudio() {
  const ctx = useContext(StudioContext)
  if (!ctx) throw new Error('useStudio must be used within StudioProvider')
  return ctx
}
