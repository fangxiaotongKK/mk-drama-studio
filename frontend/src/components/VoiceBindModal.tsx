import { AlertTriangle, Check, Loader2, Trash2, Upload, Volume2 } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { api } from '../api/client'
import { useStudio } from '../context/StudioContext'
import type { Asset } from '../types'
import { buildDefaultVoiceName, getSameCharacterPeers } from '../utils/assetDisplay'
import { Modal } from './OverlayPrimitives'

interface VoiceBindModalProps {
  open: boolean
  asset: Asset | null
  assets: Asset[]
  projectId: string
  onClose: () => void
  onSaved: () => Promise<void> | void
  onDeleteVoice?: (asset: Asset, syncAll: boolean) => Promise<void> | void
}

interface ConflictVoiceGroup {
  audioUrl: string
  voiceName: string
  assets: Asset[]
}

export function VoiceBindModal({
  open,
  asset,
  assets,
  projectId,
  onClose,
  onSaved,
  onDeleteVoice,
}: VoiceBindModalProps) {
  const { notify } = useStudio()
  const [voiceName, setVoiceName] = useState('')
  const [voiceDesc, setVoiceDesc] = useState('')
  const [syncAll, setSyncAll] = useState(true)
  const [file, setFile] = useState<File | null>(null)
  const [filePreviewUrl, setFilePreviewUrl] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  // Step 2 confirmation state: 'conflict' (first upload hits existing peer voice) | 'replace' (replacing already-bound voice)
  const [confirmKind, setConfirmKind] = useState<'conflict' | 'replace' | null>(null)
  // For 'replace' mode when other peers hold a DIFFERENT third voice (e.g. 19岁少年音色), let user opt-in per group
  const [checkedDistinctUrls, setCheckedDistinctUrls] = useState<Record<string, boolean>>({})

  const existingAudioUrl = asset?.voice_config?.sample_audio_url || ''
  const isReplacingSelf = Boolean(existingAudioUrl)

  const defaultSuggestedName = useMemo(() => {
    if (!asset) return ''
    return buildDefaultVoiceName(asset, assets)
  }, [asset, assets])

  const peers = useMemo(() => {
    if (!asset) return []
    return getSameCharacterPeers(asset, assets)
  }, [asset, assets])

  const emptyPeers = useMemo(
    () => peers.filter((p) => !p.voice_config?.sample_audio_url),
    [peers],
  )

  const peerVoiceGroups = useMemo<ConflictVoiceGroup[]>(() => {
    const map = new Map<string, ConflictVoiceGroup>()
    for (const p of peers) {
      const url = p.voice_config?.sample_audio_url
      if (!url) continue
      const existing = map.get(url)
      if (existing) {
        existing.assets.push(p)
      } else {
        map.set(url, {
          audioUrl: url,
          voiceName: p.voice_config?.name || buildDefaultVoiceName(p, assets),
          assets: [p],
        })
      }
    }
    return Array.from(map.values())
  }, [peers, assets])

  // Peers sharing the exact same old audio as the current asset (in replace mode)
  const sameAudioPeers = useMemo(
    () => (existingAudioUrl ? peers.filter((p) => p.voice_config?.sample_audio_url === existingAudioUrl) : []),
    [peers, existingAudioUrl],
  )

  // Peers holding a DIFFERENT existing audio from the current asset (e.g. 19岁少年音色)
  const distinctAudioGroups = useMemo(
    () => peerVoiceGroups.filter((g) => g.audioUrl !== existingAudioUrl),
    [peerVoiceGroups, existingAudioUrl],
  )

  useEffect(() => {
    if (!open || !asset) return
    const curName = (asset.voice_config?.name || '').trim()
    const hasRealVoice = Boolean(asset.voice_config?.sample_audio_url)
    const isPlaceholderName = !curName || curName === '待上传音色' || curName.endsWith('·默认声线')
    setVoiceName(hasRealVoice && !isPlaceholderName ? curName : defaultSuggestedName)
    setVoiceDesc(asset.voice_config?.description || '')
    setSyncAll(true)
    setFile(null)
    setConfirmKind(null)
    setCheckedDistinctUrls({})
    setFilePreviewUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev)
      return null
    })
  }, [open, asset, defaultSuggestedName])

  useEffect(() => {
    return () => {
      if (filePreviewUrl) URL.revokeObjectURL(filePreviewUrl)
    }
  }, [filePreviewUrl])

  const handlePickFile = (picked: File | null) => {
    if (filePreviewUrl) URL.revokeObjectURL(filePreviewUrl)
    setFile(picked)
    setFilePreviewUrl(picked ? URL.createObjectURL(picked) : null)
  }

  const executeUpload = async (targetIds: string[]) => {
    if (!asset || !file || !projectId) return
    const finalName = voiceName.trim() || defaultSuggestedName
    setSaving(true)
    try {
      const fd = new FormData()
      fd.append('voice_name', finalName)
      fd.append('description', voiceDesc)
      fd.append('sync_all_variants', String(targetIds.length > 1))
      fd.append('target_asset_ids', JSON.stringify(targetIds))
      fd.append('file', file)
      await api.uploadVoiceSample(projectId, asset.id, fd)
      await onSaved()
      setConfirmKind(null)
      onClose()
      notify(
        targetIds.length > 1
          ? `已绑定「${finalName}」并同步至 ${targetIds.length} 套造型`
          : `已为「${asset.name}」绑定「${finalName}」`,
        'success',
      )
    } catch (err: any) {
      notify(err.message || '上传音色失败', 'error')
    } finally {
      setSaving(false)
    }
  }

  const handlePrimaryClick = async () => {
    if (!asset) return
    if (!file) {
      notify('请选择音频文件', 'error')
      return
    }
    // Case A: Already has a voice on this outfit and there are peer outfits -> ask replace scope + audition
    if (isReplacingSelf && peers.length > 0) {
      const initDistinct: Record<string, boolean> = {}
      for (const g of distinctAudioGroups) {
        initDistinct[g.audioUrl] = false // protect distinct age-stage voices by default
      }
      setCheckedDistinctUrls(initDistinct)
      setConfirmKind('replace')
      return
    }
    // Case B: First-time upload on this outfit with sync enabled, and at least one peer already has a voice -> ask conflict + audition
    if (!isReplacingSelf && syncAll && peerVoiceGroups.length > 0) {
      setConfirmKind('conflict')
      return
    }
    // Case C: No conflict -> upload immediately
    const ids = syncAll ? [asset.id, ...peers.map((p) => p.id)] : [asset.id]
    await executeUpload(ids)
  }

  // Compute target IDs for "同步替换" in replace confirmation dialog
  const replaceSyncTargetIds = useMemo(() => {
    if (!asset) return []
    const ids = new Set<string>([asset.id])
    for (const p of sameAudioPeers) ids.add(p.id)
    for (const p of emptyPeers) ids.add(p.id)
    for (const g of distinctAudioGroups) {
      if (checkedDistinctUrls[g.audioUrl]) {
        for (const p of g.assets) ids.add(p.id)
      }
    }
    return Array.from(ids)
  }, [asset, sameAudioPeers, emptyPeers, distinctAudioGroups, checkedDistinctUrls])

  const finalDisplayName = voiceName.trim() || defaultSuggestedName

  return (
    <>
      <Modal
        open={open && Boolean(asset) && !confirmKind}
        onClose={() => {
          if (!saving) onClose()
        }}
        title={`${isReplacingSelf ? '替换角色参考音色' : '上传角色参考音色'} · ${asset?.name || ''}`}
        subtitle="上传或替换提取的人物原声音频，在分镜引用该人物时自动同步带出音色参考"
        footer={
          <div className="flex w-full items-center justify-between gap-2">
            <div>
              {isReplacingSelf && asset && onDeleteVoice && (
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => onDeleteVoice(asset, syncAll)}
                  className="inline-flex items-center gap-1 rounded-xl px-3 py-1.5 text-xs font-medium text-[var(--danger)] hover:bg-[var(--danger-soft)] transition cursor-pointer"
                >
                  <Trash2 className="h-3.5 w-3.5" /> 删除音色
                </button>
              )}
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={saving}
                onClick={onClose}
                className="studio-btn text-xs"
              >
                取消
              </button>
              <button
                type="button"
                onClick={handlePrimaryClick}
                disabled={!file || saving}
                className="studio-btn-primary text-xs"
              >
                {saving ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin" /> 上传中...
                  </>
                ) : isReplacingSelf ? (
                  '下一步 · 确认替换'
                ) : (
                  '上传并绑定'
                )}
              </button>
            </div>
          </div>
        }
      >
        {asset && (
          <div className="space-y-4">
            {isReplacingSelf && (
              <div className="card-subtle p-3 space-y-2">
                <div className="flex items-center justify-between gap-2 text-[11px] text-[var(--text-secondary)]">
                  <span className="inline-flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
                    <Volume2 className="h-3.5 w-3.5 text-[var(--success)]" />
                    当前已绑定：{asset.voice_config?.name || defaultSuggestedName}
                  </span>
                </div>
                <audio controls src={existingAudioUrl} className="h-8 w-full" />
              </div>
            )}

            <div>
              <label className="mb-1 block text-xs text-[var(--text-secondary)]">
                音色名称
                <span className="ml-1.5 text-[11px] text-[var(--text-muted)]">
                  （未修改时默认使用：{defaultSuggestedName}）
                </span>
              </label>
              <input
                className="studio-input text-xs"
                placeholder={defaultSuggestedName}
                value={voiceName}
                onChange={(e) => setVoiceName(e.target.value)}
              />
            </div>

            <div className="card-subtle p-4 space-y-3 text-center">
              <p className="text-xs text-[var(--text-secondary)]">
                {isReplacingSelf
                  ? '选择新的单人原声音频文件以替换当前音色 · MP3 / WAV / M4A'
                  : '上传从生成视频中提取的单人原声 · MP3 / WAV / M4A'}
              </p>
              <label className="studio-btn cursor-pointer text-xs bg-[var(--bg-surface)] inline-flex">
                <Upload className="h-3.5 w-3.5 text-[var(--accent)]" />
                {file ? file.name : isReplacingSelf ? '选择新音频文件' : '选择音频文件'}
                <input
                  type="file"
                  accept="audio/*"
                  className="hidden"
                  onChange={(e) => {
                    const picked = e.target.files?.[0] || null
                    e.target.value = ''
                    handlePickFile(picked)
                  }}
                />
              </label>
              {file && filePreviewUrl && (
                <div className="pt-1 text-left space-y-1.5">
                  <div className="text-[11px] text-[var(--text-muted)]">
                    新音频试听（{(file.size / 1024).toFixed(0)} KB）
                  </div>
                  <audio controls src={filePreviewUrl} className="h-8 w-full" />
                </div>
              )}
            </div>

            {!isReplacingSelf && peers.length > 0 && (
              <label className="flex items-center gap-2 text-xs text-[var(--text-secondary)] cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={syncAll}
                  onChange={(e) => setSyncAll(e.target.checked)}
                  className="rounded accent-[var(--accent)]"
                />
                <span>
                  同步至该人物所有服装与子形态（共 {peers.length + 1} 套
                  {peerVoiceGroups.length > 0 ? `，其中 ${peers.length - emptyPeers.length} 套已有音色，提交时会弹窗对比确认` : ''}）
                </span>
              </label>
            )}
          </div>
        )}
      </Modal>

      {/* Step 2A: First-Upload Conflict Audition & Choice Modal */}
      <Modal
        open={open && Boolean(asset) && confirmKind === 'conflict'}
        onClose={() => {
          if (!saving) setConfirmKind(null)
        }}
        title="检测到同人物已有音色，请试听后选择"
        maxWidthClass="max-w-xl"
        footer={
          <div className="flex w-full flex-wrap items-center justify-end gap-2">
            <button
              type="button"
              disabled={saving}
              onClick={() => setConfirmKind(null)}
              className="studio-btn text-xs mr-auto"
            >
              返回修改
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={() => asset && executeUpload([asset.id])}
              className="studio-btn text-xs"
            >
              仅绑定当前这套
            </button>
            {emptyPeers.length > 0 && (
              <button
                type="button"
                disabled={saving}
                onClick={() =>
                  asset && executeUpload([asset.id, ...emptyPeers.map((p) => p.id)])
                }
                className="studio-btn text-xs"
              >
                保留已有，仅补空缺 ({emptyPeers.length + 1}套)
              </button>
            )}
            <button
              type="button"
              disabled={saving}
              onClick={() => asset && executeUpload([asset.id, ...peers.map((p) => p.id)])}
              className="studio-btn-primary text-xs"
            >
              {saving ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" /> 处理中...
                </>
              ) : (
                <>
                  <Check className="h-3.5 w-3.5" /> 全部替换为新音色 ({peers.length + 1}套)
                </>
              )}
            </button>
          </div>
        }
      >
        <div className="space-y-3.5">
          <div className="flex items-start gap-2 rounded-xl bg-amber-500/10 px-3 py-2.5 text-xs text-amber-800 dark:text-amber-200">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-500" />
            <span>
              该人物其他服装已经上传过音色。请试听对比下方音频后，决定是否替换已有音色：
            </span>
          </div>

          {/* New uploaded voice */}
          <div className="rounded-2xl border border-[var(--accent)]/40 bg-[var(--accent-soft)]/40 p-3.5 space-y-2">
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="font-semibold text-[var(--accent-text)]">
                本次新上传 · {finalDisplayName}
              </span>
              <span className="text-[11px] text-[var(--text-muted)] truncate max-w-[200px]">
                {file?.name}
              </span>
            </div>
            {filePreviewUrl && <audio controls src={filePreviewUrl} className="h-8 w-full" />}
          </div>

          {/* Existing peer voices */}
          <div className="space-y-2.5 max-h-60 overflow-y-auto pr-0.5">
            {peerVoiceGroups.map((g) => (
              <div key={g.audioUrl} className="card-subtle p-3.5 space-y-2">
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="font-semibold text-[var(--text-primary)] inline-flex items-center gap-1.5">
                    <Volume2 className="h-3.5 w-3.5 text-[var(--success)]" />
                    已有音色 · {g.voiceName}
                  </span>
                  <span className="pill-badge text-[10px]">{g.assets.length} 套服装使用中</span>
                </div>
                <audio controls src={g.audioUrl} className="h-8 w-full" />
                <div className="flex flex-wrap gap-1 pt-0.5">
                  {g.assets.map((a) => (
                    <span
                      key={a.id}
                      className="rounded-md bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10.5px] text-[var(--text-secondary)]"
                    >
                      {a.name}
                    </span>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </div>
      </Modal>

      {/* Step 2B: Replace Existing Voice Confirmation & Sync-Scope Modal */}
      <Modal
        open={open && Boolean(asset) && confirmKind === 'replace'}
        onClose={() => {
          if (!saving) setConfirmKind(null)
        }}
        title="确认替换音色范围"
        maxWidthClass="max-w-xl"
        footer={
          <div className="flex w-full flex-wrap items-center justify-end gap-2">
            <button
              type="button"
              disabled={saving}
              onClick={() => setConfirmKind(null)}
              className="studio-btn text-xs mr-auto"
            >
              返回修改
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={() => asset && executeUpload([asset.id])}
              className="studio-btn text-xs"
            >
              仅替换当前这一套
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={() => executeUpload(replaceSyncTargetIds)}
              className="studio-btn-primary text-xs"
            >
              {saving ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" /> 替换中...
                </>
              ) : (
                <>
                  <Check className="h-3.5 w-3.5" /> 同步替换同人物服装 ({replaceSyncTargetIds.length}套)
                </>
              )}
            </button>
          </div>
        }
      >
        <div className="space-y-3.5">
          <div className="text-xs text-[var(--text-secondary)]">
            请试听对比原音色与新音色，并选择是仅替换当前造型，还是同步替换同人物其他服装的音色：
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="card-subtle p-3 space-y-2">
              <div className="text-xs font-semibold text-[var(--text-primary)] inline-flex items-center gap-1.5">
                <Volume2 className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                原音色 · {asset?.voice_config?.name || defaultSuggestedName}
              </div>
              {existingAudioUrl && <audio controls src={existingAudioUrl} className="h-8 w-full" />}
            </div>

            <div className="rounded-2xl border border-[var(--accent)]/40 bg-[var(--accent-soft)]/40 p-3 space-y-2">
              <div className="text-xs font-semibold text-[var(--accent-text)] inline-flex items-center gap-1.5">
                <Volume2 className="h-3.5 w-3.5 text-[var(--accent)]" />
                新音色 · {finalDisplayName}
              </div>
              {filePreviewUrl && <audio controls src={filePreviewUrl} className="h-8 w-full" />}
            </div>
          </div>

          {distinctAudioGroups.length > 0 && (
            <div className="space-y-2 rounded-2xl border border-amber-500/25 bg-amber-500/5 p-3">
              <div className="flex items-center gap-1.5 text-xs font-medium text-amber-700 dark:text-amber-300">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                同人物以下服装当前使用着不同的独立音色（默认保留，如需一并覆盖请勾选）：
              </div>
              <div className="space-y-2 max-h-44 overflow-y-auto pr-0.5">
                {distinctAudioGroups.map((g) => {
                  const checked = Boolean(checkedDistinctUrls[g.audioUrl])
                  return (
                    <div
                      key={g.audioUrl}
                      className="rounded-xl bg-[var(--bg-surface)] p-2.5 space-y-1.5"
                    >
                      <label className="flex items-center justify-between gap-2 text-xs cursor-pointer">
                        <span className="inline-flex items-center gap-2 font-medium text-[var(--text-primary)]">
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={(e) =>
                              setCheckedDistinctUrls((prev) => ({
                                ...prev,
                                [g.audioUrl]: e.target.checked,
                              }))
                            }
                            className="rounded accent-[var(--accent)]"
                          />
                          {g.voiceName}（{g.assets.length} 套）
                        </span>
                        <span className="text-[10.5px] text-[var(--text-muted)]">
                          {checked ? '将一并替换' : '保留原音色'}
                        </span>
                      </label>
                      <audio controls src={g.audioUrl} className="h-7 w-full" />
                      <div className="flex flex-wrap gap-1">
                        {g.assets.map((a) => (
                          <span
                            key={a.id}
                            className="rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)]"
                          >
                            {a.name}
                          </span>
                        ))}
                      </div>
                    </div>
                  )
                })}
              </div>
            </div>
          )}
        </div>
      </Modal>
    </>
  )
}
