import {
  Copy,
  Download,
  Edit3,
  FileText,
  History,
  LayoutGrid,
  Plus,
  RotateCcw,
  Search,
  Sparkles,
  Trash2,
} from 'lucide-react'
import React, { useEffect, useRef, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { api } from '../api/client'
import { AppLayout } from '../components/AppLayout'
import { ExportModal } from '../components/ExportModal'
import { InfiniteCanvasStudio } from '../components/InfiniteCanvasStudio'
import { Drawer, Modal } from '../components/OverlayPrimitives'
import { useStudio } from '../context/StudioContext'
import type { Episode, Project, Shot } from '../types'

export function EpisodesPage() {
  const { projectId } = useParams<{ projectId: string }>()
  const navigate = useNavigate()
  const {
    notify,
    confirmDelete,
    taskVersion,
    assetSyncVersion,
    dataSyncVersion,
    splitCanvasOpen: showSplitCanvas,
    setSplitCanvasOpen: setShowSplitCanvas,
    splitCanvasMaximized: canvasMaximized,
    setSplitCanvasMaximized: setCanvasMaximized,
    splitLeftPct,
    setSplitLeftPct,
  } = useStudio()
  const splitContainerRef = useRef<HTMLDivElement | null>(null)

  const handleStartSplitResize = (e: React.PointerEvent) => {
    e.preventDefault()
    const el = splitContainerRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    const onMove = (ev: PointerEvent) => {
      const pct = ((ev.clientX - rect.left) / Math.max(1, rect.width)) * 100
      setSplitLeftPct(Math.max(26, Math.min(74, Math.round(pct))))
    }
    const onUp = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  }

  const [project, setProject] = useState<Project | null>(null)
  const [episodes, setEpisodes] = useState<Episode[]>([])
  const [deletedEpisodes, setDeletedEpisodes] = useState<Episode[]>([])
  const [search, setSearch] = useState('')
  const [showNewModal, setShowNewModal] = useState(false)
  const [newTitle, setNewTitle] = useState('')
  const [newScript, setNewScript] = useState('')
  const [showTrash, setShowTrash] = useState(false)

  const [scriptDrawerEp, setScriptDrawerEp] = useState<Episode | null>(null)
  const [exportEp, setExportEp] = useState<Episode | null>(null)
  const [exportShots, setExportShots] = useState<Shot[]>([])

  const loadData = async () => {
    if (!projectId) return
    try {
      const [proj, allEps] = await Promise.all([
        api.getProject(projectId),
        api.listEpisodes(projectId, true),
      ])
      setProject(proj)
      setEpisodes(allEps.filter((e) => !e.deleted_at))
      setDeletedEpisodes(allEps.filter((e) => Boolean(e.deleted_at)))
    } catch (e: any) {
      notify(e.message, 'error')
    }
  }

  useEffect(() => {
    loadData()
  }, [projectId, taskVersion, assetSyncVersion, dataSyncVersion])

  const handleCreateEpisode = async (e?: React.FormEvent) => {
    e?.preventDefault()
    if (!projectId || !newTitle.trim()) return
    try {
      await api.createEpisode(projectId, { title: newTitle.trim(), script_content: newScript })
      setShowNewModal(false)
      setNewTitle('')
      setNewScript('')
      await loadData()
      notify('已新增剧集', 'success')
    } catch (err: any) {
      notify(err.message, 'error')
    }
  }

  const handleOpenExport = async (ep: Episode) => {
    if (!projectId) return
    try {
      const shots = await api.listShots(projectId, ep.id)
      setExportShots(shots)
      setExportEp(ep)
    } catch (e: any) {
      notify(e.message, 'error')
    }
  }

  const filtered = episodes.filter((e) =>
    e.title.toLowerCase().includes(search.trim().toLowerCase()),
  )

  return (
    <AppLayout
      project={project}
      backTo={`/projects/${projectId}/assets`}
      backLabel="资产库"
      onRatioChange={async (ratio) => {
        if (!projectId) return
        const p = await api.updateProject(projectId, { video_ratio: ratio })
        setProject(p)
      }}
      topRight={
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => {
              setShowSplitCanvas((v) => !v)
              setCanvasMaximized(false)
            }}
            className={`inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-medium transition cursor-pointer ${
              showSplitCanvas
                ? 'bg-[var(--accent)] text-white shadow-sm'
                : 'studio-btn'
            }`}
            title="开启/关闭右侧无限画布分屏"
          >
            <LayoutGrid className="h-3.5 w-3.5" /> {showSplitCanvas ? '关闭画布分屏' : '画布分屏'}
          </button>
          {deletedEpisodes.length > 0 && (
            <button onClick={() => setShowTrash(true)} className="studio-btn text-xs">
              <History className="h-3.5 w-3.5" /> 找回 ({deletedEpisodes.length})
            </button>
          )}
          <button
            onClick={() => {
              setNewTitle(`第${episodes.length + 1}集`)
              setNewScript('')
              setShowNewModal(true)
            }}
            className="studio-btn-primary text-xs"
          >
            <Plus className="h-3.5 w-3.5" /> 新增一集
          </button>
        </div>
      }
    >
      <div ref={splitContainerRef} className="flex h-full w-full overflow-hidden">
        {(!showSplitCanvas || !canvasMaximized) && (
          <div
            style={showSplitCanvas ? { width: `${splitLeftPct}%` } : undefined}
            className={`${showSplitCanvas ? 'shrink-0' : 'flex-1'} flex h-full min-w-0 flex-col overflow-hidden`}
          >
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--hairline)] px-6 py-3">
              <div className="flex items-center gap-3">
                <span className="text-xs text-[var(--text-secondary)]">共 {episodes.length} 集</span>
              </div>
              <div className="relative w-60">
                <Search className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-[var(--text-muted)]" />
                <input
                  className="studio-input py-1.5 pl-9 text-xs"
                  placeholder="搜索剧集..."
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
              </div>
            </div>

            {/* High-Density Compact Episode Grid (adapts smoothly when split canvas is open) */}
            <div className="flex-1 overflow-y-auto px-5 py-4">
              <div
                className={
                  showSplitCanvas
                    ? 'grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3'
                    : 'grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6'
                }
              >
            {filtered.map((ep) => {
              const pct =
                ep.shots_total > 0 ? Math.round((ep.shots_ready / ep.shots_total) * 100) : 0
              return (
                <div
                  key={ep.id}
                  onClick={() => navigate(`/projects/${projectId}/episodes/${ep.id}/video`)}
                  className="group card-surface card-surface-interactive flex flex-col justify-between p-3.5 space-y-2.5 cursor-pointer"
                >
                  {/* Header: EP number + Title + Hover Actions */}
                  <div className="flex items-center justify-between gap-1.5 min-w-0">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span className="pill-badge pill-accent font-mono text-[10px] px-1.5 py-0.5 shrink-0">
                        EP{String(ep.episode_number).padStart(2, '0')}
                      </span>
                      <h3 className="truncate text-xs font-semibold text-[var(--text-primary)]">
                        {ep.title}
                      </h3>
                    </div>

                    <div
                      className="flex items-center gap-0.5 shrink-0 opacity-0 group-hover:opacity-100 transition"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <button
                        type="button"
                        onClick={async () => {
                          if (!projectId) return
                          await api.duplicateEpisode(projectId, ep.id)
                          await loadData()
                          notify('已复制该集', 'success')
                        }}
                        className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] transition"
                        title="复制该集"
                      >
                        <Copy className="h-3 w-3" />
                      </button>
                      <button
                        type="button"
                        onClick={async () => {
                          if (!projectId) return
                          const ok = await confirmDelete({
                            title: `删除剧集「${ep.title}」？`,
                            message: '该剧集将移入回收站（可从右上角「找回」恢复）。',
                            confirmLabel: '确认删除',
                          })
                          if (!ok) return
                          await api.deleteEpisode(projectId, ep.id)
                          await loadData()
                          notify('已移至回收站', 'info')
                        }}
                        className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--danger-soft)] hover:text-[var(--danger)] transition"
                        title="删除该集"
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                    </div>
                  </div>

                  {/* Compact Progress + Asset Counts */}
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="text-[var(--text-secondary)]">
                        <strong className="text-[var(--success)]">
                          {ep.shots_ready}/{ep.shots_total}
                        </strong>{' '}
                        镜 · {ep.total_duration}s
                      </span>
                      <span className="font-mono text-[10px] font-semibold text-[var(--accent-text)]">
                        {pct}%
                      </span>
                    </div>
                    <div className="progress-track !h-1">
                      <div className="progress-fill" style={{ width: `${pct}%` }} />
                    </div>

                    <div
                      className="flex items-center gap-2 pt-0.5 text-[10px] text-[var(--text-muted)]"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <button
                        type="button"
                        onClick={() =>
                          navigate(
                            `/projects/${projectId}/assets?category=character&episode=${ep.episode_number}`,
                          )
                        }
                        className="hover:text-[var(--accent-text)] transition"
                      >
                        人 {ep.asset_counts.character}
                      </button>
                      <span>·</span>
                      <button
                        type="button"
                        onClick={() =>
                          navigate(
                            `/projects/${projectId}/assets?category=scene&episode=${ep.episode_number}`,
                          )
                        }
                        className="hover:text-[var(--accent-text)] transition"
                      >
                        场 {ep.asset_counts.scene}
                      </button>
                      <span>·</span>
                      <button
                        type="button"
                        onClick={() =>
                          navigate(
                            `/projects/${projectId}/assets?category=prop&episode=${ep.episode_number}`,
                          )
                        }
                        className="hover:text-[var(--accent-text)] transition"
                      >
                        道 {ep.asset_counts.prop}
                      </button>
                    </div>
                  </div>

                  {/* Compact Bottom Action Row */}
                  <div
                    className="flex items-center justify-between gap-1 border-t border-[var(--hairline)] pt-2"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => setScriptDrawerEp(ep)}
                        className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] transition"
                        title="查看剧本"
                      >
                        <FileText className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          navigate(`/projects/${projectId}/episodes/${ep.id}/video?openSlate=1`)
                        }
                        className="inline-flex items-center gap-1 rounded-lg bg-[var(--bg-subtle)] px-2 py-1 text-[10px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] transition"
                        title="进入本集并打开逐镜拆镜"
                      >
                        <Sparkles className="h-3 w-3 text-[var(--accent)]" /> 拆镜
                      </button>
                    </div>

                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => handleOpenExport(ep)}
                        disabled={ep.shots_ready === 0}
                        className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-30 transition"
                        title="导出剪映包"
                      >
                        <Download className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          navigate(`/projects/${projectId}/episodes/${ep.id}/video`)
                        }
                        className="studio-btn-primary text-[11px] px-2.5 py-1"
                      >
                        <Edit3 className="h-3 w-3" /> 进入
                      </button>
                    </div>
                  </div>
                </div>
              )
            })}
              </div>
            </div>
          </div>
        )}

        {showSplitCanvas && !canvasMaximized && (
          <div
            onPointerDown={handleStartSplitResize}
            title="拖动调整左右分屏宽度"
            className="w-1.5 shrink-0 cursor-col-resize bg-[var(--hairline)] hover:bg-[var(--accent)]/60 transition"
          />
        )}

        {showSplitCanvas && projectId && (
          <div className="flex-1 h-full min-w-0 overflow-hidden">
            <InfiniteCanvasStudio
              scope="project"
              projectId={projectId}
              isSplit
              isMaximized={canvasMaximized}
              onToggleMaximize={() => setCanvasMaximized((v) => !v)}
              onClose={() => {
                setShowSplitCanvas(false)
                setCanvasMaximized(false)
              }}
            />
          </div>
        )}
      </div>

      <Modal
        open={showNewModal}
        onClose={() => setShowNewModal(false)}
        title="新增一集"
        footer={
          <div className="flex w-full justify-end gap-2">
            <button
              type="button"
              onClick={() => setShowNewModal(false)}
              className="studio-btn text-xs"
            >
              取消
            </button>
            <button
              type="button"
              onClick={() => handleCreateEpisode()}
              disabled={!newTitle.trim()}
              className="studio-btn-primary text-xs"
            >
              确认新增
            </button>
          </div>
        }
      >
        <div className="space-y-3">
          <div>
            <label className="mb-1 block text-xs text-[var(--text-secondary)]">集标题</label>
            <input
              className="studio-input"
              value={newTitle}
              onChange={(e) => setNewTitle(e.target.value)}
            />
          </div>
          <div>
            <label className="mb-1 block text-xs text-[var(--text-secondary)]">剧本内容</label>
            <textarea
              rows={8}
              className="studio-input font-mono text-xs"
              value={newScript}
              onChange={(e) => setNewScript(e.target.value)}
            />
          </div>
        </div>
      </Modal>

      <Drawer
        open={Boolean(scriptDrawerEp)}
        onClose={() => setScriptDrawerEp(null)}
        title={scriptDrawerEp?.title || '剧本'}
        subtitle="剧本原文"
      >
        <pre className="whitespace-pre-wrap font-mono text-xs leading-7 text-[var(--text-secondary)]">
          {scriptDrawerEp?.script_content || '暂无内容'}
        </pre>
      </Drawer>

      <Modal
        open={showTrash}
        onClose={() => setShowTrash(false)}
        title="回收站"
        subtitle="点击即可恢复已删除剧集"
        maxWidthClass="max-w-md"
      >
        <div className="space-y-1.5">
          {deletedEpisodes.map((ep) => (
            <div key={ep.id} className="row-item flex items-center justify-between px-3 py-2 text-xs">
              <span className="text-[var(--text-primary)]">{ep.title}</span>
              <button
                onClick={async () => {
                  if (!projectId) return
                  await api.restoreEpisode(projectId, ep.id)
                  await loadData()
                  notify(`已恢复「${ep.title}」`, 'success')
                }}
                className="inline-flex items-center gap-1 font-medium text-[var(--accent-text)] hover:underline"
              >
                <RotateCcw className="h-3.5 w-3.5" /> 恢复
              </button>
            </div>
          ))}
        </div>
      </Modal>

      {exportEp && projectId && (
        <ExportModal
          open={Boolean(exportEp)}
          onClose={() => setExportEp(null)}
          projectId={projectId}
          episode={exportEp}
          shots={exportShots}
        />
      )}
    </AppLayout>
  )
}
