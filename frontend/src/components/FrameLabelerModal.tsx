import {
  Check,
  Download,
  Loader2,
  Plus,
  RefreshCw,
  Save,
  Sparkles,
  Trash2,
} from 'lucide-react'
import React, { useEffect, useMemo, useRef, useState } from 'react'
import { useStudio } from '../context/StudioContext'
import type { Asset } from '../types'
import { ensureVisionEngine } from '../utils/visionEngine'
import { Modal } from './OverlayPrimitives'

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
  // Strip naming prefixes like "人物_林晚_黑白女仆装_第1集" -> "林晚", "伊森·总裁西装" -> "伊森"
  const m = rawName.match(/^人物_([^_]+)/)
  if (m && m[1]) return m[1]
  return rawName.split(/[·_\s]/)[0] || rawName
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
): NameTagItem {
  const x1 = box.x * imgW
  const y1 = box.y * imgH
  const bw = Math.max(1, box.w * imgW)
  const bh = Math.max(1, box.h * imgH)
  const fontH = Math.max(20, Math.round(imgH * 0.028))
  const padX = Math.max(4, Math.round(fontH * 0.16))
  const padY = Math.max(2, Math.round(fontH * 0.1))
  const textW = measureTagTextPx(text, fontH)
  const lw = Math.min(textW + padX * 2, imgW * 0.45)
  const lh = Math.min(fontH + padY * 2, imgH * 0.14)
  const gap = Math.max(8, Math.round(imgH * 0.01))
  let lx = x1 + bw / 2 - lw / 2
  // Prefer cleanly above the head; if head touches top edge, place below chin/on chest (never over eyes/face!)
  let ly = y1 - lh - gap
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

export function FrameLabelerModal({
  open,
  onClose,
  frameDataUrl,
  timestampSec,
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

  // Quick-fill character chips (current shot prompt characters FIRST, then current episode characters)
  const quickNames = useMemo(() => {
    const names: string[] = []
    const add = (n: string) => {
      const clean = cleanCharDisplayName(n.trim())
      if (clean && !names.includes(clean)) names.push(clean)
    }
    for (const c of promptReferencedChars) add(c.name)
    for (const c of characters) {
      if (!episodeNumber || c.episode_tags.length === 0 || c.episode_tags.includes(episodeNumber)) {
        add(c.name)
      }
    }
    for (const c of characters) add(c.name)
    return names
  }, [promptReferencedChars, characters, episodeNumber])

  const runAutoDetect = async (dataUrl: string) => {
    setDetecting(true)
    setStatusMsg('正在加载本地离线 YOLOv8n + 人脸认人模型...')
    try {
      const engine = await ensureVisionEngine()
      setStatusMsg('正在识别画面人物位置...')
      const detRes = await engine.detectPersonsLocal(dataUrl, 0.26)
      const imgW = detRes.imgWidth || 720
      const imgH = detRes.imgHeight || 1280
      setImgDims({ w: imgW, h: imgH })

      let finalDets = detRes.detections || []
      let matches: Array<{ name?: string | null; score?: number; method?: string }> = []

      // Build STRICT candidate pool matching the battle-tested plugin logic:
      // Priority 1: Exact characters referenced in current shot prompt (avoids interference from unrelated project chars!)
      // Priority 2: Current episode characters with real images (only if prompt has fewer chars than detected)
      // Priority 3: All project characters with images
      const buildRefPool = (list: Asset[]) => {
        const out: Array<{ name: string; imageUrl: string }> = []
        const seenNames = new Set<string>()
        for (const c of list) {
          if (!c.image_url) continue
          const clean = cleanCharDisplayName(c.name)
          if (!clean || seenNames.has(clean)) continue
          seenNames.add(clean)
          out.push({ name: clean, imageUrl: c.image_url })
        }
        return out
      }

      let refs = buildRefPool(promptReferencedChars)
      if (refs.length < finalDets.length) {
        const epChars = episodeNumber
          ? characters.filter(
              (c) => c.image_url && (c.episode_tags.length === 0 || c.episode_tags.includes(episodeNumber)),
            )
          : characters.filter((c) => c.image_url)
        // Prefer non-mock generated/uploaded characters over demo placeholders
        const sortedFallback = [...epChars].sort((a, b) => {
          const aMock = (a.image_url || '').includes('ast_') && (a.image_url || '').endsWith('_v1.png') ? 1 : 0
          const bMock = (b.image_url || '').includes('ast_') && (b.image_url || '').endsWith('_v1.png') ? 1 : 0
          return aMock - bMock
        })
        if (refs.length === 0) {
          refs = buildRefPool(sortedFallback)
        } else {
          const seen = new Set(refs.map((r) => r.name))
          for (const extra of buildRefPool(sortedFallback)) {
            if (!seen.has(extra.name)) {
              refs.push(extra)
              seen.add(extra.name)
            }
          }
        }
      }

      if (finalDets.length > 0 && refs.length > 0) {
        setStatusMsg(`检出 ${finalDets.length} 人，正在比对本镜候选角色（${refs.map((r) => r.name).join('、')}）...`)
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

      const nextTags: NameTagItem[] = finalDets.map((box, idx) => {
        const m = matches[idx]
        const name = m?.name || `人物${idx + 1}`
        const info = m?.name
          ? `${m.method === 'face' ? '人脸匹配' : '外貌匹配'} ${Math.round((m.score || 0) * 100)}%`
          : '待命名'
        return suggestTagBox(
          box,
          name,
          imgW,
          imgH,
          LABEL_COLORS[idx % LABEL_COLORS.length],
          info,
        )
      })

      setTags(nextTags)
      setSelectedId(nextTags[0]?.id || null)
      setGlobalScale(1)
      setStatusMsg(
        nextTags.length > 0
          ? `识别完成：共标出 ${nextTags.length} 人（可拖拽、缩放、双击改名）`
          : '未检出清晰人物，可双击画面任意位置手动添加名字标签',
      )
    } catch (err: any) {
      setStatusMsg(`识别异常：${err.message || err}`)
      notify(err.message || '离线人物识别失败', 'error')
    } finally {
      setDetecting(false)
    }
  }

  useEffect(() => {
    if (open && frameDataUrl) {
      setTags([])
      setSelectedId(null)
      setEditingId(null)
      runAutoDetect(frameDataUrl)
    }
  }, [open, frameDataUrl])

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
    const { w, h } = computeTightBoxNorm(text, 0.036, imgDims.w, imgDims.h)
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

  const compositeFullResPng = async (): Promise<string> => {
    if (!frameDataUrl) throw new Error('无帧画面数据')
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const i = new Image()
      i.onload = () => resolve(i)
      i.onerror = () => reject(new Error('无法解码帧图片'))
      i.src = frameDataUrl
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
    return canvas.toDataURL('image/png')
  }

  const handleSaveToLibrary = async () => {
    setSaving(true)
    try {
      const pngDataUrl = await compositeFullResPng()
      const nameTag = `标人站位 · 片段${shotOrderIndex} (${timestampSec.toFixed(1)}s)`
      await onSave({
        image_data_url: pngDataUrl,
        name: nameTag,
        bind_to_next_shot: bindToNext,
        set_as_next_first_frame: setAsNextFirst,
      })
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
      a.download = `标人站位_片段${shotOrderIndex}_${timestampSec.toFixed(1)}s.png`
      a.click()
      notify('已下载高清标人 PNG', 'success')
    } catch (e: any) {
      notify(e.message, 'error')
    }
  }

  const selectedTag = tags.find((t) => t.id === selectedId) || null

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={`截帧自动标人 · 片段 #${shotOrderIndex} (${timestampSec.toFixed(1)}s)`}
      subtitle="纯本地离线 YOLOv8n + 人脸比对自动打名，供下镜多人站位参考"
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
            <button onClick={handleDownloadLocal} className="studio-btn text-xs">
              <Download className="h-3.5 w-3.5" /> 下载 PNG
            </button>
            <button
              onClick={handleSaveToLibrary}
              disabled={saving || detecting || !frameDataUrl}
              className="studio-btn-primary text-xs px-4"
            >
              <Save className="h-3.5 w-3.5" />
              {saving ? '合成保存中...' : '高清合成并存入「截帧」'}
            </button>
          </div>
        </>
      }
    >
      <div className="flex flex-col gap-5 lg:flex-row min-h-[540px]">
        {/* Left Interactive Annotated Frame Canvas */}
        <div className="flex flex-1 flex-col gap-2.5 min-w-0">
          <div className="flex items-center justify-between text-xs text-[var(--text-secondary)]">
            <span className="inline-flex items-center gap-2">
              {detecting && <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent)]" />}
              <span>{statusMsg || '就绪'}</span>
            </span>
            <button
              onClick={() => frameDataUrl && runAutoDetect(frameDataUrl)}
              disabled={detecting || !frameDataUrl}
              className="studio-btn text-[11px] py-1 px-2.5"
            >
              <RefreshCw className="h-3 w-3" /> 重新识别
            </button>
          </div>

          <div
            className="flex flex-1 items-center justify-center rounded-2xl p-3 overflow-hidden"
            style={{ backgroundColor: 'var(--bg-media)' }}
          >
            {frameDataUrl && (
              <div
                ref={stageRef}
                onDoubleClick={(e) => {
                  if (e.target !== e.currentTarget && (e.target as HTMLElement).tagName !== 'IMG') {
                    return
                  }
                  const rect = e.currentTarget.getBoundingClientRect()
                  addManualTagAt(
                    (e.clientX - rect.left) / rect.width,
                    (e.clientY - rect.top) / rect.height,
                  )
                }}
                className="relative inline-block max-h-[58vh] select-none overflow-hidden rounded-xl shadow-lg"
              >
                <img
                  src={frameDataUrl}
                  alt="Captured frame"
                  draggable={false}
                  onLoad={() => {
                    const rect = stageRef.current?.getBoundingClientRect()
                    if (rect && rect.width > 10 && rect.height > 10) {
                      setStageSize({ w: rect.width, h: rect.height })
                    }
                  }}
                  className="block max-h-[58vh] w-auto object-contain"
                />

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
        <div className="flex w-full lg:w-80 shrink-0 flex-col gap-4 overflow-y-auto">
          {/* Quick Character Name Chips */}
          {quickNames.length > 0 && (
            <div className="card-subtle p-3.5 space-y-2">
              <div className="flex items-center gap-1.5 text-xs font-medium text-[var(--text-secondary)]">
                <Sparkles className="h-3.5 w-3.5 text-[var(--accent)]" />
                点击秒填选中标签名字
              </div>
              <div className="flex flex-wrap gap-1.5">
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
          <div className="card-subtle p-3.5 space-y-2">
            <div className="flex items-center justify-between text-xs text-[var(--text-secondary)]">
              <span>整体标签大小</span>
              <span className="font-mono">{Math.round(globalScale * 100)}%</span>
            </div>
            <input
              type="range"
              min={0.6}
              max={1.8}
              step={0.05}
              value={globalScale}
              onChange={(e) => setGlobalScale(Number(e.target.value))}
              className="w-full accent-[var(--accent)]"
            />
          </div>

          {/* 12-Color Palette for Selected Tag */}
          {selectedTag && (
            <div className="card-subtle p-3.5 space-y-2">
              <div className="text-xs text-[var(--text-secondary)]">标签颜色</div>
              <div className="grid grid-cols-6 gap-2">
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
                    className="flex h-6 w-full items-center justify-center rounded-lg shadow-sm transition hover:scale-105"
                  >
                    {selectedTag.color === hex && <Check className="h-3.5 w-3.5 text-white" />}
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Detected Persons List */}
          <div className="card-subtle flex-1 p-3.5 space-y-2.5">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-[var(--text-primary)]">
                人物名单 · {tags.length}
              </span>
              <button
                type="button"
                onClick={() => addManualTagAt(0.5, 0.4)}
                className="inline-flex items-center gap-1 text-xs font-medium text-[var(--accent-text)] hover:underline"
              >
                <Plus className="h-3.5 w-3.5" /> 补加标签
              </button>
            </div>

            <div className="space-y-1.5 max-h-60 overflow-y-auto">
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
  )
}
