import { Download, Maximize2, RotateCcw, X, ZoomIn, ZoomOut } from 'lucide-react'
import React, { useEffect, useRef, useState } from 'react'

interface ImageLightboxModalProps {
  open: boolean
  src: string | null
  title?: string
  onClose: () => void
}

const MIN_SCALE = 0.25
const MAX_SCALE = 6

export function ImageLightboxModal({ open, src, title, onClose }: ImageLightboxModalProps) {
  const [scale, setScale] = useState(1)
  const [offset, setOffset] = useState({ x: 0, y: 0 })
  const [dragging, setDragging] = useState(false)
  const [naturalSize, setNaturalSize] = useState<{ w: number; h: number } | null>(null)
  const dragStartRef = useRef<{ x: number; y: number; ox: number; oy: number } | null>(null)
  const viewportRef = useRef<HTMLDivElement | null>(null)
  const imgRef = useRef<HTMLImageElement | null>(null)

  useEffect(() => {
    if (!open) return
    setScale(1)
    setOffset({ x: 0, y: 0 })
    setDragging(false)
    setNaturalSize(null)
  }, [open, src])

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        onClose()
      } else if (e.key === '+' || e.key === '=') {
        e.preventDefault()
        setScale((s) => Math.min(MAX_SCALE, Number((s * 1.25).toFixed(3))))
      } else if (e.key === '-' || e.key === '_') {
        e.preventDefault()
        setScale((s) => {
          const next = Math.max(MIN_SCALE, Number((s / 1.25).toFixed(3)))
          if (next <= 1) setOffset({ x: 0, y: 0 })
          return next
        })
      } else if (e.key === '0') {
        e.preventDefault()
        setScale(1)
        setOffset({ x: 0, y: 0 })
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose])

  if (!open || !src) return null

  const clampScale = (next: number) => Math.min(MAX_SCALE, Math.max(MIN_SCALE, next))

  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    e.preventDefault()
    const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15
    setScale((prev) => {
      const next = clampScale(Number((prev * factor).toFixed(3)))
      if (next <= 1) {
        setOffset({ x: 0, y: 0 })
      }
      return next
    })
  }

  const handlePointerDown = (e: React.PointerEvent<HTMLImageElement>) => {
    if (e.button !== 0) return
    e.stopPropagation()
    e.currentTarget.setPointerCapture(e.pointerId)
    setDragging(true)
    dragStartRef.current = { x: e.clientX, y: e.clientY, ox: offset.x, oy: offset.y }
  }

  const handlePointerMove = (e: React.PointerEvent<HTMLImageElement>) => {
    if (!dragging || !dragStartRef.current) return
    const dx = e.clientX - dragStartRef.current.x
    const dy = e.clientY - dragStartRef.current.y
    setOffset({ x: dragStartRef.current.ox + dx, y: dragStartRef.current.oy + dy })
  }

  const handlePointerUp = (e: React.PointerEvent<HTMLImageElement>) => {
    if (!dragging) return
    setDragging(false)
    dragStartRef.current = null
    try {
      e.currentTarget.releasePointerCapture(e.pointerId)
    } catch {
      // ignore
    }
  }

  const handleDoubleClick = (e: React.MouseEvent) => {
    e.stopPropagation()
    if (scale > 1.05) {
      setScale(1)
      setOffset({ x: 0, y: 0 })
    } else {
      setScale(2.5)
      setOffset({ x: 0, y: 0 })
    }
  }

  const handleOneToOne = () => {
    const img = imgRef.current
    if (!img || !naturalSize || img.clientWidth <= 0) {
      setScale(2)
      setOffset({ x: 0, y: 0 })
      return
    }
    // Compute scale factor needed to show 1:1 native pixels relative to rendered fitted size
    const ratioToNative = naturalSize.w / img.clientWidth
    setScale(clampScale(Number(ratioToNative.toFixed(3))))
    setOffset({ x: 0, y: 0 })
  }

  return (
    <div
      ref={viewportRef}
      onWheel={handleWheel}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
      className="fixed inset-0 z-[115] flex flex-col bg-black/88 backdrop-blur-md select-none"
    >
      {/* Top Control Bar */}
      <div
        className="flex items-center justify-between gap-3 px-5 py-3 text-white/90 bg-black/40 border-b border-white/10 shrink-0"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2.5 min-w-0">
          <span className="truncate text-sm font-medium">{title || '原图预览'}</span>
          {naturalSize && (
            <span className="rounded-md bg-white/10 px-2 py-0.5 font-mono text-[11px] text-white/75 shrink-0">
              {naturalSize.w} × {naturalSize.h}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={() =>
              setScale((s) => {
                const next = clampScale(Number((s / 1.25).toFixed(3)))
                if (next <= 1) setOffset({ x: 0, y: 0 })
                return next
              })
            }
            className="rounded-lg bg-white/10 p-1.5 hover:bg-white/20 transition"
            title="缩小 (-)"
          >
            <ZoomOut className="h-4 w-4" />
          </button>
          <span className="min-w-[52px] text-center font-mono text-xs text-white/90">
            {Math.round(scale * 100)}%
          </span>
          <button
            type="button"
            onClick={() => setScale((s) => clampScale(Number((s * 1.25).toFixed(3))))}
            className="rounded-lg bg-white/10 p-1.5 hover:bg-white/20 transition"
            title="放大 (+)"
          >
            <ZoomIn className="h-4 w-4" />
          </button>
          <button
            type="button"
            onClick={handleOneToOne}
            className="rounded-lg bg-white/10 px-2.5 py-1 text-xs font-medium hover:bg-white/20 transition inline-flex items-center gap-1"
            title="1:1 原像素尺寸查看"
          >
            <Maximize2 className="h-3.5 w-3.5" /> 1:1原图
          </button>
          <button
            type="button"
            onClick={() => {
              setScale(1)
              setOffset({ x: 0, y: 0 })
            }}
            className="rounded-lg bg-white/10 px-2.5 py-1 text-xs font-medium hover:bg-white/20 transition inline-flex items-center gap-1"
            title="重置适应窗口 (0)"
          >
            <RotateCcw className="h-3.5 w-3.5" /> 适应窗口
          </button>
          <a
            href={src}
            download={`${(title || 'image').replace(/[\\/:*?"<>|]/g, '_')}.png`}
            className="rounded-lg bg-white/10 px-2.5 py-1 text-xs font-medium hover:bg-white/20 transition inline-flex items-center gap-1"
            title="下载无损原图"
          >
            <Download className="h-3.5 w-3.5" /> 下载
          </a>
          <button
            type="button"
            onClick={onClose}
            className="ml-1 rounded-lg bg-white/10 p-1.5 hover:bg-rose-500/80 transition"
            title="关闭 (Esc)"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>

      {/* Interactive Zoom / Pan Canvas */}
      <div
        className="relative flex flex-1 items-center justify-center overflow-hidden p-4"
        onMouseDown={(e) => {
          if (e.target === e.currentTarget) onClose()
        }}
      >
        <img
          ref={imgRef}
          src={src}
          alt={title || '原图'}
          draggable={false}
          onLoad={(e) => {
            const el = e.currentTarget
            setNaturalSize({ w: el.naturalWidth, h: el.naturalHeight })
          }}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
          onDoubleClick={handleDoubleClick}
          style={{
            transform: `translate3d(${offset.x}px, ${offset.y}px, 0) scale(${scale})`,
            transition: dragging ? 'none' : 'transform 120ms ease-out',
            cursor: dragging ? 'grabbing' : scale > 1 ? 'grab' : 'zoom-in',
          }}
          className="max-h-full max-w-full object-contain rounded-lg shadow-2xl"
        />

        <div className="pointer-events-none absolute bottom-4 left-1/2 -translate-x-1/2 rounded-full bg-black/55 px-3.5 py-1 text-[11px] text-white/75 backdrop-blur-md">
          滚轮自由缩放 · 按住拖拽平移 · 双击切换放大 · Esc 关闭
        </div>
      </div>
    </div>
  )
}
