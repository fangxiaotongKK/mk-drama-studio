import { CheckCircle2, Clock, Download, Gauge, Loader2, RefreshCw, Trash2, Volume2, VolumeX, XCircle } from 'lucide-react'
import { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { api } from '../api/client'
import { useStudio } from '../context/StudioContext'
import type { StudioTask } from '../types'
import { Drawer } from './OverlayPrimitives'

function formatTaskTime(iso?: string | null): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const now = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  const hms = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate()
  return sameDay ? hms : `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hms}`
}

function formatTaskDuration(startIso?: string | null, endIso?: string | null): string {
  if (!startIso || !endIso) return ''
  const s = new Date(startIso).getTime()
  const e = new Date(endIso).getTime()
  if (Number.isNaN(s) || Number.isNaN(e) || e <= s) return ''
  const sec = Math.round((e - s) / 1000)
  if (sec < 60) return `${sec}秒`
  const m = Math.floor(sec / 60)
  const rem = sec % 60
  return rem > 0 ? `${m}分${rem}秒` : `${m}分`
}

export function TaskDrawer() {
  const navigate = useNavigate()
  const {
    tasks,
    taskDrawerOpen,
    setTaskDrawerOpen,
    refreshTasks,
    notify,
    confirmDelete,
    soundAlertEnabled,
    toggleSoundAlert,
  } = useStudio()
  const [recoveringIds, setRecoveringIds] = useState<string[]>([])
  const [manualRecoverTaskId, setManualRecoverTaskId] = useState<string | null>(null)
  const [manualRemoteId, setManualRemoteId] = useState('')

  const handleRetry = async (id: string) => {
    try {
      await api.retryTask(id)
      await refreshTasks()
      notify('已重新加入队列', 'info')
    } catch (e: any) {
      notify(e.message, 'error')
    }
  }

  const runRecover = async (task: StudioTask, explicitRemoteId?: string) => {
    if (recoveringIds.includes(task.id)) return
    setRecoveringIds((prev) => [...prev, task.id])
    try {
      const res = await api.recoverTask(task.id, explicitRemoteId)
      setManualRecoverTaskId(null)
      setManualRemoteId('')
      await refreshTasks()
      notify(`已成功追回成片并放回对应分镜：${res.label}`, 'success')
    } catch (e: any) {
      notify(e.message || '追回下载失败', 'error')
    } finally {
      setRecoveringIds((prev) => prev.filter((x) => x !== task.id))
    }
  }

  const handleRecoverClick = (task: StudioTask) => {
    const savedRemoteId =
      typeof task.result?.remote_task_id === 'string' ? task.result.remote_task_id.trim() : ''
    if (savedRemoteId) {
      runRecover(task)
    } else if (manualRecoverTaskId === task.id) {
      setManualRecoverTaskId(null)
      setManualRemoteId('')
    } else {
      setManualRecoverTaskId(task.id)
      setManualRemoteId('')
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
      subtitle="批量生成进度、一键追回与失败重试"
      headerRight={
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => {
              setTaskDrawerOpen(false)
              navigate('/providers?tab=concurrency')
            }}
            className="inline-flex items-center gap-1 rounded-lg border border-[var(--hairline)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] transition cursor-pointer"
            title="前往「配置 → 并发控制」实时调整生图与视频并发数"
          >
            <Gauge className="h-3.5 w-3.5 text-[var(--accent)]" /> 并发设置
          </button>
          <button
            type="button"
            onClick={() => {
              toggleSoundAlert()
              notify(soundAlertEnabled ? '已关闭生成完成音效提醒' : '已开启生成完成音效提醒', 'info')
            }}
            className={`studio-icon-btn ${soundAlertEnabled ? 'text-[var(--accent-text)]' : 'text-[var(--text-muted)]'}`}
            title={soundAlertEnabled ? '生成完成音效提醒：已开启（点击静音）' : '生成完成音效提醒：已静音（点击开启并试听）'}
          >
            {soundAlertEnabled ? <Volume2 className="h-4 w-4" /> : <VolumeX className="h-4 w-4" />}
          </button>
          <button
            onClick={handleClear}
            disabled={!tasks.some((t) => t.status === 'succeeded' || t.status === 'failed')}
            className="studio-icon-btn"
            title="清理已结束任务"
          >
            <Trash2 className="h-4 w-4" />
          </button>
        </div>
      }
    >
      {tasks.length === 0 ? (
        <div className="flex h-64 flex-col items-center justify-center gap-2 text-center text-xs text-[var(--text-muted)]">
          <Clock className="h-7 w-7 opacity-40" />
          <span>当前没有运行中的任务</span>
        </div>
      ) : (
        <div className="space-y-2">
          {tasks.map((t) => {
            const isRecovering = recoveringIds.includes(t.id)
            const hasSavedRemoteId = Boolean(
              typeof t.result?.remote_task_id === 'string' && t.result.remote_task_id.trim(),
            )
            return (
              <div key={t.id} className="card-subtle p-3.5 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    {(t.status === 'running' || isRecovering) && (
                      <Loader2 className="h-4 w-4 shrink-0 animate-spin text-[var(--accent)]" />
                    )}
                    {t.status === 'queued' && !isRecovering && (
                      <Clock className="h-4 w-4 shrink-0 text-[var(--warning)]" />
                    )}
                    {t.status === 'succeeded' && !isRecovering && (
                      <CheckCircle2 className="h-4 w-4 shrink-0 text-[var(--success)]" />
                    )}
                    {t.status === 'failed' && !isRecovering && (
                      <XCircle className="h-4 w-4 shrink-0 text-[var(--danger)]" />
                    )}
                    <span className="truncate text-[13px] font-medium text-[var(--text-primary)]">
                      {t.title}
                    </span>
                  </div>
                  <span className="pill-badge shrink-0">
                    {isRecovering
                      ? '追回中...'
                      : t.status === 'queued'
                        ? '排队中'
                        : t.status === 'running'
                          ? `${t.progress}%`
                          : t.status === 'succeeded'
                            ? '已完成'
                            : '失败'}
                  </span>
                </div>

                {(t.status === 'running' || t.status === 'queued' || isRecovering) && (
                  <div className="progress-track">
                    <div
                      className="progress-fill"
                      style={{ width: `${Math.max(12, isRecovering ? 65 : t.progress)}%` }}
                    />
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 font-mono text-[10.5px] text-[var(--text-muted)]">
                  {t.created_at && <span>提交 {formatTaskTime(t.created_at)}</span>}
                  {(t.status === 'succeeded' || t.status === 'failed') && t.updated_at && (
                    <>
                      <span className="opacity-40">·</span>
                      <span>
                        {t.status === 'succeeded' ? '完成' : '结束'} {formatTaskTime(t.updated_at)}
                      </span>
                      {(() => {
                        const dur = formatTaskDuration(t.created_at, t.updated_at)
                        return dur ? <span className="opacity-80">（耗时 {dur}）</span> : null
                      })()}
                    </>
                  )}
                </div>

                {t.status === 'failed' && t.error_message && (
                  <div className="rounded-xl bg-[var(--danger-soft)] px-3 py-2 text-xs text-[var(--danger)] break-all">
                    {t.error_message}
                  </div>
                )}

                {t.status === 'failed' && (
                  <div className="space-y-2 pt-0.5">
                    <div className="flex items-center justify-end gap-3">
                      {t.task_type === 'generate_video' && (
                        <button
                          type="button"
                          disabled={isRecovering}
                          onClick={() => handleRecoverClick(t)}
                          title={
                            hasSavedRemoteId
                              ? '从平台直接追回已生成好的视频并放回对应分镜（不重复扣费）'
                              : '粘贴平台任务 ID 直接追回下载并放回对应分镜'
                          }
                          className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent-soft)] px-2.5 py-1 text-xs font-semibold text-[var(--accent-text)] hover:opacity-90 disabled:opacity-50 transition cursor-pointer"
                        >
                          {isRecovering ? (
                            <Loader2 className="h-3 w-3 animate-spin" />
                          ) : (
                            <Download className="h-3 w-3" />
                          )}
                          {isRecovering ? '正在追回...' : '追回成片'}
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={isRecovering}
                        onClick={() => handleRetry(t.id)}
                        className="inline-flex items-center gap-1 text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--accent-text)] hover:underline cursor-pointer disabled:opacity-50"
                      >
                        <RefreshCw className="h-3 w-3" /> 重新生成
                      </button>
                    </div>

                    {manualRecoverTaskId === t.id && (
                      <div className="flex items-center gap-1.5 rounded-xl bg-[var(--bg-surface)] p-2 border border-[var(--hairline)]">
                        <input
                          type="text"
                          value={manualRemoteId}
                          onChange={(e) => setManualRemoteId(e.target.value)}
                          placeholder="粘贴平台任务 ID（如 b9d6084c-...）"
                          className="studio-input py-1 text-[11px] flex-1"
                        />
                        <button
                          type="button"
                          disabled={!manualRemoteId.trim() || isRecovering}
                          onClick={() => runRecover(t, manualRemoteId.trim())}
                          className="studio-btn-primary shrink-0 px-2.5 py-1 text-[11px] cursor-pointer disabled:opacity-50"
                        >
                          下载入库
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}
    </Drawer>
  )
}
