import { Check, Download, FolderOpen, FolderOutput, Loader2, Package, X } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { api } from '../api/client'
import { useStudio } from '../context/StudioContext'
import type { Episode, Shot, ShotVersion } from '../types'
import { Modal } from './OverlayPrimitives'

interface ExportModalProps {
  open: boolean
  onClose: () => void
  projectId: string
  projectName?: string
  episode: Episode
  shots: Shot[]
}

const LAST_EXPORT_DIR_KEY = 'mk_studio_last_export_dir'

function getVideoVersions(shot: Shot): ShotVersion[] {
  return shot.versions.filter(
    (v) => v.kind === 'video' || v.kind === 'upscale' || v.kind === 'de_subtitle',
  )
}

export function ExportModal({
  open,
  onClose,
  projectId,
  projectName = '',
  episode,
  shots,
}: ExportModalProps) {
  const { notify } = useStudio()
  // Multi-select version IDs across all shots (supports selecting multiple versions per shot)
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [includeScript, setIncludeScript] = useState(true)
  const [includeAudio, setIncludeAudio] = useState(true)
  const [targetDir, setTargetDir] = useState<string>(() => {
    try {
      return localStorage.getItem(LAST_EXPORT_DIR_KEY) || ''
    } catch {
      return ''
    }
  })
  const [pickingFolder, setPickingFolder] = useState(false)
  const [exportingMode, setExportingMode] = useState<'folder' | 'zip' | null>(null)
  const [packageResult, setPackageResult] = useState<{
    zip_url?: string
    zip_name?: string
    local_file?: string | null
    local_folder?: string | null
    clip_count: number
    zipSaved?: boolean
  } | null>(null)

  const allVideoEntries = useMemo(() => {
    const out: Array<{ shot: Shot; version: ShotVersion }> = []
    for (const s of shots) {
      for (const v of getVideoVersions(s)) {
        out.push({ shot: s, version: v })
      }
    }
    return out
  }, [shots])

  const selectActivePerShot = () => {
    const init: string[] = []
    for (const s of shots) {
      const videoVers = getVideoVersions(s)
      const picked = videoVers.find((v) => v.is_selected) || videoVers[0]
      if (picked) init.push(picked.id)
    }
    setSelectedIds(init)
  }

  useEffect(() => {
    if (!open) return
    selectActivePerShot()
    setPackageResult(null)
  }, [open, shots])

  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds])

  const selectedItems = useMemo(
    () =>
      allVideoEntries
        .filter(({ version }) => selectedSet.has(version.id))
        .map(({ shot, version }) => ({
          shot_id: shot.id,
          version_id: version.id,
          duration: version.duration || shot.duration || 0,
        })),
    [allVideoEntries, selectedSet],
  )

  const totalSec = useMemo(
    () => selectedItems.reduce((acc, it) => acc + it.duration, 0),
    [selectedItems],
  )

  const toggleVersion = (versionId: string) => {
    setSelectedIds((prev) =>
      prev.includes(versionId) ? prev.filter((id) => id !== versionId) : [...prev, versionId],
    )
  }

  const handlePickFolder = async (): Promise<string | null> => {
    setPickingFolder(true)
    try {
      const res = await api.pickFolder(`选择导出位置 · ${episode.title}`, targetDir)
      if (!res.cancelled && res.path) {
        setTargetDir(res.path)
        try {
          localStorage.setItem(LAST_EXPORT_DIR_KEY, res.path)
        } catch {
          // ignore
        }
        return res.path
      }
      return null
    } catch (e: any) {
      notify(e.message || '打开文件夹选择器失败', 'error')
      return null
    } finally {
      setPickingFolder(false)
    }
  }

  const handleExportToFolder = async (forcePick = false) => {
    if (selectedItems.length === 0) return
    let chosenDir = targetDir.trim()
    if (!chosenDir || forcePick) {
      const picked = await handlePickFolder()
      if (!picked) return
      chosenDir = picked
    }

    setExportingMode('folder')
    try {
      const res = await api.exportEpisodePackage(projectId, episode.id, {
        items: selectedItems.map(({ shot_id, version_id }) => ({ shot_id, version_id })),
        include_script_table: includeScript,
        include_audio: includeAudio,
        target_dir: chosenDir,
        skip_zip: true,
      })
      setPackageResult(res)
      notify(`已导出 ${res.clip_count} 个视频到指定文件夹`, 'success')
      if (res.local_folder) {
        api.openFolder(res.local_folder).catch(() => {})
      }
    } catch (e: any) {
      notify(e.message || '导出失败', 'error')
    } finally {
      setExportingMode(null)
    }
  }

  const handleExportZip = async () => {
    if (selectedItems.length === 0) return
    const safeProj = (projectName || '').replace(/[\\/:*?"<>|]/g, '_').trim()
    const safeEp = (episode.title || `第${episode.episode_number}集`).replace(/[\\/:*?"<>|]/g, '_').trim()
    const epPrefix = `EP${String(episode.episode_number).padStart(2, '0')}`
    const defaultZipName = safeProj
      ? `${safeProj}_${epPrefix}_${safeEp}.zip`
      : `${epPrefix}_${safeEp}.zip`

    const chosenDir = targetDir.trim()
    let chosenZipPath: string | null = null

    // If no target folder is set, pop native Windows "另存为" dialog BEFORE packaging (zero browser gesture timeout!)
    if (!chosenDir) {
      setPickingFolder(true)
      try {
        const picked = await api.pickSaveFile(`另存为 ZIP · ${episode.title}`, defaultZipName)
        if (picked.cancelled || !picked.path) return
        chosenZipPath = picked.path
      } catch (e: any) {
        notify(e.message || '打开另存为窗口失败', 'error')
        return
      } finally {
        setPickingFolder(false)
      }
    }

    setExportingMode('zip')
    try {
      const res = await api.exportEpisodePackage(projectId, episode.id, {
        items: selectedItems.map(({ shot_id, version_id }) => ({ shot_id, version_id })),
        include_script_table: includeScript,
        include_audio: includeAudio,
        target_dir: chosenZipPath ? null : chosenDir,
        zip_only: true,
        target_zip_path: chosenZipPath,
      })
      setPackageResult({ ...res, zipSaved: true })
      notify(`已导出 ZIP 包（${res.clip_count} 个视频片段）`, 'success')
      if (res.local_folder) {
        api.openFolder(res.local_folder).catch(() => {})
      }
    } catch (e: any) {
      notify(e.message || '打包失败', 'error')
    } finally {
      setExportingMode(null)
    }
  }

  const busy = Boolean(exportingMode) || pickingFolder

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={`导出剪映片段包 · ${episode.title}`}
      subtitle="支持多选任意分镜与多版本，弹窗直接选择保存文件夹或另存为 ZIP"
      maxWidthClass="max-w-4xl"
      footer={
        <>
          <div className="text-xs text-[var(--text-secondary)]">
            已选 <strong className="text-[var(--accent-text)]">{selectedItems.length}</strong> 个视频
            （共 {allVideoEntries.length} 个）· 约 {totalSec}s
          </div>
          <div className="flex items-center gap-2">
            <button type="button" onClick={onClose} className="studio-btn text-xs cursor-pointer">
              关闭
            </button>
            <button
              type="button"
              onClick={handleExportZip}
              disabled={busy || selectedItems.length === 0}
              className="studio-btn text-xs px-3.5 cursor-pointer disabled:opacity-55"
              title="打包为 ZIP 压缩包并弹出另存为窗口"
            >
              {exportingMode === 'zip' ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" /> 打包中...
                </>
              ) : (
                <>
                  <Package className="h-3.5 w-3.5 text-[var(--accent)]" /> 导出 ZIP 包
                </>
              )}
            </button>
            <button
              type="button"
              onClick={() => handleExportToFolder(false)}
              disabled={busy || selectedItems.length === 0}
              className="studio-btn-primary text-xs px-4 cursor-pointer disabled:opacity-55"
              title="直接将选中的视频文件导出到选定文件夹，方便直接拖进剪映"
            >
              {exportingMode === 'folder' ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" /> 导出中...
                </>
              ) : pickingFolder ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" /> 等待选择...
                </>
              ) : (
                <>
                  <FolderOutput className="h-3.5 w-3.5" /> 导出到文件夹
                </>
              )}
            </button>
          </div>
        </>
      }
    >
      <div className="space-y-3.5">
        {/* Top Quick Multi-Select Toolbar */}
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-[var(--bg-subtle)] px-3.5 py-2 text-xs">
          <span className="text-[var(--text-secondary)]">
            点击任意视频卡片即可多选 / 取消勾选（同一分镜也支持同时勾选多个版本）
          </span>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={selectActivePerShot}
              className="rounded-lg bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:text-[var(--accent-text)] shadow-sm transition cursor-pointer"
            >
              仅选当前版
            </button>
            <button
              type="button"
              onClick={() => setSelectedIds(allVideoEntries.map((e) => e.version.id))}
              className="rounded-lg bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:text-[var(--accent-text)] shadow-sm transition cursor-pointer"
            >
              全选全部版本 ({allVideoEntries.length})
            </button>
            <button
              type="button"
              onClick={() => setSelectedIds([])}
              className="rounded-lg bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-muted)] hover:text-[var(--danger)] shadow-sm transition cursor-pointer"
            >
              清空
            </button>
          </div>
        </div>

        {/* Shot Video Cards (Multi-Select) */}
        {shots.map((s) => {
          const videoVers = getVideoVersions(s)
          const selectedInShot = videoVers.filter((v) => selectedSet.has(v.id)).length
          const allInShotSelected = videoVers.length > 0 && selectedInShot === videoVers.length
          return (
            <div key={s.id} className="card-subtle p-3.5 space-y-2.5">
              <div className="flex items-center justify-between text-xs">
                <span className="font-semibold text-[var(--text-primary)]">
                  片段 {String(s.order_index).padStart(2, '0')} · {s.scene_title}
                </span>
                <div className="flex items-center gap-2.5">
                  {videoVers.length > 1 && (
                    <button
                      type="button"
                      onClick={() => {
                        const shotVerIds = videoVers.map((v) => v.id)
                        setSelectedIds((prev) =>
                          allInShotSelected
                            ? prev.filter((id) => !shotVerIds.includes(id))
                            : Array.from(new Set([...prev, ...shotVerIds])),
                        )
                      }}
                      className="text-[11px] font-medium text-[var(--accent-text)] hover:underline cursor-pointer"
                    >
                      {allInShotSelected ? '取消全选' : '全选本镜'}
                    </button>
                  )}
                  <span className="text-[var(--text-muted)]">
                    已选 {selectedInShot} / {videoVers.length} 版
                  </span>
                </div>
              </div>

              {videoVers.length === 0 ? (
                <div className="text-xs text-[var(--text-muted)]">尚未生成视频，将自动跳过</div>
              ) : (
                <div className="flex flex-wrap gap-2.5">
                  {videoVers.map((v) => {
                    const active = selectedSet.has(v.id)
                    return (
                      <button
                        key={v.id}
                        type="button"
                        onClick={() => toggleVersion(v.id)}
                        className={`relative flex w-44 flex-col overflow-hidden rounded-xl text-left transition cursor-pointer ${
                          active
                            ? 'ring-2 ring-[var(--accent)] bg-[var(--accent-soft)]'
                            : 'bg-[var(--bg-surface)] opacity-80 hover:opacity-100 hover:bg-[var(--bg-hover)]'
                        }`}
                      >
                        <video
                          src={v.media_url}
                          muted
                          preload="metadata"
                          playsInline
                          disablePictureInPicture
                          className="h-24 w-full bg-black object-cover pointer-events-none"
                        />
                        <span
                          className={`absolute right-1.5 top-1.5 flex h-5 w-5 items-center justify-center rounded-full border transition ${
                            active
                              ? 'border-[var(--accent)] bg-[var(--accent)] text-white shadow-sm'
                              : 'border-white/75 bg-black/45 text-transparent'
                          }`}
                        >
                          <Check className="h-3 w-3 stroke-[2.5]" />
                        </span>
                        {v.is_selected && (
                          <span className="absolute left-1.5 top-1.5 rounded-md bg-black/65 px-1.5 py-0.5 text-[9.5px] font-medium text-white">
                            当前版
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

        {/* Options + Native Windows Folder Picker */}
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

          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 text-xs text-[var(--text-secondary)]">
                <FolderOutput className="h-3.5 w-3.5 text-[var(--accent)]" /> 导出目标文件夹
              </span>
              {targetDir && (
                <button
                  type="button"
                  onClick={() => {
                    setTargetDir('')
                    try {
                      localStorage.removeItem(LAST_EXPORT_DIR_KEY)
                    } catch {
                      // ignore
                    }
                  }}
                  className="inline-flex items-center gap-0.5 text-[11px] text-[var(--text-muted)] hover:text-[var(--danger)] cursor-pointer"
                >
                  <X className="h-3 w-3" /> 清除记忆路径
                </button>
              )}
            </div>
            <div className="flex items-center gap-2">
              <div
                onClick={() => !busy && handlePickFolder()}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => {
                  if ((e.key === 'Enter' || e.key === ' ') && !busy) {
                    e.preventDefault()
                    handlePickFolder()
                  }
                }}
                title="点击弹出系统文件夹选择窗口"
                className="flex flex-1 min-w-0 items-center justify-between gap-2 rounded-xl border border-[var(--hairline)] bg-[var(--bg-surface)] px-3 py-2 text-xs hover:border-[var(--accent)]/60 transition cursor-pointer"
              >
                <span
                  className={`truncate font-mono ${
                    targetDir ? 'text-[var(--text-primary)]' : 'text-[var(--text-muted)]'
                  }`}
                >
                  {targetDir || '未指定（留空时点「导出 ZIP 包」会弹出另存为窗口，点「导出到文件夹」会弹出选文件夹窗口）'}
                </span>
              </div>
              <button
                type="button"
                disabled={busy}
                onClick={() => handlePickFolder()}
                className="studio-btn shrink-0 px-3 py-2 text-xs cursor-pointer disabled:opacity-55"
              >
                {pickingFolder ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent)]" /> 选择中...
                  </>
                ) : (
                  <>
                    <FolderOpen className="h-3.5 w-3.5 text-[var(--accent)]" />{' '}
                    {targetDir ? '更换文件夹' : '选择文件夹'}
                  </>
                )}
              </button>
            </div>
          </div>
        </div>

        {packageResult && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-[var(--success-soft)] p-4 text-xs">
            <div className="text-[var(--text-primary)] min-w-0 flex-1">
              <div className="font-semibold">
                {packageResult.local_file
                  ? `已导出 ${packageResult.clip_count} 个视频片段的 ZIP 压缩包`
                  : `已导出 ${packageResult.clip_count} 个视频片段到文件夹`}
              </div>
              {(packageResult.local_file || packageResult.local_folder) && (
                <div className="mt-0.5 truncate font-mono text-[var(--text-secondary)]">
                  保存路径：{packageResult.local_file || packageResult.local_folder}
                </div>
              )}
            </div>
            <div className="flex items-center gap-2 shrink-0">
              {packageResult.local_folder && (
                <button
                  type="button"
                  onClick={() => api.openFolder(packageResult.local_folder!)}
                  className="studio-btn-primary text-xs cursor-pointer"
                >
                  <FolderOpen className="h-3.5 w-3.5" /> 打开文件夹
                </button>
              )}
              {packageResult.zip_url && !packageResult.zipSaved && (
                <a
                  href={packageResult.zip_url}
                  download={packageResult.zip_name || undefined}
                  className="studio-btn-primary text-xs"
                >
                  <Download className="h-3.5 w-3.5" /> 下载 ZIP
                </a>
              )}
            </div>
          </div>
        )}
      </div>
    </Modal>
  )
}
