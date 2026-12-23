import { AlertTriangle } from 'lucide-react'
import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react'
import { api } from '../api/client'
import type { ModelProvider, StudioTask } from '../types'

export type StudioTheme = 'light' | 'dark'

interface ToastItem {
  id: number
  type: 'info' | 'success' | 'error'
  text: string
}

export interface ConfirmDeleteOptions {
  title: string
  message: string
  confirmLabel?: string
}

interface StudioContextValue {
  theme: StudioTheme
  toggleTheme: () => void
  providers: ModelProvider[]
  tasks: StudioTask[]
  activeTaskCount: number
  taskDrawerOpen: boolean
  setTaskDrawerOpen: (open: boolean) => void
  refreshProviders: () => Promise<void>
  refreshTasks: () => Promise<void>
  notify: (text: string, type?: 'info' | 'success' | 'error') => void
  confirmDelete: (options: ConfirmDeleteOptions) => Promise<boolean>
  taskVersion: number
}

const StudioContext = createContext<StudioContextValue | null>(null)

export function StudioProvider({ children }: { children: React.ReactNode }) {
  const [theme, setTheme] = useState<StudioTheme>(() => {
    const saved = localStorage.getItem('mk_studio_theme')
    return saved === 'light' || saved === 'dark' ? saved : 'dark'
  })
  const [providers, setProviders] = useState<ModelProvider[]>([])
  const [tasks, setTasks] = useState<StudioTask[]>([])
  const [taskDrawerOpen, setTaskDrawerOpen] = useState(false)
  const [toasts, setToasts] = useState<ToastItem[]>([])
  const [taskVersion, setTaskVersion] = useState(0)
  const [confirmState, setConfirmState] = useState<ConfirmDeleteOptions | null>(null)
  const confirmResolverRef = useRef<((ok: boolean) => void) | null>(null)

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

  const refreshTasks = useCallback(async () => {
    try {
      const list = await api.listTasks()
      setTasks((prev) => {
        const prevMap = new Map(prev.map((t) => [t.id, t.status]))
        let changed = false
        for (const t of list) {
          const oldSt = prevMap.get(t.id)
          if (
            (oldSt === 'queued' || oldSt === 'running') &&
            (t.status === 'succeeded' || t.status === 'failed')
          ) {
            changed = true
            if (t.status === 'failed') {
              notify(`${t.title} 失败：${t.error_message || '请查看任务队列详情'}`, 'error')
            } else if (t.status === 'succeeded') {
              const autoHeads = Number((t.result as any)?.auto_masked_heads || 0)
              notify(
                autoHeads > 0
                  ? `${t.title} 已完成（已自动去小头 ${autoHeads} 处）`
                  : `${t.title} 已完成`,
                'success',
              )
            }
          }
        }
        const prevFinished = prev.filter((t) => t.status === 'succeeded' || t.status === 'failed').length
        const nextFinished = list.filter((t) => t.status === 'succeeded' || t.status === 'failed').length
        if (changed || nextFinished > prevFinished) {
          setTaskVersion((v) => v + 1)
        }
        return list
      })
    } catch {
      // ignore
    }
  }, [notify])

  useEffect(() => {
    refreshProviders()
    refreshTasks()
  }, [refreshProviders, refreshTasks])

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

  return (
    <StudioContext.Provider
      value={{
        theme,
        toggleTheme,
        providers,
        tasks,
        activeTaskCount,
        taskDrawerOpen,
        setTaskDrawerOpen,
        refreshProviders,
        refreshTasks,
        notify,
        confirmDelete,
        taskVersion,
      }}
    >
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
