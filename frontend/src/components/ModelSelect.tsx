import { Check, ChevronDown, Pin, Search, X } from 'lucide-react'
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useStudio } from '../context/StudioContext'
import type { CatalogModelItem } from '../types'

export interface ModelSelectProps {
  capability: 'image' | 'video'
  models: CatalogModelItem[]
  value: string
  onChange: (nextKey: string) => void
  className?: string
  placeholder?: string
  emptyOptionLabel?: string
  showPrice?: boolean
  compact?: boolean
  title?: string
  disabled?: boolean
}

export function ModelSelect({
  capability,
  models,
  value,
  onChange,
  className,
  placeholder,
  emptyOptionLabel,
  showPrice = true,
  compact = false,
  title,
  disabled = false,
}: ModelSelectProps) {
  const { pinnedModels, togglePinModel } = useStudio()
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const popoverRef = useRef<HTMLDivElement | null>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const [pos, setPos] = useState<{
    top?: number
    bottom?: number
    left: number
    width: number
    maxHeight: number
  }>({ top: 0, left: 0, width: 320, maxHeight: 360 })

  const pinnedKeys = pinnedModels[capability] || []
  const pinnedIndexMap = useMemo(() => {
    const map = new Map<string, number>()
    pinnedKeys.forEach((k, i) => map.set(k, i))
    return map
  }, [pinnedKeys])

  const selectedModel = useMemo(
    () => models.find((m) => m.key === value) || null,
    [models, value],
  )

  const { pinnedList, unpinnedList } = useMemo(() => {
    const q = query.trim().toLowerCase()
    const filtered = q
      ? models.filter((m) => {
          const hay = `${m.name} ${m.model_id} ${m.provider_name} ${m.price_label || ''}`.toLowerCase()
          return hay.includes(q)
        })
      : models
    const pinned: CatalogModelItem[] = []
    const unpinned: CatalogModelItem[] = []
    for (const m of filtered) {
      if (pinnedIndexMap.has(m.key)) pinned.push(m)
      else unpinned.push(m)
    }
    pinned.sort((a, b) => (pinnedIndexMap.get(a.key) ?? 0) - (pinnedIndexMap.get(b.key) ?? 0))
    return { pinnedList: pinned, unpinnedList: unpinned }
  }, [models, pinnedIndexMap, query])

  const updatePosition = useCallback(() => {
    const el = triggerRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    const vw = window.innerWidth
    const vh = window.innerHeight
    const desiredWidth = Math.min(Math.max(rect.width, compact ? 330 : 350), vw - 16)
    let left = rect.left
    if (left + desiredWidth > vw - 8) {
      left = Math.max(8, vw - 8 - desiredWidth)
    }
    const spaceBelow = vh - rect.bottom - 10
    const spaceAbove = rect.top - 10
    const openUp = spaceBelow < 240 && spaceAbove > spaceBelow
    const maxHeight = Math.max(180, Math.min(390, (openUp ? spaceAbove : spaceBelow) - 8))
    if (openUp) {
      setPos({
        bottom: vh - rect.top + 6,
        left,
        width: desiredWidth,
        maxHeight,
      })
    } else {
      setPos({
        top: rect.bottom + 6,
        left,
        width: desiredWidth,
        maxHeight,
      })
    }
  }, [compact])

  useLayoutEffect(() => {
    if (!open) return
    updatePosition()
  }, [open, updatePosition])

  useEffect(() => {
    if (!open) {
      setQuery('')
      return
    }
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null
      if (!target) return
      if (triggerRef.current?.contains(target)) return
      if (popoverRef.current?.contains(target)) return
      setOpen(false)
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        setOpen(false)
      }
    }
    const onResize = () => updatePosition()
    const onScroll = (e: Event) => {
      if (popoverRef.current && e.target instanceof Node && popoverRef.current.contains(e.target)) {
        return
      }
      updatePosition()
    }
    window.addEventListener('mousedown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('resize', onResize)
    window.addEventListener('scroll', onScroll, true)
    return () => {
      window.removeEventListener('mousedown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('resize', onResize)
      window.removeEventListener('scroll', onScroll, true)
    }
  }, [open, updatePosition])

  useEffect(() => {
    if (open && models.length >= 10) {
      window.setTimeout(() => searchInputRef.current?.focus(), 0)
    }
  }, [open, models.length])

  const selectedLabel = useMemo(() => {
    if (!value && emptyOptionLabel) return emptyOptionLabel
    if (selectedModel) {
      return showPrice && selectedModel.price_label
        ? `${selectedModel.name} · ${selectedModel.price_label}`
        : selectedModel.name
    }
    if (models.length === 0) {
      return placeholder || (capability === 'image' ? '暂无可用生图模型' : '暂无可用视频模型')
    }
    return placeholder || '请选择模型'
  }, [value, emptyOptionLabel, selectedModel, showPrice, models.length, placeholder, capability])

  const isSelectedPinned = Boolean(selectedModel && pinnedIndexMap.has(selectedModel.key))

  const handleSelect = (key: string) => {
    onChange(key)
    setOpen(false)
  }

  const handlePinClick = (e: React.MouseEvent, modelKey: string) => {
    e.preventDefault()
    e.stopPropagation()
    void togglePinModel(capability, modelKey)
  }

  const renderRow = (m: CatalogModelItem, pinned: boolean) => {
    const isActive = m.key === value
    return (
      <div
        key={m.key}
        role="option"
        aria-selected={isActive}
        data-model-key={m.key}
        onClick={() => handleSelect(m.key)}
        className={`group flex items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-xs cursor-pointer transition-colors ${
          isActive
            ? 'bg-[var(--accent-soft)] text-[var(--accent-text)] font-medium'
            : 'text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]'
        }`}
      >
        <div className="min-w-0 flex-1 flex items-center gap-1.5">
          <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center">
            {isActive && <Check className="h-3.5 w-3.5 text-[var(--accent)]" />}
          </span>
          <span className="truncate" title={m.name}>
            {m.name}
          </span>
          {showPrice && m.price_label && (
            <span
              className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-mono ${
                isActive
                  ? 'bg-[var(--accent)]/15 text-[var(--accent-text)]'
                  : 'bg-[var(--bg-subtle)] text-[var(--text-secondary)]'
              }`}
            >
              {m.price_label}
            </span>
          )}
        </div>

        <button
          type="button"
          onClick={(e) => handlePinClick(e, m.key)}
          onMouseDown={(e) => e.stopPropagation()}
          title={pinned ? '取消置顶' : '置顶到列表顶部'}
          aria-label={pinned ? `取消置顶 ${m.name}` : `置顶 ${m.name}`}
          data-pin-btn={m.key}
          data-pinned={pinned ? 'true' : 'false'}
          className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-md transition-all cursor-pointer ${
            pinned
              ? 'bg-amber-500/15 text-amber-500 hover:bg-amber-500/25'
              : 'text-[var(--text-muted)] opacity-55 hover:opacity-100 hover:bg-[var(--bg-surface)] hover:text-amber-500 group-hover:opacity-100'
          }`}
        >
          <Pin className={`h-3.5 w-3.5 ${pinned ? 'fill-current' : ''}`} />
        </button>
      </div>
    )
  }

  const baseTriggerCls = compact
    ? 'inline-flex items-center justify-between gap-1.5 rounded-lg bg-[var(--bg-subtle)] px-2 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]/80 focus:outline-none cursor-pointer transition disabled:opacity-50'
    : 'studio-input flex items-center justify-between gap-2 text-left text-xs cursor-pointer disabled:opacity-50'

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        role="combobox"
        aria-expanded={open}
        aria-haspopup="listbox"
        disabled={disabled}
        title={title || selectedLabel}
        onClick={(e) => {
          e.stopPropagation()
          setOpen((v) => !v)
        }}
        className={`${baseTriggerCls} ${className || ''}`}
      >
        <span className="min-w-0 flex-1 flex items-center gap-1 truncate">
          {isSelectedPinned && (
            <Pin className="h-3 w-3 shrink-0 text-amber-500 fill-current" />
          )}
          <span className="truncate">{selectedLabel}</span>
        </span>
        <ChevronDown
          className={`h-3.5 w-3.5 shrink-0 text-[var(--text-muted)] transition-transform ${
            open ? 'rotate-180' : ''
          }`}
        />
      </button>

      {open &&
        createPortal(
          <div
            ref={popoverRef}
            role="listbox"
            data-model-select-popover="true"
            onMouseDown={(e) => e.stopPropagation()}
            onPointerDown={(e) => e.stopPropagation()}
            onWheel={(e) => e.stopPropagation()}
            style={{
              position: 'fixed',
              top: pos.top,
              bottom: pos.bottom,
              left: pos.left,
              width: pos.width,
              maxHeight: pos.maxHeight,
              zIndex: 9999,
            }}
            className="flex flex-col overflow-hidden rounded-xl border border-[var(--hairline)] bg-[var(--bg-elevated,var(--bg-surface))] shadow-2xl backdrop-blur-md"
          >
            {models.length >= 10 && (
              <div className="shrink-0 border-b border-[var(--hairline)] p-2">
                <div className="relative flex items-center">
                  <Search className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-[var(--text-muted)]" />
                  <input
                    ref={searchInputRef}
                    type="text"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder="搜索模型名称 / 网站 / 价格…"
                    className="w-full rounded-lg border border-[var(--hairline)] bg-[var(--bg-subtle)] py-1.5 pl-8 pr-7 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none"
                  />
                  {query && (
                    <button
                      type="button"
                      onClick={() => setQuery('')}
                      className="absolute right-2 text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
              </div>
            )}

            <div className="flex-1 overflow-y-auto p-1.5 space-y-0.5">
              {emptyOptionLabel && !query.trim() && (
                <div
                  role="option"
                  aria-selected={!value}
                  onClick={() => handleSelect('')}
                  className={`flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs cursor-pointer transition-colors ${
                    !value
                      ? 'bg-[var(--accent-soft)] text-[var(--accent-text)] font-medium'
                      : 'text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)]'
                  }`}
                >
                  <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center">
                    {!value && <Check className="h-3.5 w-3.5 text-[var(--accent)]" />}
                  </span>
                  <span>{emptyOptionLabel}</span>
                </div>
              )}

              {pinnedList.length > 0 && (
                <div className="pb-1">
                  <div className="flex items-center justify-between px-2.5 py-1 text-[10px] font-semibold tracking-wide text-amber-600 dark:text-amber-400">
                    <span className="inline-flex items-center gap-1">
                      <Pin className="h-2.5 w-2.5 fill-current" /> 已置顶 ({pinnedList.length})
                    </span>
                    <span className="font-normal text-[var(--text-muted)]">全站同步</span>
                  </div>
                  <div className="space-y-0.5">
                    {pinnedList.map((m) => renderRow(m, true))}
                  </div>
                </div>
              )}

              {pinnedList.length > 0 && unpinnedList.length > 0 && (
                <div className="border-t border-[var(--hairline)] pt-1.5">
                  <div className="px-2.5 pb-1 text-[10px] font-medium text-[var(--text-muted)]">
                    全部模型（点击右侧图钉可多选置顶）
                  </div>
                </div>
              )}

              {unpinnedList.length > 0 && (
                <div className="space-y-0.5">
                  {unpinnedList.map((m) => renderRow(m, false))}
                </div>
              )}

              {pinnedList.length === 0 && unpinnedList.length === 0 && (
                <div className="px-3 py-6 text-center text-xs text-[var(--text-muted)]">
                  {query.trim() ? '未匹配到相关模型' : placeholder || '暂无可用模型'}
                </div>
              )}
            </div>
          </div>,
          document.body,
        )}
    </>
  )
}
