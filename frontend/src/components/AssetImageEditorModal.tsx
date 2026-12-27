import {
  ArrowUpRight,
  Check,
  Circle,
  Crop,
  Download,
  Eraser,
  Eye,
  EyeOff,
  FileText,
  Image as ImageIcon,
  Loader2,
  PanelRightClose,
  PanelRightOpen,
  Pencil,
  Pipette,
  Redo2,
  ScanFace,
  Sparkles,
  Square,
  SquareCheck,
  Trash2,
  Undo2,
  Upload,
  X,
} from 'lucide-react'
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api } from '../api/client'
import type { Asset, CatalogModelItem } from '../types'
import { ensureVisionEngine } from '../utils/visionEngine'
import { extractClipboardImageFiles } from '../utils/clipboardImage'
import {
  getLastImageModelKey,
  resolvePreferredCatalogKey,
  setLastImageModelKey,
} from '../utils/modelPreferences'
import {
  RichPromptEditor,
  type RichPromptEditorHandle,
  extractAssetIdsFromPrompt,
} from './RichPromptEditor'

export type EditorTool = 'pen' | 'arrow' | 'rect' | 'circle' | 'fillRect' | 'eyedropper' | 'crop'

interface CropRect {
  x: number
  y: number
  w: number
  h: number
}

interface EditorSnapshot {
  crop: CropRect
  shapes: EditorShape[]
}

const FULL_CROP: CropRect = { x: 0, y: 0, w: 1, h: 1 }

function isCroppedRect(c: CropRect): boolean {
  return c.x > 0.0005 || c.y > 0.0005 || c.w < 0.9995 || c.h < 0.9995
}

function remapShapesAfterCrop(shapes: EditorShape[], sub: CropRect): EditorShape[] {
  const sw = Math.max(1e-4, sub.w)
  const sh = Math.max(1e-4, sub.h)
  const mapX = (x: number) => (x - sub.x) / sw
  const mapY = (y: number) => (y - sub.y) / sh
  return shapes.map((s) => {
    if (s.type === 'pen' && s.points) {
      return {
        ...s,
        points: s.points.map((p) => ({ x: mapX(p.x), y: mapY(p.y) })),
      }
    }
    return {
      ...s,
      x1: mapX(s.x1 ?? 0),
      y1: mapY(s.y1 ?? 0),
      x2: mapX(s.x2 ?? 0),
      y2: mapY(s.y2 ?? 0),
    }
  })
}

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
  projectId?: string
  asset?: Asset | null
  assets?: Asset[]
  imageCatalog?: CatalogModelItem[]
  defaultModelKey?: string
  defaultRes?: string
  defaultRatio?: string
  defaultQuality?: string
  onRegenerateSubmitted?: () => Promise<void> | void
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
  projectId,
  asset,
  assets = [],
  imageCatalog = [],
  defaultModelKey = '',
  defaultRes = '2K',
  defaultRatio = 'auto',
  defaultQuality = '标准画质',
  onRegenerateSubmitted,
}: Props) {
  const [tool, setTool] = useState<EditorTool>('fillRect')
  const [hoverCursor, setHoverCursor] = useState<string>('crosshair')
  const lastDrawToolRef = useRef<Exclude<EditorTool, 'eyedropper' | 'crop'>>('fillRect')
  const [color, setColor] = useState<string>('#FFFFFF')
  const [strokeWidth, setStrokeWidth] = useState<number>(3)
  const [shapes, setShapes] = useState<EditorShape[]>([])
  const [appliedCrop, setAppliedCrop] = useState<CropRect>(FULL_CROP)
  const [pendingCrop, setPendingCrop] = useState<CropRect | null>(null)
  const [ctrlHeld, setCtrlHeld] = useState<boolean>(false)
  const [history, setHistory] = useState<EditorSnapshot[]>([{ crop: FULL_CROP, shapes: [] }])
  const [historyIdx, setHistoryIdx] = useState<number>(0)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [showGuides, setShowGuides] = useState<boolean>(true)
  const [detecting, setDetecting] = useState<boolean>(false)
  const [saving, setSaving] = useState<boolean>(false)
  const [statusMsg, setStatusMsg] = useState<string>('')
  const [imgLoaded, setImgLoaded] = useState<boolean>(false)
  const [displaySize, setDisplaySize] = useState<{ w: number; h: number }>({ w: 960, h: 540 })

  const hasCrop = isCroppedRect(appliedCrop)
  const hasEdits = shapes.length > 0 || hasCrop

  // AI Redraw / Regenerate panel state
  const canAiRedraw = Boolean(projectId && asset && imageCatalog.length > 0)
  const [showAiPanel, setShowAiPanel] = useState<boolean>(true)
  const [useCanvasRef, setUseCanvasRef] = useState<boolean>(true)
  const [aiPrompt, setAiPrompt] = useState<string>('')
  const [aiModelKey, setAiModelKey] = useState<string>(defaultModelKey)
  const [aiRes, setAiRes] = useState<string>(defaultRes)
  const [aiRatio, setAiRatio] = useState<string>(defaultRatio)
  const [aiQuality, setAiQuality] = useState<string>(defaultQuality)
  const [aiSubmitting, setAiSubmitting] = useState<boolean>(false)
  const [localRefAssets, setLocalRefAssets] = useState<Asset[]>([])
  const [localRefUploading, setLocalRefUploading] = useState<boolean>(false)
  const aiEditorRef = useRef<RichPromptEditorHandle | null>(null)
  const localRefInputRef = useRef<HTMLInputElement | null>(null)

  const imgRef = useRef<HTMLImageElement | null>(null)
  const containerRef = useRef<HTMLDivElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const autoTriggeredRef = useRef<boolean>(false)

  const activeAiModel = useMemo(
    () => imageCatalog.find((m) => m.key === aiModelKey) || imageCatalog[0] || null,
    [imageCatalog, aiModelKey],
  )
  const supportedAiRes = useMemo(
    () => (activeAiModel?.resolutions?.length ? activeAiModel.resolutions : ['2K', '4K']),
    [activeAiModel],
  )
  const supportedAiRatios = useMemo(() => {
    const raw = (activeAiModel?.allowed_ratios || []).filter((r) => r && r !== 'auto')
    return raw.length > 0 ? raw : ['16:9', '9:16', '1:1', '3:4', '4:3', '21:9']
  }, [activeAiModel])
  const showAiQuality = ['zhenzhen-image-g-v2.6-lowprice', 'tt-image-2.5', 'tt-image-2.6'].includes(
    activeAiModel?.model_id || '',
  )
  const mentionableAssets = useMemo(() => {
    const base = assets.filter(
      (a) => a.category !== 'audio' && (a.category as string) !== '__draft__' && Boolean(a.image_url),
    )
    if (localRefAssets.length === 0) return base
    const seen = new Set(base.map((a) => a.id))
    return [...base, ...localRefAssets.filter((a) => !seen.has(a.id))]
  }, [assets, localRefAssets])

  // Live drag state (kept in ref for 60fps pointer updates)
  const dragRef = useRef<{
    mode: 'none' | 'draw' | 'move' | 'resize' | 'crop-draw' | 'crop-move' | 'crop-resize'
    draft?: EditorShape
    targetId?: string
    handle?: HandleKind
    startPt?: Point
    origShape?: EditorShape
    origCrop?: CropRect
    lockAspectNorm?: number // normalized h / w ratio in current view coords (1.0 == original image aspect ratio)
    moved?: boolean
  }>({ mode: 'none' })
  const [draftShape, setDraftShape] = useState<EditorShape | null>(null)

  const commitState = useCallback(
    (nextShapes: EditorShape[], nextCrop?: CropRect) => {
      const targetCrop = nextCrop ?? appliedCrop
      setShapes(nextShapes)
      if (nextCrop) setAppliedCrop(nextCrop)
      setHistory((prev) => {
        const sliced = prev.slice(0, historyIdx + 1)
        return [...sliced, { crop: targetCrop, shapes: nextShapes }]
      })
      setHistoryIdx((idx) => idx + 1)
    },
    [historyIdx, appliedCrop],
  )

  const commitShapes = useCallback(
    (next: EditorShape[]) => {
      commitState(next)
    },
    [commitState],
  )

  const undo = useCallback(() => {
    if (historyIdx <= 0) return
    const nextIdx = historyIdx - 1
    const snap = history[nextIdx]
    setHistoryIdx(nextIdx)
    setShapes(snap.shapes)
    setAppliedCrop(snap.crop)
    setPendingCrop(null)
    if (tool === 'crop') setTool(lastDrawToolRef.current || 'fillRect')
    setSelectedId(null)
  }, [history, historyIdx, tool])

  const redo = useCallback(() => {
    if (historyIdx >= history.length - 1) return
    const nextIdx = historyIdx + 1
    const snap = history[nextIdx]
    setHistoryIdx(nextIdx)
    setShapes(snap.shapes)
    setAppliedCrop(snap.crop)
    setPendingCrop(null)
    if (tool === 'crop') setTool(lastDrawToolRef.current || 'fillRect')
    setSelectedId(null)
  }, [history, historyIdx, tool])

  const initDefaultsRef = useRef({
    defaultModelKey,
    defaultRes,
    defaultRatio,
    defaultQuality,
    imageCatalog,
    onNotify,
  })
  initDefaultsRef.current = {
    defaultModelKey,
    defaultRes,
    defaultRatio,
    defaultQuality,
    imageCatalog,
    onNotify,
  }

  // Load image when modal opens
  useEffect(() => {
    if (!open || !imageUrl) return
    const defs = initDefaultsRef.current
    setShapes([])
    setAppliedCrop(FULL_CROP)
    setPendingCrop(null)
    setCtrlHeld(false)
    setHistory([{ crop: FULL_CROP, shapes: [] }])
    setHistoryIdx(0)
    setSelectedId(null)
    setStatusMsg('')
    setImgLoaded(false)
    setShowGuides(true)
    autoTriggeredRef.current = false
    setTool('fillRect')
    lastDrawToolRef.current = 'fillRect'
    setHoverCursor('crosshair')
    setStrokeWidth(3)
    setColor(autoMaskOnOpen ? '#FFFFFF' : '#EF4444')
    setUseCanvasRef(true)
    setAiPrompt('')
    setLocalRefAssets([])
    const initialKey = resolvePreferredCatalogKey(
      defs.imageCatalog,
      getLastImageModelKey(),
      defs.defaultModelKey,
    )
    setAiModelKey(initialKey)
    const initModel = defs.imageCatalog.find((m) => m.key === initialKey) || defs.imageCatalog[0]
    setAiRes(
      initModel && initModel.resolutions.length > 0 && !initModel.resolutions.includes(defs.defaultRes)
        ? initModel.resolutions[0]
        : defs.defaultRes,
    )
    setAiRatio(defs.defaultRatio || 'auto')
    setAiQuality(defs.defaultQuality || '标准画质')
    setShowAiPanel(!autoMaskOnOpen)

    const img = new Image()
    img.crossOrigin = 'anonymous'
    img.onload = () => {
      imgRef.current = img
      setImgLoaded(true)
    }
    img.onerror = () => {
      initDefaultsRef.current.onNotify?.('加载资产图失败，请刷新重试', 'error')
    }
    img.src = imageUrl
  }, [open, imageUrl, autoMaskOnOpen])

  useEffect(() => {
    if (!open || aiModelKey || imageCatalog.length === 0) return
    setAiModelKey(resolvePreferredCatalogKey(imageCatalog, getLastImageModelKey(), defaultModelKey))
  }, [open, aiModelKey, imageCatalog, defaultModelKey])

  // Compute responsive display size inside container (adapts dynamically to appliedCrop aspect ratio)
  const updateDisplaySize = useCallback(() => {
    const cont = containerRef.current
    const img = imgRef.current
    if (!cont || !img) return
    const pad = 28
    const availW = Math.max(320, cont.clientWidth - pad * 2)
    const availH = Math.max(240, cont.clientHeight - pad * 2)
    const natW = Math.max(1, (img.naturalWidth || 1280) * appliedCrop.w)
    const natH = Math.max(1, (img.naturalHeight || 720) * appliedCrop.h)
    const scale = Math.min(availW / natW, availH / natH)
    setDisplaySize({
      w: Math.max(100, Math.round(natW * scale)),
      h: Math.max(100, Math.round(natH * scale)),
    })
  }, [appliedCrop])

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
      const natW = img.naturalWidth || img.width
      const natH = img.naturalHeight || img.height
      const sx = Math.round(appliedCrop.x * natW)
      const sy = Math.round(appliedCrop.y * natH)
      const sw = Math.max(1, Math.round(appliedCrop.w * natW))
      const sh = Math.max(1, Math.round(appliedCrop.h * natH))
      off.width = sw
      off.height = sh
      const octx = off.getContext('2d')
      if (!octx) throw new Error('Canvas 初始化失败')
      octx.drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh)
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
      setTool('fillRect')
      lastDrawToolRef.current = 'fillRect'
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
  }, [shapes, appliedCrop, commitShapes, onNotify])

  const handleApplyCrop = useCallback(() => {
    if (!pendingCrop) return
    if (pendingCrop.w < 0.02 || pendingCrop.h < 0.02) {
      onNotify?.('裁切区域过小，请拉大一些再确认', 'info')
      return
    }
    const nextCrop: CropRect = {
      x: appliedCrop.x + pendingCrop.x * appliedCrop.w,
      y: appliedCrop.y + pendingCrop.y * appliedCrop.h,
      w: pendingCrop.w * appliedCrop.w,
      h: pendingCrop.h * appliedCrop.h,
    }
    const nextShapes = remapShapesAfterCrop(shapes, pendingCrop)
    commitState(nextShapes, nextCrop)
    setPendingCrop(null)
    setTool(lastDrawToolRef.current || 'fillRect')
    setSelectedId(null)
    const img = imgRef.current
    if (img) {
      const pw = Math.max(1, Math.round(nextCrop.w * (img.naturalWidth || img.width)))
      const ph = Math.max(1, Math.round(nextCrop.h * (img.naturalHeight || img.height)))
      setStatusMsg(`已裁切为 ${pw} × ${ph}（可继续编辑或按 Ctrl+Z 撤销）`)
    } else {
      setStatusMsg('已完成裁切（可按 Ctrl+Z 撤销）')
    }
  }, [pendingCrop, appliedCrop, shapes, commitState, onNotify])

  const handleCancelCrop = useCallback(() => {
    setPendingCrop(null)
    setTool(lastDrawToolRef.current || 'fillRect')
  }, [])

  // Auto-run small-head detection if opened via quick shortcut
  useEffect(() => {
    if (open && imgLoaded && autoMaskOnOpen && !autoTriggeredRef.current) {
      autoTriggeredRef.current = true
      handleAutoMaskSmallHeads()
    }
  }, [open, imgLoaded, autoMaskOnOpen, handleAutoMaskSmallHeads])

  // Keyboard shortcuts & live Ctrl key tracking (ignore while typing in inputs / RichPromptEditor)
  useEffect(() => {
    if (!open) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Control') setCtrlHeld(true)
      const target = e.target as HTMLElement | null
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return
      }
      if (tool === 'crop') {
        if (e.key === 'Enter') {
          e.preventDefault()
          handleApplyCrop()
          return
        }
        if (e.key === 'Escape') {
          e.preventDefault()
          handleCancelCrop()
          return
        }
      }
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
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === 'Control') setCtrlHeld(false)
    }
    const onBlur = () => setCtrlHeld(false)
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('keyup', onKeyUp)
    window.addEventListener('blur', onBlur)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('keyup', onKeyUp)
      window.removeEventListener('blur', onBlur)
    }
  }, [open, tool, selectedId, shapes, undo, redo, commitShapes, onClose, handleApplyCrop, handleCancelCrop])

  // Support Ctrl+V pasting a clipboard image as an extra local reference in the AI Redraw panel
  useEffect(() => {
    if (!open || !canAiRedraw || !showAiPanel) return
    const onPaste = (e: ClipboardEvent) => {
      const files = extractClipboardImageFiles(e)
      if (files.length === 0) return
      e.preventDefault()
      handleUploadLocalRef(files)
    }
    window.addEventListener('paste', onPaste)
    return () => window.removeEventListener('paste', onPaste)
  }, [open, canAiRedraw, showAiPanel, projectId])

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
    const natW = img.naturalWidth || img.width
    const natH = img.naturalHeight || img.height
    ctx.drawImage(
      img,
      appliedCrop.x * natW,
      appliedCrop.y * natH,
      appliedCrop.w * natW,
      appliedCrop.h * natH,
      0,
      0,
      w,
      h,
    )

    const allShapes = draftShape ? [...shapes, draftShape] : shapes
    for (const shp of allShapes) {
      renderShapeToCtx(ctx, shp, w, h)

      // Subtle dashed guide on white/light fillRects so user can see where mask sits on white background
      if (showGuides && tool !== 'crop' && shp.type === 'fillRect') {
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

    // Draw selection bounding box & handles (hidden while actively cropping)
    if (selectedId && showGuides && tool !== 'crop') {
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

    // Draw interactive Crop overlay (dimmed exterior + rule-of-thirds + 8 handles + live pixel badge)
    if (tool === 'crop' && pendingCrop) {
      const cx = pendingCrop.x * w
      const cy = pendingCrop.y * h
      const cw = pendingCrop.w * w
      const ch = pendingCrop.h * h

      ctx.save()
      // Dim exterior using 4 rects (never covers interior pixels)
      ctx.fillStyle = 'rgba(15, 23, 42, 0.56)'
      ctx.fillRect(0, 0, w, cy)
      ctx.fillRect(0, cy + ch, w, Math.max(0, h - cy - ch))
      ctx.fillRect(0, cy, cx, ch)
      ctx.fillRect(cx + cw, cy, Math.max(0, w - cx - cw), ch)

      // Rule of thirds subtle grid
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.36)'
      ctx.lineWidth = 1
      ctx.beginPath()
      ctx.moveTo(cx + cw / 3, cy)
      ctx.lineTo(cx + cw / 3, cy + ch)
      ctx.moveTo(cx + (cw * 2) / 3, cy)
      ctx.lineTo(cx + (cw * 2) / 3, cy + ch)
      ctx.moveTo(cx, cy + ch / 3)
      ctx.lineTo(cx + cw, cy + ch / 3)
      ctx.moveTo(cx, cy + (ch * 2) / 3)
      ctx.lineTo(cx + cw, cy + (ch * 2) / 3)
      ctx.stroke()

      // Crisp outer border
      ctx.strokeStyle = ctrlHeld ? '#60A5FA' : '#FFFFFF'
      ctx.lineWidth = 2
      ctx.strokeRect(cx, cy, cw, ch)

      // 8 crop handles (4 corners + 4 mid-edges)
      const cropHandles = [
        { x: cx, y: cy },
        { x: cx + cw / 2, y: cy },
        { x: cx + cw, y: cy },
        { x: cx + cw, y: cy + ch / 2 },
        { x: cx + cw, y: cy + ch },
        { x: cx + cw / 2, y: cy + ch },
        { x: cx, y: cy + ch },
        { x: cx, y: cy + ch / 2 },
      ]
      for (const hd of cropHandles) {
        ctx.fillStyle = '#FFFFFF'
        ctx.strokeStyle = ctrlHeld ? '#2563EB' : '#4F46E5'
        ctx.lineWidth = 2
        ctx.beginPath()
        ctx.rect(hd.x - 5, hd.y - 5, 10, 10)
        ctx.fill()
        ctx.stroke()
      }

      // Live pixel dimensions pill badge
      const outW = Math.max(1, Math.round(pendingCrop.w * appliedCrop.w * natW))
      const outH = Math.max(1, Math.round(pendingCrop.h * appliedCrop.h * natH))
      const badgeText = ctrlHeld ? `同比例 · ${outW} × ${outH}` : `${outW} × ${outH}`
      ctx.font = '600 11px system-ui, -apple-system, sans-serif'
      const textW = ctx.measureText(badgeText).width
      const pillW = textW + 14
      const pillH = 22
      const pillX = Math.max(4, Math.min(w - pillW - 4, cx + 6))
      const pillY = cy >= pillH + 6 ? cy - pillH - 6 : cy + 6
      ctx.fillStyle = ctrlHeld ? 'rgba(37, 99, 235, 0.92)' : 'rgba(15, 23, 42, 0.82)'
      ctx.beginPath()
      ctx.roundRect(pillX, pillY, pillW, pillH, 6)
      ctx.fill()
      ctx.fillStyle = '#FFFFFF'
      ctx.fillText(badgeText, pillX + 7, pillY + 15)
      ctx.restore()
    }
  }, [open, imgLoaded, displaySize, shapes, draftShape, selectedId, showGuides, getHandlesPx, appliedCrop, tool, pendingCrop, ctrlHeld])

  // Convert pointer event to normalized coordinates
  const getNormPoint = (e: React.PointerEvent<HTMLCanvasElement>): Point => {
    const rect = e.currentTarget.getBoundingClientRect()
    const x = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)))
    const y = Math.max(0, Math.min(1, (e.clientY - rect.top) / Math.max(1, rect.height)))
    return { x, y }
  }

  // Hit-test resize/endpoint handles of currently selected shape
  const hitTestHandle = (pt: Point): { shape: EditorShape; handle: HandleKind } | null => {
    if (!selectedId) return null
    const sel = shapes.find((s) => s.id === selectedId)
    if (!sel) return null
    const { w, h } = displaySize
    const px = pt.x * w
    const py = pt.y * h
    const handles = getHandlesPx(sel, w, h)
    const hit = handles.find((hd) => Math.hypot(hd.x - px, hd.y - py) <= 10)
    return hit ? { shape: sel, handle: hit.kind } : null
  }

  const getHandleCursor = (kind: HandleKind): string => {
    if (kind === 'nw' || kind === 'se') return 'nwse-resize'
    if (kind === 'ne' || kind === 'sw') return 'nesw-resize'
    if (kind === 'n' || kind === 's') return 'ns-resize'
    if (kind === 'e' || kind === 'w') return 'ew-resize'
    return 'grab'
  }

  // Hit-test shape (reverse z-order so topmost wins; hollow rect/circle hit on border so interior stays drawable)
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
      } else if (s.type === 'rect') {
        const b = normalizeBox(s)
        const left = b.x * w
        const right = (b.x + b.w) * w
        const top = b.y * h
        const bottom = (b.y + b.h) * h
        const inOuter = px >= left - tol && px <= right + tol && py >= top - tol && py <= bottom + tol
        if (!inOuter) continue
        if (right - left <= tol * 2.6 || bottom - top <= tol * 2.6) return s
        const nearEdge =
          Math.abs(px - left) <= tol ||
          Math.abs(px - right) <= tol ||
          Math.abs(py - top) <= tol ||
          Math.abs(py - bottom) <= tol
        if (nearEdge) return s
      } else if (s.type === 'circle') {
        const b = normalizeBox(s)
        const cx = (b.x + b.w / 2) * w
        const cy = (b.y + b.h / 2) * h
        const rx = Math.max(1, (b.w * w) / 2)
        const ry = Math.max(1, (b.h * h) / 2)
        const nr = Math.hypot((px - cx) / rx, (py - cy) / ry)
        if (Math.min(rx, ry) <= tol * 1.3) {
          if (nr <= 1.25) return s
        } else {
          const approxDist = Math.abs(nr - 1) * Math.min(rx, ry)
          if (approxDist <= tol + 2) return s
        }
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

  // Hit-test 8 crop handles in pixel space
  const hitTestCropHandle = (pt: Point): HandleKind | null => {
    if (tool !== 'crop' || !pendingCrop) return null
    const { w, h } = displaySize
    const px = pt.x * w
    const py = pt.y * h
    const x1 = pendingCrop.x * w
    const y1 = pendingCrop.y * h
    const x2 = (pendingCrop.x + pendingCrop.w) * w
    const y2 = (pendingCrop.y + pendingCrop.h) * h
    const mx = (x1 + x2) / 2
    const my = (y1 + y2) / 2
    const handles: Array<{ kind: HandleKind; x: number; y: number }> = [
      { kind: 'nw', x: x1, y: y1 },
      { kind: 'n', x: mx, y: y1 },
      { kind: 'ne', x: x2, y: y1 },
      { kind: 'e', x: x2, y: my },
      { kind: 'se', x: x2, y: y2 },
      { kind: 's', x: mx, y: y2 },
      { kind: 'sw', x: x1, y: y2 },
      { kind: 'w', x: x1, y: my },
    ]
    const hit = handles.find((hd) => Math.hypot(hd.x - px, hd.y - py) <= 11)
    return hit ? hit.kind : null
  }

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!imgLoaded) return
    e.currentTarget.setPointerCapture(e.pointerId)
    const pt = getNormPoint(e)

    if (tool === 'crop') {
      const ch = hitTestCropHandle(pt)
      if (ch && pendingCrop) {
        const lockAspectNorm = pendingCrop.w > 1e-4 ? pendingCrop.h / pendingCrop.w : 1
        dragRef.current = {
          mode: 'crop-resize',
          handle: ch,
          startPt: pt,
          origCrop: { ...pendingCrop },
          lockAspectNorm,
          moved: false,
        }
        return
      }
      if (
        pendingCrop &&
        pt.x >= pendingCrop.x &&
        pt.x <= pendingCrop.x + pendingCrop.w &&
        pt.y >= pendingCrop.y &&
        pt.y <= pendingCrop.y + pendingCrop.h
      ) {
        dragRef.current = {
          mode: 'crop-move',
          startPt: pt,
          origCrop: { ...pendingCrop },
          moved: false,
        }
        return
      }
      // Start drawing a brand-new crop box from scratch (Ctrl locks to original image aspect ratio k = 1.0)
      dragRef.current = {
        mode: 'crop-draw',
        startPt: pt,
        lockAspectNorm: 1,
        moved: false,
      }
      setPendingCrop({ x: pt.x, y: pt.y, w: 0.001, h: 0.001 })
      return
    }

    if (tool === 'eyedropper') {
      const img = imgRef.current
      if (!img) return
      const natW = img.naturalWidth || img.width
      const natH = img.naturalHeight || img.height
      const sx = Math.round(appliedCrop.x * natW)
      const sy = Math.round(appliedCrop.y * natH)
      const sw = Math.max(1, Math.round(appliedCrop.w * natW))
      const sh = Math.max(1, Math.round(appliedCrop.h * natH))
      const off = document.createElement('canvas')
      off.width = sw
      off.height = sh
      const octx = off.getContext('2d')
      if (!octx) return
      octx.drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh)
      const px = Math.min(sw - 1, Math.max(0, Math.round(pt.x * sw)))
      const py = Math.min(sh - 1, Math.max(0, Math.round(pt.y * sh)))
      const [r, g, b] = octx.getImageData(px, py, 1, 1).data
      const hex = `#${[r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('').toUpperCase()}`
      setColor(hex)
      if (selectedId) {
        const updated = shapes.map((s) => (s.id === selectedId ? { ...s, color: hex } : s))
        commitShapes(updated)
      }
      const nextTool = lastDrawToolRef.current || 'fillRect'
      setTool(nextTool)
      setStatusMsg(`已吸取画布颜色 ${hex}`)
      return
    }

    // Unified select + draw:
    // 1) If clicking a handle on the currently selected shape -> resize it
    const hh = hitTestHandle(pt)
    if (hh) {
      const sel = hh.shape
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
        handle: hh.handle,
        startPt: pt,
        origShape: normSel,
        moved: false,
      }
      return
    }

    // 2) If clicking on an existing shape -> select & move it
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
        moved: false,
      }
      return
    }

    // 3) Otherwise start drawing a new shape with the active tool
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
    const pt = getNormPoint(e)
    const isCtrl = e.ctrlKey || ctrlHeld
    if (e.ctrlKey !== ctrlHeld) setCtrlHeld(e.ctrlKey)

    if (d.mode === 'none') {
      if (tool === 'crop') {
        const ch = hitTestCropHandle(pt)
        if (ch) {
          const c = getHandleCursor(ch)
          if (hoverCursor !== c) setHoverCursor(c)
          return
        }
        const insideCrop =
          Boolean(pendingCrop) &&
          pt.x >= pendingCrop!.x &&
          pt.x <= pendingCrop!.x + pendingCrop!.w &&
          pt.y >= pendingCrop!.y &&
          pt.y <= pendingCrop!.y + pendingCrop!.h
        const nextC = insideCrop ? 'move' : 'crosshair'
        if (hoverCursor !== nextC) setHoverCursor(nextC)
        return
      }
      if (tool === 'eyedropper') {
        if (hoverCursor !== 'crosshair') setHoverCursor('crosshair')
        return
      }
      const hh = hitTestHandle(pt)
      if (hh) {
        const c = getHandleCursor(hh.handle)
        if (hoverCursor !== c) setHoverCursor(c)
        return
      }
      const hit = hitTestShape(pt)
      const nextCursor = hit ? 'move' : 'crosshair'
      if (hoverCursor !== nextCursor) setHoverCursor(nextCursor)
      return
    }

    if (d.mode === 'crop-move' && d.startPt && d.origCrop) {
      const dx = pt.x - d.startPt.x
      const dy = pt.y - d.startPt.y
      const nx = Math.max(0, Math.min(1 - d.origCrop.w, d.origCrop.x + dx))
      const ny = Math.max(0, Math.min(1 - d.origCrop.h, d.origCrop.y + dy))
      setPendingCrop({ x: nx, y: ny, w: d.origCrop.w, h: d.origCrop.h })
      return
    }

    if (d.mode === 'crop-draw' && d.startPt) {
      d.moved = true
      const ax = d.startPt.x
      const ay = d.startPt.y
      if (isCtrl) {
        const k = d.lockAspectNorm || 1
        const sx = pt.x >= ax ? 1 : -1
        const sy = pt.y >= ay ? 1 : -1
        const rawW = Math.abs(pt.x - ax)
        const rawH = Math.abs(pt.y - ay)
        const maxW = sx > 0 ? 1 - ax : ax
        const maxH = sy > 0 ? 1 - ay : ay
        const candW = Math.max(rawW, rawH / k)
        const cw = Math.max(0.01, Math.min(candW, maxW, maxH / k))
        const ch = cw * k
        setPendingCrop({
          x: sx > 0 ? ax : ax - cw,
          y: sy > 0 ? ay : ay - ch,
          w: cw,
          h: ch,
        })
      } else {
        const x1 = Math.min(ax, pt.x)
        const y1 = Math.min(ay, pt.y)
        const x2 = Math.max(ax, pt.x)
        const y2 = Math.max(ay, pt.y)
        setPendingCrop({ x: x1, y: y1, w: Math.max(0.01, x2 - x1), h: Math.max(0.01, y2 - y1) })
      }
      return
    }

    if (d.mode === 'crop-resize' && d.handle && d.origCrop) {
      d.moved = true
      const orig = d.origCrop
      const hd = d.handle
      const minSize = 0.02
      if (isCtrl) {
        const k = d.lockAspectNorm || 1
        // Corner handles: anchor opposite corner and preserve exact ratio k = h / w
        if (hd === 'nw' || hd === 'ne' || hd === 'se' || hd === 'sw') {
          const sx = hd.includes('e') ? 1 : -1
          const sy = hd.includes('s') ? 1 : -1
          const ax = sx > 0 ? orig.x : orig.x + orig.w
          const ay = sy > 0 ? orig.y : orig.y + orig.h
          const rawW = Math.max(minSize, sx * (pt.x - ax))
          const rawH = Math.max(minSize, sy * (pt.y - ay))
          const maxW = sx > 0 ? 1 - ax : ax
          const maxH = sy > 0 ? 1 - ay : ay
          const candW = (rawW + rawH / k) / 2
          const cw = Math.max(minSize, Math.min(candW, maxW, maxH / k))
          const ch = cw * k
          setPendingCrop({
            x: sx > 0 ? ax : ax - cw,
            y: sy > 0 ? ay : ay - ch,
            w: cw,
            h: ch,
          })
          return
        }
        // Horizontal edge handles (e / w): anchor opposite edge, scale height symmetrically around vertical center
        if (hd === 'e' || hd === 'w') {
          const sx = hd === 'e' ? 1 : -1
          const ax = sx > 0 ? orig.x : orig.x + orig.w
          const cy = orig.y + orig.h / 2
          const rawW = Math.max(minSize, sx * (pt.x - ax))
          const maxW = sx > 0 ? 1 - ax : ax
          const maxH = 2 * Math.min(cy, 1 - cy)
          const cw = Math.max(minSize, Math.min(rawW, maxW, maxH / k))
          const ch = cw * k
          setPendingCrop({
            x: sx > 0 ? ax : ax - cw,
            y: Math.max(0, Math.min(1 - ch, cy - ch / 2)),
            w: cw,
            h: ch,
          })
          return
        }
        // Vertical edge handles (n / s): anchor opposite edge, scale width symmetrically around horizontal center
        if (hd === 'n' || hd === 's') {
          const sy = hd === 's' ? 1 : -1
          const ay = sy > 0 ? orig.y : orig.y + orig.h
          const cx = orig.x + orig.w / 2
          const rawH = Math.max(minSize, sy * (pt.y - ay))
          const maxH = sy > 0 ? 1 - ay : ay
          const maxW = 2 * Math.min(cx, 1 - cx)
          const ch = Math.max(minSize, Math.min(rawH, maxH, maxW * k))
          const cw = ch / k
          setPendingCrop({
            x: Math.max(0, Math.min(1 - cw, cx - cw / 2)),
            y: sy > 0 ? ay : ay - ch,
            w: cw,
            h: ch,
          })
          return
        }
      }
      // Free-form crop resize
      let x1 = orig.x
      let y1 = orig.y
      let x2 = orig.x + orig.w
      let y2 = orig.y + orig.h
      if (hd.includes('w')) x1 = Math.min(x2 - minSize, Math.max(0, pt.x))
      if (hd.includes('e')) x2 = Math.max(x1 + minSize, Math.min(1, pt.x))
      if (hd.includes('n')) y1 = Math.min(y2 - minSize, Math.max(0, pt.y))
      if (hd.includes('s')) y2 = Math.max(y1 + minSize, Math.min(1, pt.y))
      setPendingCrop({ x: x1, y: y1, w: x2 - x1, h: y2 - y1 })
      return
    }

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
      if (Math.abs(dx) > 0.0005 || Math.abs(dy) > 0.0005) d.moved = true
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
      d.moved = true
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

    if (d.mode === 'crop-draw' && pendingCrop && (pendingCrop.w < 0.02 || pendingCrop.h < 0.02)) {
      setPendingCrop({ x: 0.06, y: 0.06, w: 0.88, h: 0.88 })
    } else if (d.mode === 'draw' && d.draft) {
      const shp = d.draft
      const isValid =
        shp.type === 'pen'
          ? (shp.points?.length ?? 0) >= 1
          : Math.hypot((shp.x2 ?? 0) - (shp.x1 ?? 0), (shp.y2 ?? 0) - (shp.y1 ?? 0)) >= 0.005
      if (isValid) {
        const next = [...shapes, shp]
        commitShapes(next)
        // Auto-select newly drawn shape for immediate adjustment while keeping active drawing tool
        setSelectedId(shp.id)
      }
      setDraftShape(null)
    } else if ((d.mode === 'move' || d.mode === 'resize') && d.moved) {
      // Push updated position/size onto undo stack only if actually moved/resized
      commitShapes(shapes)
    }
    dragRef.current = { mode: 'none' }
  }

  // Export lossless full-resolution PNG blob (respects appliedCrop; NO guides or handles!)
  const exportLosslessBlob = async (): Promise<Blob> => {
    const img = imgRef.current
    if (!img) throw new Error('原图未加载完成')
    const natW = img.naturalWidth || img.width
    const natH = img.naturalHeight || img.height
    const sx = Math.round(appliedCrop.x * natW)
    const sy = Math.round(appliedCrop.y * natH)
    const sw = Math.max(1, Math.round(appliedCrop.w * natW))
    const sh = Math.max(1, Math.round(appliedCrop.h * natH))
    const out = document.createElement('canvas')
    out.width = sw
    out.height = sh
    const ctx = out.getContext('2d')
    if (!ctx) throw new Error('导出画布创建失败')
    ctx.drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh)
    for (const shp of shapes) {
      renderShapeToCtx(ctx, shp, sw, sh)
    }
    return await new Promise<Blob>((resolve, reject) => {
      out.toBlob((blob) => {
        if (blob) resolve(blob)
        else reject(new Error('图片编码失败'))
      }, 'image/png')
    })
  }

  const handleSaveNewVersion = async () => {
    if (!hasEdits) {
      onNotify?.('当前没有任何裁切、编辑或遮盖内容', 'info')
      return
    }
    setSaving(true)
    try {
      const blob = await exportLosslessBlob()
      const hasAutoHead = shapes.some((s) => s.isAutoHeadMask)
      const label = hasAutoHead ? '一键去小头' : hasCrop && shapes.length === 0 ? '裁切修图' : '编辑修图'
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

  const handleUploadLocalRef = async (files: FileList | File[] | null) => {
    if (!files || files.length === 0 || !projectId) return
    setLocalRefUploading(true)
    try {
      const uploaded: Asset[] = []
      for (const f of Array.from(files)) {
        if (!f.type.startsWith('image/')) continue
        const cleanName = f.name.replace(/\.[^.]+$/, '') || '本地参考图'
        const draft = await api.createAsset(projectId, {
          category: '__draft__',
          name: cleanName,
          role_type: '参考',
          prompt: '',
          episode_tags: [],
        })
        const withImg = await api.uploadAssetImage(projectId, draft.id, f, '参考图')
        uploaded.push(withImg)
      }
      if (uploaded.length > 0) {
        setLocalRefAssets((prev) => [...prev, ...uploaded])
        for (const u of uploaded) {
          aiEditorRef.current?.insertAsset(u)
        }
        onNotify?.(`已添加 ${uploaded.length} 张本地参考图到提示词`, 'success')
      }
    } catch (e: any) {
      onNotify?.(e?.message || '上传本地参考图失败', 'error')
    } finally {
      setLocalRefUploading(false)
      if (localRefInputRef.current) localRefInputRef.current.value = ''
    }
  }

  const handleAiRegenerate = async () => {
    if (!projectId || !asset) return
    const promptText = aiPrompt.trim()
    if (!promptText) {
      onNotify?.('请先输入重绘修改提示词（例如“去掉红框里的物体”或点击填入原提示词）', 'info')
      aiEditorRef.current?.focus()
      return
    }
    setAiSubmitting(true)
    try {
      const refIds: string[] = []
      if (useCanvasRef) {
        if (hasEdits) {
          setStatusMsg('正在合成编辑后的参考图…')
          const blob = await exportLosslessBlob()
          const file = new File([blob], `${assetName}_编辑参考.png`, { type: 'image/png' })
          const draft = await api.createAsset(projectId, {
            category: '__draft__',
            name: `${assetName}_编辑参考`,
            role_type: '参考',
            prompt: '',
            episode_tags: [],
          })
          await api.uploadAssetImage(projectId, draft.id, file, '编辑参考')
          refIds.push(draft.id)
        } else {
          refIds.push(asset.id)
        }
      }
      for (const pid of extractAssetIdsFromPrompt(promptText)) {
        if (!refIds.includes(pid)) refIds.push(pid)
      }

      setStatusMsg('正在提交 AI 重绘任务…')
      await api.generateAssetImage(projectId, asset.id, {
        provider_id: aiModelKey || undefined,
        prompt: promptText,
        resolution: aiRes,
        quality: aiQuality,
        ratio: aiRatio,
        mode: 'edit_ref',
        reference_asset_ids: refIds,
      })
      await onRegenerateSubmitted?.()
      onNotify?.(
        `已提交「${assetName}」AI 重绘任务（${
          useCanvasRef ? (hasEdits ? '已引用编辑后的标注/裁切图' : '已引用当前资产图') : '未引用画布图'
        }），生成后将自动存为新版本`,
        'success',
      )
      onClose()
    } catch (e: any) {
      onNotify?.(e?.message || '提交 AI 重绘失败', 'error')
      setStatusMsg(e?.message || '提交 AI 重绘失败')
    } finally {
      setAiSubmitting(false)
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
    if (nextTool === 'crop') {
      if (tool === 'crop') {
        handleCancelCrop()
        return
      }
      setTool('crop')
      setSelectedId(null)
      setPendingCrop({ x: 0.06, y: 0.06, w: 0.88, h: 0.88 })
      setStatusMsg('拖动裁切框角点或边缘调整范围，按住 Ctrl 键同比例裁切；按 Enter 或点击「确认裁切」生效')
      return
    }
    if (tool === 'crop') {
      setPendingCrop(null)
    }
    setTool(nextTool)
    if (nextTool !== 'eyedropper') {
      lastDrawToolRef.current = nextTool
    }
  }

  if (!open) return null

  const toolButtons: Array<{ id: EditorTool; label: string; icon: React.ReactNode }> = [
    { id: 'pen', label: '画笔', icon: <Pencil className="h-3.5 w-3.5" /> },
    { id: 'arrow', label: '箭头', icon: <ArrowUpRight className="h-3.5 w-3.5" /> },
    { id: 'rect', label: '矩形框', icon: <Square className="h-3.5 w-3.5" /> },
    { id: 'circle', label: '圆框', icon: <Circle className="h-3.5 w-3.5" /> },
    { id: 'fillRect', label: '色块', icon: <SquareCheck className="h-3.5 w-3.5" /> },
    { id: 'crop', label: '裁切', icon: <Crop className="h-3.5 w-3.5" /> },
    { id: 'eyedropper', label: '取色', icon: <Pipette className="h-3.5 w-3.5" /> },
  ]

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
                if (!hasEdits) return
                commitState([], FULL_CROP)
                setPendingCrop(null)
                if (tool === 'crop') setTool(lastDrawToolRef.current || 'fillRect')
                setSelectedId(null)
                setStatusMsg('已恢复原图并清空全部标注与裁切')
              }}
              disabled={!hasEdits}
              className="studio-btn px-2.5 py-1.5 text-xs disabled:opacity-35"
              title="清空全部标注并恢复未裁切原图"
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
              disabled={saving || !hasEdits}
              className="studio-btn-primary text-xs"
            >
              {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}
              保存为新版本
            </button>
            {canAiRedraw && (
              <button
                type="button"
                onClick={() => setShowAiPanel((v) => !v)}
                className={`inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-semibold transition cursor-pointer ${
                  showAiPanel
                    ? 'bg-[var(--accent-soft)] text-[var(--accent-text)] ring-1 ring-[var(--accent)]/35'
                    : 'studio-btn'
                }`}
                title={showAiPanel ? '收起 AI 重绘面板' : '展开 AI 重绘生图面板'}
              >
                {showAiPanel ? (
                  <PanelRightClose className="h-3.5 w-3.5" />
                ) : (
                  <PanelRightOpen className="h-3.5 w-3.5" />
                )}
                AI 重绘
              </button>
            )}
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

          {/* Crop Actions OR Colors + Stroke Width + Delete Selected */}
          {tool === 'crop' ? (
            <div className="flex flex-wrap items-center gap-2.5">
              <span
                className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] font-medium transition ${
                  ctrlHeld
                    ? 'bg-[var(--accent)] text-white shadow-sm'
                    : 'bg-[var(--bg-surface)] text-[var(--text-secondary)]'
                }`}
              >
                {ctrlHeld ? '同比例锁定中 (Ctrl)' : '按住 Ctrl 键同比例裁切'}
              </span>
              {pendingCrop && imgRef.current && (
                <span className="font-mono text-[11px] text-[var(--text-muted)]">
                  {Math.max(
                    1,
                    Math.round(pendingCrop.w * appliedCrop.w * (imgRef.current.naturalWidth || imgRef.current.width)),
                  )}{' '}
                  ×{' '}
                  {Math.max(
                    1,
                    Math.round(pendingCrop.h * appliedCrop.h * (imgRef.current.naturalHeight || imgRef.current.height)),
                  )}
                </span>
              )}
              {hasCrop && (
                <button
                  type="button"
                  onClick={() => {
                    commitState(shapes, FULL_CROP)
                    setPendingCrop({ x: 0.06, y: 0.06, w: 0.88, h: 0.88 })
                    setStatusMsg('已重置为完整原图')
                  }}
                  className="studio-btn px-2.5 py-1 text-xs"
                >
                  还原全图
                </button>
              )}
              <button
                type="button"
                onClick={handleCancelCrop}
                className="studio-btn px-2.5 py-1 text-xs"
              >
                取消 (Esc)
              </button>
              <button
                type="button"
                onClick={handleApplyCrop}
                className="studio-btn-primary px-3 py-1 text-xs"
              >
                <Check className="h-3.5 w-3.5" /> 确认裁切 (Enter)
              </button>
            </div>
          ) : (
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
          )}
        </div>

        {/* Main Split: Interactive Canvas Workspace + Optional AI Redraw Sidebar */}
        <div className="flex flex-1 min-h-0 overflow-hidden">
          <div
            ref={containerRef}
            className="relative flex flex-1 min-w-0 items-center justify-center overflow-hidden select-none"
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
                  cursor: hoverCursor,
                }}
                className="rounded-lg bg-white"
              />
            )}
          </div>

          {canAiRedraw && showAiPanel && (
            <aside
              className="flex w-[348px] shrink-0 flex-col border-l border-[var(--hairline)] overflow-hidden"
              style={{ backgroundColor: 'var(--bg-surface)' }}
            >
              <div className="flex items-center justify-between border-b border-[var(--hairline)] px-4 py-3">
                <div className="flex items-center gap-1.5">
                  <Sparkles className="h-4 w-4 text-[var(--accent-text)]" />
                  <h4 className="text-xs font-semibold text-[var(--text-primary)]">AI 参考图重绘</h4>
                </div>
                <span className="text-[10.5px] text-[var(--text-muted)]">保留原历史版本</span>
              </div>

              <div className="flex-1 space-y-3.5 overflow-y-auto px-4 py-3.5">
                {/* Canvas Reference Toggle Card */}
                <div className="rounded-2xl border border-[var(--hairline)] bg-[var(--bg-subtle)] p-3 space-y-2">
                  <label className="flex items-start gap-2 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={useCanvasRef}
                      onChange={(e) => setUseCanvasRef(e.target.checked)}
                      className="mt-0.5 h-3.5 w-3.5 rounded accent-[var(--accent)] cursor-pointer"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="text-xs font-semibold text-[var(--text-primary)]">
                        引用当前画布图作为参考图（图1）
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-1.5">
                        {useCanvasRef ? (
                          hasEdits ? (
                            <span className="inline-flex items-center gap-1 rounded-md bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--accent-text)]">
                              <ImageIcon className="h-3 w-3" />
                              {hasCrop ? '已裁切' : ''}
                              {hasCrop && shapes.length > 0 ? ' + ' : ''}
                              {shapes.length > 0 ? `含 ${shapes.length} 处标注` : ''} · 自动合成传入
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 rounded-md bg-emerald-500/12 px-1.5 py-0.5 text-[10.5px] font-medium text-emerald-700 dark:text-emerald-300">
                              <ImageIcon className="h-3 w-3" />
                              使用当前资产原图作为图1
                            </span>
                          )
                        ) : (
                          <span className="text-[10.5px] text-[var(--text-muted)]">
                            未引用画布图（仅按下方提示词 / @引用图生成）
                          </span>
                        )}
                      </div>
                    </div>
                  </label>
                  <p className="text-[10.5px] leading-relaxed text-[var(--text-muted)]">
                    可先用左侧画笔、红框、箭头或色块标出修改位置，再在下方输入修改指令；输入 <code className="rounded bg-[var(--bg-surface)] px-1 py-0.5 text-[10px]">@</code> 可继续引用项目其他资产图作为图2、图3。
                  </p>
                </div>

                {/* Model Selector */}
                <div>
                  <div className="mb-1.5 flex items-center justify-between gap-2">
                    <label className="text-xs font-medium text-[var(--text-secondary)]">生图模型</label>
                    {activeAiModel?.price_label && (
                      <span
                        className="rounded-md bg-amber-500/12 px-1.5 py-0.5 font-mono text-[10.5px] font-semibold text-amber-700 dark:text-amber-300"
                        title="实时模型单价"
                      >
                        {activeAiModel.price_label}
                      </span>
                    )}
                  </div>
                  <select
                    className="studio-input text-xs"
                    value={aiModelKey}
                    onChange={(e) => {
                      const nextKey = e.target.value
                      setAiModelKey(nextKey)
                      setLastImageModelKey(nextKey)
                      const m = imageCatalog.find((x) => x.key === nextKey)
                      if (m && m.resolutions.length > 0 && !m.resolutions.includes(aiRes)) {
                        setAiRes(m.resolutions[0])
                      }
                      const validRatios = (m?.allowed_ratios || []).filter((r) => r && r !== 'auto')
                      if (aiRatio !== 'auto' && validRatios.length > 0 && !validRatios.includes(aiRatio)) {
                        setAiRatio('auto')
                      }
                    }}
                  >
                    {imageCatalog.map((m) => (
                      <option key={m.key} value={m.key}>
                        {m.name} · {m.price_label}
                      </option>
                    ))}
                  </select>
                </div>

                {/* Ratio / Resolution / Quality */}
                <div className={`grid gap-2 ${showAiQuality ? 'grid-cols-3' : 'grid-cols-2'}`}>
                  <div>
                    <label className="mb-1.5 block text-xs text-[var(--text-secondary)]">尺寸比例</label>
                    <select
                      className="studio-input text-xs"
                      value={aiRatio}
                      onChange={(e) => setAiRatio(e.target.value)}
                    >
                      <option value="auto">自动</option>
                      {supportedAiRatios.map((r) => (
                        <option key={r} value={r}>
                          {r}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="mb-1.5 block text-xs text-[var(--text-secondary)]">分辨率</label>
                    <select
                      className="studio-input text-xs"
                      value={aiRes}
                      onChange={(e) => setAiRes(e.target.value)}
                    >
                      {supportedAiRes.map((r) => (
                        <option key={r} value={r}>
                          {r}
                        </option>
                      ))}
                    </select>
                  </div>
                  {showAiQuality && (
                    <div>
                      <label className="mb-1.5 block text-xs text-[var(--text-secondary)]">画质</label>
                      <select
                        className="studio-input text-xs"
                        value={aiQuality}
                        onChange={(e) => setAiQuality(e.target.value)}
                      >
                        {['低画质', '标准画质', '高清画质'].map((q) => (
                          <option key={q} value={q}>
                            {q}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}
                </div>

                {/* Redraw Prompt Editor with @ mentions & local reference upload */}
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <label className="text-xs font-medium text-[var(--text-secondary)]">
                      重绘提示词
                    </label>
                    <div className="flex items-center gap-1.5">
                      {asset?.prompt?.trim() && (
                        <button
                          type="button"
                          onClick={() => setAiPrompt(asset.prompt)}
                          className="inline-flex items-center gap-1 rounded-lg bg-[var(--bg-subtle)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] transition cursor-pointer"
                          title="把当前资产的原提示词填入下方，在此基础上微调"
                        >
                          <FileText className="h-3 w-3" />
                          填入原提示词
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={localRefUploading}
                        onClick={() => localRefInputRef.current?.click()}
                        className="inline-flex items-center gap-1 rounded-lg bg-[var(--bg-subtle)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--accent-text)] hover:bg-[var(--accent-soft)] transition cursor-pointer disabled:opacity-50"
                        title="上传额外本地参考图并插入到提示词中"
                      >
                        {localRefUploading ? (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        ) : (
                          <Upload className="h-3 w-3" />
                        )}
                        本地参考图
                      </button>
                      <input
                        ref={localRefInputRef}
                        type="file"
                        accept="image/*"
                        multiple
                        className="hidden"
                        onChange={(e) => handleUploadLocalRef(e.target.files)}
                      />
                    </div>
                  </div>
                  <RichPromptEditor
                    ref={aiEditorRef}
                    value={aiPrompt}
                    onChange={(val) => setAiPrompt(val)}
                    assets={mentionableAssets}
                    mentionAssets={mentionableAssets}
                    placeholder="输入修改指令，例如：参考图1，去掉红框里的黄色外卖电动车，保持建筑和地面自然延续。按 @ 可继续引用其他资产图…"
                    editorClassName="min-h-[150px] max-h-[260px] text-xs leading-relaxed"
                  />
                </div>
              </div>

              <div className="border-t border-[var(--hairline)] p-3.5">
                <button
                  type="button"
                  onClick={handleAiRegenerate}
                  disabled={aiSubmitting || !imgLoaded || !aiPrompt.trim()}
                  className="studio-btn-primary w-full py-2.5 text-xs font-semibold disabled:opacity-50"
                >
                  {aiSubmitting ? (
                    <>
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      正在提交重绘任务…
                    </>
                  ) : (
                    <>
                      <Sparkles className="h-3.5 w-3.5" />
                      {useCanvasRef && hasEdits
                        ? '使用编辑图 AI 重绘生图'
                        : useCanvasRef
                          ? '引用资产图 AI 重绘生图'
                          : 'AI 重绘生图'}
                    </>
                  )}
                </button>
              </div>
            </aside>
          )}
        </div>

        {/* Footer Status Hint */}
        <div className="flex items-center justify-between border-t border-[var(--hairline)] px-5 py-2 text-[11px] text-[var(--text-muted)]">
          <div className="truncate">
            {statusMsg ||
              '提示：画完任意标注会自动选中，可直接拖动位置、拖拽角点缩放或按 Delete 删除；在空白处拖动即可继续绘制'}
          </div>
          <div className="shrink-0 pl-4">
            {hasCrop ? '已裁切 · ' : ''}共 {shapes.length} 处标注 · 保存后保留原历史版本
          </div>
        </div>
      </div>
    </div>
  )
}
