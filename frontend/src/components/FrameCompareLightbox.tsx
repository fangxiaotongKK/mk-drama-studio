import {
  Columns2,
  Eye,
  Maximize2,
  RotateCcw,
  SlidersHorizontal,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react'
import React, { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

type CompareViewMode = 'side_by_side' | 'slider' | 'enhanced_only' | 'original_only'

interface FrameCompareLightboxProps {
  open: boolean
  originalUrl: string | null
  enhancedUrl?: string | null
  enhancedMeta?: string
  title?: string
  onClose: () => void
}

const MIN_ZOOM = 0.25
const MAX_ZOOM = 8

export function FrameCompareLightbox({
  open,
  originalUrl,
  enhancedUrl,
  enhancedMeta,
  title,
  onClose,
}: FrameCompareLightboxProps) {
  const hasEnhanced = Boolean(enhancedUrl && originalUrl)
  const [mode, setMode] = useState<CompareViewMode>(hasEnhanced ? 'slider' : 'original_only')
  const [zoom, setZoom] = useState<number>(1)
  const [offset, setOffset] = useState<{ x: number; y: number }>({ x: 0, y: 0 })
  const [sliderPct, setSliderPct] = useState<number>(50)
  const [origDims, setOrigDims] = useState<{ w: number; h: number } | null>(null)
  const [hdDims, setHdDims] = useState<{ w: number; h: number } | null>(null)
  const [dragging, setDragging] = useState(false)

  const viewportRef = useRef<HTMLDivElement | null>(null)
  const sliderBoxRef = useRef<HTMLDivElement | null>(null)
  const dragRef = useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(
    null,
  )
  const sliderDragRef = useRef<boolean>(false)
  const zoomRef = useRef<number>(zoom)
  zoomRef.current = zoom

  useEffect(() => {
    if (!open) return
    setMode(enhancedUrl && originalUrl ? 'slider' : 'original_only')
    setZoom(1)
    setOffset({ x: 0, y: 0 })
    setSliderPct(50)
    setOrigDims(null)
    setHdDims(null)
  }, [open, originalUrl, enhancedUrl])

  const clampZoom = (z: number) => Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Number(z.toFixed(3))))

  const resetFit = useCallback(() => {
    setZoom(1)
    setOffset({ x: 0, y: 0 })
  }, [])

  // True 1:1 native pixel zoom (based on the higher-res image vs current rendered pane size)
  const applyPixelOneToOne = useCallback(() => {
    const vp = viewportRef.current
    const refDims = hdDims || origDims
    if (!vp || !refDims || refDims.w <= 0 || refDims.h <= 0) {
      setZoom(2)
      setOffset({ x: 0, y: 0 })
      return
    }
    const paneW = mode === 'side_by_side' ? (vp.clientWidth - 48) / 2 : vp.clientWidth - 48
    const paneH = vp.clientHeight - 48
    if (paneW <= 40 || paneH <= 40) return
    const fitScale = Math.min(paneW / refDims.w, paneH / refDims.h, 1)
    const exact1to1 = clampZoom(1 / Math.max(0.08, fitScale))
    setZoom(exact1to1)
    setOffset({ x: 0, y: 0 })
  }, [hdDims, origDims, mode])

  // Keyboard shortcuts (Esc closes ONLY this lightbox, not parent FrameLabelerModal!)
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopImmediatePropagation()
        onClose()
      } else if (e.key === '+' || e.key === '=') {
        e.preventDefault()
        setZoom((z) => clampZoom(z * 1.25))
      } else if (e.key === '-') {
        e.preventDefault()
        setZoom((z) => clampZoom(z / 1.25))
      } else if (e.key === '0') {
        e.preventDefault()
        resetFit()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [open, onClose, resetFit])

  // Native non-passive wheel listener: direct wheel & Ctrl+wheel zoom smoothly without zooming browser page
  useEffect(() => {
    if (!open) return
    const el = viewportRef.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      const factor = e.deltaY < 0 ? 1.15 : 0.87
      setZoom((prev) => clampZoom(prev * factor))
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [open])

  const handlePanStart = (e: React.PointerEvent) => {
    if (e.button !== 0 || sliderDragRef.current) return
    e.preventDefault()
    ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
    dragRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      origX: offset.x,
      origY: offset.y,
    }
    setDragging(true)
  }

  const handlePanMove = (e: React.PointerEvent) => {
    if (sliderDragRef.current && sliderBoxRef.current) {
      const rect = sliderBoxRef.current.getBoundingClientRect()
      const pct = ((e.clientX - rect.left) / Math.max(1, rect.width)) * 100
      setSliderPct(Math.max(2, Math.min(98, pct)))
      return
    }
    const d = dragRef.current
    if (!d) return
    setOffset({
      x: Math.round(d.origX + (e.clientX - d.startX)),
      y: Math.round(d.origY + (e.clientY - d.startY)),
    })
  }

  const handlePanEnd = () => {
    dragRef.current = null
    sliderDragRef.current = false
    setDragging(false)
  }

  if (!open || (!originalUrl && !enhancedUrl)) return null

  const activeSingleUrl =
    mode === 'enhanced_only' && enhancedUrl ? enhancedUrl : originalUrl || enhancedUrl!
  const imgTransformStyle: React.CSSProperties = {
    transform: `translate(${offset.x}px, ${offset.y}px) scale(${zoom})`,
    transformOrigin: 'center center',
    transition: dragging ? 'none' : 'transform 100ms ease-out',
  }

  return createPortal(
    <div
      className="fixed inset-0 z-[120] flex flex-col bg-black/92 text-white backdrop-blur-md select-none"
      onClick={(e) => e.stopPropagation()}
    >
      {/* Top Toolbar */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-white/12 bg-black/60 px-4 py-2.5">
        <div className="flex items-center gap-2.5 min-w-0">
          <span className="truncate text-xs font-semibold text-white">
            {title || (hasEnhanced ? '原图 vs 高清增强 · 细节对比' : '原图查看')}
          </span>
          {origDims && (
            <span className="rounded-md bg-white/10 px-2 py-0.5 font-mono text-[10.5px] text-white/80">
              原图 {origDims.w}×{origDims.h}
            </span>
          )}
          {hasEnhanced && hdDims && (
            <span className="rounded-md bg-indigo-500/30 border border-indigo-400/40 px-2 py-0.5 font-mono text-[10.5px] text-indigo-200">
              高清 {hdDims.w}×{hdDims.h}
              {enhancedMeta ? ` · ${enhancedMeta.split('·')[0].trim()}` : ''}
            </span>
          )}
        </div>

        {/* Center Mode Switcher (Visible when HD Enhanced exists!) */}
        {hasEnhanced && (
          <div className="inline-flex items-center gap-0.5 rounded-xl bg-white/10 p-0.5 text-[11px]">
            <button
              type="button"
              onClick={() => setMode('slider')}
              className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 font-medium transition cursor-pointer ${
                mode === 'slider'
                  ? 'bg-indigo-500 text-white shadow-sm'
                  : 'text-white/75 hover:text-white'
              }`}
            >
              <SlidersHorizontal className="h-3.5 w-3.5" /> 滑杆卷帘
            </button>
            <button
              type="button"
              onClick={() => setMode('side_by_side')}
              className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 font-medium transition cursor-pointer ${
                mode === 'side_by_side'
                  ? 'bg-indigo-500 text-white shadow-sm'
                  : 'text-white/75 hover:text-white'
              }`}
            >
              <Columns2 className="h-3.5 w-3.5" /> 1:1 并排对比
            </button>
            <button
              type="button"
              onClick={() => setMode('enhanced_only')}
              className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 font-medium transition cursor-pointer ${
                mode === 'enhanced_only'
                  ? 'bg-indigo-500 text-white shadow-sm'
                  : 'text-white/75 hover:text-white'
              }`}
            >
              <Eye className="h-3.5 w-3.5" /> 仅看高清
            </button>
            <button
              type="button"
              onClick={() => setMode('original_only')}
              className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 font-medium transition cursor-pointer ${
                mode === 'original_only'
                  ? 'bg-indigo-500 text-white shadow-sm'
                  : 'text-white/75 hover:text-white'
              }`}
            >
              仅看原图
            </button>
          </div>
        )}

        {/* Right Zoom Controls + Close */}
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => setZoom((z) => clampZoom(z / 1.25))}
            className="rounded-lg p-1.5 text-white/80 hover:bg-white/12 hover:text-white cursor-pointer"
            title="缩小 (-)"
          >
            <ZoomOut className="h-4 w-4" />
          </button>
          <span className="min-w-[46px] text-center font-mono text-xs text-white/90">
            {Math.round(zoom * 100)}%
          </span>
          <button
            type="button"
            onClick={() => setZoom((z) => clampZoom(z * 1.25))}
            className="rounded-lg p-1.5 text-white/80 hover:bg-white/12 hover:text-white cursor-pointer"
            title="放大 (+)"
          >
            <ZoomIn className="h-4 w-4" />
          </button>
          <button
            type="button"
            onClick={applyPixelOneToOne}
            className="ml-1 rounded-lg bg-white/12 px-2 py-1 text-[11px] font-semibold text-white hover:bg-white/20 cursor-pointer"
            title="按高清图原始像素 1:1 放大观察人脸与纹理细节"
          >
            1:1 像素
          </button>
          <button
            type="button"
            onClick={resetFit}
            className="inline-flex items-center gap-1 rounded-lg bg-white/10 px-2 py-1 text-[11px] text-white/85 hover:bg-white/20 cursor-pointer"
            title="适应屏幕 (0)"
          >
            <RotateCcw className="h-3 w-3" /> 适应
          </button>
          <button
            type="button"
            onClick={onClose}
            className="ml-2 rounded-lg bg-white/12 p-1.5 text-white hover:bg-rose-500/80 transition cursor-pointer"
            title="关闭看图 (Esc)"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>

      {/* Main Zoomable / Pannable Viewport */}
      <div
        ref={viewportRef}
        onPointerDown={handlePanStart}
        onPointerMove={handlePanMove}
        onPointerUp={handlePanEnd}
        onPointerCancel={handlePanEnd}
        className={`relative flex-1 overflow-hidden ${dragging ? 'cursor-grabbing' : 'cursor-grab'}`}
      >
        {/* MODE 1: 1:1 Synchronized Side-by-Side Comparison */}
        {hasEnhanced && mode === 'side_by_side' ? (
          <div className="grid h-full w-full grid-cols-2 divide-x divide-white/15">
            {/* Left: Original */}
            <div className="relative flex h-full w-full items-center justify-center overflow-hidden p-4">
              <div className="pointer-events-none absolute left-3 top-3 z-20 rounded-lg bg-black/70 px-2.5 py-1 text-[11px] font-semibold text-white/90 border border-white/15">
                原图（高清前）{origDims ? ` · ${origDims.w}×${origDims.h}` : ''}
              </div>
              <img
                src={originalUrl!}
                alt="原图"
                draggable={false}
                onLoad={(e) => {
                  const nw = e.currentTarget.naturalWidth
                  const nh = e.currentTarget.naturalHeight
                  if (nw > 0 && nh > 0) setOrigDims({ w: nw, h: nh })
                }}
                style={imgTransformStyle}
                className="max-h-full max-w-full object-contain pointer-events-none"
              />
            </div>

            {/* Right: HD Enhanced */}
            <div className="relative flex h-full w-full items-center justify-center overflow-hidden p-4">
              <div className="pointer-events-none absolute left-3 top-3 z-20 rounded-lg bg-indigo-600/85 px-2.5 py-1 text-[11px] font-semibold text-white border border-indigo-300/35">
                高清增强后{hdDims ? ` · ${hdDims.w}×${hdDims.h}` : ''}
              </div>
              <img
                src={enhancedUrl!}
                alt="高清增强后"
                draggable={false}
                onLoad={(e) => {
                  const nw = e.currentTarget.naturalWidth
                  const nh = e.currentTarget.naturalHeight
                  if (nw > 0 && nh > 0) setHdDims({ w: nw, h: nh })
                }}
                style={imgTransformStyle}
                className="max-h-full max-w-full object-contain pointer-events-none"
              />
            </div>
          </div>
        ) : hasEnhanced && mode === 'slider' ? (
          /* MODE 2: Synchronized Curtain Slider Comparison */
          <div className="flex h-full w-full items-center justify-center p-4">
            <div
              ref={sliderBoxRef}
              style={imgTransformStyle}
              className="relative inline-flex max-h-full max-w-full items-center justify-center overflow-hidden rounded-lg shadow-2xl"
            >
              {/* Base layer: HD Enhanced (Right side visible) */}
              <img
                src={enhancedUrl!}
                alt="高清增强后"
                draggable={false}
                onLoad={(e) => {
                  const nw = e.currentTarget.naturalWidth
                  const nh = e.currentTarget.naturalHeight
                  if (nw > 0 && nh > 0) setHdDims({ w: nw, h: nh })
                }}
                className="block max-h-[82vh] max-w-[90vw] object-contain pointer-events-none"
              />
              {/* Clipped top layer: Original (Left side visible, stretched to exact same box!) */}
              <img
                src={originalUrl!}
                alt="原图"
                draggable={false}
                onLoad={(e) => {
                  const nw = e.currentTarget.naturalWidth
                  const nh = e.currentTarget.naturalHeight
                  if (nw > 0 && nh > 0) setOrigDims({ w: nw, h: nh })
                }}
                style={{
                  clipPath: `inset(0 ${100 - sliderPct}% 0 0)`,
                }}
                className="absolute inset-0 h-full w-full object-contain pointer-events-none"
              />

              {/* Badges */}
              <div className="pointer-events-none absolute left-3 top-3 rounded-md bg-black/70 px-2 py-0.5 text-[11px] font-semibold">
                原图
              </div>
              <div className="pointer-events-none absolute right-3 top-3 rounded-md bg-indigo-600/85 px-2 py-0.5 text-[11px] font-semibold">
                高清增强后
              </div>

              {/* Draggable Vertical Split Line */}
              <div
                onPointerDown={(e) => {
                  e.stopPropagation()
                  e.preventDefault()
                  sliderDragRef.current = true
                  ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
                }}
                style={{ left: `${sliderPct}%` }}
                className="absolute inset-y-0 z-30 -ml-3 flex w-6 cursor-ew-resize items-center justify-center"
              >
                <div className="h-full w-0.5 bg-white shadow-[0_0_8px_rgba(0,0,0,0.8)]" />
                <div className="absolute flex h-8 w-8 items-center justify-center rounded-full border-2 border-white bg-black/75 text-white shadow-lg">
                  <Maximize2 className="h-3.5 w-3.5 rotate-45" />
                </div>
              </div>
            </div>
          </div>
        ) : (
          /* MODE 3: Single Fullscreen Image Viewer (Zoom + Pan) */
          <div className="flex h-full w-full items-center justify-center p-4">
            <img
              src={activeSingleUrl}
              alt="查看原图"
              draggable={false}
              onLoad={(e) => {
                const nw = e.currentTarget.naturalWidth
                const nh = e.currentTarget.naturalHeight
                if (nw > 0 && nh > 0) {
                  if (mode === 'enhanced_only') setHdDims({ w: nw, h: nh })
                  else setOrigDims({ w: nw, h: nh })
                }
              }}
              style={imgTransformStyle}
              className="max-h-full max-w-full object-contain pointer-events-none"
            />
          </div>
        )}
      </div>

      {/* Bottom Micro Hint */}
      <div className="flex shrink-0 items-center justify-center gap-4 border-t border-white/10 bg-black/50 px-4 py-1.5 text-[11px] text-white/60">
        <span>滚轮 / Ctrl+滚轮 放大缩小</span>
        <span>·</span>
        <span>按住鼠标拖动画面平移（并排模式下左右严格同步）</span>
        <span>·</span>
        <span>点「1:1 像素」按原始像素核对细节</span>
        <span>·</span>
        <span>Esc 关闭</span>
      </div>
    </div>,
    document.body,
  )
}
