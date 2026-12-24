import {
  AlertCircle,
  ArrowUpCircle,
  CheckCircle2,
  Download,
  Loader2,
  RefreshCw,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import { api } from '../api/client'
import { useStudio } from '../context/StudioContext'
import { Modal } from './OverlayPrimitives'

interface UpdateCheckModalProps {
  open: boolean
  onClose: () => void
}

type UpdateCheckResult = Awaited<ReturnType<typeof api.checkUpdate>>
type ApplyUpdateResult = Awaited<ReturnType<typeof api.applyUpdate>>

export function UpdateCheckModal({ open, onClose }: UpdateCheckModalProps) {
  const { notify } = useStudio()
  const [checking, setChecking] = useState(false)
  const [applying, setApplying] = useState(false)
  const [restarting, setRestarting] = useState(false)
  const [info, setInfo] = useState<UpdateCheckResult | null>(null)
  const [applyResult, setApplyResult] = useState<ApplyUpdateResult | null>(null)

  const runCheck = async () => {
    setChecking(true)
    setApplyResult(null)
    try {
      const res = await api.checkUpdate()
      setInfo(res)
    } catch (e: any) {
      setInfo({
        ok: false,
        git_available: false,
        remote_configured: false,
        has_update: false,
        behind_count: 0,
        commits: [],
        message: e.message || '检查更新失败',
      })
    } finally {
      setChecking(false)
    }
  }

  useEffect(() => {
    if (!open) return
    runCheck()
  }, [open])

  const handleApply = async () => {
    setApplying(true)
    try {
      const res = await api.applyUpdate()
      setApplyResult(res)
      if (res.ok) {
        notify(res.message, 'success')
        setInfo((prev) =>
          prev
            ? {
                ...prev,
                has_update: false,
                behind_count: 0,
                commits: [],
                current_commit: res.current_commit || prev.current_commit,
                message: '已更新至最新版本',
              }
            : prev,
        )
      } else {
        notify(res.message || '更新失败', 'error')
      }
    } catch (e: any) {
      notify(e.message || '更新失败', 'error')
    } finally {
      setApplying(false)
    }
  }

  const handleRestartAndReload = async () => {
    setRestarting(true)
    try {
      await api.restartServer()
    } catch {
      // Server may begin closing immediately
    }
    const deadline = Date.now() + 15000
    await new Promise((r) => setTimeout(r, 1200))
    while (Date.now() < deadline) {
      try {
        const res = await fetch('/api/projects', { cache: 'no-store' })
        if (res.ok) {
          window.location.reload()
          return
        }
      } catch {
        // Still restarting
      }
      await new Promise((r) => setTimeout(r, 400))
    }
    setRestarting(false)
    notify('服务重启耗时较长，请稍后手动刷新页面。', 'error')
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="检查版本更新"
      maxWidthClass="max-w-lg"
      footer={
        <div className="flex w-full items-center justify-between gap-2">
          <button
            type="button"
            onClick={runCheck}
            disabled={checking || applying}
            className="studio-btn text-xs"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${checking ? 'animate-spin' : ''}`} />
            重新检查
          </button>

          <div className="flex items-center gap-2">
            <button type="button" onClick={onClose} className="studio-btn text-xs">
              关闭
            </button>
            {applyResult?.ok ? (
              applyResult.backend_changed ? (
                <button
                  type="button"
                  onClick={handleRestartAndReload}
                  disabled={restarting}
                  className="studio-btn-primary text-xs"
                >
                  {restarting ? (
                    <>
                      <Loader2 className="h-3.5 w-3.5 animate-spin" /> 正在重启服务...
                    </>
                  ) : (
                    <>
                      <RefreshCw className="h-3.5 w-3.5" /> 重启服务并刷新
                    </>
                  )}
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => window.location.reload()}
                  className="studio-btn-primary text-xs"
                >
                  <RefreshCw className="h-3.5 w-3.5" /> 立即刷新页面
                </button>
              )
            ) : info?.has_update ? (
              <button
                type="button"
                onClick={handleApply}
                disabled={applying || checking}
                className="studio-btn-primary text-xs"
              >
                {applying ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin" /> 正在更新...
                  </>
                ) : (
                  <>
                    <Download className="h-3.5 w-3.5" /> 立即更新 ({info.behind_count})
                  </>
                )}
              </button>
            ) : null}
          </div>
        </div>
      }
    >
      <div className="space-y-3.5">
        {checking ? (
          <div className="flex flex-col items-center justify-center gap-2.5 py-10 text-xs text-[var(--text-secondary)]">
            <Loader2 className="h-6 w-6 animate-spin text-[var(--accent)]" />
            <span>正在连接仓库检查最新版本...</span>
          </div>
        ) : info ? (
          <>
            {/* Current local version */}
            {info.current_commit && (
              <div className="card-subtle px-3.5 py-2.5 flex items-center justify-between gap-3 text-xs">
                <div className="min-w-0">
                  <div className="text-[11px] text-[var(--text-muted)]">当前本机版本</div>
                  <div className="truncate font-medium text-[var(--text-primary)] mt-0.5">
                    {info.current_commit.message}
                  </div>
                </div>
                <span className="pill-badge font-mono shrink-0">{info.current_commit.hash}</span>
              </div>
            )}

            {/* Update applied feedback */}
            {applyResult && (
              <div
                className={`rounded-2xl p-3.5 text-xs leading-relaxed flex items-start gap-2.5 ${
                  applyResult.ok
                    ? 'bg-[var(--success-soft)] text-[var(--success)]'
                    : 'bg-[var(--danger-soft)] text-[var(--danger)]'
                }`}
              >
                {applyResult.ok ? (
                  <CheckCircle2 className="h-4 w-4 shrink-0 mt-0.5" />
                ) : (
                  <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
                )}
                <div className="space-y-1">
                  <div className="font-medium">{applyResult.message}</div>
                  {applyResult.requirements_installed && (
                    <div className="opacity-85">已自动同步安装新增 Python 依赖。</div>
                  )}
                </div>
              </div>
            )}

            {/* Status summary */}
            {!applyResult && (
              <div
                className={`rounded-2xl p-3.5 text-xs flex items-start gap-2.5 ${
                  !info.ok
                    ? 'bg-[var(--danger-soft)] text-[var(--danger)]'
                    : info.has_update
                      ? 'bg-[var(--accent-soft)] text-[var(--accent-text)]'
                      : info.remote_configured
                        ? 'bg-[var(--success-soft)] text-[var(--success)]'
                        : 'bg-[var(--bg-subtle)] text-[var(--text-secondary)]'
                }`}
              >
                {!info.ok ? (
                  <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
                ) : info.has_update ? (
                  <ArrowUpCircle className="h-4 w-4 shrink-0 mt-0.5" />
                ) : (
                  <CheckCircle2 className="h-4 w-4 shrink-0 mt-0.5" />
                )}
                <div className="space-y-1">
                  <div className="font-semibold">{info.message}</div>
                  {info.has_update && (
                    <div className="text-[11px] opacity-85">
                      更新仅同步程序代码，绝不会改动你本机的剧本、资产图、视频和 API Key。
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* Pending changelog commits */}
            {info.has_update && info.commits.length > 0 && (
              <div className="card-subtle p-3 space-y-2">
                <div className="text-[11px] font-medium text-[var(--text-secondary)]">
                  新版本更新内容
                </div>
                <div className="max-h-48 overflow-y-auto space-y-1.5 pr-1">
                  {info.commits.map((c) => (
                    <div
                      key={c.hash}
                      className="flex items-start justify-between gap-2 rounded-xl bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs"
                    >
                      <span className="text-[var(--text-primary)] leading-snug">{c.message}</span>
                      <span className="shrink-0 font-mono text-[10px] text-[var(--text-muted)]">
                        {c.hash}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </>
        ) : null}
      </div>
    </Modal>
  )
}
