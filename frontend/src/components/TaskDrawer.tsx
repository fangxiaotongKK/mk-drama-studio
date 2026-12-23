import { CheckCircle2, Clock, Loader2, RefreshCw, Trash2, XCircle } from 'lucide-react'
import { api } from '../api/client'
import { useStudio } from '../context/StudioContext'
import { Drawer } from './OverlayPrimitives'

export function TaskDrawer() {
  const { tasks, taskDrawerOpen, setTaskDrawerOpen, refreshTasks, notify, confirmDelete } = useStudio()

  const handleRetry = async (id: string) => {
    try {
      await api.retryTask(id)
      await refreshTasks()
      notify('已重新加入队列', 'info')
    } catch (e: any) {
      notify(e.message, 'error')
    }
  }

  const handleClear = async () => {
    const ok = await confirmDelete({
      title: '清理已结束的任务记录？',
      message: '将移除队列中所有已完成或失败的历史记录（不会删除已生成的图片和视频）。',
      confirmLabel: '确认清理',
    })
    if (!ok) return
    try {
      await api.clearCompletedTasks()
      await refreshTasks()
      notify('已清理结束任务', 'success')
    } catch (e: any) {
      notify(e.message, 'error')
    }
  }

  return (
    <Drawer
      open={taskDrawerOpen}
      onClose={() => setTaskDrawerOpen(false)}
      title="异步任务队列"
      subtitle="批量生成进度与失败重试"
      headerRight={
        <button
          onClick={handleClear}
          disabled={!tasks.some((t) => t.status === 'succeeded' || t.status === 'failed')}
          className="studio-icon-btn"
          title="清理已结束任务"
        >
          <Trash2 className="h-4 w-4" />
        </button>
      }
    >
      {tasks.length === 0 ? (
        <div className="flex h-64 flex-col items-center justify-center gap-2 text-center text-xs text-[var(--text-muted)]">
          <Clock className="h-7 w-7 opacity-40" />
          <span>当前没有运行中的任务</span>
        </div>
      ) : (
        <div className="space-y-2">
          {tasks.map((t) => (
            <div key={t.id} className="card-subtle p-3.5 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  {t.status === 'running' && (
                    <Loader2 className="h-4 w-4 shrink-0 animate-spin text-[var(--accent)]" />
                  )}
                  {t.status === 'queued' && (
                    <Clock className="h-4 w-4 shrink-0 text-[var(--warning)]" />
                  )}
                  {t.status === 'succeeded' && (
                    <CheckCircle2 className="h-4 w-4 shrink-0 text-[var(--success)]" />
                  )}
                  {t.status === 'failed' && (
                    <XCircle className="h-4 w-4 shrink-0 text-[var(--danger)]" />
                  )}
                  <span className="truncate text-[13px] font-medium text-[var(--text-primary)]">
                    {t.title}
                  </span>
                </div>
                <span className="pill-badge shrink-0">
                  {t.status === 'queued'
                    ? '排队中'
                    : t.status === 'running'
                      ? `${t.progress}%`
                      : t.status === 'succeeded'
                        ? '已完成'
                        : '失败'}
                </span>
              </div>

              {(t.status === 'running' || t.status === 'queued') && (
                <div className="progress-track">
                  <div
                    className="progress-fill"
                    style={{ width: `${Math.max(12, t.progress)}%` }}
                  />
                </div>
              )}

              {t.error_message && (
                <div className="rounded-xl bg-[var(--danger-soft)] px-3 py-2 text-xs text-[var(--danger)] break-all">
                  {t.error_message}
                </div>
              )}

              {t.status === 'failed' && (
                <div className="flex justify-end">
                  <button
                    onClick={() => handleRetry(t.id)}
                    className="inline-flex items-center gap-1 text-xs font-medium text-[var(--accent-text)] hover:underline"
                  >
                    <RefreshCw className="h-3 w-3" /> 重试
                  </button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </Drawer>
  )
}
