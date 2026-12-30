import {
  Check,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  Columns2,
  Download,
  Loader2,
  MoveRight,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Sparkles,
  Trash2,
  Upload,
  ZoomIn,
} from 'lucide-react'
import React, { useEffect, useMemo, useRef, useState } from 'react'
import { api } from '../api/client'
import { useStudio } from '../context/StudioContext'
import type { Asset } from '../types'
import {
  endAssetDrag,
  isAssetDragEvent,
  isCanvasNodeDragEvent,
  readCanvasNodeDragPayload,
  startAssetDrag,
} from '../utils/canvasDrag'
import { ensureVisionEngine } from '../utils/visionEngine'
import { extractClipboardImageFiles } from '../utils/clipboardImage'
import { FrameCompareLightbox } from './FrameCompareLightbox'
import { Modal, useSplitCanvasDockPct } from './OverlayPrimitives'

const LABEL_COLORS = [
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

export interface NameTagItem {
  id: string
  text: string
  x: number // normalized 0..1 (left)
  y: number // normalized 0..1 (top)
  w: number // normalized 0..1
  h: number // normalized 0..1
  color: string
  matchInfo?: string
}

interface FrameLabelerModalProps {
  open: boolean
  onClose: () => void
  frameDataUrl: string | null
  timestampSec: number
  fps?: number
  videoDuration?: number
  seekingFrame?: boolean
  onSeekFrame?: (nextTs: number) => Promise<void> | void
  shotOrderIndex: number
  shotPrompt: string
  episodeNumber?: number
  characters: Asset[]
  onSave: (payload: {
    image_data_url: string
    name: string
    bind_to_next_shot: boolean
    set_as_next_first_frame: boolean
  }) => Promise<void>
}

function contrastText(bgHex: string): string {
  const h = bgHex.replace('#', '')
  if (h.length !== 6) return '#FFFFFF'
  const r = parseInt(h.slice(0, 2), 16)
  const g = parseInt(h.slice(2, 4), 16)
  const b = parseInt(h.slice(4, 6), 16)
  const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255
  return lum > 0.62 ? '#1A1A1A' : '#FFFFFF'
}

function cleanCharDisplayName(rawName: string): string {
  // Strip naming prefixes like "人物_林晚_黑白女仆装_第1集" -> "林晚", "群像_黑衣保镖_第5+6集" -> "黑衣保镖"
  const m = rawName.match(/^(?:人物|角色|群像)[_\-·\s]+([^_\-·\s]+)/)
  if (m && m[1]) return m[1]
  return rawName.split(/[·_\s]/)[0] || rawName
}

function isGroupCharacterAsset(rawName: string): boolean {
  const s = (rawName || '').trim()
  return (
    s.startsWith('群像') ||
    /保镖|群像|黑衣人|随从|侍者|保安|路人|群演|打手|士兵/.test(s)
  )
}

function buildSpatialPriorMatrix(
  detections: Array<{ x: number; y: number; w: number; h: number }>,
  references: Array<{ name: string; imageUrl: string }>,
  promptText: string,
): number[][] | null {
  const text = String(promptText || '').trim()
  if (!text || !detections.length || !references.length) return null

  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
  const posRules = [
    { re: /最左|画面最左|左侧最前|画面左前/, score: 0.1 },
    { re: /画面左|左前|左侧前|左排|左侧|靠左|偏左|左后/, score: 0.25 },
    { re: /左中|中左|左内/, score: 0.38 },
    { re: /正中|画面中|中间|居中|中央|上位|主位|之间/, score: 0.5 },
    { re: /右中|中右|右内/, score: 0.62 },
    { re: /画面右|右前|右侧前|右排|右侧|靠右|偏右|右后/, score: 0.75 },
    { re: /最右|画面最右|右侧最前|画面右前/, score: 0.9 },
  ]

  let anyMention = false
  const refStats = references.map((ref) => {
    const name = ref.name
    const mentioned = text.includes(name)
    if (mentioned) anyMention = true

    let posSum = 0
    let wSum = 0
    for (const line of lines) {
      if (!line.includes(name)) continue
      const idx = line.indexOf(name)
      const primary = idx <= 18
      const snippet = primary ? line : line.slice(Math.max(0, idx - 10), idx + name.length + 28)
      const wt = primary ? 2.0 : 0.6
      for (const r of posRules) {
        if (r.re.test(snippet)) {
          posSum += r.score * wt
          wSum += wt
          break
        }
      }
    }
    return {
      mentioned,
      expectedX: wSum > 0 ? posSum / wSum : null,
    }
  })

  if (!anyMention) return null

  return detections.map((box) => {
    const bx = box.x + box.w * 0.5
    return refStats.map((st) => {
      if (!st.mentioned) return 0.05
      if (st.expectedX === null) return 0.85
      const dist = Math.abs(bx - st.expectedX)
      return Math.max(0.35, 1.0 - dist * 0.9)
    })
  })
}

const TAG_FONT_STACK = '"Microsoft YaHei UI", "PingFang SC", "Noto Sans SC", sans-serif'

let _measureCtx: CanvasRenderingContext2D | null = null
function measureTagTextPx(text: string, fontSizePx: number): number {
  const safe = text || '人'
  try {
    if (!_measureCtx) {
      const c = document.createElement('canvas')
      _measureCtx = c.getContext('2d')
    }
    if (_measureCtx) {
      _measureCtx.font = `700 ${fontSizePx}px ${TAG_FONT_STACK}`
      return Math.max(fontSizePx * 0.7, _measureCtx.measureText(safe).width)
    }
  } catch {
    // fallback
  }
  const isCjk = /[\u4e00-\u9fff]/.test(safe)
  return Math.max(fontSizePx, safe.length * fontSizePx * (isCjk ? 0.96 : 0.62))
}

function computeTightBoxNorm(
  text: string,
  boxHeightNorm: number,
  imgW: number,
  imgH: number,
): { w: number; h: number } {
  const bhPx = Math.max(14, boxHeightNorm * imgH)
  const fontPx = Math.max(10, bhPx * 0.84)
  const padX = Math.max(3, Math.round(fontPx * 0.16))
  const textW = measureTagTextPx(text.trim() || '人', fontPx)
  const bwPx = Math.min(imgW * 0.65, Math.max(bhPx * 0.9, textW + padX * 2))
  return {
    w: bwPx / Math.max(1, imgW),
    h: bhPx / Math.max(1, imgH),
  }
}

function suggestTagBox(
  box: { x: number; y: number; w: number; h: number },
  text: string,
  imgW: number,
  imgH: number,
  color: string,
  matchInfo?: string,
  faceBox?: { x: number; y: number; w: number; h: number; hairCenterX?: number; hairTopY?: number } | null,
): NameTagItem {
  const x1 = box.x * imgW
  const y1 = box.y * imgH
  const bw = Math.max(1, box.w * imgW)
  const bh = Math.max(1, box.h * imgH)
  // Compact, crisp default tag size (~60% of previous giant size so multi-person wide shots stay clean)
  const fontH = Math.max(14, Math.round(imgH * 0.017))
  const padX = Math.max(3, Math.round(fontH * 0.18))
  const padY = Math.max(2, Math.round(fontH * 0.1))
  const textW = measureTagTextPx(text, fontH)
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
  // Prefer cleanly above the head; if head touches top edge, place below chin/on chest (never over eyes/face!)
  let ly = headTopPx - lh - gap
  if (ly < gap) {
    const chestY = y1 + bh * 0.62
    ly = chestY + lh <= imgH - gap ? chestY : gap
  }
  lx = Math.min(Math.max(gap, lx), Math.max(gap, imgW - lw - gap))
  ly = Math.min(Math.max(gap, ly), Math.max(gap, imgH - lh - gap))

  return {
    id: `tag_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    text,
    x: lx / imgW,
    y: ly / imgH,
    w: lw / imgW,
    h: lh / imgH,
    color,
    matchInfo,
  }
}

function resolveTagOverlaps(items: NameTagItem[]): NameTagItem[] {
  if (items.length <= 1) return items
  const res = items.map((t) => ({ ...t }))
  const padX = 0.004
  const padY = 0.004
  // Sort by y ascending so upper/rear tags stagger cleanly upward before lower/front tags
  const order = res.map((_, i) => i).sort((a, b) => res[a].y - res[b].y || res[a].x - res[b].x)
  for (let pass = 0; pass < 14; pass++) {
    let moved = false
    for (let oi = 0; oi < order.length; oi++) {
      for (let oj = oi + 1; oj < order.length; oj++) {
        const a = res[order[oi]]
        const b = res[order[oj]]
        const ox = Math.min(a.x + a.w + padX, b.x + b.w + padX) - Math.max(a.x, b.x)
        const oy = Math.min(a.y + a.h + padY, b.y + b.h + padY) - Math.max(a.y, b.y)
        if (ox > 0 && oy > 0) {
          // Prefer lifting the higher (rear) tag upward so it stays above its own head without covering the front person
          const liftY = a.y - oy
          if (liftY >= 0.006) {
            a.y = liftY
          } else {
            // Near top edge: gently separate horizontally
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
  return res
}

export function FrameLabelerModal({
  open,
  onClose,
  frameDataUrl,
  timestampSec,
  fps = 24,
  videoDuration = 0,
  seekingFrame = false,
  onSeekFrame,
  shotOrderIndex,
  shotPrompt,
  episodeNumber,
  characters,
  onSave,
}: FrameLabelerModalProps) {
  const { notify } = useStudio()
  const stageRef = useRef<HTMLDivElement | null>(null)
  const [imgDims, setImgDims] = useState<{ w: number; h: number }>({ w: 720, h: 1280 })
  const [stageSize, setStageSize] = useState<{ w: number; h: number }>({ w: 360, h: 640 })
  const [tags, setTags] = useState<NameTagItem[]>([])
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [detecting, setDetecting] = useState(false)
  const [statusMsg, setStatusMsg] = useState('')
  const [globalScale, setGlobalScale] = useState(1)
  const [bindToNext, setBindToNext] = useState(true)
  const [setAsNextFirst, setSetAsNextFirst] = useState(false)
  const [saving, setSaving] = useState(false)
  const [customImageUrl, setCustomImageUrl] = useState<string | null>(null)
  const [customImageName, setCustomImageName] = useState('')
  const [enhancedImageUrl, setEnhancedImageUrl] = useState<string | null>(null)
  const [enhancedMeta, setEnhancedMeta] = useState('')
  const [enhancing, setEnhancing] = useState(false)
  const [showCompareLightbox, setShowCompareLightbox] = useState(false)
  const [showAllQuickNames, setShowAllQuickNames] = useState(false)
  const [dragOver, setDragOver] = useState(false)
  const customFileInputRef = useRef<HTMLInputElement | null>(null)
  const imgClickTimerRef = useRef<number | null>(null)
  // Always keep clean untagged original image separate from AI-enhanced image
  const cleanBaseImageUrl = customImageUrl || frameDataUrl
  const effectiveFrameUrl = enhancedImageUrl || cleanBaseImageUrl

  // Drag / Resize state
  const dragRef = useRef<{
    id: string
    mode: 'move' | 'resize'
    startX: number
    startY: number
    origX: number
    origY: number
    origW: number
    origH: number
  } | null>(null)

  // Extract exact characters referenced in current shot prompt ([[asset:id|name]] or text mention)
  const promptReferencedChars = useMemo(() => {
    const matched: Asset[] = []
    const seenIds = new Set<string>()
    const charById = new Map<string, Asset>()
    for (const c of characters) charById.set(c.id, c)

    // 1. Exact inline [[asset:<id>|<name>]] chip tokens (highest precision!)
    const tokenRe = /\[\[asset:([^|\]]+)\|([^\]]+)\]\]/g
    let m
    while ((m = tokenRe.exec(shotPrompt || ''))) {
      const aid = m[1]
      const c = charById.get(aid)
      if (c && !seenIds.has(c.id)) {
        seenIds.add(c.id)
        matched.push(c)
      }
    }

    // 2. Fallback plain-text character name mentions in prompt (if no chip matched for that char)
    const plainText = (shotPrompt || '').replace(/\[\[asset:[^|\]]+\|([^\]]+)\]\]/g, '$1')
    for (const c of characters) {
      if (seenIds.has(c.id) || !c.image_url) continue
      const clean = cleanCharDisplayName(c.name)
      if (clean.length >= 2 && plainText.includes(clean)) {
        // Avoid duplicating a clean name already matched by an exact chip
        if (!matched.some((ex) => cleanCharDisplayName(ex.name) === clean)) {
          seenIds.add(c.id)
          matched.push(c)
        }
      }
    }
    return matched
  }, [shotPrompt, characters])

  // Quick-fill character chips: STRICTLY current shot + current episode characters by default
  const { episodeQuickNames, allQuickNames } = useMemo(() => {
    const epNames: string[] = []
    const allNames: string[] = []
    const pushUnique = (arr: string[], raw: string) => {
      const clean = cleanCharDisplayName(raw.trim())
      if (clean && !arr.includes(clean)) arr.push(clean)
    }
    for (const c of promptReferencedChars) {
      pushUnique(epNames, c.name)
      pushUnique(allNames, c.name)
    }
    for (const c of characters) {
      if (!episodeNumber || c.episode_tags.includes(episodeNumber)) {
        pushUnique(epNames, c.name)
      }
      pushUnique(allNames, c.name)
    }
    return {
      episodeQuickNames: epNames.length > 0 ? epNames : allNames,
      allQuickNames: allNames,
    }
  }, [promptReferencedChars, characters, episodeNumber])

  const quickNames = showAllQuickNames ? allQuickNames : episodeQuickNames
  const hasMoreQuickNames = allQuickNames.length > episodeQuickNames.length

  const runAutoDetect = async (dataUrl: string) => {
    setDetecting(true)
    setStatusMsg('正在加载本地离线 YOLOv8n + 多角度人脸与穿搭比对引擎...')
    try {
      const engine = await ensureVisionEngine()
      setStatusMsg('步骤 1/2：正在高精度识别画面前景人数与位置...')
      const detRes = await engine.detectPersonsLocal(dataUrl, 0.26, { multiScale: true })
      const imgW = detRes.imgWidth || 720
      const imgH = detRes.imgHeight || 1280
      setImgDims({ w: imgW, h: imgH })

      let finalDets = detRes.detections || []
      let matches: Array<{
        name?: string | null
        score?: number
        faceSim?: number
        clothSim?: number
        method?: string
        faceBox?: { x: number; y: number; w: number; h: number; hairCenterX?: number; hairTopY?: number } | null
      }> = []

      // Build STRICT Episode Candidate Pool:
      // 1. Include ALL character assets belonging to the current episode (plus any explicitly referenced in shotPrompt).
      // 2. Keep ALL distinct outfit images per character so multi-outfit characters match the right costume.
      // 3. Tag shot-prompt characters with inShotPrompt: true for gentle tie-breaking without blocking other episode characters.
      const promptRefIds = new Set(promptReferencedChars.map((c) => c.id))
      const promptRefCleanNames = new Set(
        promptReferencedChars.map((c) => cleanCharDisplayName(c.name)).filter(Boolean),
      )

      const buildRefPool = (list: Asset[]) => {
        const out: Array<{
          name: string
          imageUrl: string
          isGroup: boolean
          inShotPrompt: boolean
        }> = []
        const seenUrls = new Set<string>()
        for (const c of list) {
          if (!c.image_url || seenUrls.has(c.image_url)) continue
          const clean = cleanCharDisplayName(c.name)
          if (!clean) continue
          seenUrls.add(c.image_url)
          out.push({
            name: clean,
            imageUrl: c.image_url,
            isGroup: isGroupCharacterAsset(c.name),
            inShotPrompt: promptRefIds.has(c.id) || promptRefCleanNames.has(clean),
          })
        }
        return out
      }

      const sortNonMockFirst = (list: Asset[]) =>
        [...list].sort((a, b) => {
          const aMock = (a.image_url || '').includes('ast_') && (a.image_url || '').endsWith('_v1.png') ? 1 : 0
          const bMock = (b.image_url || '').includes('ast_') && (b.image_url || '').endsWith('_v1.png') ? 1 : 0
          return aMock - bMock
        })

      const epChars = episodeNumber
        ? characters.filter((c) => c.image_url && c.episode_tags.includes(episodeNumber))
        : characters.filter((c) => c.image_url)

      // Combine: shot-prompt chars first + all current-episode character assets (strictly scoped to current episode!)
      let combinedAssets: Asset[] = [...promptReferencedChars, ...sortNonMockFirst(epChars)]
      if (combinedAssets.length === 0) {
        // Only fallback to full project characters if this episode has 0 tagged character images
        combinedAssets = sortNonMockFirst(characters.filter((c) => c.image_url))
      }
      const refs = buildRefPool(combinedAssets)

      if (finalDets.length > 0 && refs.length > 0) {
        const uniqueDisplayNames = Array.from(new Set(refs.map((r) => r.name)))
        setStatusMsg(
          `步骤 2/2：检出 ${finalDets.length} 人，正在比对本集 ${uniqueDisplayNames.length} 位资产人物（${uniqueDisplayNames.slice(0, 6).join('、')}${uniqueDisplayNames.length > 6 ? '等' : ''}）...`,
        )
        try {
          const cleanPromptForSpatial = (shotPrompt || '').replace(
            /\[\[asset:[^|\]]+\|([^\]]+)\]\]/g,
            (_, raw) => cleanCharDisplayName(raw),
          )
          const spatialPriors = buildSpatialPriorMatrix(finalDets, refs, cleanPromptForSpatial)
          const matchRes: any = await engine.matchCharactersLocal({
            imageDataUrl: dataUrl,
            detections: finalDets,
            references: refs,
            spatialPriors,
            promptText: cleanPromptForSpatial,
          })
          if (matchRes?.ok) {
            if (Array.isArray(matchRes.detections) && matchRes.detections.length > 0) {
              finalDets = matchRes.detections
            }
            matches = matchRes.matches || []
          }
        } catch (err) {
          console.warn('Face match fallback:', err)
        }
      }

      // Reuse a consistent color for identical group names (e.g. multiple 黑衣保镖)
      const nameColorMap = new Map<string, string>()
      let colorCursor = 0
      const rawTags: NameTagItem[] = finalDets.map((box, idx) => {
        const m = matches[idx]
        const name = m?.name || `人物${idx + 1}`
        const info = m?.name
          ? `${m.method === 'face' ? '人脸+穿搭' : '穿搭匹配'} ${Math.round((m.score || 0) * 100)}%`
          : '待命名'
        let tagColor = nameColorMap.get(name)
        if (!tagColor) {
          tagColor = LABEL_COLORS[colorCursor % LABEL_COLORS.length]
          colorCursor += 1
          if (m?.name) nameColorMap.set(name, tagColor)
        }
        return suggestTagBox(box, name, imgW, imgH, tagColor, info, m?.faceBox || null)
      })
      const nextTags = resolveTagOverlaps(rawTags)

      setTags(nextTags)
      setSelectedId(nextTags[0]?.id || null)
      setGlobalScale(1)
      const matchedCnt = matches.filter((m) => Boolean(m?.name)).length
      setStatusMsg(
        nextTags.length > 0
          ? `识别完成：检出 ${nextTags.length} 人（已比对命中 ${matchedCnt} 人，可拖拽、缩放、双击改名）`
          : '未检出清晰人物，可双击画面任意位置手动添加名字标签',
      )
    } catch (err: any) {
      setStatusMsg(`识别异常：${err.message || err}`)
      notify(err.message || '离线人物识别失败', 'error')
    } finally {
      setDetecting(false)
    }
  }

  const autoDetectedSessionRef = useRef(false)
  const frameStepSec = 1 / Math.max(1, fps || 24)

  const handleStepFrame = (deltaSec: number) => {
    if (!onSeekFrame || seekingFrame || enhancing) return
    const upper = videoDuration > 0 ? Math.max(0, videoDuration - frameStepSec) : timestampSec + Math.abs(deltaSec)
    const nextTs = Math.max(0, Math.min(upper, timestampSec + deltaSec))
    setEnhancedImageUrl(null)
    setEnhancedMeta('')
    onSeekFrame(nextTs)
  }

  const handleAiHdEnhance = async () => {
    if (!cleanBaseImageUrl || enhancing || seekingFrame) return
    setEnhancing(true)
    setStatusMsg('正在提交无标签原图至高清增强生图模型，请稍候（默认模型失败将自动切备选）...')
    try {
      // CRITICAL: ALWAYS submit cleanBaseImageUrl (pure untagged original image, never tagged composite!)
      const res = await api.hdEnhanceImage({
        image_data_url: cleanBaseImageUrl,
      })
      setEnhancedImageUrl(res.image_data_url)
      setEnhancedMeta(`${res.model_used} · ${res.width}×${res.height}`)
      setImgDims({ w: res.width, h: res.height })
      setTags([])
      setSelectedId(null)
      setEditingId(null)
      if (res.used_fallback) {
        notify(
          `默认模型失败，已自动切换备选模型「${res.model_used}」完成高清增强，正在重新识别标人…`,
          'info',
        )
      } else {
        notify(
          `高清增强完成（${res.model_used} · ${res.width}×${res.height}），正在重新识别人物打标…`,
          'success',
        )
      }
      await runAutoDetect(res.image_data_url)
    } catch (e: any) {
      const msg = e?.message || 'AI 高清增强失败'
      setStatusMsg(`高清增强失败：${msg}`)
      notify(msg, 'error')
    } finally {
      setEnhancing(false)
    }
  }

  const handleRestoreOriginalBeforeEnhance = () => {
    setEnhancedImageUrl(null)
    setEnhancedMeta('')
    if (cleanBaseImageUrl) {
      setTags([])
      setSelectedId(null)
      setEditingId(null)
      runAutoDetect(cleanBaseImageUrl)
    }
  }

  const handleCustomImageFile = (file: File | null | undefined) => {
    if (!file) return
    if (!file.type.startsWith('image/')) {
      notify('请选择图片文件（PNG / JPG / WebP 等）', 'error')
      return
    }
    const stem = file.name.replace(/\.[^.]+$/, '').trim() || '自定义站位图'
    const reader = new FileReader()
    reader.onload = () => {
      const dataUrl = String(reader.result || '')
      if (!dataUrl) {
        notify('读取自定义图片失败', 'error')
        return
      }
      setEnhancedImageUrl(null)
      setEnhancedMeta('')
      setCustomImageUrl(dataUrl)
      setCustomImageName(stem)
      setTags([])
      setSelectedId(null)
      setEditingId(null)
      runAutoDetect(dataUrl)
    }
    reader.onerror = () => notify('读取自定义图片失败', 'error')
    reader.readAsDataURL(file)
  }

  const handleRestoreVideoFrame = () => {
    setEnhancedImageUrl(null)
    setEnhancedMeta('')
    setCustomImageUrl(null)
    setCustomImageName('')
    if (frameDataUrl) {
      setTags([])
      setSelectedId(null)
      setEditingId(null)
      runAutoDetect(frameDataUrl)
    }
  }

  useEffect(() => {
    if (!open) {
      autoDetectedSessionRef.current = false
      setCustomImageUrl(null)
      setCustomImageName('')
      setEnhancedImageUrl(null)
      setEnhancedMeta('')
      setEnhancing(false)
      setShowCompareLightbox(false)
      setShowAllQuickNames(false)
      setDragOver(false)
      return
    }
    if (frameDataUrl && !autoDetectedSessionRef.current && !customImageUrl) {
      autoDetectedSessionRef.current = true
      setTags([])
      setSelectedId(null)
      setEditingId(null)
      runAutoDetect(frameDataUrl)
    }
  }, [open, frameDataUrl])

  useEffect(() => {
    if (!open) return
    const onPaste = (e: ClipboardEvent) => {
      const files = extractClipboardImageFiles(e)
      if (files.length === 0) return
      e.preventDefault()
      handleCustomImageFile(files[0])
    }
    window.addEventListener('paste', onPaste)
    return () => window.removeEventListener('paste', onPaste)
  }, [open])

  useEffect(() => {
    if (!open) return
    const onDeleteKey = (e: KeyboardEvent) => {
      if (e.key !== 'Delete' && e.key !== 'Backspace') return
      if (!selectedId || editingId) return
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
      e.preventDefault()
      setTags((prev) => {
        const idx = prev.findIndex((x) => x.id === selectedId)
        if (idx < 0) return prev
        const next = prev.filter((x) => x.id !== selectedId)
        const nextSel = next[Math.min(idx, next.length - 1)]?.id || null
        setSelectedId(nextSel)
        return next
      })
    }
    window.addEventListener('keydown', onDeleteKey)
    return () => window.removeEventListener('keydown', onDeleteKey)
  }, [open, selectedId, editingId])

  useEffect(() => {
    if (!open || !onSeekFrame || customImageUrl) return
    const onKey = (e: KeyboardEvent) => {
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
      if (e.key === 'ArrowLeft') {
        e.preventDefault()
        handleStepFrame(e.shiftKey ? -0.5 : -frameStepSec)
      } else if (e.key === 'ArrowRight') {
        e.preventDefault()
        handleStepFrame(e.shiftKey ? 0.5 : frameStepSec)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onSeekFrame, seekingFrame, timestampSec, frameStepSec, videoDuration])

  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      const d = dragRef.current
      const stage = stageRef.current
      if (!d || !stage) return
      const rect = stage.getBoundingClientRect()
      const dx = (e.clientX - d.startX) / rect.width
      const dy = (e.clientY - d.startY) / rect.height
      setTags((prev) =>
        prev.map((t) => {
          if (t.id !== d.id) return t
          if (d.mode === 'move') {
            return {
              ...t,
              x: Math.min(Math.max(0, d.origX + dx), Math.max(0, 1 - t.w)),
              y: Math.min(Math.max(0, d.origY + dy), Math.max(0, 1 - t.h)),
            }
          }
          const scaleFactor = Math.max(0.45, Math.min(2.6, 1 + dx / Math.max(0.05, d.origW)))
          const nw = Math.min(0.65, Math.max(0.05, d.origW * scaleFactor))
          const nh = Math.min(0.25, Math.max(0.025, d.origH * scaleFactor))
          return { ...t, w: nw, h: nh }
        }),
      )
    }
    const onUp = () => {
      dragRef.current = null
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    return () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
  }, [])

  useEffect(() => {
    const el = stageRef.current
    if (!open || !el) return
    const update = () => {
      const rect = el.getBoundingClientRect()
      if (rect.width > 10 && rect.height > 10) {
        setStageSize({ w: rect.width, h: rect.height })
      }
    }
    update()
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [open, frameDataUrl])

  const renameTagTight = (id: string, nextText: string) => {
    setTags((prev) =>
      prev.map((t) => {
        if (t.id !== id) return t
        const tight = computeTightBoxNorm(nextText, t.h, imgDims.w, imgDims.h)
        const cx = t.x + t.w / 2
        const nx = Math.min(Math.max(0.005, cx - tight.w / 2), Math.max(0.005, 1 - tight.w - 0.005))
        return { ...t, text: nextText, x: nx, w: tight.w }
      }),
    )
  }

  const addManualTagAt = (nx: number, ny: number, labelText?: string) => {
    const idx = tags.length
    const text = labelText || `人物${idx + 1}`
    const { w, h } = computeTightBoxNorm(text, 0.022, imgDims.w, imgDims.h)
    const item: NameTagItem = {
      id: `tag_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      text,
      x: Math.min(Math.max(0.01, nx - w / 2), 1 - w - 0.01),
      y: Math.min(Math.max(0.01, ny - h / 2), 1 - h - 0.01),
      w,
      h,
      color: LABEL_COLORS[idx % LABEL_COLORS.length],
      matchInfo: '手动添加',
    }
    setTags((prev) => [...prev, item])
    setSelectedId(item.id)
  }

  const compositeFullResCanvas = async (): Promise<HTMLCanvasElement> => {
    if (!effectiveFrameUrl) throw new Error('无帧画面数据')
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const i = new Image()
      i.onload = () => resolve(i)
      i.onerror = () => reject(new Error('无法解码帧图片'))
      i.src = effectiveFrameUrl
    })
    const w = img.naturalWidth || imgDims.w
    const h = img.naturalHeight || imgDims.h
    const canvas = document.createElement('canvas')
    canvas.width = w
    canvas.height = h
    const ctx = canvas.getContext('2d')!
    ctx.drawImage(img, 0, 0, w, h)

    for (const tag of tags) {
      const text = tag.text.trim()
      if (!text) continue
      const bw = Math.max(12, tag.w * w * globalScale)
      const bh = Math.max(12, tag.h * h * globalScale)
      const cx = (tag.x + tag.w / 2) * w
      const cy = (tag.y + tag.h / 2) * h
      const x1 = Math.max(0, Math.min(w - bw, cx - bw / 2))
      const y1 = Math.max(0, Math.min(h - bh, cy - bh / 2))
      const radius = Math.max(2, Math.min(6, Math.round(bh * 0.12)))

      ctx.save()
      ctx.fillStyle = tag.color
      ctx.beginPath()
      ctx.roundRect(x1, y1, bw, bh, radius)
      ctx.fill()

      // Tight-fitting crisp font matching the colored rectangle background
      const padX = Math.max(2, Math.round(bh * 0.08))
      const innerW = Math.max(8, bw - padX * 2)
      let fontSize = Math.max(10, Math.floor(bh * 0.84))
      ctx.font = `700 ${fontSize}px ${TAG_FONT_STACK}`
      while (fontSize > 8 && ctx.measureText(text).width > innerW) {
        fontSize -= 1
        ctx.font = `700 ${fontSize}px ${TAG_FONT_STACK}`
      }
      ctx.fillStyle = contrastText(tag.color)
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.fillText(text, x1 + bw / 2, y1 + bh / 2 + Math.max(0.5, fontSize * 0.03))
      ctx.restore()
    }
    return canvas
  }

  const compositeFullResPng = async (): Promise<string> => {
    const canvas = await compositeFullResCanvas()
    return canvas.toDataURL('image/png')
  }

  const handleSaveToLibrary = async () => {
    setSaving(true)
    try {
      const canvasPromise = compositeFullResCanvas()

      // Trigger clipboard write synchronously within click gesture using Promise<Blob>
      let copyPromise: Promise<boolean> = Promise.resolve(false)
      if (navigator.clipboard && typeof ClipboardItem !== 'undefined') {
        const blobPromise = canvasPromise.then(
          (canvas) =>
            new Promise<Blob>((resolve, reject) => {
              canvas.toBlob(
                (b) => (b ? resolve(b) : reject(new Error('PNG 编码失败'))),
                'image/png',
              )
            }),
        )
        copyPromise = navigator.clipboard
          .write([new ClipboardItem({ 'image/png': blobPromise })])
          .then(() => true)
          .catch(() => false)
      }

      const canvas = await canvasPromise
      const pngDataUrl = canvas.toDataURL('image/png')
      const epPrefix = episodeNumber ? `EP${episodeNumber}-` : ''
      const nameTag = customImageUrl
        ? `${epPrefix}标人站位-${customImageName || `片段${shotOrderIndex}`}`
        : `${epPrefix}标人站位-片段${shotOrderIndex}（${timestampSec.toFixed(1)}s）`

      const [copied] = await Promise.all([
        copyPromise,
        onSave({
          image_data_url: pngDataUrl,
          name: nameTag,
          bind_to_next_shot: bindToNext,
          set_as_next_first_frame: setAsNextFirst,
        }),
      ])
      if (copied) {
        notify('合成图已复制到剪贴板，可直接 Ctrl+V 粘贴到聊天窗口', 'success')
      }
      onClose()
    } catch (e: any) {
      notify(e.message || '保存失败', 'error')
    } finally {
      setSaving(false)
    }
  }

  const handleDownloadLocal = async () => {
    try {
      const pngDataUrl = await compositeFullResPng()
      const a = document.createElement('a')
      a.href = pngDataUrl
      const epPrefix = episodeNumber ? `EP${episodeNumber}-` : ''
      a.download = customImageUrl
        ? `${epPrefix}标人站位-${customImageName || `片段${shotOrderIndex}`}.png`
        : `${epPrefix}标人站位-片段${shotOrderIndex}（${timestampSec.toFixed(1)}s）.png`
      a.click()
      notify('已下载高清标人 PNG', 'success')
    } catch (e: any) {
      notify(e.message, 'error')
    }
  }

  const selectedTag = tags.find((t) => t.id === selectedId) || null
  const splitDockPct = useSplitCanvasDockPct()
  const dragFrameName = (() => {
    const epPrefix = episodeNumber ? `EP${episodeNumber}-` : ''
    return customImageUrl
      ? `${epPrefix}截帧-${customImageName || `片段${shotOrderIndex}`}`
      : `${epPrefix}截帧-片段${shotOrderIndex}（${timestampSec.toFixed(1)}s）`
  })()

  const handleDragFrameToCanvas = (e: React.DragEvent) => {
    if (!effectiveFrameUrl) return
    e.stopPropagation()
    startAssetDrag(e, {
      kind: 'image',
      name: dragFrameName,
      mediaUrl: effectiveFrameUrl,
    })
  }

  const handleDropIntoFrameLabeler = async (e: React.DragEvent) => {
    e.preventDefault()
    setDragOver(false)
    // Ignore self-drags initiated from the frame image heading out to the canvas
    if (isAssetDragEvent(e)) return
    if (isCanvasNodeDragEvent(e)) {
      const payload = readCanvasNodeDragPayload(e)
      if (payload && payload.kind === 'image' && payload.mediaUrl) {
        try {
          const resp = await fetch(payload.mediaUrl)
          const blob = await resp.blob()
          const ext = (blob.type || 'image/png').includes('jpeg') ? 'jpg' : 'png'
          const safeName = (payload.name || '画布图片').replace(/[\\/:*?"<>|]/g, '_')
          const file = new File([blob], `${safeName}.${ext}`, { type: blob.type || 'image/png' })
          handleCustomImageFile(file)
        } catch (err: any) {
          notify(err?.message || '从画布载入图片失败', 'error')
        }
      }
      return
    }
    const f = e.dataTransfer.files?.[0]
    if (f) handleCustomImageFile(f)
  }

  return (
    <>
    <Modal
      open={open}
      onClose={onClose}
      title={
        customImageUrl
          ? `截帧自动标人 · 自定义站位图（${customImageName}）`
          : `截帧自动标人 · 片段 #${shotOrderIndex} (${timestampSec.toFixed(1)}s)`
      }
      subtitle="纯本地离线 YOLOv8n + 人脸比对自动打名，支持上传/拖拽/粘贴自定义站位图，供下镜多人站位参考"
      maxWidthClass="max-w-6xl"
      footer={
        <>
          <div className="flex flex-wrap items-center gap-4 text-xs text-[var(--text-secondary)]">
            <label className="inline-flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={bindToNext}
                onChange={(e) => setBindToNext(e.target.checked)}
                className="rounded accent-[var(--accent)]"
              />
              同步挂入下一镜参考资产
            </label>
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={handleDownloadLocal}
              disabled={!effectiveFrameUrl}
              className="studio-btn text-xs disabled:opacity-50"
            >
              <Download className="h-3.5 w-3.5" /> 下载 PNG
            </button>
            <button
              onClick={handleSaveToLibrary}
              disabled={saving || detecting || !effectiveFrameUrl}
              className="studio-btn-primary text-xs px-4"
            >
              <Save className="h-3.5 w-3.5" />
              {saving ? '合成保存中...' : '上传「截帧」并复制'}
            </button>
          </div>
        </>
      }
    >
      <div className="flex flex-col gap-4 lg:flex-row lg:h-[68vh] lg:max-h-[720px] min-h-[540px]">
        {/* Left Interactive Annotated Frame Canvas */}
        <div className="flex flex-1 flex-col gap-2.5 min-w-0">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--text-secondary)]">
            <span className="inline-flex items-center gap-2 min-w-0">
              {(detecting || seekingFrame) && (
                <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--accent)]" />
              )}
              <span className="truncate">{seekingFrame ? '正在从原视频无损解码目标帧...' : statusMsg || '就绪'}</span>
            </span>
            <div className="flex flex-wrap items-center gap-1.5 shrink-0">
              {customImageUrl ? (
                <div className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent-soft)] px-2.5 py-1 text-[11px] font-medium text-[var(--accent-text)]">
                  <span className="max-w-[160px] truncate">自定义图 · {customImageName}</span>
                  {imgDims.w > 0 && imgDims.h > 0 && (
                    <span className="font-mono opacity-80">
                      {imgDims.w}×{imgDims.h}
                    </span>
                  )}
                  {frameDataUrl && (
                    <button
                      type="button"
                      onClick={handleRestoreVideoFrame}
                      className="ml-1 inline-flex items-center gap-0.5 rounded-lg bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10.5px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition cursor-pointer"
                      title="切回原视频截帧"
                    >
                      <RotateCcw className="h-2.5 w-2.5" /> 恢复视频帧
                    </button>
                  )}
                </div>
              ) : (
                <>
                  {onSeekFrame && (
                    <div className="inline-flex items-center gap-0.5 rounded-xl bg-[var(--bg-subtle)] p-0.5 border border-[var(--hairline)]">
                      <button
                        type="button"
                        disabled={seekingFrame || timestampSec <= 0.005}
                        onClick={() => handleStepFrame(-0.5)}
                        className="rounded-lg px-1.5 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)] disabled:opacity-35 transition cursor-pointer inline-flex items-center gap-0.5"
                        title="后退 0.5 秒 (Shift + ←)"
                      >
                        <ChevronsLeft className="h-3 w-3" /> 0.5s
                      </button>
                      <button
                        type="button"
                        disabled={seekingFrame || timestampSec <= 0.005}
                        onClick={() => handleStepFrame(-frameStepSec)}
                        className="rounded-lg px-1.5 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)] disabled:opacity-35 transition cursor-pointer inline-flex items-center gap-0.5"
                        title="上一帧 (← 键，避开运动模糊)"
                      >
                        <ChevronLeft className="h-3 w-3" /> 上一帧
                      </button>
                      <span
                        className="px-2 font-mono text-[11px] font-semibold text-[var(--text-primary)]"
                        title="原视频 FFmpeg 无损 PNG 解码尺寸"
                      >
                        {timestampSec.toFixed(2)}s
                        {imgDims.w > 0 && imgDims.h > 0 ? ` · ${imgDims.w}×${imgDims.h}` : ''}
                      </span>
                      <button
                        type="button"
                        disabled={seekingFrame || (videoDuration > 0 && timestampSec >= videoDuration - frameStepSec - 0.005)}
                        onClick={() => handleStepFrame(frameStepSec)}
                        className="rounded-lg px-1.5 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)] disabled:opacity-35 transition cursor-pointer inline-flex items-center gap-0.5"
                        title="下一帧 (→ 键，避开运动模糊)"
                      >
                        下一帧 <ChevronRight className="h-3 w-3" />
                      </button>
                      <button
                        type="button"
                        disabled={seekingFrame || (videoDuration > 0 && timestampSec >= videoDuration - frameStepSec - 0.005)}
                        onClick={() => handleStepFrame(0.5)}
                        className="rounded-lg px-1.5 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)] disabled:opacity-35 transition cursor-pointer inline-flex items-center gap-0.5"
                        title="前进 0.5 秒 (Shift + →)"
                      >
                        0.5s <ChevronsRight className="h-3 w-3" />
                      </button>
                    </div>
                  )}
                </>
              )}
              <button
                type="button"
                disabled={enhancing || seekingFrame || !cleanBaseImageUrl}
                onClick={handleAiHdEnhance}
                className={`inline-flex items-center gap-1 rounded-xl px-2.5 py-1 text-[11px] font-medium transition cursor-pointer disabled:opacity-50 ${
                  enhancedImageUrl
                    ? 'bg-[var(--accent-soft)] text-[var(--accent-text)] ring-1 ring-[var(--accent)]/35'
                    : 'studio-btn text-[var(--accent-text)]'
                }`}
                title="使用「配置 → 高清增强」设定的生图模型重绘无标签原图（失败自动切换备选），高清完成后自动重新识别贴标签"
              >
                {enhancing ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <Sparkles className="h-3 w-3" />
                )}
                {enhancing ? '高清增强中…' : '高清增强'}
              </button>
              {enhancedImageUrl && !enhancing && (
                <>
                  <button
                    type="button"
                    onClick={() => setShowCompareLightbox(true)}
                    className="inline-flex items-center gap-1 rounded-xl bg-indigo-500/15 px-2.5 py-1 text-[11px] font-semibold text-[var(--accent-text)] hover:bg-indigo-500/25 transition cursor-pointer"
                    title="打开原图与高清增强后图片 1:1 并排/卷帘同步放大对比"
                  >
                    <Columns2 className="h-3 w-3" /> 1:1 对比
                  </button>
                  <button
                    type="button"
                    onClick={handleRestoreOriginalBeforeEnhance}
                    className="studio-btn text-[11px] py-1 px-2 text-[var(--text-secondary)] cursor-pointer"
                    title={`当前为高清图（${enhancedMeta}），点击恢复原图`}
                  >
                    <RotateCcw className="h-3 w-3" /> 原图
                  </button>
                </>
              )}
              <button
                type="button"
                disabled={detecting || seekingFrame || enhancing}
                onClick={() => customFileInputRef.current?.click()}
                className="studio-btn text-[11px] py-1 px-2.5 text-[var(--accent-text)] cursor-pointer disabled:opacity-50"
                title="上传自己做好的站位图（也支持直接拖拽图片到画面或 Ctrl+V 粘贴），自动识别打姓名标签"
              >
                <Upload className="h-3 w-3" /> 上传自定义图
              </button>
              <input
                ref={customFileInputRef}
                type="file"
                accept="image/*"
                className="hidden"
                onChange={(e) => {
                  handleCustomImageFile(e.target.files?.[0])
                  e.target.value = ''
                }}
              />
              <button
                onClick={() => effectiveFrameUrl && runAutoDetect(effectiveFrameUrl)}
                disabled={detecting || seekingFrame || enhancing || !effectiveFrameUrl}
                className="studio-btn text-[11px] py-1 px-2.5"
              >
                <RefreshCw className="h-3 w-3" /> 重新识别
              </button>
            </div>
          </div>

          <div
            onDragOver={(e) => {
              if (isAssetDragEvent(e)) return
              e.preventDefault()
              if (!dragOver) setDragOver(true)
            }}
            onDragLeave={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                setDragOver(false)
              }
            }}
            onDrop={handleDropIntoFrameLabeler}
            className={`relative flex flex-1 items-center justify-center rounded-2xl p-3 overflow-hidden transition ${
              dragOver ? 'ring-2 ring-[var(--accent)]' : ''
            }`}
            style={{ backgroundColor: 'var(--bg-media)' }}
          >
            {dragOver && (
              <div className="pointer-events-none absolute inset-0 z-20 flex flex-col items-center justify-center gap-2 bg-[var(--accent)]/15 backdrop-blur-[2px]">
                <div className="rounded-2xl bg-[var(--bg-elevated)] px-5 py-3 text-xs font-semibold text-[var(--accent-text)] shadow-lg inline-flex items-center gap-2">
                  <Upload className="h-4 w-4" /> 松手载入图片并自动打名
                </div>
              </div>
            )}
            {enhancing && (
              <div className="absolute inset-0 z-30 flex flex-col items-center justify-center gap-2 bg-black/45 backdrop-blur-[2px]">
                <div className="rounded-2xl bg-[var(--bg-elevated)] px-5 py-3.5 text-xs font-semibold text-[var(--text-primary)] shadow-xl inline-flex items-center gap-2.5 border border-[var(--hairline)]">
                  <Loader2 className="h-4 w-4 animate-spin text-[var(--accent)]" />
                  <span>AI 高清增强重绘中（提交无标签原图），完成后自动重新识别标人…</span>
                </div>
              </div>
            )}
            {effectiveFrameUrl && (
              <div
                ref={stageRef}
                onClick={(e) => {
                  if (e.target !== e.currentTarget && (e.target as HTMLElement).tagName !== 'IMG') {
                    return
                  }
                  if (imgClickTimerRef.current) window.clearTimeout(imgClickTimerRef.current)
                  imgClickTimerRef.current = window.setTimeout(() => {
                    imgClickTimerRef.current = null
                    setShowCompareLightbox(true)
                  }, 210)
                }}
                onDoubleClick={(e) => {
                  if (imgClickTimerRef.current) {
                    window.clearTimeout(imgClickTimerRef.current)
                    imgClickTimerRef.current = null
                  }
                  if (e.target !== e.currentTarget && (e.target as HTMLElement).tagName !== 'IMG') {
                    return
                  }
                  const rect = e.currentTarget.getBoundingClientRect()
                  addManualTagAt(
                    (e.clientX - rect.left) / rect.width,
                    (e.clientY - rect.top) / rect.height,
                  )
                }}
                className="group/frame relative inline-block max-h-[60vh] select-none overflow-hidden rounded-xl shadow-lg cursor-grab active:cursor-grabbing"
                title="按住图片可直接拖到右侧画布编辑 · 单击放大查看原图 · 双击添加手动姓名标签"
              >
                <img
                  src={effectiveFrameUrl}
                  alt="Captured frame"
                  draggable
                  onDragStart={handleDragFrameToCanvas}
                  onDragEnd={endAssetDrag}
                  onLoad={(e) => {
                    const nw = e.currentTarget.naturalWidth
                    const nh = e.currentTarget.naturalHeight
                    if (nw > 0 && nh > 0) setImgDims({ w: nw, h: nh })
                    requestAnimationFrame(() => {
                      const rect = stageRef.current?.getBoundingClientRect()
                      if (rect && rect.width > 10 && rect.height > 10) {
                        setStageSize({ w: rect.width, h: rect.height })
                      }
                    })
                  }}
                  className="block max-h-[60vh] max-w-full w-auto object-contain"
                />

                {/* Top-Left Drag-to-Canvas Handle Badge (Lossless Original Frame) */}
                {splitDockPct != null && (
                  <div
                    draggable
                    onDragStart={handleDragFrameToCanvas}
                    onDragEnd={endAssetDrag}
                    onMouseDown={(e) => e.stopPropagation()}
                    onClick={(e) => e.stopPropagation()}
                    className="absolute left-2 top-2 z-20 inline-flex items-center gap-1 rounded-lg bg-[var(--accent)]/90 px-2 py-1 text-[11px] font-medium text-white shadow-md backdrop-blur-sm transition hover:bg-[var(--accent)] cursor-grab active:cursor-grabbing"
                    title="按住此按钮或直接拖住截帧图片，拖到右侧画布中无损编辑（编辑完可再拖回此处标人）"
                  >
                    <MoveRight className="h-3.5 w-3.5" /> 拖到画布
                  </div>
                )}

                {/* Top-Right Quick Full-Res Viewer / 1:1 Compare Button */}
                <button
                  type="button"
                  onMouseDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation()
                    if (imgClickTimerRef.current) {
                      window.clearTimeout(imgClickTimerRef.current)
                      imgClickTimerRef.current = null
                    }
                    setShowCompareLightbox(true)
                  }}
                  className="absolute right-2 top-2 z-20 inline-flex items-center gap-1 rounded-lg bg-black/60 px-2 py-1 text-[11px] font-medium text-white backdrop-blur-sm opacity-85 transition hover:bg-black/80 hover:opacity-100 cursor-pointer"
                  title={
                    enhancedImageUrl
                      ? '放大查看并与原图进行 1:1 细节对比'
                      : '点击查看无损原图（支持放大缩小与拖动）'
                  }
                >
                  {enhancedImageUrl ? (
                    <>
                      <Columns2 className="h-3.5 w-3.5" /> 1:1 对比
                    </>
                  ) : (
                    <>
                      <ZoomIn className="h-3.5 w-3.5" /> 查看原图
                    </>
                  )}
                </button>

                {tags.map((tag) => {
                  const isSel = tag.id === selectedId
                  const isEdit = tag.id === editingId
                  const scaledW = tag.w * globalScale
                  const scaledH = tag.h * globalScale
                  const leftPct = (tag.x + tag.w / 2 - scaledW / 2) * 100
                  const topPct = (tag.y + tag.h / 2 - scaledH / 2) * 100
                  const boxPxW = Math.max(12, scaledW * stageSize.w)
                  const boxPxH = Math.max(12, scaledH * stageSize.h)
                  const padX = Math.max(2, Math.round(boxPxH * 0.08))
                  let liveFontPx = Math.max(9, Math.floor(boxPxH * 0.84))
                  const measuredW = measureTagTextPx(tag.text, liveFontPx)
                  if (measuredW > boxPxW - padX * 2) {
                    liveFontPx = Math.max(
                      8,
                      Math.floor(liveFontPx * ((boxPxW - padX * 2) / Math.max(1, measuredW))),
                    )
                  }
                  return (
                    <div
                      key={tag.id}
                      onMouseDown={(e) => {
                        if (isEdit) return
                        e.stopPropagation()
                        setSelectedId(tag.id)
                        dragRef.current = {
                          id: tag.id,
                          mode: 'move',
                          startX: e.clientX,
                          startY: e.clientY,
                          origX: tag.x,
                          origY: tag.y,
                          origW: tag.w,
                          origH: tag.h,
                        }
                      }}
                      onDoubleClick={(e) => {
                        e.stopPropagation()
                        setSelectedId(tag.id)
                        setEditingId(tag.id)
                      }}
                      onWheel={(e) => {
                        e.preventDefault()
                        e.stopPropagation()
                        const factor = e.deltaY < 0 ? 1.07 : 0.93
                        setTags((prev) =>
                          prev.map((t) =>
                            t.id === tag.id
                              ? {
                                  ...t,
                                  w: Math.min(0.65, Math.max(0.04, t.w * factor)),
                                  h: Math.min(0.25, Math.max(0.02, t.h * factor)),
                                }
                              : t,
                          ),
                        )
                      }}
                      style={{
                        left: `${leftPct}%`,
                        top: `${topPct}%`,
                        width: `${scaledW * 100}%`,
                        height: `${scaledH * 100}%`,
                        backgroundColor: tag.color,
                        color: contrastText(tag.color),
                        borderRadius: `${Math.max(2, Math.min(5, Math.round(boxPxH * 0.12)))}px`,
                        fontFamily: TAG_FONT_STACK,
                      }}
                      className={`absolute flex cursor-move items-center justify-center font-bold shadow-sm transition-shadow ${
                        isSel ? 'ring-2 ring-white z-20' : 'z-10'
                      }`}
                    >
                      {isEdit ? (
                        <input
                          autoFocus
                          value={tag.text}
                          onChange={(e) => renameTagTight(tag.id, e.target.value)}
                          onBlur={() => setEditingId(null)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === 'Escape') setEditingId(null)
                          }}
                          className="w-full bg-transparent text-center font-bold outline-none leading-none"
                          style={{
                            color: contrastText(tag.color),
                            fontSize: `${liveFontPx}px`,
                          }}
                        />
                      ) : (
                        <span
                          className="whitespace-nowrap leading-none"
                          style={{ fontSize: `${liveFontPx}px` }}
                        >
                          {tag.text}
                        </span>
                      )}

                      {isSel && !isEdit && (
                        <span
                          onMouseDown={(e) => {
                            e.stopPropagation()
                            dragRef.current = {
                              id: tag.id,
                              mode: 'resize',
                              startX: e.clientX,
                              startY: e.clientY,
                              origX: tag.x,
                              origY: tag.y,
                              origW: tag.w,
                              origH: tag.h,
                            }
                          }}
                          className="absolute -bottom-1.5 -right-1.5 h-3.5 w-3.5 cursor-nwse-resize rounded-full bg-white shadow ring-2 ring-slate-900"
                          title="拖动缩放大小"
                        />
                      )}
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        </div>

        {/* Right Controls: Quick Character Chips, Tag List & Colors */}
        <div
          className={`flex w-full shrink-0 flex-col gap-2.5 min-h-0 overflow-hidden ${
            splitDockPct != null ? 'lg:w-60 xl:w-72' : 'lg:w-80'
          }`}
        >
          {/* Quick Character Name Chips */}
          {quickNames.length > 0 && (
            <div className="card-subtle shrink-0 p-2.5 space-y-1.5">
              <div className="flex items-center justify-between gap-1.5 text-xs font-medium text-[var(--text-secondary)]">
                <span className="inline-flex items-center gap-1.5">
                  <Sparkles className="h-3.5 w-3.5 text-[var(--accent)]" />
                  {episodeNumber && !showAllQuickNames
                    ? `本集人物候选（第${episodeNumber}集）`
                    : '点击秒填选中标签名字'}
                </span>
                {hasMoreQuickNames && (
                  <button
                    type="button"
                    onClick={() => setShowAllQuickNames((v) => !v)}
                    className="text-[11px] font-medium text-[var(--accent-text)] hover:underline cursor-pointer shrink-0"
                  >
                    {showAllQuickNames ? '仅看本集' : `全部(${allQuickNames.length})`}
                  </button>
                )}
              </div>
              <div className="flex max-h-28 flex-wrap gap-1.5 overflow-y-auto pr-0.5">
                {quickNames.map((qn) => (
                  <button
                    key={qn}
                    type="button"
                    onClick={() => {
                      if (selectedId) {
                        renameTagTight(selectedId, qn)
                      } else {
                        addManualTagAt(0.5, 0.35, qn)
                      }
                    }}
                    className="pill-badge pill-accent hover:opacity-85 transition"
                  >
                    {qn}
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Global Tag Scale */}
          <div className="card-subtle shrink-0 p-2.5 space-y-1.5">
            <div className="flex items-center justify-between text-xs text-[var(--text-secondary)]">
              <span>整体标签大小</span>
              <span className="font-mono">{Math.round(globalScale * 100)}%</span>
            </div>
            <input
              type="range"
              min={0.4}
              max={1.8}
              step={0.05}
              value={globalScale}
              onChange={(e) => setGlobalScale(Number(e.target.value))}
              className="w-full accent-[var(--accent)]"
            />
          </div>

          {/* 12-Color Palette for Selected Tag */}
          {selectedTag && (
            <div className="card-subtle shrink-0 p-2.5 space-y-1.5">
              <div className="text-xs text-[var(--text-secondary)]">标签颜色</div>
              <div className="grid grid-cols-6 gap-1.5">
                {LABEL_COLORS.map((hex) => (
                  <button
                    key={hex}
                    type="button"
                    onClick={() =>
                      setTags((prev) =>
                        prev.map((t) => (t.id === selectedTag.id ? { ...t, color: hex } : t)),
                      )
                    }
                    style={{ backgroundColor: hex }}
                    className="flex h-5 w-full items-center justify-center rounded-md shadow-sm transition hover:scale-105"
                  >
                    {selectedTag.color === hex && <Check className="h-3 w-3 text-white" />}
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Detected Persons List — stretches to fill all remaining vertical space */}
          <div className="card-subtle flex flex-1 flex-col min-h-0 p-3 gap-2">
            <div className="flex shrink-0 items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <span className="text-xs font-semibold text-[var(--text-primary)]">
                  人物名单 · {tags.length}
                </span>
                <span className="text-[10px] text-[var(--text-muted)]">Delete 删选中</span>
              </div>
              <button
                type="button"
                onClick={() => addManualTagAt(0.5, 0.4)}
                className="inline-flex items-center gap-1 text-xs font-medium text-[var(--accent-text)] hover:underline"
              >
                <Plus className="h-3.5 w-3.5" /> 补加标签
              </button>
            </div>

            <div className="flex-1 min-h-0 space-y-1.5 overflow-y-auto pr-0.5">
              {tags.map((t) => (
                <div
                  key={t.id}
                  onClick={() => setSelectedId(t.id)}
                  className={`flex items-center gap-2 rounded-xl px-2.5 py-1.5 transition cursor-pointer ${
                    t.id === selectedId
                      ? 'bg-[var(--accent-soft)]'
                      : 'bg-[var(--bg-surface)] hover:bg-[var(--bg-hover)]'
                  }`}
                >
                  <span
                    className="h-3 w-3 shrink-0 rounded-full"
                    style={{ backgroundColor: t.color }}
                  />
                  <input
                    value={t.text}
                    onChange={(e) =>
                      setTags((prev) =>
                        prev.map((x) => (x.id === t.id ? { ...x, text: e.target.value } : x)),
                      )
                    }
                    className="min-w-0 flex-1 bg-transparent text-xs font-medium text-[var(--text-primary)] focus:outline-none"
                  />
                  {t.matchInfo && (
                    <span className="shrink-0 text-[10px] text-[var(--text-muted)]">
                      {t.matchInfo}
                    </span>
                  )}
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation()
                      setTags((prev) => prev.filter((x) => x.id !== t.id))
                      if (selectedId === t.id) setSelectedId(null)
                    }}
                    className="studio-icon-btn p-1 hover:text-[var(--danger)]"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
    </Modal>
    <FrameCompareLightbox
      open={showCompareLightbox}
      originalUrl={cleanBaseImageUrl}
      enhancedUrl={enhancedImageUrl}
      enhancedMeta={enhancedMeta}
      title={
        enhancedImageUrl
          ? `片段 #${shotOrderIndex} · 原图 vs 高清增强 1:1 对比`
          : `片段 #${shotOrderIndex} · 查看无损原图`
      }
      onClose={() => setShowCompareLightbox(false)}
    />
    </>
  )
}
