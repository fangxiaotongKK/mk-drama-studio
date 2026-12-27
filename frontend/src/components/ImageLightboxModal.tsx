import {
  Check,
  Copy,
  Download,
  ExternalLink,
  Loader2,
  Maximize2,
  RotateCcw,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react'
import React, { useCallback, useEffect, useRef, useState } from 'react'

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
  const [copyState, setCopyState] = useState<'idle' | 'copying' | 'copied' | 'error'>('idle')
  const [copyMessage, setCopyMessage] = useState<string | null>(null)
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number } | null>(null)
  const dragStartRef = useRef<{ x: number; y: number; ox: number; oy: number } | null>(null)
  const viewportRef = useRef<HTMLDivElement | null>(null)
  const imgRef = useRef<HTMLImageElement | null>(null)
  const copyTimerRef = useRef<number | null>(null)

  const showCopyFeedback = useCallback((state: 'copied' | 'error', msg: string) => {
    setCopyState(state)
    setCopyMessage(msg)
    if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current)
    copyTimerRef.current = window.setTimeout(() => {
      setCopyState('idle')
      setCopyMessage(null)
    }, 2200)
  }, [])

  const handleCopyImage = useCallback(async () => {
    if (!src) return
    setContextMenu(null)
    if (!navigator.clipboard || typeof ClipboardItem === 'undefined') {
      showCopyFeedback('error', '当前浏览器不支持剪贴板写入图片，请使用下载功能')
      return
    }
    setCopyState('copying')
    try {
      const resp = await fetch(src)
      if (!resp.ok) throw new Error('读取原图失败')
      const rawBlob = await resp.blob()
      let pngBlob: Blob
      if (rawBlob.type === 'image/png') {
        pngBlob = rawBlob
      } else {
        // Chrome / Edge ClipboardItem requires image/png for universal paste (WeChat, Gemini, AI Studio, etc.)
        const bitmap = await createImageBitmap(rawBlob)
        const canvas = document.createElement('canvas')
        canvas.width = bitmap.width
        canvas.height = bitmap.height
        const ctx = canvas.getContext('2d')
        if (!ctx) {
          bitmap.close()
          throw new Error('无法创建画布上下文')
        }
        ctx.drawImage(bitmap, 0, 0)
        bitmap.close()
        pngBlob = await new Promise<Blob>((resolve, reject) => {
          canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('图片编码失败'))), 'image/png')
        })
      }
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngBlob })])
      showCopyFeedback('copied', '已复制原图，可直接 Ctrl+V 粘贴到聊天窗口')
    } catch (err: any) {
      showCopyFeedback('error', err?.message || '复制原图失败，请重试')
    }
  }, [src, showCopyFeedback])

  useEffect(() => {
    if (!open) return
    setScale(1)
    setOffset({ x: 0, y: 0 })
    setDragging(false)
    setNaturalSize(null)
    setCopyState('idle')
    setCopyMessage(null)
    setContextMenu(null)
  }, [open, src])

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current)
    }
  }, [])

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c') {
        const sel = window.getSelection()?.toString()
        if (!sel) {
          e.preventDefault()
          handleCopyImage()
        }
      } else if (e.key === 'Escape') {
        e.preventDefault()
        if (contextMenu) {
          setContextMenu(null)
        } else {
          onClose()
        }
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
  }, [open, onClose, contextMenu, handleCopyImage])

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

  const handleOpenContextMenu = (e: React.MouseEvent) => {
    e.preventDefault()
    e.stopPropagation()
    const menuW = 192
    const menuH = 128
    const x = Math.min(e.clientX, window.innerWidth - menuW - 12)
    const y = Math.min(e.clientY, window.innerHeight - menuH - 12)
    setContextMenu({ x: Math.max(12, x), y: Math.max(12, y) })
  }

  const urlCleanPath = (src || '').split('?')[0].split('#')[0]
  const extMatch = urlCleanPath.match(/\.(png|jpe?g|webp|gif|bmp)$/i)
  const realExt = extMatch ? `.${extMatch[1].toLowerCase().replace('jpeg', 'jpg')}` : '.png'
  const cleanBaseTitle = (title || 'image')
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\.(png|jpe?g|webp|gif|bmp)$/i, '')
  const downloadFilename = `${cleanBaseTitle || 'image'}${realExt}`

  return (
    <div
      ref={viewportRef}
      onWheel={handleWheel}
      onMouseDown={(e) => {
        if (contextMenu) setContextMenu(null)
        if (e.button === 0 && e.target === e.currentTarget) onClose()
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
          <button
            type="button"
            onClick={handleCopyImage}
            disabled={copyState === 'copying'}
            className={`rounded-lg px-2.5 py-1 text-xs font-medium transition inline-flex items-center gap-1 cursor-pointer ${
              copyState === 'copied'
                ? 'bg-emerald-500/85 text-white'
                : 'bg-white/15 text-white hover:bg-white/25'
            }`}
            title="复制无损原图到剪贴板，可直接粘贴到聊天窗口 (Ctrl+C)"
          >
            {copyState === 'copying' ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : copyState === 'copied' ? (
              <Check className="h-3.5 w-3.5" />
            ) : (
              <Copy className="h-3.5 w-3.5" />
            )}
            {copyState === 'copied' ? '已复制' : '复制原图'}
          </button>
          <a
            href={src}
            download={downloadFilename}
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
          if (contextMenu) setContextMenu(null)
          if (e.button === 0 && e.target === e.currentTarget) onClose()
        }}
        onContextMenu={handleOpenContextMenu}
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
          onPointerDown={(e) => {
            if (contextMenu) setContextMenu(null)
            handlePointerDown(e)
          }}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
          onDoubleClick={handleDoubleClick}
          onContextMenu={handleOpenContextMenu}
          style={{
            transform:
              scale === 1 && offset.x === 0 && offset.y === 0
                ? undefined
                : `translate3d(${offset.x}px, ${offset.y}px, 0) scale(${scale})`,
            transition: dragging ? 'none' : 'transform 120ms ease-out',
            cursor: dragging ? 'grabbing' : scale > 1 ? 'grab' : 'zoom-in',
          }}
          className="max-h-full max-w-full object-contain rounded-lg shadow-2xl"
        />

        {copyMessage && (
          <div
            className={`pointer-events-none absolute top-4 left-1/2 -translate-x-1/2 inline-flex items-center gap-1.5 rounded-full px-4 py-1.5 text-xs font-medium text-white shadow-xl ${
              copyState === 'error' ? 'bg-rose-600/95' : 'bg-emerald-600/95'
            }`}
          >
            {copyState === 'copied' && <Check className="h-3.5 w-3.5" />}
            <span>{copyMessage}</span>
          </div>
        )}

        <div className="pointer-events-none absolute bottom-4 left-1/2 -translate-x-1/2 rounded-full bg-black/55 px-3.5 py-1 text-[11px] text-white/75 backdrop-blur-md">
          滚轮自由缩放 · 按住拖拽平移 · 右键或 Ctrl+C 复制原图 · 双击切换放大 · Esc 关闭
        </div>

        {/* Right-Click Context Menu */}
        {contextMenu && (
          <div
            style={{ left: contextMenu.x, top: contextMenu.y }}
            onMouseDown={(e) => e.stopPropagation()}
            onContextMenu={(e) => e.preventDefault()}
            className="fixed z-[125] w-48 overflow-hidden rounded-xl border border-white/15 bg-slate-900/95 p-1.5 text-xs text-white shadow-2xl backdrop-blur-xl"
          >
            <button
              type="button"
              onClick={handleCopyImage}
              className="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left font-medium hover:bg-[var(--accent)] transition cursor-pointer"
            >
              <span className="inline-flex items-center gap-2">
                <Copy className="h-3.5 w-3.5" /> 复制原图
              </span>
              <span className="font-mono text-[10px] opacity-65">Ctrl+C</span>
            </button>
            <a
              href={src}
              download={downloadFilename}
              onClick={() => setContextMenu(null)}
              className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-white/90 hover:bg-white/10 transition cursor-pointer"
            >
              <Download className="h-3.5 w-3.5" /> 下载原图
            </a>
            <button
              type="button"
              onClick={() => {
                setContextMenu(null)
                window.open(src, '_blank', 'noopener,noreferrer')
              }}
              className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-white/90 hover:bg-white/10 transition cursor-pointer"
            >
              <ExternalLink className="h-3.5 w-3.5" /> 新标签页打开
            </button>
          </div>
        )}
      </div>
    </div>
  )
}
