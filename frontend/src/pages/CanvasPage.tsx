import {
  Check,
  LayoutGrid,
  Loader2,
  Pencil,
  Plus,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react'
import React, { useCallback, useEffect, useState } from 'react'
import { api } from '../api/client'
import { AppLayout } from '../components/AppLayout'
import { InfiniteCanvasStudio } from '../components/InfiniteCanvasStudio'
import { useStudio } from '../context/StudioContext'
import type { CanvasDoc, CanvasSummary } from '../types'

export function CanvasPage() {
  const { notify, confirmDelete } = useStudio()
  const [canvases, setCanvases] = useState<CanvasSummary[]>([])
  const [activeId, setActiveId] = useState<string | null>(null)
  const [loadingList, setLoadingList] = useState(true)
  const [creating, setCreating] = useState(false)
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [renameDraft, setRenameDraft] = useState('')

  const loadList = useCallback(
    async (selectFirstIfEmpty = false) => {
      try {
        const list = await api.listCanvases('global')
        if (list.length === 0 && selectFirstIfEmpty) {
          const created = await api.createCanvas({ name: '自由创作画布 #1', scope: 'global' })
          setCanvases([created])
          setActiveId(created.id)
          return
        }
        setCanvases(list)
        setActiveId((prev) => (prev && list.some((c) => c.id === prev) ? prev : list[0]?.id || null))
      } catch (e: any) {
        notify(e?.message || '获取画布列表失败', 'error')
      } finally {
        setLoadingList(false)
      }
    },
    [notify],
  )

  useEffect(() => {
    loadList(true)
  }, [loadList])

  const handleCreateCanvas = async () => {
    if (creating) return
    setCreating(true)
    try {
      const created = await api.createCanvas({
        name: `自由创作画布 #${canvases.length + 1}`,
        scope: 'global',
      })
      setCanvases((prev) => [created, ...prev])
      setActiveId(created.id)
      notify(`已新建画布「${created.name}」`, 'success')
    } catch (e: any) {
      notify(e?.message || '新建画布失败', 'error')
    } finally {
      setCreating(false)
    }
  }

  const handleRenameCommit = async (cid: string) => {
    const clean = renameDraft.trim()
    setRenamingId(null)
    if (!clean) return
    try {
      const updated = await api.updateCanvas(cid, { name: clean })
      setCanvases((prev) => prev.map((c) => (c.id === cid ? { ...c, name: updated.name } : c)))
    } catch (e: any) {
      notify(e?.message || '重命名画布失败', 'error')
    }
  }

  const handleDeleteCanvas = async (c: CanvasSummary) => {
    const ok = await confirmDelete({
      title: `删除画布「${c.name}」？`,
      message: '删除后该画布的节点排版将被移除（不会删除工坊资产库里的原始资产）。',
      confirmLabel: '确认删除',
    })
    if (!ok) return
    try {
      await api.deleteCanvas(c.id)
      const nextList = canvases.filter((x) => x.id !== c.id)
      setCanvases(nextList)
      if (activeId === c.id) {
        setActiveId(nextList[0]?.id || null)
      }
      notify(`已删除画布「${c.name}」`, 'info')
    } catch (e: any) {
      notify(e?.message || '删除画布失败', 'error')
    }
  }

  const handleCanvasUpdated = useCallback((updated: CanvasDoc) => {
    setCanvases((prev) =>
      prev.map((c) =>
        c.id === updated.id
          ? {
              ...c,
              name: updated.name,
              node_count: updated.node_count,
              edge_count: updated.edge_count,
              cover_url: updated.cover_url,
              updated_at: updated.updated_at,
            }
          : c,
      ),
    )
  }, [])

  return (
    <AppLayout>
      <div className="flex h-full w-full overflow-hidden">
        {/* Left Standalone Canvas Switcher */}
        <aside
          className="flex w-60 shrink-0 flex-col border-r border-[var(--hairline)] overflow-hidden"
          style={{ backgroundColor: 'var(--bg-surface)' }}
        >
          <div className="flex items-center justify-between border-b border-[var(--hairline)] px-3.5 py-3">
            <div className="flex items-center gap-1.5">
              <LayoutGrid className="h-4 w-4 text-[var(--accent)]" />
              <span className="text-xs font-semibold text-[var(--text-primary)]">独立无限画布</span>
            </div>
            <button
              type="button"
              disabled={creating}
              onClick={handleCreateCanvas}
              className="studio-btn-primary px-2.5 py-1 text-[11px] disabled:opacity-50"
              title="新建一个不绑定任何项目的自由创作画布"
            >
              {creating ? <Loader2 className="h-3 w-3 animate-spin" /> : <Plus className="h-3 w-3" />}
              新建
            </button>
          </div>

          <div className="flex-1 overflow-y-auto p-2 space-y-1.5">
            {loadingList ? (
              <div className="flex items-center justify-center gap-1.5 py-10 text-xs text-[var(--text-muted)]">
                <Loader2 className="h-4 w-4 animate-spin" /> 加载中…
              </div>
            ) : canvases.length === 0 ? (
              <div className="py-10 text-center space-y-2 text-xs text-[var(--text-muted)]">
                <Sparkles className="mx-auto h-6 w-6 opacity-40" />
                <div>暂无独立画布</div>
                <button
                  type="button"
                  onClick={handleCreateCanvas}
                  className="studio-btn-primary text-xs px-3 py-1.5"
                >
                  <Plus className="h-3.5 w-3.5" /> 新建画布
                </button>
              </div>
            ) : (
              canvases.map((c) => {
                const active = activeId === c.id
                const isRenaming = renamingId === c.id
                return (
                  <div
                    key={c.id}
                    onClick={() => !isRenaming && setActiveId(c.id)}
                    className={`group flex items-center gap-2.5 rounded-xl p-2 transition cursor-pointer ${
                      active
                        ? 'bg-[var(--accent-soft)] ring-1 ring-[var(--accent)]/40'
                        : 'hover:bg-[var(--bg-hover)]'
                    }`}
                  >
                    <div className="h-10 w-10 shrink-0 overflow-hidden rounded-lg bg-[var(--bg-media)] flex items-center justify-center">
                      {c.cover_url ? (
                        <img src={c.cover_url} alt={c.name} className="h-full w-full object-cover" />
                      ) : (
                        <Sparkles className="h-4 w-4 text-[var(--text-muted)] opacity-45" />
                      )}
                    </div>
                    <div className="min-w-0 flex-1">
                      {isRenaming ? (
                        <div className="flex items-center gap-1" onClick={(e) => e.stopPropagation()}>
                          <input
                            autoFocus
                            value={renameDraft}
                            onChange={(e) => setRenameDraft(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') handleRenameCommit(c.id)
                              if (e.key === 'Escape') setRenamingId(null)
                            }}
                            className="studio-input py-0.5 px-1.5 text-xs"
                          />
                          <button
                            type="button"
                            onClick={() => handleRenameCommit(c.id)}
                            className="rounded p-0.5 text-emerald-600 hover:bg-emerald-500/10"
                          >
                            <Check className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => setRenamingId(null)}
                            className="rounded p-0.5 text-[var(--text-muted)]"
                          >
                            <X className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      ) : (
                        <>
                          <div className="truncate text-xs font-semibold text-[var(--text-primary)]">
                            {c.name}
                          </div>
                          <div className="text-[10px] text-[var(--text-muted)]">
                            {c.node_count} 个节点
                          </div>
                        </>
                      )}
                    </div>
                    {!isRenaming && (
                      <div className="flex items-center gap-0.5 opacity-0 group-hover:opacity-100 transition">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation()
                            setRenamingId(c.id)
                            setRenameDraft(c.name)
                          }}
                          className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]"
                          title="重命名画布"
                        >
                          <Pencil className="h-3 w-3" />
                        </button>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation()
                            handleDeleteCanvas(c)
                          }}
                          className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--danger-soft)] hover:text-[var(--danger)]"
                          title="删除画布"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      </div>
                    )}
                  </div>
                )
              })
            )}
          </div>
        </aside>

        {/* Main Full-Height Infinite Canvas */}
        <div className="flex-1 min-w-0 overflow-hidden">
          {activeId ? (
            <InfiniteCanvasStudio
              key={activeId}
              canvasId={activeId}
              scope="global"
              onCanvasUpdated={handleCanvasUpdated}
            />
          ) : (
            <div className="flex h-full flex-col items-center justify-center gap-3 text-xs text-[var(--text-muted)]">
              <Sparkles className="h-8 w-8 opacity-40" />
              <div>点击左侧「新建」开始你的无限画布创作</div>
            </div>
          )}
        </div>
      </div>
    </AppLayout>
  )
}
