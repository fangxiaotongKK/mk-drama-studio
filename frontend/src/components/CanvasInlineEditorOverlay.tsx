import {
  ArrowUpRight,
  Check,
  Loader2,
  Paintbrush,
  Redo2,
  Square,
  SquareDot,
  Type,
  Undo2,
  X,
} from 'lucide-react'
import React, { useCallback, useEffect, useRef, useState } from 'react'

// ============================================================================
// 1. INLINE ON-CANVAS ANNOTATION OVERLAY (图 4 — Zero Modal!)
// ============================================================================

type AnnotateTool = 'pen' | 'arrow' | 'rect' | 'fill' | 'text'

interface AnnotateStroke {
  id: string
  tool: AnnotateTool
  color: string
  widthNorm: number // relative to image short side
  points?: Array<{ x: number; y: number }> // normalized 0..1
  x1?: number
  y1?: number
  x2?: number
  y2?: number
  text?: string
}

const ANNOTATE_COLORS = [
  '#EF4444', // red (default)
  '#F59E0B', // amber
  '#10B981', // emerald
  '#3B82F6', // blue
  '#A855F7', // purple
  '#FFFFFF', // white
  '#111827', // black
]

interface InlineAnnotateProps {
  imageUrl: string
  nodeWidth: number
  nodeHeight: number
  onCancel: () => void
  onSaveFile: (file: File) => Promise<void>
}

export function CanvasInlineAnnotateOverlay({
  imageUrl,
  nodeWidth,
  nodeHeight,
  onCancel,
  onSaveFile,
}: InlineAnnotateProps) {
  const [tool, setTool] = useState<AnnotateTool>('pen')
  const [color, setColor] = useState<string>('#EF4444')
  // Default thin stroke (用户偏好：工具默认细!)
  const [thickness, setThickness] = useState<number>(3) // range 1..12
  const [showColors, setShowColors] = useState(false)
  const [strokes, setStrokes] = useState<AnnotateStroke[]>([])
  const [redoStack, setRedoStack] = useState<AnnotateStroke[]>([])
  const [draft, setDraft] = useState<AnnotateStroke | null>(null)
  const [textInput, setTextInput] = useState<{ x: number; y: number; value: string } | null>(null)
  const [saving, setSaving] = useState(false)

  const overlayRef = useRef<HTMLDivElement | null>(null)
  const textInputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    if (textInput) {
      requestAnimationFrame(() => textInputRef.current?.focus())
    }
  }, [textInput])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (textInput) setTextInput(null)
        else onCancel()
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        if (textInput) return
        e.preventDefault()
        if (e.shiftKey) {
          setRedoStack((rs) => {
            if (rs.length === 0) return rs
            const top = rs[rs.length - 1]
            setStrokes((st) => [...st, top])
            return rs.slice(0, -1)
          })
        } else {
          setStrokes((st) => {
            if (st.length === 0) return st
            const top = st[st.length - 1]
            setRedoStack((rs) => [...rs, top])
            return st.slice(0, -1)
          })
        }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onCancel, textInput])

  const getNormPt = (e: React.PointerEvent) => {
    const el = overlayRef.current
    if (!el) return { x: 0.5, y: 0.5 }
    const rect = el.getBoundingClientRect()
    return {
      x: Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width))),
      y: Math.max(0, Math.min(1, (e.clientY - rect.top) / Math.max(1, rect.height))),
    }
  }

  const widthNorm = thickness * 0.0022

  const handlePointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return
    e.stopPropagation()
    e.preventDefault()
    setShowColors(false)
    const pt = getNormPt(e)
    if (tool === 'text') {
      setTextInput({ x: pt.x, y: pt.y, value: '' })
      return
    }
    ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
    const id = `st_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
    if (tool === 'pen') {
      setDraft({ id, tool, color, widthNorm, points: [pt] })
    } else {
      setDraft({ id, tool, color, widthNorm, x1: pt.x, y1: pt.y, x2: pt.x, y2: pt.y })
    }
  }

  const handlePointerMove = (e: React.PointerEvent) => {
    if (!draft) return
    e.stopPropagation()
    const pt = getNormPt(e)
    if (draft.tool === 'pen') {
      setDraft((prev) =>
        prev ? { ...prev, points: [...(prev.points || []), pt] } : null,
      )
    } else {
      setDraft((prev) => (prev ? { ...prev, x2: pt.x, y2: pt.y } : null))
    }
  }

  const handlePointerUp = (e: React.PointerEvent) => {
    if (!draft) return
    e.stopPropagation()
    setStrokes((prev) => [...prev, draft])
    setRedoStack([])
    setDraft(null)
  }

  const commitText = () => {
    if (!textInput) return
    const val = textInput.value.trim()
    if (val) {
      setStrokes((prev) => [
        ...prev,
        {
          id: `txt_${Date.now()}`,
          tool: 'text',
          color,
          widthNorm,
          x1: textInput.x,
          y1: textInput.y,
          text: val,
        },
      ])
      setRedoStack([])
    }
    setTextInput(null)
  }

  const handleUndo = () => {
    if (strokes.length === 0) return
    const top = strokes[strokes.length - 1]
    setStrokes((prev) => prev.slice(0, -1))
    setRedoStack((prev) => [...prev, top])
  }

  const handleRedo = () => {
    if (redoStack.length === 0) return
    const top = redoStack[redoStack.length - 1]
    setRedoStack((prev) => prev.slice(0, -1))
    setStrokes((prev) => [...prev, top])
  }

  const handleSave = async () => {
    if (saving) return
    if (textInput && textInput.value.trim()) commitText()
    setSaving(true)
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const im = new Image()
        im.crossOrigin = 'anonymous'
        im.onload = () => resolve(im)
        im.onerror = () => reject(new Error('原图解码失败'))
        im.src = imageUrl
      })
      const nw = img.naturalWidth || nodeWidth
      const nh = img.naturalHeight || nodeHeight
      const shortSide = Math.min(nw, nh)
      const canvas = document.createElement('canvas')
      canvas.width = nw
      canvas.height = nh
      const ctx = canvas.getContext('2d')!
      ctx.drawImage(img, 0, 0, nw, nh)

      for (const s of strokes) {
        const lw = Math.max(2, s.widthNorm * shortSide)
        ctx.save()
        ctx.strokeStyle = s.color
        ctx.fillStyle = s.color
        ctx.lineWidth = lw
        ctx.lineCap = 'round'
        ctx.lineJoin = 'round'

        if (s.tool === 'pen' && s.points && s.points.length > 0) {
          ctx.beginPath()
          ctx.moveTo(s.points[0].x * nw, s.points[0].y * nh)
          for (let i = 1; i < s.points.length; i++) {
            ctx.lineTo(s.points[i].x * nw, s.points[i].y * nh)
          }
          ctx.stroke()
        } else if (s.tool === 'rect' && s.x1 !== undefined && s.y1 !== undefined && s.x2 !== undefined && s.y2 !== undefined) {
          const rx = Math.min(s.x1, s.x2) * nw
          const ry = Math.min(s.y1, s.y2) * nh
          const rw = Math.abs(s.x2 - s.x1) * nw
          const rh = Math.abs(s.y2 - s.y1) * nh
          ctx.strokeRect(rx, ry, rw, rh)
        } else if (s.tool === 'fill' && s.x1 !== undefined && s.y1 !== undefined && s.x2 !== undefined && s.y2 !== undefined) {
          const rx = Math.min(s.x1, s.x2) * nw
          const ry = Math.min(s.y1, s.y2) * nh
          const rw = Math.abs(s.x2 - s.x1) * nw
          const rh = Math.abs(s.y2 - s.y1) * nh
          ctx.fillRect(rx, ry, rw, rh)
        } else if (s.tool === 'arrow' && s.x1 !== undefined && s.y1 !== undefined && s.x2 !== undefined && s.y2 !== undefined) {
          const ax1 = s.x1 * nw
          const ay1 = s.y1 * nh
          const ax2 = s.x2 * nw
          const ay2 = s.y2 * nh
          ctx.beginPath()
          ctx.moveTo(ax1, ay1)
          ctx.lineTo(ax2, ay2)
          ctx.stroke()
          const angle = Math.atan2(ay2 - ay1, ax2 - ax1)
          const headLen = Math.max(14, lw * 3.8)
          ctx.beginPath()
          ctx.moveTo(ax2, ay2)
          ctx.lineTo(ax2 - headLen * Math.cos(angle - Math.PI / 6), ay2 - headLen * Math.sin(angle - Math.PI / 6))
          ctx.lineTo(ax2 - headLen * Math.cos(angle + Math.PI / 6), ay2 - headLen * Math.sin(angle + Math.PI / 6))
          ctx.closePath()
          ctx.fill()
        } else if (s.tool === 'text' && s.x1 !== undefined && s.y1 !== undefined && s.text) {
          const fontSize = Math.max(18, Math.round(shortSide * (0.024 + s.widthNorm * 4)))
          ctx.font = `700 ${fontSize}px "Microsoft YaHei UI", "PingFang SC", sans-serif`
          ctx.textBaseline = 'top'
          // Subtle contrast outline so text stays crisp on any background
          ctx.lineWidth = Math.max(2, fontSize * 0.12)
          ctx.strokeStyle = s.color === '#111827' ? '#FFFFFF' : 'rgba(0,0,0,0.65)'
          ctx.strokeText(s.text, s.x1 * nw, s.y1 * nh)
          ctx.fillStyle = s.color
          ctx.fillText(s.text, s.x1 * nw, s.y1 * nh)
        }
        ctx.restore()
      }

      const blob = await new Promise<Blob>((resolve, reject) =>
        canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('编码 PNG 失败'))), 'image/png'),
      )
      const file = new File([blob], `annotated_${Date.now()}.png`, { type: 'image/png' })
      await onSaveFile(file)
    } finally {
      setSaving(false)
    }
  }

  const allStrokes = draft ? [...strokes, draft] : strokes
  const shortPreview = Math.min(nodeWidth, nodeHeight)

  return (
    <>
      {/* LibTV-Style Floating Top Annotation Toolbar (图 4!) */}
      <div
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => e.stopPropagation()}
        style={{
          backgroundColor: 'var(--bg-elevated)',
          boxShadow: 'var(--shadow-modal)',
        }}
        className="absolute -top-14 left-1/2 z-50 flex -translate-x-1/2 items-center gap-1 rounded-2xl border border-[var(--hairline)] px-2.5 py-1.5 text-xs backdrop-blur-xl whitespace-nowrap"
      >
        <button
          type="button"
          onClick={onCancel}
          className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
          title="退出标注 (Esc)"
        >
          <X className="h-3.5 w-3.5" /> 标注
        </button>

        <div className="mx-0.5 h-4 w-px bg-[var(--hairline)]" />

        {(
          [
            { key: 'pen', icon: Paintbrush, label: '画笔' },
            { key: 'arrow', icon: ArrowUpRight, label: '箭头' },
            { key: 'rect', icon: Square, label: '矩形框' },
            { key: 'fill', icon: SquareDot, label: '色块' },
            { key: 'text', icon: Type, label: '文字' },
          ] as Array<{ key: AnnotateTool; icon: any; label: string }>
        ).map((item) => {
          const Icon = item.icon
          return (
            <button
              key={item.key}
              type="button"
              onClick={() => setTool(item.key)}
              title={item.label}
              className={`rounded-lg p-1.5 transition cursor-pointer ${
                tool === item.key
                  ? 'bg-[var(--accent-soft)] text-[var(--accent-text)]'
                  : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
              }`}
            >
              <Icon className="h-3.5 w-3.5" />
            </button>
          )
        })}

        <div className="mx-0.5 h-4 w-px bg-[var(--hairline)]" />

        {/* Color Swatch Picker */}
        <div className="relative">
          <button
            type="button"
            onClick={() => setShowColors((v) => !v)}
            className="flex h-6 w-6 items-center justify-center rounded-lg hover:bg-[var(--bg-hover)] cursor-pointer"
            title="标注颜色"
          >
            <span
              className="h-4 w-4 rounded-full border border-black/20 shadow-sm"
              style={{ backgroundColor: color }}
            />
          </button>
          {showColors && (
            <div
              style={{ backgroundColor: 'var(--bg-elevated)', boxShadow: 'var(--shadow-modal)' }}
              className="absolute left-1/2 top-8 z-50 flex -translate-x-1/2 items-center gap-1.5 rounded-xl border border-[var(--hairline)] p-2"
            >
              {ANNOTATE_COLORS.map((c) => (
                <button
                  key={c}
                  type="button"
                  onClick={() => {
                    setColor(c)
                    setShowColors(false)
                  }}
                  style={{ backgroundColor: c }}
                  className={`h-5 w-5 rounded-full border transition cursor-pointer ${
                    color === c
                      ? 'scale-115 ring-2 ring-[var(--accent)] border-white'
                      : 'border-black/25 hover:scale-110'
                  }`}
                />
              ))}
            </div>
          )}
        </div>

        {/* Thickness Slider (Default Thin) */}
        <input
          type="range"
          min={1}
          max={12}
          value={thickness}
          onChange={(e) => setThickness(Number(e.target.value))}
          title={`线条粗细：${thickness}`}
          className="mx-1 w-16 accent-[var(--accent)] cursor-pointer"
        />

        <div className="mx-0.5 h-4 w-px bg-[var(--hairline)]" />

        <button
          type="button"
          disabled={strokes.length === 0}
          onClick={handleUndo}
          className="rounded-lg p-1.5 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] disabled:opacity-30 cursor-pointer"
          title="撤销标注 (Ctrl+Z)"
        >
          <Undo2 className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          disabled={redoStack.length === 0}
          onClick={handleRedo}
          className="rounded-lg p-1.5 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] disabled:opacity-30 cursor-pointer"
          title="重做标注"
        >
          <Redo2 className="h-3.5 w-3.5" />
        </button>

        <button
          type="button"
          disabled={saving}
          onClick={handleSave}
          className="ml-1 inline-flex items-center gap-1 rounded-xl bg-[var(--accent)] px-3 py-1 text-[11px] font-semibold text-white hover:brightness-110 disabled:opacity-50 cursor-pointer"
        >
          {saving ? <Loader2 className="h-3 w-3 animate-spin" /> : <Check className="h-3 w-3" />}
          保存
        </button>
      </div>

      {/* Interactive Drawing Overlay Directly On Top Of Image Node */}
      <div
        ref={overlayRef}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onClick={(e) => e.stopPropagation()}
        className="absolute inset-0 z-30 cursor-crosshair"
      >
        <svg
          viewBox={`0 0 ${nodeWidth} ${nodeHeight}`}
          className="h-full w-full pointer-events-none"
        >
          {allStrokes.map((s) => {
            const lw = Math.max(1.5, s.widthNorm * shortPreview)
            if (s.tool === 'pen' && s.points && s.points.length > 0) {
              const d = s.points
                .map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x * nodeWidth} ${p.y * nodeHeight}`)
                .join(' ')
              return (
                <path
                  key={s.id}
                  d={d}
                  fill="none"
                  stroke={s.color}
                  strokeWidth={lw}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              )
            }
            if (
              s.tool === 'rect' &&
              s.x1 !== undefined &&
              s.y1 !== undefined &&
              s.x2 !== undefined &&
              s.y2 !== undefined
            ) {
              return (
                <rect
                  key={s.id}
                  x={Math.min(s.x1, s.x2) * nodeWidth}
                  y={Math.min(s.y1, s.y2) * nodeHeight}
                  width={Math.abs(s.x2 - s.x1) * nodeWidth}
                  height={Math.abs(s.y2 - s.y1) * nodeHeight}
                  fill="none"
                  stroke={s.color}
                  strokeWidth={lw}
                />
              )
            }
            if (
              s.tool === 'fill' &&
              s.x1 !== undefined &&
              s.y1 !== undefined &&
              s.x2 !== undefined &&
              s.y2 !== undefined
            ) {
              return (
                <rect
                  key={s.id}
                  x={Math.min(s.x1, s.x2) * nodeWidth}
                  y={Math.min(s.y1, s.y2) * nodeHeight}
                  width={Math.abs(s.x2 - s.x1) * nodeWidth}
                  height={Math.abs(s.y2 - s.y1) * nodeHeight}
                  fill={s.color}
                />
              )
            }
            if (
              s.tool === 'arrow' &&
              s.x1 !== undefined &&
              s.y1 !== undefined &&
              s.x2 !== undefined &&
              s.y2 !== undefined
            ) {
              const ax1 = s.x1 * nodeWidth
              const ay1 = s.y1 * nodeHeight
              const ax2 = s.x2 * nodeWidth
              const ay2 = s.y2 * nodeHeight
              const ang = Math.atan2(ay2 - ay1, ax2 - ax1)
              const hl = Math.max(9, lw * 3.6)
              const p1x = ax2 - hl * Math.cos(ang - Math.PI / 6)
              const p1y = ay2 - hl * Math.sin(ang - Math.PI / 6)
              const p2x = ax2 - hl * Math.cos(ang + Math.PI / 6)
              const p2y = ay2 - hl * Math.sin(ang + Math.PI / 6)
              return (
                <g key={s.id}>
                  <line
                    x1={ax1}
                    y1={ay1}
                    x2={ax2}
                    y2={ay2}
                    stroke={s.color}
                    strokeWidth={lw}
                    strokeLinecap="round"
                  />
                  <polygon points={`${ax2},${ay2} ${p1x},${p1y} ${p2x},${p2y}`} fill={s.color} />
                </g>
              )
            }
            if (s.tool === 'text' && s.x1 !== undefined && s.y1 !== undefined && s.text) {
              const fs = Math.max(12, Math.round(shortPreview * (0.045 + s.widthNorm * 4)))
              return (
                <text
                  key={s.id}
                  x={s.x1 * nodeWidth}
                  y={s.y1 * nodeHeight}
                  fill={s.color}
                  stroke={s.color === '#111827' ? '#FFFFFF' : 'rgba(0,0,0,0.65)'}
                  strokeWidth={Math.max(0.8, fs * 0.08)}
                  paintOrder="stroke"
                  fontSize={fs}
                  fontWeight={700}
                  dominantBaseline="hanging"
                >
                  {s.text}
                </text>
              )
            }
            return null
          })}
        </svg>

        {textInput && (
          <input
            ref={textInputRef}
            type="text"
            value={textInput.value}
            onPointerDown={(e) => e.stopPropagation()}
            onChange={(e) => setTextInput((prev) => (prev ? { ...prev, value: e.target.value } : null))}
            onBlur={commitText}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                commitText()
              } else if (e.key === 'Escape') {
                e.preventDefault()
                setTextInput(null)
              }
            }}
            style={{
              left: `${textInput.x * 100}%`,
              top: `${textInput.y * 100}%`,
              color,
            }}
            placeholder="输入文字…"
            className="absolute z-40 min-w-[80px] rounded bg-black/55 px-1.5 py-0.5 text-xs font-bold outline-none ring-1 ring-white/70"
          />
        )}
      </div>
    </>
  )
}

// ============================================================================
// 2. INLINE ON-CANVAS CROP OVERLAY (图 6 & 图 7 — Zero Modal!)
// ============================================================================

type CropHandle = 'move' | 'nw' | 'ne' | 'sw' | 'se' | 'n' | 's' | 'w' | 'e'

const CROP_RATIOS: Array<{ value: string; label: string; aspect: number | null }> = [
  { value: 'original', label: '原图比例', aspect: -1 },
  { value: 'free', label: '自由裁剪', aspect: null },
  { value: '16:9', label: '16:9', aspect: 16 / 9 },
  { value: '9:16', label: '9:16', aspect: 9 / 16 },
  { value: '1:1', label: '1:1', aspect: 1 },
  { value: '4:3', label: '4:3', aspect: 4 / 3 },
  { value: '3:4', label: '3:4', aspect: 3 / 4 },
  { value: '21:9', label: '21:9', aspect: 21 / 9 },
]

interface InlineCropProps {
  imageUrl: string
  naturalWidth: number
  naturalHeight: number
  onCancel: () => void
  onConfirmFile: (file: File, cropW: number, cropH: number) => Promise<void>
}

export function CanvasInlineCropOverlay({
  imageUrl,
  naturalWidth,
  naturalHeight,
  onCancel,
  onConfirmFile,
}: InlineCropProps) {
  const imgAspect = naturalWidth > 0 && naturalHeight > 0 ? naturalWidth / naturalHeight : 16 / 9
  const [ratioKey, setRatioKey] = useState<string>('original')
  const [crop, setCrop] = useState<{ x: number; y: number; w: number; h: number }>({
    x: 0.08,
    y: 0.08,
    w: 0.84,
    h: 0.84,
  })
  const [saving, setSaving] = useState(false)
  const overlayRef = useRef<HTMLDivElement | null>(null)
  const dragRef = useRef<{
    handle: CropHandle
    startX: number
    startY: number
    orig: { x: number; y: number; w: number; h: number }
  } | null>(null)

  const getLockedAspect = useCallback(
    (key: string): number | null => {
      const opt = CROP_RATIOS.find((r) => r.value === key)
      if (!opt || opt.aspect === null) return null
      return opt.aspect === -1 ? imgAspect : opt.aspect
    },
    [imgAspect],
  )

  const applyRatioPreset = (nextKey: string) => {
    setRatioKey(nextKey)
    const locked = getLockedAspect(nextKey)
    if (!locked) return
    // Compute largest centered crop rect inside [0..1] matching locked pixel aspect
    // pixel ratio = (w * nw) / (h * nh) = locked  =>  w / h = locked / imgAspect
    const normRatio = locked / imgAspect
    let w = 0.84
    let h = w / normRatio
    if (h > 0.84) {
      h = 0.84
      w = h * normRatio
    }
    setCrop({
      x: (1 - w) / 2,
      y: (1 - h) / 2,
      w,
      h,
    })
  }

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCancel()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onCancel])

  const startDrag = (handle: CropHandle, e: React.PointerEvent) => {
    e.stopPropagation()
    e.preventDefault()
    ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
    dragRef.current = {
      handle,
      startX: e.clientX,
      startY: e.clientY,
      orig: { ...crop },
    }
  }

  const onPointerMove = (e: React.PointerEvent) => {
    const d = dragRef.current
    const el = overlayRef.current
    if (!d || !el) return
    e.stopPropagation()
    const rect = el.getBoundingClientRect()
    const dx = (e.clientX - d.startX) / Math.max(1, rect.width)
    const dy = (e.clientY - d.startY) / Math.max(1, rect.height)
    const o = d.orig
    const minSize = 0.08

    if (d.handle === 'move') {
      const nx = Math.max(0, Math.min(1 - o.w, o.x + dx))
      const ny = Math.max(0, Math.min(1 - o.h, o.y + dy))
      setCrop({ ...o, x: nx, y: ny })
      return
    }

    let x1 = o.x
    let y1 = o.y
    let x2 = o.x + o.w
    let y2 = o.y + o.h

    if (d.handle.includes('w')) x1 = Math.max(0, Math.min(x2 - minSize, o.x + dx))
    if (d.handle.includes('e')) x2 = Math.min(1, Math.max(x1 + minSize, o.x + o.w + dx))
    if (d.handle.includes('n')) y1 = Math.max(0, Math.min(y2 - minSize, o.y + dy))
    if (d.handle.includes('s')) y2 = Math.min(1, Math.max(y1 + minSize, o.y + o.h + dy))

    // Lock aspect ratio if preset selected OR Ctrl key held!
    const presetAspect = getLockedAspect(ratioKey)
    const lockedAspect = presetAspect ?? (e.ctrlKey ? imgAspect : null)
    if (lockedAspect && d.handle.length === 2) {
      const normRatio = lockedAspect / imgAspect
      let nw = x2 - x1
      let nh = nw / normRatio
      if (d.handle.includes('n')) {
        y1 = y2 - nh
        if (y1 < 0) {
          y1 = 0
          nh = y2 - y1
          nw = nh * normRatio
          if (d.handle.includes('w')) x1 = x2 - nw
          else x2 = x1 + nw
        }
      } else {
        y2 = y1 + nh
        if (y2 > 1) {
          y2 = 1
          nh = y2 - y1
          nw = nh * normRatio
          if (d.handle.includes('w')) x1 = x2 - nw
          else x2 = x1 + nw
        }
      }
      x1 = Math.max(0, x1)
      x2 = Math.min(1, x2)
      y1 = Math.max(0, y1)
      y2 = Math.min(1, y2)
    }

    setCrop({ x: x1, y: y1, w: Math.max(minSize, x2 - x1), h: Math.max(minSize, y2 - y1) })
  }

  const onPointerUp = (e: React.PointerEvent) => {
    if (!dragRef.current) return
    e.stopPropagation()
    dragRef.current = null
  }

  const handleConfirm = async () => {
    if (saving) return
    setSaving(true)
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const im = new Image()
        im.crossOrigin = 'anonymous'
        im.onload = () => resolve(im)
        im.onerror = () => reject(new Error('原图解码失败'))
        im.src = imageUrl
      })
      const nw = img.naturalWidth || naturalWidth
      const nh = img.naturalHeight || naturalHeight
      const sx = Math.max(0, Math.round(crop.x * nw))
      const sy = Math.max(0, Math.round(crop.y * nh))
      const sw = Math.max(16, Math.min(nw - sx, Math.round(crop.w * nw)))
      const sh = Math.max(16, Math.min(nh - sy, Math.round(crop.h * nh)))

      const canvas = document.createElement('canvas')
      canvas.width = sw
      canvas.height = sh
      const ctx = canvas.getContext('2d')!
      ctx.drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh)
      const blob = await new Promise<Blob>((resolve, reject) =>
        canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('裁剪编码失败'))), 'image/png'),
      )
      const file = new File([blob], `crop_${sw}x${sh}_${Date.now()}.png`, { type: 'image/png' })
      await onConfirmFile(file, sw, sh)
    } finally {
      setSaving(false)
    }
  }

  const pxW = Math.max(1, Math.round(crop.w * naturalWidth))
  const pxH = Math.max(1, Math.round(crop.h * naturalHeight))

  return (
    <>
      {/* LibTV-Style Floating Top Crop Bar (图 6!) */}
      <div
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => e.stopPropagation()}
        style={{
          backgroundColor: 'var(--bg-elevated)',
          boxShadow: 'var(--shadow-modal)',
        }}
        className="absolute -top-14 left-1/2 z-50 flex -translate-x-1/2 items-center gap-1.5 rounded-2xl border border-[var(--hairline)] px-2.5 py-1.5 text-xs backdrop-blur-xl whitespace-nowrap"
      >
        <button
          type="button"
          onClick={onCancel}
          className="rounded-lg p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
          title="取消裁剪 (Esc)"
        >
          <X className="h-3.5 w-3.5" />
        </button>

        <select
          value={ratioKey}
          onChange={(e) => applyRatioPreset(e.target.value)}
          className="rounded-lg bg-[var(--bg-subtle)] px-2 py-1 text-[11px] font-medium text-[var(--text-primary)] focus:outline-none cursor-pointer"
          title="选择裁剪比例（自由裁剪时按住 Ctrl 可临时锁定原图比例）"
        >
          {CROP_RATIOS.map((r) => (
            <option key={r.value} value={r.value}>
              {r.label}
            </option>
          ))}
        </select>

        <span className="font-mono text-[10.5px] text-[var(--text-muted)] px-1">
          {pxW} × {pxH}
        </span>

        <button
          type="button"
          disabled={saving}
          onClick={handleConfirm}
          className="inline-flex items-center gap-1 rounded-xl bg-[var(--accent)] px-3 py-1 text-[11px] font-semibold text-white hover:brightness-110 disabled:opacity-50 cursor-pointer"
        >
          {saving ? <Loader2 className="h-3 w-3 animate-spin" /> : null}
          确认
        </button>
      </div>

      {/* Inline On-Canvas Crop Box with Rule-of-Thirds Grid & 8 Handles (图 6!) */}
      <div
        ref={overlayRef}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => e.stopPropagation()}
        className="absolute inset-0 z-30 select-none"
      >
        {/* 4 Dimmed Masks Around Crop Region */}
        <div
          style={{ left: 0, top: 0, right: 0, height: `${crop.y * 100}%` }}
          className="pointer-events-none absolute bg-black/55"
        />
        <div
          style={{ left: 0, top: `${(crop.y + crop.h) * 100}%`, right: 0, bottom: 0 }}
          className="pointer-events-none absolute bg-black/55"
        />
        <div
          style={{
            left: 0,
            top: `${crop.y * 100}%`,
            width: `${crop.x * 100}%`,
            height: `${crop.h * 100}%`,
          }}
          className="pointer-events-none absolute bg-black/55"
        />
        <div
          style={{
            left: `${(crop.x + crop.w) * 100}%`,
            top: `${crop.y * 100}%`,
            right: 0,
            height: `${crop.h * 100}%`,
          }}
          className="pointer-events-none absolute bg-black/55"
        />

        {/* Active Crop Rectangle */}
        <div
          onPointerDown={(e) => startDrag('move', e)}
          style={{
            left: `${crop.x * 100}%`,
            top: `${crop.y * 100}%`,
            width: `${crop.w * 100}%`,
            height: `${crop.h * 100}%`,
          }}
          className="absolute border border-white/95 cursor-move"
        >
          {/* Rule-of-Thirds Grid */}
          <div className="pointer-events-none absolute inset-y-0 left-1/3 w-px bg-white/40" />
          <div className="pointer-events-none absolute inset-y-0 left-2/3 w-px bg-white/40" />
          <div className="pointer-events-none absolute inset-x-0 top-1/3 h-px bg-white/40" />
          <div className="pointer-events-none absolute inset-x-0 top-2/3 h-px bg-white/40" />

          {/* 4 Corner Handles (Thick White L-Brackets) */}
          <div
            onPointerDown={(e) => startDrag('nw', e)}
            className="absolute -left-1 -top-1 h-3.5 w-3.5 border-l-[3px] border-t-[3px] border-white cursor-nwse-resize"
          />
          <div
            onPointerDown={(e) => startDrag('ne', e)}
            className="absolute -right-1 -top-1 h-3.5 w-3.5 border-r-[3px] border-t-[3px] border-white cursor-nesw-resize"
          />
          <div
            onPointerDown={(e) => startDrag('sw', e)}
            className="absolute -bottom-1 -left-1 h-3.5 w-3.5 border-b-[3px] border-l-[3px] border-white cursor-nesw-resize"
          />
          <div
            onPointerDown={(e) => startDrag('se', e)}
            className="absolute -bottom-1 -right-1 h-3.5 w-3.5 border-b-[3px] border-r-[3px] border-white cursor-nwse-resize"
          />

          {/* 4 Edge Midpoint Handles */}
          <div
            onPointerDown={(e) => startDrag('n', e)}
            className="absolute -top-1 left-1/2 h-1.5 w-6 -translate-x-1/2 rounded-full bg-white cursor-ns-resize"
          />
          <div
            onPointerDown={(e) => startDrag('s', e)}
            className="absolute -bottom-1 left-1/2 h-1.5 w-6 -translate-x-1/2 rounded-full bg-white cursor-ns-resize"
          />
          <div
            onPointerDown={(e) => startDrag('w', e)}
            className="absolute -left-1 top-1/2 h-6 w-1.5 -translate-y-1/2 rounded-full bg-white cursor-ew-resize"
          />
          <div
            onPointerDown={(e) => startDrag('e', e)}
            className="absolute -right-1 top-1/2 h-6 w-1.5 -translate-y-1/2 rounded-full bg-white cursor-ew-resize"
          />
        </div>
      </div>
    </>
  )
}
