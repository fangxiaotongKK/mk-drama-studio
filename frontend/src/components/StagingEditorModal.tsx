import { Plus, RotateCcw, Save, Trash2 } from 'lucide-react'
import React, { useEffect, useRef, useState } from 'react'
import type { Asset } from '../types'
import { Modal } from './OverlayPrimitives'

interface PlacedChar {
  uid: string
  assetId: string
  name: string
  imageUrl?: string | null
  x: number
  y: number
  scale: number
  color: string
}

interface StagingEditorModalProps {
  open: boolean
  onClose: () => void
  ratio: string
  scenes: Asset[]
  characters: Asset[]
  initialConfig?: Record<string, any>
  onSave: (payload: {
    image_data_url: string
    config: Record<string, any>
    bind_to_shot: boolean
    set_as_first_frame: boolean
    name: string
  }) => Promise<void>
}

const COLORS = ['#5e70d6', '#c7688a', '#3aa082', '#c88d3a', '#4a98b8', '#8d6ec8']

export function StagingEditorModal({
  open,
  onClose,
  ratio,
  scenes,
  characters,
  initialConfig,
  onSave,
}: StagingEditorModalProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const [sceneId, setSceneId] = useState<string>('')
  const [placed, setPlaced] = useState<PlacedChar[]>([])
  const [selectedUid, setSelectedUid] = useState<string | null>(null)
  const [draggingUid, setDraggingUid] = useState<string | null>(null)
  const [bindToShot, setBindToShot] = useState(true)
  const [setAsFirstFrame, setSetAsFirstFrame] = useState(false)
  const [saving, setSaving] = useState(false)

  const dims =
    ratio === '16:9'
      ? { w: 640, h: 360 }
      : ratio === '1:1'
        ? { w: 460, h: 460 }
        : ratio === '4:3'
          ? { w: 560, h: 420 }
          : { w: 360, h: 640 }

  useEffect(() => {
    if (!open) return
    setSceneId(initialConfig?.sceneId || scenes[0]?.id || '')
    setPlaced(Array.isArray(initialConfig?.placed) ? initialConfig.placed : [])
    setSelectedUid(null)
  }, [open])

  const loadImg = (url: string): Promise<HTMLImageElement | null> =>
    new Promise((resolve) => {
      const img = new Image()
      img.crossOrigin = 'anonymous'
      img.onload = () => resolve(img)
      img.onerror = () => resolve(null)
      img.src = url
    })

  useEffect(() => {
    if (!open) return
    let cancelled = false
    const render = async () => {
      const canvas = canvasRef.current
      if (!canvas) return
      const ctx = canvas.getContext('2d')
      if (!ctx) return

      ctx.fillStyle = '#131722'
      ctx.fillRect(0, 0, dims.w, dims.h)

      const sc = scenes.find((s) => s.id === sceneId)
      if (sc?.image_url) {
        const bg = await loadImg(sc.image_url)
        if (cancelled) return
        if (bg) {
          const scale = Math.max(dims.w / bg.width, dims.h / bg.height)
          const dw = bg.width * scale
          const dh = bg.height * scale
          ctx.drawImage(bg, (dims.w - dw) / 2, (dims.h - dh) / 2, dw, dh)
          ctx.fillStyle = 'rgba(10, 14, 22, 0.22)'
          ctx.fillRect(0, 0, dims.w, dims.h)
        }
      }

      ctx.strokeStyle = 'rgba(255,255,255,0.14)'
      ctx.lineWidth = 1
      for (const f of [1 / 3, 2 / 3]) {
        ctx.beginPath()
        ctx.moveTo(dims.w * f, 0)
        ctx.lineTo(dims.w * f, dims.h)
        ctx.stroke()
        ctx.beginPath()
        ctx.moveTo(0, dims.h * f)
        ctx.lineTo(dims.w, dims.h * f)
        ctx.stroke()
      }

      for (const item of placed) {
        const cx = item.x * dims.w
        const cy = item.y * dims.h
        const boxW = Math.round(92 * item.scale)
        const boxH = Math.round(140 * item.scale)
        const left = cx - boxW / 2
        const top = cy - boxH / 2

        ctx.save()
        ctx.fillStyle = 'rgba(16, 20, 30, 0.72)'
        ctx.strokeStyle = item.uid === selectedUid ? '#ffffff' : item.color
        ctx.lineWidth = item.uid === selectedUid ? 3 : 2
        ctx.beginPath()
        ctx.roundRect(left, top, boxW, boxH, 10)
        ctx.fill()
        ctx.stroke()

        if (item.imageUrl) {
          const ci = await loadImg(item.imageUrl)
          if (cancelled) return
          if (ci) {
            ctx.save()
            ctx.beginPath()
            ctx.roundRect(left + 3, top + 3, boxW - 6, boxH - 28, 7)
            ctx.clip()
            const s = Math.max((boxW - 6) / ci.width, (boxH - 28) / ci.height)
            ctx.drawImage(
              ci,
              left + 3 + (boxW - 6 - ci.width * s) / 2,
              top + 3 + (boxH - 28 - ci.height * s) / 2,
              ci.width * s,
              ci.height * s,
            )
            ctx.restore()
          }
        }

        ctx.fillStyle = item.color
        ctx.beginPath()
        ctx.roundRect(left + 4, top + boxH - 24, boxW - 8, 20, 5)
        ctx.fill()
        ctx.fillStyle = '#ffffff'
        ctx.font = 'bold 12px "Microsoft YaHei UI", sans-serif'
        ctx.textAlign = 'center'
        ctx.textBaseline = 'middle'
        ctx.fillText(item.name.slice(0, 8), cx, top + boxH - 14)
        ctx.restore()
      }
    }
    render()
    return () => {
      cancelled = true
    }
  }, [open, sceneId, placed, selectedUid, dims.w, dims.h])

  const getRelCoords = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect()
    return {
      rx: Math.max(0.05, Math.min(0.95, (e.clientX - rect.left) / rect.width)),
      ry: Math.max(0.08, Math.min(0.92, (e.clientY - rect.top) / rect.height)),
    }
  }

  const handleMouseDown = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const { rx, ry } = getRelCoords(e)
    for (let i = placed.length - 1; i >= 0; i--) {
      const it = placed[i]
      const hw = (46 * it.scale) / dims.w
      const hh = (70 * it.scale) / dims.h
      if (Math.abs(rx - it.x) <= hw && Math.abs(ry - it.y) <= hh) {
        setSelectedUid(it.uid)
        setDraggingUid(it.uid)
        return
      }
    }
    setSelectedUid(null)
  }

  const handleMouseMove = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (!draggingUid) return
    const { rx, ry } = getRelCoords(e)
    setPlaced((prev) =>
      prev.map((it) => (it.uid === draggingUid ? { ...it, x: rx, y: ry } : it)),
    )
  }

  const handleAddChar = (ch: Asset) => {
    const uid = `${ch.id}_${Date.now()}`
    const idx = placed.length
    setPlaced((prev) => [
      ...prev,
      {
        uid,
        assetId: ch.id,
        name: ch.name,
        imageUrl: ch.image_url,
        x: 0.3 + (idx % 3) * 0.2,
        y: 0.55,
        scale: 1,
        color: COLORS[idx % COLORS.length],
      },
    ])
    setSelectedUid(uid)
  }

  const selectedItem = placed.find((p) => p.uid === selectedUid) || null

  const handleConfirm = async () => {
    if (!canvasRef.current) return
    setSaving(true)
    try {
      setSelectedUid(null)
      await new Promise((r) => setTimeout(r, 80))
      const dataUrl = canvasRef.current.toDataURL('image/png')
      const scName = scenes.find((s) => s.id === sceneId)?.name || '场景'
      await onSave({
        image_data_url: dataUrl,
        config: { sceneId, placed },
        bind_to_shot: bindToShot,
        set_as_first_frame: setAsFirstFrame,
        name: `站位图 · ${scName.slice(0, 12)}`,
      })
      onClose()
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="站位图构图"
      subtitle="拖拽摆放人物位置与景别，生成构图参考图"
      maxWidthClass="max-w-4xl"
      footer={
        <>
          <div className="flex flex-wrap items-center gap-4 text-xs text-[var(--text-secondary)]">
            <button type="button" onClick={() => setPlaced([])} className="studio-btn text-xs py-1">
              <RotateCcw className="h-3.5 w-3.5" /> 清空
            </button>
            <label className="inline-flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={bindToShot}
                onChange={(e) => setBindToShot(e.target.checked)}
                className="rounded accent-[var(--accent)]"
              />
              绑定至当前片段
            </label>
            <label className="inline-flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={setAsFirstFrame}
                onChange={(e) => setSetAsFirstFrame(e.target.checked)}
                className="rounded accent-[var(--accent)]"
              />
              填入首帧
            </label>
          </div>
          <div className="flex items-center gap-2">
            <button onClick={onClose} className="studio-btn text-xs">
              取消
            </button>
            <button
              onClick={handleConfirm}
              disabled={saving}
              className="studio-btn-primary text-xs px-4"
            >
              <Save className="h-3.5 w-3.5" /> {saving ? '保存中...' : '应用站位图'}
            </button>
          </div>
        </>
      }
    >
      <div className="flex flex-col gap-5 md:flex-row">
        <div className="w-full md:w-60 shrink-0 space-y-4">
          <div>
            <label className="mb-1.5 block text-xs font-medium text-[var(--text-secondary)]">
              场景底图
            </label>
            <select
              className="studio-input text-xs"
              value={sceneId}
              onChange={(e) => setSceneId(e.target.value)}
            >
              <option value="">纯深色构图网格</option>
              {scenes.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </div>

          <div>
            <div className="mb-2 text-xs font-medium text-[var(--text-secondary)]">添加角色</div>
            <div className="space-y-1 max-h-52 overflow-y-auto">
              {characters.map((ch) => (
                <button
                  key={ch.id}
                  type="button"
                  onClick={() => handleAddChar(ch)}
                  className="row-item flex w-full items-center justify-between px-2.5 py-2 text-left text-xs text-[var(--text-primary)]"
                >
                  <span className="flex items-center gap-2 truncate">
                    {ch.image_url && (
                      <img src={ch.image_url} className="h-6 w-6 rounded-md object-cover" />
                    )}
                    <span className="truncate">{ch.name}</span>
                  </span>
                  <Plus className="h-3.5 w-3.5 text-[var(--accent)] shrink-0" />
                </button>
              ))}
            </div>
          </div>

          {selectedItem && (
            <div className="card-subtle p-3 space-y-2">
              <div className="flex items-center justify-between text-xs font-medium text-[var(--text-primary)]">
                <span className="truncate">{selectedItem.name}</span>
                <button
                  onClick={() => {
                    setPlaced((p) => p.filter((x) => x.uid !== selectedItem.uid))
                    setSelectedUid(null)
                  }}
                  className="studio-icon-btn p-1 hover:text-[var(--danger)]"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
              <div>
                <div className="mb-1 flex justify-between text-[11px] text-[var(--text-secondary)]">
                  <span>景别缩放</span>
                  <span>{Math.round(selectedItem.scale * 100)}%</span>
                </div>
                <input
                  type="range"
                  min={0.4}
                  max={1.8}
                  step={0.05}
                  value={selectedItem.scale}
                  onChange={(e) => {
                    const val = Number(e.target.value)
                    setPlaced((prev) =>
                      prev.map((x) => (x.uid === selectedItem.uid ? { ...x, scale: val } : x)),
                    )
                  }}
                  className="w-full accent-[var(--accent)]"
                />
              </div>
            </div>
          )}
        </div>

        <div
          className="flex flex-1 flex-col items-center justify-center rounded-2xl p-4"
          style={{ backgroundColor: 'var(--bg-media)' }}
        >
          <canvas
            ref={canvasRef}
            width={dims.w}
            height={dims.h}
            onMouseDown={handleMouseDown}
            onMouseMove={handleMouseMove}
            onMouseUp={() => setDraggingUid(null)}
            onMouseLeave={() => setDraggingUid(null)}
            className="cursor-move rounded-xl shadow-lg max-h-[54vh] w-auto"
          />
        </div>
      </div>
    </Modal>
  )
}
