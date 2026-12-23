import { Check, Download, FolderOutput, Package } from 'lucide-react'
import { useEffect, useState } from 'react'
import { api } from '../api/client'
import { useStudio } from '../context/StudioContext'
import type { Episode, Shot } from '../types'
import { Modal } from './OverlayPrimitives'

interface ExportModalProps {
  open: boolean
  onClose: () => void
  projectId: string
  episode: Episode
  shots: Shot[]
}

export function ExportModal({ open, onClose, projectId, episode, shots }: ExportModalProps) {
  const { notify } = useStudio()
  const [selectedMap, setSelectedMap] = useState<Record<string, string>>({})
  const [includeScript, setIncludeScript] = useState(true)
  const [includeAudio, setIncludeAudio] = useState(true)
  const [targetDir, setTargetDir] = useState('')
  const [exporting, setExporting] = useState(false)
  const [packageResult, setPackageResult] = useState<{
    zip_url: string
    local_folder?: string | null
    clip_count: number
  } | null>(null)

  useEffect(() => {
    if (!open) return
    const init: Record<string, string> = {}
    for (const s of shots) {
      const videoVers = s.versions.filter(
        (v) => v.kind === 'video' || v.kind === 'upscale' || v.kind === 'de_subtitle',
      )
      const picked = videoVers.find((v) => v.is_selected) || videoVers[0]
      if (picked) init[s.id] = picked.id
    }
    setSelectedMap(init)
    setPackageResult(null)
  }, [open, shots])

  const selectedItems = shots
    .filter((s) => selectedMap[s.id])
    .map((s) => ({ shot_id: s.id, version_id: selectedMap[s.id] }))

  const totalSec = shots.reduce((acc, s) => {
    if (!selectedMap[s.id]) return acc
    const v = s.versions.find((x) => x.id === selectedMap[s.id])
    return acc + (v?.duration || s.duration || 0)
  }, 0)

  const handleExportPackage = async () => {
    if (selectedItems.length === 0) return
    setExporting(true)
    try {
      const res = await api.exportEpisodePackage(projectId, episode.id, {
        items: selectedItems,
        include_script_table: includeScript,
        include_audio: includeAudio,
        target_dir: targetDir.trim() || null,
      })
      setPackageResult(res)
      notify(`已打包 ${res.clip_count} 个分镜片段`, 'success')
    } catch (e: any) {
      notify(e.message, 'error')
    } finally {
      setExporting(false)
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={`导出剪映片段包 · ${episode.title}`}
      subtitle="按分镜挑选最佳版本，导出有序编号片段包供剪映剪辑"
      maxWidthClass="max-w-4xl"
      footer={
        <>
          <div className="text-xs text-[var(--text-secondary)]">
            已选 <strong className="text-[var(--accent-text)]">{selectedItems.length}</strong> 段 ·
            约 {totalSec}s
          </div>
          <div className="flex items-center gap-2">
            <button onClick={onClose} className="studio-btn text-xs">
              关闭
            </button>
            <button
              onClick={handleExportPackage}
              disabled={exporting || selectedItems.length === 0}
              className="studio-btn-primary text-xs px-4"
            >
              <Package className="h-3.5 w-3.5" />
              {exporting ? '打包中' : '导出 ZIP 包'}
            </button>
          </div>
        </>
      }
    >
      <div className="space-y-4">
        {shots.map((s) => {
          const videoVers = s.versions.filter(
            (v) => v.kind === 'video' || v.kind === 'upscale' || v.kind === 'de_subtitle',
          )
          return (
            <div key={s.id} className="card-subtle p-3.5 space-y-2.5">
              <div className="flex items-center justify-between text-xs">
                <span className="font-semibold text-[var(--text-primary)]">
                  片段 {String(s.order_index).padStart(2, '0')} · {s.scene_title}
                </span>
                <span className="text-[var(--text-muted)]">{videoVers.length} 版</span>
              </div>

              {videoVers.length === 0 ? (
                <div className="text-xs text-[var(--text-muted)]">尚未生成视频，将自动跳过</div>
              ) : (
                <div className="flex flex-wrap gap-2.5">
                  {videoVers.map((v) => {
                    const active = selectedMap[s.id] === v.id
                    return (
                      <button
                        key={v.id}
                        type="button"
                        onClick={() =>
                          setSelectedMap((prev) => {
                            const next = { ...prev }
                            if (active) delete next[s.id]
                            else next[s.id] = v.id
                            return next
                          })
                        }
                        className={`relative flex w-44 flex-col overflow-hidden rounded-xl text-left transition ${
                          active
                            ? 'ring-2 ring-[var(--accent)] bg-[var(--accent-soft)]'
                            : 'bg-[var(--bg-surface)] hover:bg-[var(--bg-hover)]'
                        }`}
                      >
                        <video src={v.media_url} muted className="h-24 w-full bg-black object-cover" />
                        {active && (
                          <span className="absolute right-1.5 top-1.5 rounded-full bg-[var(--accent)] p-0.5 text-white">
                            <Check className="h-3 w-3" />
                          </span>
                        )}
                        <div className="p-2 text-[11px]">
                          <div className="truncate font-medium text-[var(--text-primary)]">
                            {v.label}
                          </div>
                          <div className="text-[var(--text-muted)]">
                            {v.resolution} · {v.duration || s.duration}s
                          </div>
                        </div>
                      </button>
                    )
                  })}
                </div>
              )}
            </div>
          )
        })}

        <div className="card-subtle p-4 space-y-3">
          <div className="flex flex-wrap items-center gap-5 text-xs text-[var(--text-secondary)]">
            <label className="inline-flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={includeScript}
                onChange={(e) => setIncludeScript(e.target.checked)}
                className="rounded accent-[var(--accent)]"
              />
              附带分镜台本表 (CSV / JSON)
            </label>
            <label className="inline-flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={includeAudio}
                onChange={(e) => setIncludeAudio(e.target.checked)}
                className="rounded accent-[var(--accent)]"
              />
              附带配音音频
            </label>
          </div>
          <div>
            <label className="mb-1 flex items-center gap-1.5 text-xs text-[var(--text-secondary)]">
              <FolderOutput className="h-3.5 w-3.5" /> 可选本机输出目录
            </label>
            <input
              className="studio-input text-xs"
              placeholder="例如：D:\剪映素材\星渊女仆"
              value={targetDir}
              onChange={(e) => setTargetDir(e.target.value)}
            />
          </div>
        </div>

        {packageResult && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-[var(--success-soft)] p-4 text-xs">
            <div className="text-[var(--text-primary)]">
              <div className="font-semibold">片段包已就绪 · {packageResult.clip_count} 段</div>
              {packageResult.local_folder && (
                <div className="mt-0.5 text-[var(--text-secondary)]">
                  已写入：{packageResult.local_folder}
                </div>
              )}
            </div>
            <a href={packageResult.zip_url} download className="studio-btn-primary text-xs">
              <Download className="h-3.5 w-3.5" /> 下载 ZIP
            </a>
          </div>
        )}
      </div>
    </Modal>
  )
}
