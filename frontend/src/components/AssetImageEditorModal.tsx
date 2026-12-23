import {
  ArrowUpRight,
  Check,
  Circle,
  Download,
  Eraser,
  Eye,
  EyeOff,
  Loader2,
  MousePointer2,
  Pencil,
  Pipette,
  Redo2,
  ScanFace,
  Square,
  SquareCheck,
  Trash2,
  Undo2,
  X,
} from 'lucide-react'
import React, { useCallback, useEffect, useRef, useState } from 'react'
import { ensureVisionEngine } from '../utils/visionEngine'

export type EditorTool = 'select' | 'pen' | 'arrow' | 'rect' | 'circle' | 'fillRect' | 'eyedropper'

interface Point {
  x: number
  y: number
}

interface EditorShape {
  id: string
  type: 'pen' | 'arrow' | 'rect' | 'circle' | 'fillRect'
  color: string
  strokeWidth: number // relative to 1000px width
  points?: Point[]
  x1?: number
  y1?: number
  x2?: number
  y2?: number
  isAutoHeadMask?: boolean
  tag?: string
}

interface Props {
  open: boolean
  onClose: () => void
  imageUrl: string
  assetName: string
  isCharacter?: boolean
  autoMaskOnOpen?: boolean
  onSave: (file: File, versionLabel: string) => Promise<void>
  onNotify?: (msg: string, type?: 'success' | 'error' | 'info') => void
}

const COLOR_PRESETS = [
  { hex: '#FFFFFF', label: '纯白（遮盖）' },
  { hex: '#EF4444', label: '醒目红' },
  { hex: '#F59E0B', label: '亮橙黄' },
  { hex: '#10B981', label: '翠绿' },
  { hex: '#3B82F6', label: '亮蓝' },
  { hex: '#8B5CF6', label: '紫罗兰' },
  { hex: '#111827', label: '纯黑' },
]

const STROKE_PRESETS = [
  { val: 3, label: '细' },
  { val: 6, label: '中' },
  { val: 11, label: '粗' },
  { val: 18, label: '特粗' },
]

type HandleKind = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w' | 'p1' | 'p2'

function uid() {
  return `shp_${Math.random().toString(36).slice(2, 10)}`
}

function normalizeBox(shape: EditorShape) {
  const x1 = shape.x1 ?? 0
  const y1 = shape.y1 ?? 0
  const x2 = shape.x2 ?? 0
  const y2 = shape.y2 ?? 0
  return {
    x: Math.min(x1, x2),
    y: Math.min(y1, y2),
    w: Math.abs(x2 - x1),
    h: Math.abs(y2 - y1),
  }
}

function getShapeBounds(shape: EditorShape) {
  if (shape.type === 'pen' && shape.points && shape.points.length > 0) {
    let minX = Infinity
    let minY = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    for (const pt of shape.points) {
      if (pt.x < minX) minX = pt.x
      if (pt.y < minY) minY = pt.y
      if (pt.x > maxX) maxX = pt.x
      if (pt.y > maxY) maxY = pt.y
    }
    return { x: minX, y: minY, w: maxX - minX, h: maxY - minY }
  }
  return normalizeBox(shape)
}

function renderShapeToCtx(
  ctx: CanvasRenderingContext2D,
  shape: EditorShape,
  w: number,
  h: number,
) {
  const lineW = Math.max(1.5, (shape.strokeWidth / 1000) * Math.max(w, h))
  ctx.save()
  ctx.strokeStyle = shape.color
  ctx.fillStyle = shape.color
  ctx.lineWidth = lineW
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'

  if (shape.type === 'pen' && shape.points && shape.points.length > 0) {
    ctx.beginPath()
    ctx.moveTo(shape.points[0].x * w, shape.points[0].y * h)
    for (let i = 1; i < shape.points.length; i++) {
      ctx.lineTo(shape.points[i].x * w, shape.points[i].y * h)
    }
    if (shape.points.length === 1) {
      ctx.arc(shape.points[0].x * w, shape.points[0].y * h, lineW / 2, 0, Math.PI * 2)
      ctx.fill()
    } else {
      ctx.stroke()
    }
  } else if (shape.type === 'fillRect') {
    const b = normalizeBox(shape)
    ctx.fillRect(b.x * w, b.y * h, b.w * w, b.h * h)
  } else if (shape.type === 'rect') {
    const b = normalizeBox(shape)
    ctx.strokeRect(b.x * w, b.y * h, b.w * w, b.h * h)
  } else if (shape.type === 'circle') {
    const b = normalizeBox(shape)
    const cx = (b.x + b.w / 2) * w
    const cy = (b.y + b.h / 2) * h
    const rx = Math.max(1, (b.w * w) / 2)
    const ry = Math.max(1, (b.h * h) / 2)
    ctx.beginPath()
    ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2)
    ctx.stroke()
  } else if (shape.type === 'arrow') {
    const sx = (shape.x1 ?? 0) * w
    const sy = (shape.y1 ?? 0) * h
    const ex = (shape.x2 ?? 0) * w
    const ey = (shape.y2 ?? 0) * h
    const angle = Math.atan2(ey - sy, ex - sx)
    const dist = Math.hypot(ex - sx, ey - sy)
    const headLen = Math.min(Math.max(12, lineW * 4.2), Math.max(10, dist * 0.45))

    // Shaft stops slightly before arrow tip so tip is razor-sharp
    const shaftEndX = ex - Math.cos(angle) * (headLen * 0.65)
    const shaftEndY = ey - Math.sin(angle) * (headLen * 0.65)
    ctx.beginPath()
    ctx.moveTo(sx, sy)
    ctx.lineTo(shaftEndX, shaftEndY)
    ctx.stroke()

    ctx.beginPath()
    ctx.moveTo(ex, ey)
    ctx.lineTo(
      ex - headLen * Math.cos(angle - Math.PI / 6),
      ey - headLen * Math.sin(angle - Math.PI / 6),
    )
    ctx.lineTo(
      ex - headLen * Math.cos(angle + Math.PI / 6),
      ey - headLen * Math.sin(angle + Math.PI / 6),
    )
    ctx.closePath()
    ctx.fill()
  }

  ctx.restore()
}

function distancePointToSegment(px: number, py: number, x1: number, y1: number, x2: number, y2: number) {
  const dx = x2 - x1
  const dy = y2 - y1
  const lenSq = dx * dx + dy * dy
  if (lenSq < 1e-9) return Math.hypot(px - x1, py - y1)
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq))
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy))
}

export function AssetImageEditorModal({
  open,
  onClose,
  imageUrl,
  assetName,
  isCharacter = false,
  autoMaskOnOpen = false,
  onSave,
  onNotify,
}: Props) {
  const [tool, setTool] = useState<EditorTool>('fillRect')
  const [color, setColor] = useState<string>('#FFFFFF')
  const [strokeWidth, setStrokeWidth] = useState<number>(6)
  const [shapes, setShapes] = useState<EditorShape[]>([])
  const [history, setHistory] = useState<EditorShape[][]>([[]])
  const [historyIdx, setHistoryIdx] = useState<number>(0)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [showGuides, setShowGuides] = useState<boolean>(true)
  const [detecting, setDetecting] = useState<boolean>(false)
  const [saving, setSaving] = useState<boolean>(false)
  const [statusMsg, setStatusMsg] = useState<string>('')
  const [imgLoaded, setImgLoaded] = useState<boolean>(false)
  const [displaySize, setDisplaySize] = useState<{ w: number; h: number }>({ w: 960, h: 540 })

  const imgRef = useRef<HTMLImageElement | null>(null)
  const containerRef = useRef<HTMLDivElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const autoTriggeredRef = useRef<boolean>(false)

  // Live drag state (kept in ref for 60fps pointer updates)
  const dragRef = useRef<{
    mode: 'none' | 'draw' | 'move' | 'resize'
    draft?: EditorShape
    targetId?: string
    handle?: HandleKind
    startPt?: Point
    origShape?: EditorShape
  }>({ mode: 'none' })
  const [draftShape, setDraftShape] = useState<EditorShape | null>(null)

  const commitShapes = useCallback((next: EditorShape[]) => {
    setShapes(next)
    setHistory((prev) => {
      const sliced = prev.slice(0, historyIdx + 1)
      return [...sliced, next]
    })
    setHistoryIdx((idx) => idx + 1)
  }, [historyIdx])

  const undo = useCallback(() => {
    if (historyIdx <= 0) return
    const nextIdx = historyIdx - 1
    setHistoryIdx(nextIdx)
    setShapes(history[nextIdx])
    setSelectedId(null)
  }, [history, historyIdx])

  const redo = useCallback(() => {
    if (historyIdx >= history.length - 1) return
    const nextIdx = historyIdx + 1
    setHistoryIdx(nextIdx)
    setShapes(history[nextIdx])
    setSelectedId(null)
  }, [history, historyIdx])

  // Load image when modal opens
  useEffect(() => {
    if (!open || !imageUrl) return
    setShapes([])
    setHistory([[]])
    setHistoryIdx(0)
    setSelectedId(null)
    setStatusMsg('')
    setImgLoaded(false)
    setShowGuides(true)
    autoTriggeredRef.current = false
    setTool(autoMaskOnOpen ? 'select' : 'fillRect')
    setColor(autoMaskOnOpen ? '#FFFFFF' : '#EF4444')

    const img = new Image()
    img.crossOrigin = 'anonymous'
    img.onload = () => {
      imgRef.current = img
      setImgLoaded(true)
    }
    img.onerror = () => {
      onNotify?.('加载资产图失败，请刷新重试', 'error')
    }
    img.src = imageUrl
  }, [open, imageUrl, autoMaskOnOpen, onNotify])

  // Compute responsive display size inside container
  const updateDisplaySize = useCallback(() => {
    const cont = containerRef.current
    const img = imgRef.current
    if (!cont || !img) return
    const pad = 28
    const availW = Math.max(320, cont.clientWidth - pad * 2)
    const availH = Math.max(240, cont.clientHeight - pad * 2)
    const natW = img.naturalWidth || 1280
    const natH = img.naturalHeight || 720
    const scale = Math.min(availW / natW, availH / natH)
    setDisplaySize({
      w: Math.max(100, Math.round(natW * scale)),
      h: Math.max(100, Math.round(natH * scale)),
    })
  }, [])

  useEffect(() => {
    if (!open || !imgLoaded) return
    updateDisplaySize()
    const obs = new ResizeObserver(() => updateDisplaySize())
    if (containerRef.current) obs.observe(containerRef.current)
    return () => obs.disconnect()
  }, [open, imgLoaded, updateDisplaySize])

  // One-Click Small Head Masking (offline YOLOv8n + YuNet + side-profile skin guard)
  const handleAutoMaskSmallHeads = useCallback(async () => {
    const img = imgRef.current
    if (!img) return
    setDetecting(true)
    setStatusMsg('正在本地识别全身正面与侧面小脸…')
    try {
      const off = document.createElement('canvas')
      off.width = img.naturalWidth || img.width
      off.height = img.naturalHeight || img.height
      const octx = off.getContext('2d')
      if (!octx) throw new Error('Canvas 初始化失败')
      octx.drawImage(img, 0, 0)
      const dataUrl = off.toDataURL('image/png')

      const engine = await ensureVisionEngine()
      if (!engine.detectSmallHeadsLocal) {
        throw new Error('请刷新页面以加载最新版去小头检测引擎')
      }
      const res = await engine.detectSmallHeadsLocal(dataUrl)
      const detected = res.masks || []

      if (detected.length === 0) {
        setStatusMsg('未检测到需要遮盖的全身小脸（已自动跳过大特写与背面头），也可切换「色块」手动拖框遮盖')
        onNotify?.('未检测到全身小脸，可手动用白色「色块」工具框选遮盖', 'info')
        return
      }

      // Replace previous auto head masks while preserving manual annotations
      const manualOnly = shapes.filter((s) => !s.isAutoHeadMask)
      const newMasks: EditorShape[] = detected.map((m) => ({
        id: uid(),
        type: 'fillRect',
        color: '#FFFFFF',
        strokeWidth: 4,
        x1: m.x,
        y1: m.y,
        x2: m.x + m.w,
        y2: m.y + m.h,
        isAutoHeadMask: true,
        tag: m.label || '去小头',
      }))

      const merged = [...manualOnly, ...newMasks]
      commitShapes(merged)
      setTool('select')
      setSelectedId(newMasks[0]?.id || null)
      setShowGuides(true)
      const msg = `已自动遮盖 ${newMasks.length} 处全身小脸（耗时 ${res.elapsedMs}ms），可点击拖动白块微调范围`
      setStatusMsg(msg)
      onNotify?.(`已识别并遮盖 ${newMasks.length} 处全身小脸`, 'success')
    } catch (e: any) {
      const errMsg = e?.message || '小脸识别失败'
      setStatusMsg(errMsg)
      onNotify?.(errMsg, 'error')
    } finally {
      setDetecting(false)
    }
  }, [shapes, commitShapes, onNotify])

  // Auto-run small-head detection if opened via quick shortcut
  useEffect(() => {
    if (open && imgLoaded && autoMaskOnOpen && !autoTriggeredRef.current) {
      autoTriggeredRef.current = true
      handleAutoMaskSmallHeads()
    }
  }, [open, imgLoaded, autoMaskOnOpen, handleAutoMaskSmallHeads])

  // Keyboard shortcuts
  useEffect(() => {
    if (!open) return
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault()
        if (e.shiftKey) redo()
        else undo()
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
        e.preventDefault()
        redo()
      } else if ((e.key === 'Delete' || e.key === 'Backspace') && selectedId) {
        e.preventDefault()
        commitShapes(shapes.filter((s) => s.id !== selectedId))
        setSelectedId(null)
      } else if (e.key === 'Escape') {
        if (selectedId) setSelectedId(null)
        else onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, selectedId, shapes, undo, redo, commitShapes, onClose])

  // Get handle positions in pixel space for a selected shape
  const getHandlesPx = useCallback(
    (shape: EditorShape, w: number, h: number): Array<{ kind: HandleKind; x: number; y: number }> => {
      if (shape.type === 'arrow') {
        return [
          { kind: 'p1', x: (shape.x1 ?? 0) * w, y: (shape.y1 ?? 0) * h },
          { kind: 'p2', x: (shape.x2 ?? 0) * w, y: (shape.y2 ?? 0) * h },
        ]
      }
      if (shape.type === 'rect' || shape.type === 'circle' || shape.type === 'fillRect') {
        const b = normalizeBox(shape)
        const x1 = b.x * w
        const y1 = b.y * h
        const x2 = (b.x + b.w) * w
        const y2 = (b.y + b.h) * h
        const mx = (x1 + x2) / 2
        const my = (y1 + y2) / 2
        return [
          { kind: 'nw', x: x1, y: y1 },
          { kind: 'n', x: mx, y: y1 },
          { kind: 'ne', x: x2, y: y1 },
          { kind: 'e', x: x2, y: my },
          { kind: 'se', x: x2, y: y2 },
          { kind: 's', x: mx, y: y2 },
          { kind: 'sw', x: x1, y: y2 },
          { kind: 'w', x: x1, y: my },
        ]
      }
      return []
    },
    [],
  )

  // Draw interactive canvas
  useEffect(() => {
    const canvas = canvasRef.current
    const img = imgRef.current
    if (!open || !canvas || !img || !imgLoaded) return
    const dpr = Math.min(2, window.devicePixelRatio || 1)
    const { w, h } = displaySize
    canvas.width = Math.round(w * dpr)
    canvas.height = Math.round(h * dpr)
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, w, h)
    ctx.drawImage(img, 0, 0, w, h)

    const allShapes = draftShape ? [...shapes, draftShape] : shapes
    for (const shp of allShapes) {
      renderShapeToCtx(ctx, shp, w, h)

      // Subtle dashed guide on white/light fillRects so user can see where mask sits on white background
      if (showGuides && shp.type === 'fillRect') {
        const b = normalizeBox(shp)
        ctx.save()
        ctx.strokeStyle = shp.id === selectedId ? '#4F46E5' : 'rgba(99, 102, 241, 0.55)'
        ctx.lineWidth = shp.id === selectedId ? 1.8 : 1.2
        ctx.setLineDash([5, 4])
        ctx.strokeRect(b.x * w, b.y * h, b.w * w, b.h * h)
        if (shp.tag) {
          ctx.setLineDash([])
          ctx.font = '600 10px system-ui, sans-serif'
          const labelW = ctx.measureText(shp.tag).width + 8
          ctx.fillStyle = shp.id === selectedId ? '#4F46E5' : 'rgba(79, 70, 229, 0.78)'
          const tagY = Math.max(0, b.y * h - 16)
          ctx.fillRect(b.x * w, tagY, labelW, 15)
          ctx.fillStyle = '#FFFFFF'
          ctx.fillText(shp.tag, b.x * w + 4, tagY + 11)
        }
        ctx.restore()
      }
    }

    // Draw selection bounding box & handles
    if (selectedId && showGuides) {
      const sel = shapes.find((s) => s.id === selectedId)
      if (sel) {
        ctx.save()
        if (sel.type !== 'arrow' && sel.type !== 'fillRect') {
          const b = getShapeBounds(sel)
          ctx.strokeStyle = '#4F46E5'
          ctx.lineWidth = 1.5
          ctx.setLineDash([4, 3])
          ctx.strokeRect(b.x * w - 3, b.y * h - 3, b.w * w + 6, b.h * h + 6)
          ctx.setLineDash([])
        }
        const handles = getHandlesPx(sel, w, h)
        for (const hd of handles) {
          ctx.fillStyle = '#FFFFFF'
          ctx.strokeStyle = '#4F46E5'
          ctx.lineWidth = 2
          ctx.beginPath()
          ctx.rect(hd.x - 4.5, hd.y - 4.5, 9, 9)
          ctx.fill()
          ctx.stroke()
        }
        ctx.restore()
      }
    }
  }, [open, imgLoaded, displaySize, shapes, draftShape, selectedId, showGuides, getHandlesPx])

  // Convert pointer event to normalized coordinates
  const getNormPoint = (e: React.PointerEvent<HTMLCanvasElement>): Point => {
    const rect = e.currentTarget.getBoundingClientRect()
    const x = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)))
    const y = Math.max(0, Math.min(1, (e.clientY - rect.top) / Math.max(1, rect.height)))
    return { x, y }
  }

  // Hit-test shape (reverse z-order so topmost wins)
  const hitTestShape = (pt: Point): EditorShape | null => {
    const { w, h } = displaySize
    const px = pt.x * w
    const py = pt.y * h
    const tol = 10

    for (let i = shapes.length - 1; i >= 0; i--) {
      const s = shapes[i]
      if (s.type === 'fillRect') {
        const b = normalizeBox(s)
        if (px >= b.x * w - 4 && px <= (b.x + b.w) * w + 4 && py >= b.y * h - 4 && py <= (b.y + b.h) * h + 4) {
          return s
        }
      } else if (s.type === 'rect' || s.type === 'circle') {
        const b = normalizeBox(s)
        const inOuter =
          px >= b.x * w - tol && px <= (b.x + b.w) * w + tol && py >= b.y * h - tol && py <= (b.y + b.h) * h + tol
        if (inOuter) return s
      } else if (s.type === 'arrow') {
        const d = distancePointToSegment(
          px,
          py,
          (s.x1 ?? 0) * w,
          (s.y1 ?? 0) * h,
          (s.x2 ?? 0) * w,
          (s.y2 ?? 0) * h,
        )
        if (d <= tol + 4) return s
      } else if (s.type === 'pen' && s.points && s.points.length > 0) {
        for (let k = 0; k < s.points.length; k++) {
          const a = s.points[k]
          const b = s.points[Math.min(s.points.length - 1, k + 1)]
          if (distancePointToSegment(px, py, a.x * w, a.y * h, b.x * w, b.y * h) <= tol) {
            return s
          }
        }
      }
    }
    return null
  }

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!imgLoaded) return
    e.currentTarget.setPointerCapture(e.pointerId)
    const pt = getNormPoint(e)

    if (tool === 'eyedropper') {
      const img = imgRef.current
      if (!img) return
      const off = document.createElement('canvas')
      off.width = img.naturalWidth
      off.height = img.naturalHeight
      const octx = off.getContext('2d')
      if (!octx) return
      octx.drawImage(img, 0, 0)
      const px = Math.min(off.width - 1, Math.max(0, Math.round(pt.x * off.width)))
      const py = Math.min(off.height - 1, Math.max(0, Math.round(pt.y * off.height)))
      const [r, g, b] = octx.getImageData(px, py, 1, 1).data
      const hex = `#${[r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('').toUpperCase()}`
      setColor(hex)
      if (selectedId) {
        const updated = shapes.map((s) => (s.id === selectedId ? { ...s, color: hex } : s))
        commitShapes(updated)
      }
      setTool('fillRect')
      setStatusMsg(`已吸取画布颜色 ${hex}，已切换至色块工具`)
      return
    }

    if (tool === 'select') {
      const { w, h } = displaySize
      const px = pt.x * w
      const py = pt.y * h
      // Check selected shape handles first
      if (selectedId) {
        const sel = shapes.find((s) => s.id === selectedId)
        if (sel) {
          const handles = getHandlesPx(sel, w, h)
          const hitHandle = handles.find((hd) => Math.hypot(hd.x - px, hd.y - py) <= 9)
          if (hitHandle) {
            // Normalize box coordinates before resizing
            const normSel: EditorShape =
              sel.type === 'arrow'
                ? { ...sel }
                : (() => {
                    const b = normalizeBox(sel)
                    return { ...sel, x1: b.x, y1: b.y, x2: b.x + b.w, y2: b.y + b.h }
                  })()
            dragRef.current = {
              mode: 'resize',
              targetId: sel.id,
              handle: hitHandle.kind,
              startPt: pt,
              origShape: normSel,
            }
            return
          }
        }
      }

      const hit = hitTestShape(pt)
      if (hit) {
        setSelectedId(hit.id)
        dragRef.current = {
          mode: 'move',
          targetId: hit.id,
          startPt: pt,
          origShape: {
            ...hit,
            points: hit.points ? hit.points.map((p) => ({ ...p })) : undefined,
          },
        }
      } else {
        setSelectedId(null)
        dragRef.current = { mode: 'none' }
      }
      return
    }

    // Start drawing a new shape
    const newShape: EditorShape =
      tool === 'pen'
        ? { id: uid(), type: 'pen', color, strokeWidth, points: [pt] }
        : {
            id: uid(),
            type: tool,
            color,
            strokeWidth,
            x1: pt.x,
            y1: pt.y,
            x2: pt.x,
            y2: pt.y,
          }
    dragRef.current = { mode: 'draw', draft: newShape, startPt: pt }
    setDraftShape(newShape)
    setSelectedId(null)
  }

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const d = dragRef.current
    if (d.mode === 'none') return
    const pt = getNormPoint(e)

    if (d.mode === 'draw' && d.draft) {
      if (d.draft.type === 'pen') {
        const nextPoints = [...(d.draft.points || []), pt]
        const next = { ...d.draft, points: nextPoints }
        d.draft = next
        setDraftShape(next)
      } else {
        const next = { ...d.draft, x2: pt.x, y2: pt.y }
        d.draft = next
        setDraftShape(next)
      }
    } else if (d.mode === 'move' && d.targetId && d.startPt && d.origShape) {
      const dx = pt.x - d.startPt.x
      const dy = pt.y - d.startPt.y
      const orig = d.origShape
      setShapes((prev) =>
        prev.map((s) => {
          if (s.id !== d.targetId) return s
          if (orig.type === 'pen' && orig.points) {
            return {
              ...orig,
              points: orig.points.map((p) => ({
                x: Math.max(0, Math.min(1, p.x + dx)),
                y: Math.max(0, Math.min(1, p.y + dy)),
              })),
            }
          }
          return {
            ...orig,
            x1: Math.max(0, Math.min(1, (orig.x1 ?? 0) + dx)),
            y1: Math.max(0, Math.min(1, (orig.y1 ?? 0) + dy)),
            x2: Math.max(0, Math.min(1, (orig.x2 ?? 0) + dx)),
            y2: Math.max(0, Math.min(1, (orig.y2 ?? 0) + dy)),
          }
        }),
      )
    } else if (d.mode === 'resize' && d.targetId && d.handle && d.origShape) {
      const orig = d.origShape
      const hd = d.handle
      setShapes((prev) =>
        prev.map((s) => {
          if (s.id !== d.targetId) return s
          if (orig.type === 'arrow') {
            return hd === 'p1'
              ? { ...orig, x1: pt.x, y1: pt.y }
              : { ...orig, x2: pt.x, y2: pt.y }
          }
          let x1 = orig.x1 ?? 0
          let y1 = orig.y1 ?? 0
          let x2 = orig.x2 ?? 0
          let y2 = orig.y2 ?? 0
          if (hd.includes('w')) x1 = pt.x
          if (hd.includes('e')) x2 = pt.x
          if (hd.includes('n')) y1 = pt.y
          if (hd.includes('s')) y2 = pt.y
          return { ...orig, x1, y1, x2, y2 }
        }),
      )
    }
  }

  const handlePointerUp = () => {
    const d = dragRef.current
    if (d.mode === 'none') return

    if (d.mode === 'draw' && d.draft) {
      const shp = d.draft
      const isValid =
        shp.type === 'pen'
          ? (shp.points?.length ?? 0) >= 1
          : Math.hypot((shp.x2 ?? 0) - (shp.x1 ?? 0), (shp.y2 ?? 0) - (shp.y1 ?? 0)) >= 0.005
      if (isValid) {
        const next = [...shapes, shp]
        commitShapes(next)
        setSelectedId(shp.id)
        setTool('select')
      }
      setDraftShape(null)
    } else if (d.mode === 'move' || d.mode === 'resize') {
      // Push updated position/size onto undo stack
      commitShapes(shapes)
    }
    dragRef.current = { mode: 'none' }
  }

  // Export lossless full-resolution PNG blob (NO guides or handles!)
  const exportLosslessBlob = async (): Promise<Blob> => {
    const img = imgRef.current
    if (!img) throw new Error('原图未加载完成')
    const out = document.createElement('canvas')
    out.width = img.naturalWidth || img.width
    out.height = img.naturalHeight || img.height
    const ctx = out.getContext('2d')
    if (!ctx) throw new Error('导出画布创建失败')
    ctx.drawImage(img, 0, 0, out.width, out.height)
    for (const shp of shapes) {
      renderShapeToCtx(ctx, shp, out.width, out.height)
    }
    return await new Promise<Blob>((resolve, reject) => {
      out.toBlob((blob) => {
        if (blob) resolve(blob)
        else reject(new Error('图片编码失败'))
      }, 'image/png')
    })
  }

  const handleSaveNewVersion = async () => {
    if (shapes.length === 0) {
      onNotify?.('当前没有任何编辑或遮盖内容', 'info')
      return
    }
    setSaving(true)
    try {
      const blob = await exportLosslessBlob()
      const hasAutoHead = shapes.some((s) => s.isAutoHeadMask)
      const label = hasAutoHead ? '一键去小头' : '编辑修图'
      const file = new File([blob], `${assetName}_${label}.png`, { type: 'image/png' })
      await onSave(file, label)
      onClose()
    } catch (e: any) {
      onNotify?.(e?.message || '保存失败', 'error')
    } finally {
      setSaving(false)
    }
  }

  const handleDownloadEdited = async () => {
    try {
      const blob = await exportLosslessBlob()
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `${assetName}_edited.png`
      a.click()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
    } catch (e: any) {
      onNotify?.(e?.message || '下载失败', 'error')
    }
  }

  const handleSelectColor = (hex: string) => {
    setColor(hex)
    // Also immediately recolor selected shape if one is active
    if (selectedId) {
      const updated = shapes.map((s) => (s.id === selectedId ? { ...s, color: hex } : s))
      commitShapes(updated)
    }
  }

  const handleToolSelect = (nextTool: EditorTool) => {
    setTool(nextTool)
    if (nextTool === 'fillRect' && color !== '#FFFFFF' && shapes.every((s) => s.color !== color)) {
      // Keep user's selected color unless they just opened from default red and want white block
    }
    if (nextTool !== 'select') {
      setSelectedId(null)
    }
  }

  if (!open) return null

  const toolButtons: Array<{ id: EditorTool; label: string; icon: React.ReactNode }> = [
    { id: 'select', label: '选择调整', icon: <MousePointer2 className="h-3.5 w-3.5" /> },
    { id: 'pen', label: '画笔', icon: <Pencil className="h-3.5 w-3.5" /> },
    { id: 'arrow', label: '箭头', icon: <ArrowUpRight className="h-3.5 w-3.5" /> },
    { id: 'rect', label: '矩形框', icon: <Square className="h-3.5 w-3.5" /> },
    { id: 'circle', label: '圆框', icon: <Circle className="h-3.5 w-3.5" /> },
    { id: 'fillRect', label: '色块', icon: <SquareCheck className="h-3.5 w-3.5" /> },
    { id: 'eyedropper', label: '取色', icon: <Pipette className="h-3.5 w-3.5" /> },
  ]

  const cursorClass =
    tool === 'select'
      ? 'cursor-default'
      : tool === 'eyedropper'
      ? 'cursor-crosshair'
      : 'cursor-crosshair'

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ backgroundColor: 'rgba(15, 23, 42, 0.56)', backdropFilter: 'blur(8px)' }}>
      <div
        className="flex h-[92vh] w-[95vw] max-w-[1440px] flex-col overflow-hidden rounded-3xl"
        style={{
          backgroundColor: 'var(--bg-surface)',
          boxShadow: 'var(--shadow-modal)',
        }}
      >
        {/* Top Action Bar */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--hairline)] px-5 py-3">
          <div className="flex items-center gap-3 min-w-0">
            <h3 className="truncate text-sm font-semibold text-[var(--text-primary)]">
              编辑资产图 · {assetName}
            </h3>
            <button
              type="button"
              onClick={handleAutoMaskSmallHeads}
              disabled={!imgLoaded || detecting}
              className="inline-flex items-center gap-1.5 rounded-xl px-3.5 py-1.5 text-xs font-semibold text-white transition disabled:opacity-50"
              style={{ backgroundColor: 'var(--accent)' }}
              title="自动识别全身正面与全身侧面的小人脸，用纯白矩形遮盖，保留左侧大特写与背面头"
            >
              {detecting ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <ScanFace className="h-3.5 w-3.5" />
              )}
              {detecting ? '识别小脸中…' : '一键去小头'}
            </button>
            {isCharacter && (
              <span className="hidden xl:inline text-[11px] text-[var(--text-muted)]">
                自动保留左侧大脸特写与背面头部，仅遮盖全身正/侧小脸
              </span>
            )}
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={undo}
              disabled={historyIdx <= 0}
              className="studio-btn px-2.5 py-1.5 text-xs disabled:opacity-35"
              title="撤销 (Ctrl+Z)"
            >
              <Undo2 className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={redo}
              disabled={historyIdx >= history.length - 1}
              className="studio-btn px-2.5 py-1.5 text-xs disabled:opacity-35"
              title="重做 (Ctrl+Y)"
            >
              <Redo2 className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => setShowGuides((v) => !v)}
              className={`studio-btn px-2.5 py-1.5 text-xs ${!showGuides ? 'text-[var(--accent-text)]' : ''}`}
              title="切换显示白块虚线辅助框（保存时始终无虚线）"
            >
              {showGuides ? <Eye className="h-3.5 w-3.5" /> : <EyeOff className="h-3.5 w-3.5" />}
              {showGuides ? '辅助框' : '纯白预览'}
            </button>
            <button
              type="button"
              onClick={() => {
                if (shapes.length === 0) return
                commitShapes([])
                setSelectedId(null)
                setStatusMsg('已清空全部标注与遮盖')
              }}
              disabled={shapes.length === 0}
              className="studio-btn px-2.5 py-1.5 text-xs disabled:opacity-35"
              title="清空全部"
            >
              <Eraser className="h-3.5 w-3.5" /> 清空
            </button>
            <button
              type="button"
              onClick={handleDownloadEdited}
              disabled={!imgLoaded}
              className="studio-btn px-2.5 py-1.5 text-xs"
              title="下载当前编辑后的无损 PNG"
            >
              <Download className="h-3.5 w-3.5" /> 下载
            </button>
            <button
              type="button"
              onClick={handleSaveNewVersion}
              disabled={saving || shapes.length === 0}
              className="studio-btn-primary text-xs"
            >
              {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}
              保存为新版本
            </button>
            <button
              type="button"
              onClick={onClose}
              className="rounded-xl p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Drawing Tools & Style Palette */}
        <div
          className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--hairline)] px-5 py-2.5"
          style={{ backgroundColor: 'var(--bg-subtle)' }}
        >
          {/* Tool Segmented Pills */}
          <div className="flex flex-wrap items-center gap-1 rounded-xl p-1" style={{ backgroundColor: 'var(--bg-surface)' }}>
            {toolButtons.map((tb) => {
              const active = tool === tb.id
              return (
                <button
                  key={tb.id}
                  type="button"
                  onClick={() => handleToolSelect(tb.id)}
                  className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium transition ${
                    active
                      ? 'bg-[var(--accent)] text-white shadow-sm'
                      : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  {tb.icon}
                  {tb.label}
                </button>
              )
            })}
          </div>

          {/* Colors + Stroke Width + Delete Selected */}
          <div className="flex flex-wrap items-center gap-3">
            <div className="flex items-center gap-1.5">
              <span className="text-[11px] text-[var(--text-muted)]">颜色</span>
              {COLOR_PRESETS.map((c) => {
                const isActive = color.toUpperCase() === c.hex
                return (
                  <button
                    key={c.hex}
                    type="button"
                    onClick={() => handleSelectColor(c.hex)}
                    title={c.label}
                    className={`h-6 w-6 rounded-full transition ${
                      isActive ? 'ring-2 ring-[var(--accent)] ring-offset-2 scale-110' : 'hover:scale-105'
                    }`}
                    style={{
                      backgroundColor: c.hex,
                      border: c.hex === '#FFFFFF' ? '1px solid rgba(148,163,184,0.65)' : '1px solid rgba(0,0,0,0.08)',
                    }}
                  />
                )
              })}
              <label
                className="relative flex h-6 w-6 cursor-pointer items-center justify-center overflow-hidden rounded-full border border-[var(--hairline)]"
                title="自定义颜色"
                style={{
                  background:
                    'conic-gradient(from 0deg, #ef4444, #f59e0b, #10b981, #3b82f6, #8b5cf6, #ef4444)',
                }}
              >
                <input
                  type="color"
                  value={color}
                  onChange={(e) => handleSelectColor(e.target.value)}
                  className="absolute inset-0 cursor-pointer opacity-0"
                />
              </label>
            </div>

            {tool !== 'fillRect' && tool !== 'eyedropper' && (
              <div className="flex items-center gap-1">
                <span className="text-[11px] text-[var(--text-muted)]">粗细</span>
                {STROKE_PRESETS.map((sp) => (
                  <button
                    key={sp.val}
                    type="button"
                    onClick={() => setStrokeWidth(sp.val)}
                    className={`rounded-lg px-2 py-1 text-[11px] font-medium transition ${
                      strokeWidth === sp.val
                        ? 'bg-[var(--accent-soft)] text-[var(--accent-text)]'
                        : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
                    }`}
                  >
                    {sp.label}
                  </button>
                ))}
              </div>
            )}

            {selectedId && (
              <button
                type="button"
                onClick={() => {
                  commitShapes(shapes.filter((s) => s.id !== selectedId))
                  setSelectedId(null)
                }}
                className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs font-medium text-[var(--danger)] hover:bg-[var(--danger-soft)] transition"
              >
                <Trash2 className="h-3.5 w-3.5" /> 删除选中
              </button>
            )}
          </div>
        </div>

        {/* Interactive Canvas Workspace */}
        <div
          ref={containerRef}
          className="relative flex flex-1 items-center justify-center overflow-hidden select-none"
          style={{ backgroundColor: 'var(--bg-media)' }}
        >
          {!imgLoaded ? (
            <div className="flex items-center gap-2 text-xs text-[var(--text-muted)]">
              <Loader2 className="h-4 w-4 animate-spin" /> 正在载入原图…
            </div>
          ) : (
            <canvas
              ref={canvasRef}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              onPointerCancel={handlePointerUp}
              style={{
                width: displaySize.w,
                height: displaySize.h,
                boxShadow: '0 12px 36px rgba(15, 23, 42, 0.16)',
                touchAction: 'none',
              }}
              className={`rounded-lg bg-white ${cursorClass}`}
            />
          )}
        </div>

        {/* Footer Status Hint */}
        <div className="flex items-center justify-between border-t border-[var(--hairline)] px-5 py-2 text-[11px] text-[var(--text-muted)]">
          <div className="truncate">
            {statusMsg ||
              '提示：可用「色块」涂纯白遮盖或用「画笔 / 箭头 / 矩形框 / 圆框」标注；「选择调整」模式可拖动、缩放任意色块或按 Delete 删除'}
          </div>
          <div className="shrink-0 pl-4">
            共 {shapes.length} 处编辑 · 保存后保留原历史版本
          </div>
        </div>
      </div>
    </div>
  )
}
