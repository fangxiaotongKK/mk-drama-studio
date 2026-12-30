import {
  Activity,
  Check,
  Cpu,
  Home,
  LayoutGrid,
  Loader2,
  Moon,
  Pencil,
  Plus,
  Sparkles,
  Sun,
  X,
} from 'lucide-react'
import React, { useCallback, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../api/client'
import { InfiniteCanvasStudio } from '../components/InfiniteCanvasStudio'
import { useStudio } from '../context/StudioContext'
import type { CanvasDoc, CanvasSummary } from '../types'

/**
 * LibTV-inspired Full-Bleed Standalone Canvas Page (/canvas):
 * - Opens in its own independent browser tab when clicked from the studio navbar.
 * - Single sleek top tab bar: Brand | [画布 1 ×] [画布 2 ×] [+] | Task Queue | API | Theme | Back to Studio
 * - 100% of remaining viewport goes directly to the Infinite Canvas + slim left vertical rail!
 */
export function CanvasPage() {
  const { notify, confirmDelete, theme, toggleTheme, activeTaskCount, setTaskDrawerOpen } =
    useStudio()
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
          const created = await api.createCanvas({ name: '画布 1', scope: 'global' })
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
        name: `画布 ${canvases.length + 1}`,
        scope: 'global',
      })
      setCanvases((prev) => [...prev, created])
      setActiveId(created.id)
      notify(`已新建「${created.name}」`, 'success')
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
      title: `关闭并删除「${c.name}」？`,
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
      notify(`已删除「${c.name}」`, 'info')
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
    <div className="flex h-screen w-screen flex-col overflow-hidden bg-[var(--bg-canvas)] text-[var(--text-primary)]">
      {/* LibTV-Style Single Sleek Top Tab Bar */}
      <header
        className="z-30 flex h-11 shrink-0 items-center justify-between gap-3 border-b border-[var(--hairline)] px-3.5"
        style={{ backgroundColor: 'var(--bg-surface)' }}
      >
        {/* Left: Brand + Multi-Canvas Tabs + New Tab Button */}
        <div className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden">
          <Link
            to="/"
            className="flex shrink-0 items-center gap-2 rounded-lg px-1.5 py-1 transition hover:bg-[var(--bg-hover)]"
            title="返回 MK 短剧工坊首页"
          >
            <img src="/logo.png?v=2" alt="MK" className="h-6 w-6 object-contain" />
            <span className="hidden sm:inline text-xs font-semibold tracking-wide text-[var(--text-primary)]">
              MK 无限画布
            </span>
          </Link>

          <div className="h-4 w-px shrink-0 bg-[var(--hairline)]" />

          {/* Canvas Tabs Strip */}
          <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto py-0.5">
            {loadingList ? (
              <span className="inline-flex items-center gap-1.5 px-2 text-xs text-[var(--text-muted)]">
                <Loader2 className="h-3.5 w-3.5 animate-spin" /> 加载画布…
              </span>
            ) : (
              canvases.map((c) => {
                const active = activeId === c.id
                const isRenaming = renamingId === c.id
                return (
                  <div
                    key={c.id}
                    onClick={() => !isRenaming && setActiveId(c.id)}
                    onDoubleClick={() => {
                      setRenamingId(c.id)
                      setRenameDraft(c.name)
                    }}
                    title="单击切换画布，双击重命名"
                    className={`group flex shrink-0 items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs transition cursor-pointer ${
                      active
                        ? 'bg-[var(--bg-subtle)] text-[var(--text-primary)] font-semibold ring-1 ring-[var(--hairline)] shadow-sm'
                        : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    <LayoutGrid
                      className={`h-3 w-3 shrink-0 ${
                        active ? 'text-[var(--accent)]' : 'opacity-60'
                      }`}
                    />
                    {isRenaming ? (
                      <div
                        className="flex items-center gap-1"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <input
                          autoFocus
                          value={renameDraft}
                          onChange={(e) => setRenameDraft(e.target.value)}
                          onBlur={() => handleRenameCommit(c.id)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') handleRenameCommit(c.id)
                            if (e.key === 'Escape') setRenamingId(null)
                          }}
                          className="w-24 rounded bg-[var(--bg-surface)] px-1.5 py-0.5 text-xs outline-none ring-1 ring-[var(--accent)]"
                        />
                        <button
                          type="button"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => handleRenameCommit(c.id)}
                          className="text-emerald-600"
                        >
                          <Check className="h-3 w-3" />
                        </button>
                      </div>
                    ) : (
                      <>
                        <span className="max-w-[130px] truncate">{c.name}</span>
                        {c.node_count > 0 && (
                          <span className="rounded bg-[var(--bg-surface)] px-1 text-[10px] font-mono text-[var(--text-muted)]">
                            {c.node_count}
                          </span>
                        )}
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation()
                            setRenamingId(c.id)
                            setRenameDraft(c.name)
                          }}
                          className="hidden rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)] group-hover:inline-flex"
                          title="重命名"
                        >
                          <Pencil className="h-2.5 w-2.5" />
                        </button>
                        {canvases.length > 1 && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation()
                              handleDeleteCanvas(c)
                            }}
                            className="rounded p-0.5 text-[var(--text-muted)] opacity-60 hover:bg-[var(--danger-soft)] hover:text-[var(--danger)] hover:opacity-100"
                            title="删除画布"
                          >
                            <X className="h-3 w-3" />
                          </button>
                        )}
                      </>
                    )}
                  </div>
                )
              })
            )}

            <button
              type="button"
              disabled={creating}
              onClick={handleCreateCanvas}
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] transition cursor-pointer disabled:opacity-40"
              title="新建独立画布"
            >
              {creating ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Plus className="h-4 w-4" />}
            </button>
          </div>
        </div>

        {/* Right: Studio Shortcuts + Task Queue + Theme */}
        <div className="flex shrink-0 items-center gap-1.5">
          <Link
            to="/"
            className="studio-btn px-2.5 py-1 text-xs"
            title="回到短剧工坊项目列表"
          >
            <Home className="h-3.5 w-3.5 text-[var(--accent)]" />
            <span className="hidden md:inline">返回工坊</span>
          </Link>

          <Link
            to="/providers"
            className="studio-btn px-2.5 py-1 text-xs"
            title="模型渠道、高清增强与系统配置"
          >
            <Cpu className="h-3.5 w-3.5 text-[var(--accent)]" />
            <span className="hidden lg:inline">配置</span>
          </Link>

          <button
            type="button"
            onClick={() => setTaskDrawerOpen(true)}
            className="studio-btn px-2.5 py-1 text-xs cursor-pointer"
            title="查看生成任务队列"
          >
            <Activity
              className={`h-3.5 w-3.5 ${
                activeTaskCount > 0 ? 'text-[var(--accent)] animate-pulse' : 'text-[var(--text-muted)]'
              }`}
            />
            <span className="hidden sm:inline">队列</span>
            <span
              className={`rounded-full px-1.5 py-0.5 text-[10px] font-semibold leading-none ${
                activeTaskCount > 0 ? 'bg-[var(--accent)] text-white' : 'text-[var(--text-muted)]'
              }`}
            >
              {activeTaskCount > 0 ? activeTaskCount : '空闲'}
            </span>
          </button>

          <button
            type="button"
            onClick={toggleTheme}
            className="studio-icon-btn h-7 w-7 shrink-0 bg-[var(--bg-subtle)]"
            title={theme === 'dark' ? '切换浅色画布' : '切换深色画布（LibTV 风格）'}
          >
            {theme === 'dark' ? (
              <Sun className="h-3.5 w-3.5 text-[var(--warning)]" />
            ) : (
              <Moon className="h-3.5 w-3.5 text-[var(--accent)]" />
            )}
          </button>
        </div>
      </header>

      {/* Full-Height Infinite Canvas Workspace */}
      <div className="flex-1 min-h-0 overflow-hidden">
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
            <div>点击顶部「+」新建你的独立无限画布</div>
            <button
              type="button"
              onClick={handleCreateCanvas}
              className="studio-btn-primary text-xs px-4 py-1.5"
            >
              <Plus className="h-3.5 w-3.5" /> 新建画布
            </button>
          </div>
        )}
      </div>
    </div>
  )
}
