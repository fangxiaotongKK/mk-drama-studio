import {
  ArrowUpRight,
  Check,
  Circle,
  Copy,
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
  Plus,
  Redo2,
  RefreshCw,
  ScanFace,
  Sparkles,
  Square,
  SquareCheck,
  Trash2,
  Undo2,
  Upload,
  Users,
  X,
} from 'lucide-react'
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api } from '../api/client'
import type { Asset, CatalogModelItem } from '../types'
import { ensureVisionEngine } from '../utils/visionEngine'
import { extractClipboardImageFiles } from '../utils/clipboardImage'
import { useSplitCanvasDockPct } from './OverlayPrimitives'
import {
  getDefaultImageModelParams,
  getLastImageModelKey,
  isDapengyouImageModel,
  resolvePreferredCatalogKey,
  setLastImageModelKey,
} from '../utils/modelPreferences'
import { ModelSelect } from './ModelSelect'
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
  type: 'pen' | 'arrow' | 'rect' | 'circle' | 'fillRect' | 'nameTag'
  color: string
  strokeWidth: number // relative to 1000px width
  points?: Point[]
  x1?: number
  y1?: number
  x2?: number
  y2?: number
  isAutoHeadMask?: boolean
  isAutoNameTag?: boolean
  text?: string
  matchInfo?: string
  tag?: string
}

const NAME_TAG_COLORS = [
  '#E85D4C',
  '#F0A202',
  '#2E86AB',
  '#28A745',
  '#9B5DE5',
  '#F15BB5',
  '#00BBF9',
  '#FF6B35',
  '#118AB2',
  '#C9A227',
  '#6D597A',
  '#3D5A80',
]

const TAG_FONT_STACK = '"Microsoft YaHei UI", "PingFang SC", "Noto Sans SC", sans-serif'

function contrastTextColor(bgHex: string): string {
  const h = (bgHex || '').replace('#', '')
  if (h.length !== 6) return '#FFFFFF'
  const r = parseInt(h.slice(0, 2), 16)
  const g = parseInt(h.slice(2, 4), 16)
  const b = parseInt(h.slice(4, 6), 16)
  const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255
  return lum > 0.62 ? '#1A1A1A' : '#FFFFFF'
}

function cleanCharDisplayName(rawName: string): string {
  const m = (rawName || '').match(/^(?:人物|角色|群像)[_\-·\s]+([^_\-·\s]+)/)
  if (m && m[1]) return m[1]
  return (rawName || '').split(/[·_\s]/)[0] || rawName
}

function isGroupCharAsset(rawName: string): boolean {
  const s = (rawName || '').trim()
  return (
    s.startsWith('群像') ||
    /保镖|群像|黑衣人|随从|侍者|保安|路人|群演|打手|士兵/.test(s)
  )
}

let _editorTagMeasureCtx: CanvasRenderingContext2D | null = null
function measureNameTagTextPx(text: string, fontSizePx: number): number {
  const safe = text || '人'
  try {
    if (!_editorTagMeasureCtx) {
      const c = document.createElement('canvas')
      _editorTagMeasureCtx = c.getContext('2d')
    }
    if (_editorTagMeasureCtx) {
      _editorTagMeasureCtx.font = `700 ${fontSizePx}px ${TAG_FONT_STACK}`
      return Math.max(fontSizePx * 0.7, _editorTagMeasureCtx.measureText(safe).width)
    }
  } catch {
    // fallback
  }
  const isCjk = /[\u4e00-\u9fff]/.test(safe)
  return Math.max(fontSizePx, safe.length * fontSizePx * (isCjk ? 0.96 : 0.62))
}

function computeTightNameTagNorm(
  text: string,
  boxHeightNorm: number,
  imgW: number,
  imgH: number,
): { w: number; h: number } {
  const bhPx = Math.max(14, boxHeightNorm * imgH)
  const fontPx = Math.max(10, bhPx * 0.84)
  const padX = Math.max(3, Math.round(fontPx * 0.18))
  const textW = measureNameTagTextPx(text.trim() || '人', fontPx)
  const bwPx = Math.min(imgW * 0.65, Math.max(bhPx * 0.9, textW + padX * 2))
  return {
    w: bwPx / Math.max(1, imgW),
    h: bhPx / Math.max(1, imgH),
  }
}

function suggestNameTagShape(
  box: { x: number; y: number; w: number; h: number },
  text: string,
  imgW: number,
  imgH: number,
  color: string,
  matchInfo?: string,
  faceBox?: { x: number; y: number; w: number; h: number; hairCenterX?: number; hairTopY?: number } | null,
): EditorShape {
  const x1 = box.x * imgW
  const y1 = box.y * imgH
  const bw = Math.max(1, box.w * imgW)
  const bh = Math.max(1, box.h * imgH)
  const fontH = Math.max(14, Math.round(imgH * 0.017))
  const padX = Math.max(3, Math.round(fontH * 0.18))
  const padY = Math.max(2, Math.round(fontH * 0.1))
  const textW = measureNameTagTextPx(text, fontH)
  const lw = Math.min(textW + padX * 2, imgW * 0.38)
  const lh = Math.min(fontH + padY * 2, imgH * 0.1)
  const gap = Math.max(4, Math.round(imgH * 0.005))

  const headCenterPx =
    faceBox && typeof faceBox.hairCenterX === 'number'
      ? faceBox.hairCenterX * imgW
      : faceBox
        ? (faceBox.x + faceBox.w * 0.5) * imgW
        : x1 + bw / 2
  const headTopPx =
    faceBox && typeof faceBox.hairTopY === 'number'
      ? Math.min(y1, faceBox.hairTopY * imgH)
      : faceBox
        ? Math.min(y1, (faceBox.y - faceBox.h * 0.25) * imgH)
        : y1

  let lx = headCenterPx - lw / 2
  let ly = headTopPx - lh - gap
  if (ly < gap) {
    const chestY = y1 + bh * 0.62
    ly = chestY + lh <= imgH - gap ? chestY : gap
  }
  lx = Math.min(Math.max(gap, lx), Math.max(gap, imgW - lw - gap))
  ly = Math.min(Math.max(gap, ly), Math.max(gap, imgH - lh - gap))

  const nx = lx / imgW
  const ny = ly / imgH
  const nw = lw / imgW
  const nh = lh / imgH
  return {
    id: uid(),
    type: 'nameTag',
    color,
    strokeWidth: 2,
    x1: nx,
    y1: ny,
    x2: nx + nw,
    y2: ny + nh,
    text,
    matchInfo,
    isAutoNameTag: true,
  }
}

function resolveNameTagOverlaps(items: EditorShape[]): EditorShape[] {
  if (items.length <= 1) return items
  const boxes = items.map((s) => ({ shape: { ...s }, ...normalizeBox(s) }))
  const padX = 0.004
  const padY = 0.004
  const order = boxes.map((_, i) => i).sort((a, b) => boxes[a].y - boxes[b].y || boxes[a].x - boxes[b].x)
  for (let pass = 0; pass < 14; pass++) {
    let moved = false
    for (let oi = 0; oi < order.length; oi++) {
      for (let oj = oi + 1; oj < order.length; oj++) {
        const a = boxes[order[oi]]
        const b = boxes[order[oj]]
        const ox = Math.min(a.x + a.w + padX, b.x + b.w + padX) - Math.max(a.x, b.x)
        const oy = Math.min(a.y + a.h + padY, b.y + b.h + padY) - Math.max(a.y, b.y)
        if (ox > 0 && oy > 0) {
          const liftY = a.y - oy
          if (liftY >= 0.006) {
            a.y = liftY
          } else {
            const shift = Math.min(ox * 0.55, 0.06)
            if (a.x <= b.x) {
              a.x = Math.max(0.006, a.x - shift)
              b.x = Math.min(1 - b.w - 0.006, b.x + shift)
            } else {
              b.x = Math.max(0.006, b.x - shift)
              a.x = Math.min(1 - a.w - 0.006, a.x + shift)
            }
          }
          moved = true
        }
      }
    }
    if (!moved) break
  }
  return boxes.map((it) => ({
    ...it.shape,
    x1: it.x,
    y1: it.y,
    x2: it.x + it.w,
    y2: it.y + it.h,
  }))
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
  } else if (shape.type === 'nameTag') {
    const b = normalizeBox(shape)
    const bx = b.x * w
    const by = b.y * h
    const bw = Math.max(12, b.w * w)
    const bh = Math.max(10, b.h * h)
    const radius = Math.max(3, Math.min(10, bh * 0.2))
    const labelText = (shape.text || '').trim() || '人物'

    ctx.save()
    ctx.shadowColor = 'rgba(0, 0, 0, 0.28)'
    ctx.shadowBlur = Math.max(2, bh * 0.14)
    ctx.shadowOffsetY = Math.max(1, bh * 0.04)
    ctx.fillStyle = shape.color
    ctx.beginPath()
    ctx.roundRect(bx, by, bw, bh, radius)
    ctx.fill()
    ctx.restore()

    ctx.strokeStyle = 'rgba(255, 255, 255, 0.92)'
    ctx.lineWidth = Math.max(1.2, bh * 0.055)
    ctx.beginPath()
    ctx.roundRect(bx, by, bw, bh, radius)
    ctx.stroke()

    const padX = Math.max(3, bh * 0.16)
    const maxTextW = Math.max(6, bw - padX * 2)
    let fontPx = Math.max(9, bh * 0.78)
    ctx.font = `700 ${fontPx}px ${TAG_FONT_STACK}`
    const measured = ctx.measureText(labelText).width
    if (measured > maxTextW && measured > 0) {
      fontPx = Math.max(8, fontPx * (maxTextW / measured))
      ctx.font = `700 ${fontPx}px ${TAG_FONT_STACK}`
    }
    ctx.fillStyle = contrastTextColor(shape.color)
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText(labelText, bx + bw / 2, by + bh / 2 + fontPx * 0.04)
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
  const dockLeftPct = useSplitCanvasDockPct()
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
  const [labelingPersons, setLabelingPersons] = useState<boolean>(false)
  const [tagGlobalScale, setTagGlobalScale] = useState<number>(1)
  const [editingTagId, setEditingTagId] = useState<string | null>(null)
  const [saving, setSaving] = useState<boolean>(false)
  const [copyingImg, setCopyingImg] = useState<boolean>(false)
  const [statusMsg, setStatusMsg] = useState<string>('')
  const [imgLoaded, setImgLoaded] = useState<boolean>(false)
  const [displaySize, setDisplaySize] = useState<{ w: number; h: number }>({ w: 960, h: 540 })

  const hasCrop = isCroppedRect(appliedCrop)
  const hasEdits = shapes.length > 0 || hasCrop
  const nameTagShapes = useMemo(() => shapes.filter((s) => s.type === 'nameTag'), [shapes])
  const selectedShape = useMemo(() => shapes.find((s) => s.id === selectedId) || null, [shapes, selectedId])

  // Right sidebar panel state: supports switching between AI Redraw and Person Labeling
  const canAiRedraw = Boolean(projectId && asset && imageCatalog.length > 0)
  const [showAiPanel, setShowAiPanel] = useState<boolean>(true)
  const [rightPanelMode, setRightPanelMode] = useState<'ai' | 'label'>('ai')
  const [useCanvasRef, setUseCanvasRef] = useState<boolean>(true)
  const [aiPrompt, setAiPrompt] = useState<string>('')
  const [aiModelKey, setAiModelKey] = useState<string>(defaultModelKey)
  const [aiRes, setAiRes] = useState<string>(defaultRes)
  const [aiRatio, setAiRatio] = useState<string>(defaultRatio)
  const [aiQuality, setAiQuality] = useState<string>(defaultQuality)
  const [aiFormat, setAiFormat] = useState<string>('png')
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
  const aiQualityOpts = activeAiModel?.quality_options || []
  const aiFormatOpts = activeAiModel?.format_options || []
  const effAiQuality =
    aiQualityOpts.find((o) => o.value === aiQuality)?.value ||
    aiQualityOpts.find((o) => o.value === 'medium' || o.value === '标准画质')?.value ||
    aiQualityOpts[0]?.value ||
    ''
  const effAiFormat =
    aiFormatOpts.find((o) => o.value === aiFormat)?.value || aiFormatOpts[0]?.value || ''
  const mentionableAssets = useMemo(() => {
    const base = assets.filter(
      (a) => a.category !== 'audio' && (a.category as string) !== '__draft__' && Boolean(a.image_url),
    )
    if (localRefAssets.length === 0) return base
    const seen = new Set(base.map((a) => a.id))
    return [...base, ...localRefAssets.filter((a) => !seen.has(a.id))]
  }, [assets, localRefAssets])

  // Character quick-fill names (prioritizing characters in same episode(s) as current asset)
  const quickCharNames = useMemo(() => {
    const charAssets = assets.filter((a) => a.category === 'character')
    const curEps = new Set(asset?.episode_tags || [])
    const names: string[] = []
    const add = (raw: string) => {
      const clean = cleanCharDisplayName(raw.trim())
      if (clean && !names.includes(clean)) names.push(clean)
    }
    if (curEps.size > 0) {
      for (const c of charAssets) {
        if (c.episode_tags?.some((ep) => curEps.has(ep))) add(c.name)
      }
    }
    for (const c of charAssets) add(c.name)
    return names
  }, [assets, asset?.episode_tags])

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
    setEditingTagId(null)
    setTagGlobalScale(1)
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
    setRightPanelMode(canAiRedraw ? 'ai' : 'label')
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

  // Two-stage offline Person Detection + Character Asset Matching right inside the editor
  const handleAutoLabelPersons = useCallback(async () => {
    const img = imgRef.current
    if (!img || labelingPersons) return
    setLabelingPersons(true)
    setRightPanelMode('label')
    setShowAiPanel(true)
    setStatusMsg('步骤 1/2：正在高精度识别画布中的前景人物数量与位置…')
    try {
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
      if (!octx) throw new Error('Canvas 初始化失败')
      octx.drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh)
      // Include existing manual non-nameTag drawings/masks so user edits (e.g. whiteouts) are respected
      for (const s of shapes) {
        if (s.type !== 'nameTag') renderShapeToCtx(octx, s, sw, sh)
      }
      const dataUrl = off.toDataURL('image/png')

      const engine = await ensureVisionEngine()
      const detRes = await engine.detectPersonsLocal(dataUrl, 0.26, { multiScale: true })
      let finalDets = detRes.detections || []
      let matches: Array<{
        name?: string | null
        score?: number
        method?: string
        faceBox?: { x: number; y: number; w: number; h: number; hairCenterX?: number; hairTopY?: number } | null
      }> = []

      // Strictly scope to current episode's character assets when episode_tags exist (fallback to all project characters)
      const allCharAssets = assets.filter((a) => a.category === 'character' && Boolean(a.image_url))
      const curEps = new Set(asset?.episode_tags || [])
      const epChars =
        curEps.size > 0
          ? allCharAssets.filter((c) => c.episode_tags?.some((ep) => curEps.has(ep)))
          : []
      const poolAssets = epChars.length > 0 ? epChars : allCharAssets
      const seenUrls = new Set<string>()
      const refs: Array<{ name: string; imageUrl: string; isGroup: boolean; inShotPrompt: boolean }> = []
      for (const c of poolAssets) {
        if (!c.image_url || seenUrls.has(c.image_url)) continue
        const clean = cleanCharDisplayName(c.name)
        if (!clean) continue
        seenUrls.add(c.image_url)
        refs.push({
          name: clean,
          imageUrl: c.image_url,
          isGroup: isGroupCharAsset(c.name),
          inShotPrompt: false,
        })
      }

      if (finalDets.length > 0 && refs.length > 0) {
        const uniqueNames = Array.from(new Set(refs.map((r) => r.name)))
        setStatusMsg(
          `步骤 2/2：检出 ${finalDets.length} 人，正在比对${epChars.length > 0 ? '本集' : '项目'} ${uniqueNames.length} 位资产人物（${uniqueNames.slice(0, 6).join('、')}${uniqueNames.length > 6 ? '等' : ''}）…`,
        )
        try {
          const matchRes = await engine.matchCharactersLocal({
            imageDataUrl: dataUrl,
            detections: finalDets,
            references: refs,
          })
          if (matchRes?.ok) {
            if (Array.isArray(matchRes.detections) && matchRes.detections.length > 0) {
              finalDets = matchRes.detections
            }
            matches = matchRes.matches || []
          }
        } catch (err) {
          console.warn('Editor face match fallback:', err)
        }
      }

      if (finalDets.length === 0) {
        setStatusMsg('未检出清晰人物，可点击右侧「+ 补加标签」手动添加人物名字标签')
        onNotify?.('未检出清晰人物，可手动点击「+ 补加标签」添加', 'info')
        return
      }

      const nameColorMap = new Map<string, string>()
      let colorCursor = 0
      const rawTags: EditorShape[] = finalDets.map((box, idx) => {
        const m = matches[idx]
        const name = m?.name || `人物${idx + 1}`
        const info = m?.name
          ? `${m.method === 'face' ? '人脸+穿搭' : '穿搭匹配'} ${Math.round((m.score || 0) * 100)}%`
          : '待命名'
        let tagColor = nameColorMap.get(name)
        if (!tagColor) {
          tagColor = NAME_TAG_COLORS[colorCursor % NAME_TAG_COLORS.length]
          colorCursor += 1
          if (m?.name) nameColorMap.set(name, tagColor)
        }
        return suggestNameTagShape(box, name, sw, sh, tagColor, info, m?.faceBox || null)
      })
      const placedTags = resolveNameTagOverlaps(rawTags)

      // Replace previous auto nameTags while keeping manual drawings/masks intact
      const nonAutoTags = shapes.filter((s) => !s.isAutoNameTag)
      const merged = [...nonAutoTags, ...placedTags]
      commitShapes(merged)
      setSelectedId(placedTags[0]?.id || null)
      setEditingTagId(null)
      setTagGlobalScale(1)
      const matchedCnt = matches.filter((m) => Boolean(m?.name)).length
      setStatusMsg(
        `识别完成：共标出 ${placedTags.length} 人（命中 ${matchedCnt} 人；可拖动、缩放、双击改名或按 Delete 删除）`,
      )
      onNotify?.(`已识别并标出 ${placedTags.length} 位人物`, 'success')
    } catch (e: any) {
      const errMsg = e?.message || '人物识别标人失败'
      setStatusMsg(errMsg)
      onNotify?.(errMsg, 'error')
    } finally {
      setLabelingPersons(false)
    }
  }, [labelingPersons, appliedCrop, shapes, assets, asset?.episode_tags, commitShapes, onNotify])

  const getEffectiveCanvasDims = useCallback(() => {
    const img = imgRef.current
    if (!img) return { w: 720, h: 1280 }
    return {
      w: Math.max(1, Math.round((img.naturalWidth || img.width) * appliedCrop.w)),
      h: Math.max(1, Math.round((img.naturalHeight || img.height) * appliedCrop.h)),
    }
  }, [appliedCrop])

  const handleRenameNameTag = useCallback(
    (tagId: string, nextText: string) => {
      const { w: effW, h: effH } = getEffectiveCanvasDims()
      const updated = shapes.map((s) => {
        if (s.id !== tagId || s.type !== 'nameTag') return s
        const b = normalizeBox(s)
        const tight = computeTightNameTagNorm(nextText, b.h, effW, effH)
        const cx = b.x + b.w / 2
        const nx = Math.max(0.005, Math.min(1 - tight.w - 0.005, cx - tight.w / 2))
        return {
          ...s,
          text: nextText,
          x1: nx,
          y1: b.y,
          x2: nx + tight.w,
          y2: b.y + tight.h,
        }
      })
      commitShapes(updated)
    },
    [shapes, commitShapes, getEffectiveCanvasDims],
  )

  const handleAddManualNameTag = useCallback(() => {
    const { w: effW, h: effH } = getEffectiveCanvasDims()
    const idx = nameTagShapes.length
    const defaultName = quickCharNames.find((n) => !nameTagShapes.some((t) => t.text === n)) || `人物${idx + 1}`
    const col = NAME_TAG_COLORS[idx % NAME_TAG_COLORS.length]
    const fontH = Math.max(14, Math.round(effH * 0.017))
    const lhNorm = Math.min((fontH + Math.max(4, Math.round(fontH * 0.2))) / effH, 0.1)
    const tight = computeTightNameTagNorm(defaultName, lhNorm, effW, effH)
    const cx = 0.5
    const cy = Math.min(0.82, 0.22 + (idx % 6) * 0.08)
    const nx = Math.max(0.02, Math.min(1 - tight.w - 0.02, cx - tight.w / 2))
    const ny = Math.max(0.02, Math.min(1 - tight.h - 0.02, cy - tight.h / 2))
    const tagShape: EditorShape = {
      id: uid(),
      type: 'nameTag',
      color: col,
      strokeWidth: 2,
      x1: nx,
      y1: ny,
      x2: nx + tight.w,
      y2: ny + tight.h,
      text: defaultName,
      matchInfo: '手动添加',
      isAutoNameTag: false,
    }
    commitShapes([...shapes, tagShape])
    setSelectedId(tagShape.id)
    setRightPanelMode('label')
    setShowAiPanel(true)
    setStatusMsg(`已添加人物标签「${defaultName}」，可拖动到对应人物头顶或双击改名`)
  }, [nameTagShapes, quickCharNames, shapes, commitShapes, getEffectiveCanvasDims])

  const handleScaleAllNameTags = useCallback(
    (nextScale: number) => {
      const ratio = nextScale / Math.max(0.1, tagGlobalScale)
      setTagGlobalScale(nextScale)
      const updated = shapes.map((s) => {
        if (s.type !== 'nameTag') return s
        const b = normalizeBox(s)
        const cx = b.x + b.w / 2
        const cy = b.y + b.h / 2
        const nw = Math.min(0.65, Math.max(0.025, b.w * ratio))
        const nh = Math.min(0.22, Math.max(0.014, b.h * ratio))
        const nx = Math.max(0.004, Math.min(1 - nw - 0.004, cx - nw / 2))
        const ny = Math.max(0.004, Math.min(1 - nh - 0.004, cy - nh / 2))
        return { ...s, x1: nx, y1: ny, x2: nx + nw, y2: ny + nh }
      })
      commitShapes(updated)
    },
    [tagGlobalScale, shapes, commitShapes],
  )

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
      if (shape.type === 'rect' || shape.type === 'circle' || shape.type === 'fillRect' || shape.type === 'nameTag') {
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
      if (s.type === 'fillRect' || s.type === 'nameTag') {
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
          const ox1 = orig.x1 ?? 0
          const oy1 = orig.y1 ?? 0
          const ox2 = orig.x2 ?? 0
          const oy2 = orig.y2 ?? 0
          const minX = Math.min(ox1, ox2)
          const maxX = Math.max(ox1, ox2)
          const minY = Math.min(oy1, oy2)
          const maxY = Math.max(oy1, oy2)
          const clampedDx = Math.max(-minX, Math.min(1 - maxX, dx))
          const clampedDy = Math.max(-minY, Math.min(1 - maxY, dy))
          return {
            ...orig,
            x1: ox1 + clampedDx,
            y1: oy1 + clampedDy,
            x2: ox2 + clampedDx,
            y2: oy2 + clampedDy,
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
      const hasNameTags = shapes.some((s) => s.type === 'nameTag')
      const hasAutoHead = shapes.some((s) => s.isAutoHeadMask)
      const label = hasNameTags
        ? '标人站位'
        : hasAutoHead
          ? '一键去小头'
          : hasCrop && shapes.length === 0
            ? '裁切修图'
            : '编辑修图'
      const file = new File([blob], `${assetName}_${label}.png`, { type: 'image/png' })
      await onSave(file, label)
      onClose()
    } catch (e: any) {
      onNotify?.(e?.message || '保存失败', 'error')
    } finally {
      setSaving(false)
    }
  }

  const handleCopyEditedImage = async () => {
    if (!imgLoaded || copyingImg) return
    setCopyingImg(true)
    try {
      const blob = await exportLosslessBlob()
      if (navigator.clipboard && typeof ClipboardItem !== 'undefined') {
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })])
        onNotify?.('已复制无损图片到剪贴板，可直接 Ctrl+V 粘贴到 Gemini 或聊天窗口', 'success')
      } else {
        throw new Error('当前浏览器不支持直接写入剪贴板图片，请点击「下载」保存')
      }
    } catch (e: any) {
      onNotify?.(e?.message || '复制图片失败', 'error')
    } finally {
      setCopyingImg(false)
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
        quality: effAiQuality || aiQuality,
        output_format: effAiFormat,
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
    <div
      className={`fixed z-50 flex items-center justify-center ${
        dockLeftPct ? 'top-0 bottom-0 left-0 p-3' : 'inset-0 p-4'
      }`}
      style={{
        width: dockLeftPct ? `${dockLeftPct}%` : undefined,
        backgroundColor: dockLeftPct ? 'rgba(15, 23, 42, 0.24)' : 'rgba(15, 23, 42, 0.56)',
        backdropFilter: dockLeftPct ? undefined : 'blur(8px)',
      }}
    >
      <div
        className={`flex h-[92vh] flex-col overflow-hidden rounded-3xl ${
          dockLeftPct ? 'w-full' : 'w-[95vw] max-w-[1440px]'
        }`}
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
              disabled={!imgLoaded || detecting || labelingPersons}
              className="inline-flex items-center gap-1.5 rounded-xl px-3.5 py-1.5 text-xs font-semibold text-white transition disabled:opacity-50 cursor-pointer"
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
            <button
              type="button"
              onClick={handleAutoLabelPersons}
              disabled={!imgLoaded || labelingPersons || detecting}
              className="inline-flex items-center gap-1.5 rounded-xl px-3.5 py-1.5 text-xs font-semibold text-white transition disabled:opacity-50 hover:brightness-110 cursor-pointer"
              style={{ backgroundColor: '#059669' }}
              title="纯本地离线识别画面人物并对比资产库自动打上姓名标签（支持拖动、缩放、双击改名）"
            >
              {labelingPersons ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Users className="h-3.5 w-3.5" />
              )}
              {labelingPersons ? '识别标人中…' : '识别标人'}
              {nameTagShapes.length > 0 && !labelingPersons && (
                <span className="rounded-full bg-white/25 px-1.5 py-0.2 text-[10px]">
                  {nameTagShapes.length}
                </span>
              )}
            </button>
            {isCharacter && (
              <span className="hidden 2xl:inline text-[11px] text-[var(--text-muted)]">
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
              onClick={handleCopyEditedImage}
              disabled={!imgLoaded || copyingImg}
              className="studio-btn px-2.5 py-1.5 text-xs"
              title="复制当前编辑/标人后的无损 PNG 到剪贴板（可直接 Ctrl+V 粘贴）"
            >
              {copyingImg ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Copy className="h-3.5 w-3.5" />}
              复制图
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
            <button
              type="button"
              onClick={() => {
                if (showAiPanel) {
                  setShowAiPanel(false)
                } else {
                  setShowAiPanel(true)
                  if (!canAiRedraw) setRightPanelMode('label')
                }
              }}
              className={`inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-semibold transition cursor-pointer ${
                showAiPanel
                  ? 'bg-[var(--accent-soft)] text-[var(--accent-text)] ring-1 ring-[var(--accent)]/35'
                  : 'studio-btn'
              }`}
              title={showAiPanel ? '收起右侧工具面板' : '展开右侧 AI 重绘 / 人物标人面板'}
            >
              {showAiPanel ? (
                <PanelRightClose className="h-3.5 w-3.5" />
              ) : (
                <PanelRightOpen className="h-3.5 w-3.5" />
              )}
              {rightPanelMode === 'label' ? '标人面板' : 'AI 重绘'}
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
              <div
                className="relative"
                style={{ width: displaySize.w, height: displaySize.h }}
              >
                <canvas
                  ref={canvasRef}
                  onPointerDown={handlePointerDown}
                  onPointerMove={handlePointerMove}
                  onPointerUp={handlePointerUp}
                  onPointerCancel={handlePointerUp}
                  onDoubleClick={(e) => {
                    if (tool === 'crop' || tool === 'eyedropper') return
                    const rect = e.currentTarget.getBoundingClientRect()
                    const pt = {
                      x: Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width))),
                      y: Math.max(0, Math.min(1, (e.clientY - rect.top) / Math.max(1, rect.height))),
                    }
                    const hit = hitTestShape(pt)
                    if (hit && hit.type === 'nameTag') {
                      setSelectedId(hit.id)
                      setEditingTagId(hit.id)
                      setRightPanelMode('label')
                      setShowAiPanel(true)
                    }
                  }}
                  style={{
                    width: displaySize.w,
                    height: displaySize.h,
                    boxShadow: '0 12px 36px rgba(15, 23, 42, 0.16)',
                    touchAction: 'none',
                    cursor: hoverCursor,
                  }}
                  className="rounded-lg bg-white"
                />
                {/* Inline double-click rename input floating directly over the selected nameTag */}
                {editingTagId &&
                  (() => {
                    const t = shapes.find((s) => s.id === editingTagId && s.type === 'nameTag')
                    if (!t) return null
                    const b = normalizeBox(t)
                    const pxX = b.x * displaySize.w
                    const pxY = b.y * displaySize.h
                    const pxW = Math.max(64, b.w * displaySize.w)
                    const pxH = Math.max(24, b.h * displaySize.h)
                    return (
                      <input
                        autoFocus
                        defaultValue={t.text || ''}
                        style={{
                          left: Math.max(0, Math.min(displaySize.w - pxW, pxX)),
                          top: Math.max(0, Math.min(displaySize.h - pxH, pxY)),
                          width: pxW + 16,
                          height: pxH,
                          backgroundColor: t.color,
                          color: contrastTextColor(t.color),
                        }}
                        onBlur={(ev) => {
                          const val = ev.currentTarget.value.trim()
                          if (val && val !== t.text) handleRenameNameTag(t.id, val)
                          setEditingTagId(null)
                        }}
                        onKeyDown={(ev) => {
                          if (ev.key === 'Enter') {
                            const val = ev.currentTarget.value.trim()
                            if (val && val !== t.text) handleRenameNameTag(t.id, val)
                            setEditingTagId(null)
                          } else if (ev.key === 'Escape') {
                            setEditingTagId(null)
                          }
                        }}
                        className="absolute z-20 rounded-md border-2 border-white px-1.5 text-center text-xs font-bold shadow-lg outline-none"
                      />
                    )
                  })()}
              </div>
            )}
          </div>

          {showAiPanel && (canAiRedraw || rightPanelMode === 'label') && (
            <aside
              className="flex w-[348px] shrink-0 flex-col border-l border-[var(--hairline)] overflow-hidden"
              style={{ backgroundColor: 'var(--bg-surface)' }}
            >
              {/* Dual-mode Sidebar Header: Switch effortlessly between AI 重绘 & 人物标人 */}
              <div className="flex items-center justify-between gap-2 border-b border-[var(--hairline)] px-3.5 py-2.5">
                {canAiRedraw ? (
                  <div className="grid flex-1 grid-cols-2 gap-1 rounded-xl bg-[var(--bg-subtle)] p-1 text-xs">
                    <button
                      type="button"
                      onClick={() => setRightPanelMode('ai')}
                      className={`inline-flex items-center justify-center gap-1 rounded-lg py-1.5 font-semibold transition cursor-pointer ${
                        rightPanelMode === 'ai'
                          ? 'bg-[var(--bg-surface)] text-[var(--accent-text)] shadow-sm'
                          : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                      }`}
                    >
                      <Sparkles className="h-3.5 w-3.5" /> AI 重绘
                    </button>
                    <button
                      type="button"
                      onClick={() => setRightPanelMode('label')}
                      className={`inline-flex items-center justify-center gap-1 rounded-lg py-1.5 font-semibold transition cursor-pointer ${
                        rightPanelMode === 'label'
                          ? 'bg-[var(--bg-surface)] text-emerald-700 dark:text-emerald-300 shadow-sm'
                          : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                      }`}
                    >
                      <Users className="h-3.5 w-3.5" /> 人物标人
                      {nameTagShapes.length > 0 && (
                        <span className="rounded-full bg-emerald-500/15 px-1.5 text-[10px] font-mono">
                          {nameTagShapes.length}
                        </span>
                      )}
                    </button>
                  </div>
                ) : (
                  <div className="flex items-center gap-1.5">
                    <Users className="h-4 w-4 text-emerald-600" />
                    <h4 className="text-xs font-semibold text-[var(--text-primary)]">
                      人物标人 · {nameTagShapes.length}
                    </h4>
                  </div>
                )}
              </div>

              {rightPanelMode === 'label' ? (
                <div className="flex flex-1 min-h-0 flex-col gap-3 p-3.5 overflow-hidden">
                  {/* Action Row: Re-detect + Add Manual Tag + Clear Tags */}
                  <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      onClick={handleAutoLabelPersons}
                      disabled={!imgLoaded || labelingPersons}
                      className="studio-btn flex-1 justify-center py-1.5 text-xs cursor-pointer disabled:opacity-50"
                    >
                      {labelingPersons ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <RefreshCw className="h-3.5 w-3.5 text-emerald-600" />
                      )}
                      {nameTagShapes.length > 0 ? '重新识别' : '开始识别标人'}
                    </button>
                    <button
                      type="button"
                      onClick={handleAddManualNameTag}
                      disabled={!imgLoaded}
                      className="studio-btn py-1.5 px-2.5 text-xs cursor-pointer"
                      title="手动在画面中添加一个人物名字标签"
                    >
                      <Plus className="h-3.5 w-3.5 text-[var(--accent)]" /> 补加标签
                    </button>
                    {nameTagShapes.length > 0 && (
                      <button
                        type="button"
                        onClick={() => {
                          commitShapes(shapes.filter((s) => s.type !== 'nameTag'))
                          if (selectedShape?.type === 'nameTag') setSelectedId(null)
                          setEditingTagId(null)
                          setStatusMsg('已清空全部人物标签')
                        }}
                        className="studio-btn py-1.5 px-2 text-xs text-rose-600 hover:bg-rose-500/10 cursor-pointer"
                        title="仅清空人物标签（保留其他画笔/裁切）"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>

                  {/* Quick-Fill Character Name Chips */}
                  {quickCharNames.length > 0 && (
                    <div className="rounded-2xl border border-[var(--hairline)] bg-[var(--bg-subtle)] p-2.5 space-y-2 shrink-0">
                      <div className="flex items-center justify-between text-[11px] font-medium text-[var(--text-secondary)]">
                        <span className="inline-flex items-center gap-1">
                          <Sparkles className="h-3 w-3 text-[var(--accent)]" /> 点击秒填选中标签名字
                        </span>
                        {selectedShape?.type === 'nameTag' ? (
                          <span className="truncate max-w-[110px] text-[10.5px] text-[var(--accent-text)]">
                            当前：{selectedShape.text}
                          </span>
                        ) : (
                          <span className="text-[10px] text-[var(--text-muted)]">先选中一个标签</span>
                        )}
                      </div>
                      <div className="flex max-h-24 flex-wrap gap-1.5 overflow-y-auto">
                        {quickCharNames.map((n) => (
                          <button
                            key={n}
                            type="button"
                            onClick={() => {
                              if (selectedShape?.type === 'nameTag') {
                                handleRenameNameTag(selectedShape.id, n)
                              } else if (nameTagShapes.length > 0) {
                                handleRenameNameTag(nameTagShapes[0].id, n)
                                setSelectedId(nameTagShapes[0].id)
                              } else {
                                onNotify?.('请先点击「识别标人」或「补加标签」', 'info')
                              }
                            }}
                            className="rounded-full bg-[var(--bg-surface)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--accent-text)] ring-1 ring-[var(--hairline)] hover:bg-[var(--accent)] hover:text-white transition cursor-pointer"
                          >
                            {n}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* Global Tag Scale Slider */}
                  <div className="rounded-2xl border border-[var(--hairline)] bg-[var(--bg-subtle)] px-3 py-2.5 space-y-1.5 shrink-0">
                    <div className="flex items-center justify-between text-[11px] text-[var(--text-secondary)]">
                      <span>整体标签大小</span>
                      <span className="font-mono text-[var(--text-primary)]">
                        {Math.round(tagGlobalScale * 100)}%
                      </span>
                    </div>
                    <input
                      type="range"
                      min={0.6}
                      max={1.8}
                      step={0.05}
                      value={tagGlobalScale}
                      disabled={nameTagShapes.length === 0}
                      onChange={(e) => handleScaleAllNameTags(Number(e.target.value))}
                      className="w-full accent-[var(--accent)] disabled:opacity-40"
                    />
                  </div>

                  {/* 12-Color Label Palette */}
                  <div className="rounded-2xl border border-[var(--hairline)] bg-[var(--bg-subtle)] p-2.5 space-y-1.5 shrink-0">
                    <div className="text-[11px] text-[var(--text-secondary)]">标签颜色</div>
                    <div className="grid grid-cols-6 gap-1.5">
                      {NAME_TAG_COLORS.map((hex) => {
                        const isActive =
                          selectedShape?.type === 'nameTag' &&
                          selectedShape.color.toUpperCase() === hex.toUpperCase()
                        return (
                          <button
                            key={hex}
                            type="button"
                            onClick={() => {
                              if (selectedShape?.type === 'nameTag') {
                                commitShapes(
                                  shapes.map((s) =>
                                    s.id === selectedShape.id ? { ...s, color: hex } : s,
                                  ),
                                )
                              }
                            }}
                            style={{ backgroundColor: hex }}
                            className={`h-6 rounded-lg transition cursor-pointer ${
                              isActive ? 'ring-2 ring-[var(--text-primary)] ring-offset-1 scale-105' : 'hover:scale-105'
                            }`}
                          />
                        )
                      })}
                    </div>
                  </div>

                  {/* Full-Height People List (uses all remaining space cleanly) */}
                  <div className="flex flex-1 min-h-0 flex-col rounded-2xl border border-[var(--hairline)] bg-[var(--bg-subtle)] p-2.5 overflow-hidden">
                    <div className="mb-2 flex items-center justify-between px-0.5 text-[11px] font-semibold text-[var(--text-primary)] shrink-0">
                      <span>人物名单 · {nameTagShapes.length}</span>
                      <span className="text-[10px] font-normal text-[var(--text-muted)]">
                        双击画布标签可改名
                      </span>
                    </div>
                    {nameTagShapes.length === 0 ? (
                      <div className="flex flex-1 flex-col items-center justify-center gap-2 text-center text-xs text-[var(--text-muted)]">
                        <Users className="h-7 w-7 opacity-35" />
                        <div>点击上方「识别标人」自动识别并标注画面人物</div>
                      </div>
                    ) : (
                      <div className="flex-1 min-h-0 space-y-1.5 overflow-y-auto pr-0.5">
                        {nameTagShapes.map((tag) => {
                          const active = selectedId === tag.id
                          return (
                            <div
                              key={tag.id}
                              onClick={() => setSelectedId(tag.id)}
                              className={`flex items-center gap-2 rounded-xl px-2.5 py-1.5 text-xs transition cursor-pointer ${
                                active
                                  ? 'bg-[var(--accent-soft)] ring-1 ring-[var(--accent)]/40'
                                  : 'bg-[var(--bg-surface)] hover:bg-[var(--bg-hover)]'
                              }`}
                            >
                              <span
                                className="h-2.5 w-2.5 shrink-0 rounded-full"
                                style={{ backgroundColor: tag.color }}
                              />
                              <input
                                type="text"
                                value={tag.text || ''}
                                onChange={(e) => handleRenameNameTag(tag.id, e.target.value)}
                                onClick={(e) => {
                                  e.stopPropagation()
                                  setSelectedId(tag.id)
                                }}
                                className="min-w-0 flex-1 bg-transparent text-xs font-medium text-[var(--text-primary)] outline-none focus:underline"
                              />
                              {tag.matchInfo && (
                                <span className="shrink-0 text-[10px] text-[var(--text-muted)]">
                                  {tag.matchInfo}
                                </span>
                              )}
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation()
                                  commitShapes(shapes.filter((s) => s.id !== tag.id))
                                  if (selectedId === tag.id) setSelectedId(null)
                                }}
                                className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--danger-soft)] hover:text-[var(--danger)] cursor-pointer"
                                title="删除该标签 (Delete)"
                              >
                                <Trash2 className="h-3 w-3" />
                              </button>
                            </div>
                          )
                        })}
                      </div>
                    )}
                  </div>
                </div>
              ) : (
                <>
                  <div className="flex items-center justify-between border-b border-[var(--hairline)] px-4 py-2">
                    <span className="text-[11px] font-medium text-[var(--text-secondary)]">AI 参考图重绘</span>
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
                  <ModelSelect
                    capability="image"
                    models={imageCatalog}
                    value={aiModelKey}
                    onChange={(nextKey) => {
                      setAiModelKey(nextKey)
                      setLastImageModelKey(nextKey)
                      const m = imageCatalog.find((x) => x.key === nextKey)
                      const defs = getDefaultImageModelParams(m)
                      const forceDp = isDapengyouImageModel(m)
                      if (forceDp || (m && m.resolutions.length > 0 && !m.resolutions.includes(aiRes))) {
                        setAiRes(defs.resolution)
                      }
                      const qOpts = m?.quality_options || []
                      if (forceDp || (qOpts.length > 0 && !qOpts.some((o) => o.value === aiQuality))) {
                        setAiQuality(defs.quality)
                      }
                      const fOpts = m?.format_options || []
                      if (forceDp || (fOpts.length > 0 && !fOpts.some((o) => o.value === aiFormat))) {
                        setAiFormat(defs.outputFormat || 'png')
                      }
                      const validRatios = (m?.allowed_ratios || []).filter((r) => r && r !== 'auto')
                      if (aiRatio !== 'auto' && validRatios.length > 0 && !validRatios.includes(aiRatio)) {
                        setAiRatio('auto')
                      }
                    }}
                  />
                </div>

                {/* Ratio / Resolution / Quality / Format */}
                <div
                  className={`grid gap-2 ${
                    2 + (aiQualityOpts.length > 0 ? 1 : 0) + (aiFormatOpts.length > 0 ? 1 : 0) === 3
                      ? 'grid-cols-3'
                      : 'grid-cols-2'
                  }`}
                >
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
                  {aiQualityOpts.length > 0 && (
                    <div>
                      <label className="mb-1.5 block text-xs text-[var(--text-secondary)]">生成质量</label>
                      <select
                        className="studio-input text-xs"
                        value={effAiQuality}
                        onChange={(e) => setAiQuality(e.target.value)}
                      >
                        {aiQualityOpts.map((q) => (
                          <option key={q.value} value={q.value}>
                            {q.label}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}
                  {aiFormatOpts.length > 0 && (
                    <div>
                      <label className="mb-1.5 block text-xs text-[var(--text-secondary)]">输出格式</label>
                      <select
                        className="studio-input text-xs"
                        value={effAiFormat}
                        onChange={(e) => setAiFormat(e.target.value)}
                      >
                        {aiFormatOpts.map((f) => (
                          <option key={f.value} value={f.value}>
                            {f.label}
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
                </>
              )}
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
