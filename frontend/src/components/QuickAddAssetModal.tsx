import {
  AlertCircle,
  Check,
  ImagePlus,
  Loader2,
  RefreshCw,
  Sparkles,
  Upload,
  Volume2,
  X,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api } from '../api/client'
import { useStudio } from '../context/StudioContext'
import type { Asset, AssetVersion, CatalogModelItem, Episode } from '../types'
import { ImageLightboxModal } from './ImageLightboxModal'
import { Modal } from './OverlayPrimitives'
import { extractAssetIdsFromPrompt, RichPromptEditor } from './RichPromptEditor'

export type WorkbenchAssetCategory =
  | 'character'
  | 'scene'
  | 'prop'
  | 'material'
  | 'audio'
  | 'undefined'

const ROLE_TYPES = ['主角', '配角', '连场配角', '群像'] as const

const PARTITIONS: Array<{ key: WorkbenchAssetCategory; label: string }> = [
  { key: 'character', label: '人物' },
  { key: 'scene', label: '场景' },
  { key: 'prop', label: '道具' },
  { key: 'material', label: '截帧' },
  { key: 'audio', label: '音频' },
  { key: 'undefined', label: '未定义' },
]

interface QuickAddAssetModalProps {
  open: boolean
  onClose: () => void
  projectId: string
  episodeNumber?: number | null
  allEpisodeNumbers?: number[]
  sceneCode?: string | null
  defaultCategory: WorkbenchAssetCategory
  lockCategory?: boolean
  title?: string
  parentId?: string | null
  defaultName?: string
  defaultRoleType?: string
  episodes?: Episode[]
  defaultEpisodeTags?: number[]
  defaultResolution?: string
  replaceAsset?: Asset | null
  assets: Asset[]
  onSuccess: (targetCategory: WorkbenchAssetCategory, created: Asset) => Promise<void> | void
}

export function QuickAddAssetModal({
  open,
  onClose,
  projectId,
  episodeNumber,
  allEpisodeNumbers,
  sceneCode,
  defaultCategory,
  lockCategory = false,
  title,
  parentId = null,
  defaultName = '',
  defaultRoleType = '主角',
  episodes,
  defaultEpisodeTags,
  defaultResolution = '2K',
  replaceAsset = null,
  assets,
  onSuccess,
}: QuickAddAssetModalProps) {
  const { notify, confirmDelete, providers, tasks, taskVersion, refreshTasks } = useStudio()
  const isReplaceMode = Boolean(replaceAsset)

  const [mode, setMode] = useState<'generate' | 'upload'>(
    defaultCategory === 'audio' ? 'upload' : 'generate',
  )
  const [category, setCategory] = useState<WorkbenchAssetCategory>(defaultCategory)
  const [epScope, setEpScope] = useState<'episode' | 'all'>(episodeNumber ? 'episode' : 'all')
  const [selectedEpTags, setSelectedEpTags] = useState<number[]>(defaultEpisodeTags || [])
  const [roleType, setRoleType] = useState(defaultRoleType || '主角')
  const [name, setName] = useState('')
  const [prompt, setPrompt] = useState('')

  const [imageCatalog, setImageCatalog] = useState<CatalogModelItem[]>([])
  const [modelKey, setModelKey] = useState('')
  const [resolution, setResolution] = useState(defaultResolution || '2K')
  const [ratio, setRatio] = useState('auto')
  const [quality, setQuality] = useState('标准画质')

  // Draft asset & multi-version preview state for "选模型生图"
  const [draftAssetId, setDraftAssetId] = useState<string | null>(null)
  const [draftAsset, setDraftAsset] = useState<Asset | null>(null)
  const [selectedVersionId, setSelectedVersionId] = useState<string | null>(null)
  const [enqueuing, setEnqueuing] = useState(false)
  const [adopting, setAdopting] = useState(false)
  const [lightboxOpen, setLightboxOpen] = useState(false)
  const prevVersionCountRef = useRef(0)

  // Local upload state
  const [file, setFile] = useState<File | null>(null)
  const [previewUrl, setPreviewUrl] = useState<string | null>(null)
  const [uploading, setUploading] = useState(false)

  useEffect(() => {
    if (!open) return
    const initCat = ((replaceAsset?.category as WorkbenchAssetCategory) || defaultCategory) as WorkbenchAssetCategory
    setCategory(initCat)
    setMode(initCat === 'audio' ? 'upload' : 'generate')
    setEpScope(episodeNumber ? 'episode' : 'all')
    setSelectedEpTags(defaultEpisodeTags ? [...defaultEpisodeTags] : [])
    setRoleType(replaceAsset?.role_type || defaultRoleType || '主角')
    setName(replaceAsset ? replaceAsset.name : defaultName || '')
    setPrompt(replaceAsset ? replaceAsset.prompt || '' : '')
    setRatio('auto')
    setDraftAssetId(null)
    setDraftAsset(null)
    setSelectedVersionId(null)
    prevVersionCountRef.current = 0
    setEnqueuing(false)
    setAdopting(false)
    setLightboxOpen(false)
    setFile(null)
    setPreviewUrl((prev) => {
      if (prev) URL.revokeObjectURL(prev)
      return null
    })
  }, [open, replaceAsset, defaultCategory, episodeNumber, defaultName, defaultRoleType, defaultEpisodeTags])

  useEffect(() => {
    if (!open) return
    api
      .listModelCatalog('image')
      .then((list) => {
        setImageCatalog(list)
        setModelKey((prev) => (list.some((m) => m.key === prev) ? prev : list[0]?.key || ''))
      })
      .catch(() => {})
  }, [open, providers])

  useEffect(() => {
    return () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl)
    }
  }, [previewUrl])

  // Sync draft asset & versions whenever tasks progress or finish
  const loadDraftAsset = useCallback(async () => {
    if (!projectId || !draftAssetId) return
    try {
      const drafts = await api.listAssets(projectId, '__draft__')
      const found = drafts.find((a) => a.id === draftAssetId) || null
      setDraftAsset(found)
      if (found && found.versions.length > 0) {
        if (found.versions.length > prevVersionCountRef.current || !selectedVersionId) {
          setSelectedVersionId(found.versions[0].id)
        }
        prevVersionCountRef.current = found.versions.length
      }
    } catch {
      // ignore transient polling error
    }
  }, [projectId, draftAssetId, selectedVersionId])

  useEffect(() => {
    if (open && draftAssetId) {
      loadDraftAsset()
    }
  }, [open, draftAssetId, taskVersion, loadDraftAsset])

  const activeDraftTask = useMemo(() => {
    if (!draftAssetId) return null
    return (
      tasks.find(
        (t) =>
          t.target_type === 'asset' &&
          t.target_id === draftAssetId &&
          (t.status === 'queued' || t.status === 'running'),
      ) || null
    )
  }, [tasks, draftAssetId])

  const latestDraftTask = useMemo(() => {
    if (!draftAssetId) return null
    return tasks.find((t) => t.target_type === 'asset' && t.target_id === draftAssetId) || null
  }, [tasks, draftAssetId])

  const isGenerating = enqueuing || Boolean(activeDraftTask) || draftAsset?.status === 'generating'

  // Light fallback poll while generating in case SSE/taskVersion hasn't fired yet
  useEffect(() => {
    if (!open || !draftAssetId || !isGenerating) return
    const timer = window.setInterval(() => {
      loadDraftAsset()
    }, 1800)
    return () => window.clearInterval(timer)
  }, [open, draftAssetId, isGenerating, loadDraftAsset])

  const activeModel = useMemo(
    () => imageCatalog.find((m) => m.key === modelKey) || imageCatalog[0],
    [imageCatalog, modelKey],
  )
  const supportedResolutions = activeModel?.resolutions || ['1K', '2K', '4K']
  const supportedRatios = useMemo(() => {
    const raw = (
      activeModel?.allowed_ratios || ['16:9', '9:16', '1:1', '4:3', '3:4', '3:2', '2:3']
    ).filter((r) => r && r !== 'auto')
    return raw.length > 0 ? raw : ['16:9', '9:16', '1:1', '4:3', '3:4']
  }, [activeModel])

  useEffect(() => {
    if (supportedResolutions.length > 0 && !supportedResolutions.includes(resolution)) {
      setResolution(supportedResolutions[0])
    }
  }, [supportedResolutions, resolution])

  const showQualitySelect = useMemo(() => {
    const mid = (activeModel?.model_id || '').toLowerCase()
    return mid.includes('tt-image-2.5') || mid.includes('tt-image-2.6')
  }, [activeModel])

  const categoryLabel = PARTITIONS.find((p) => p.key === category)?.label || '未定义'
  const useEpisodeMultiSelect = Boolean(episodes && episodes.length > 0)

  const resolveEpisodeTags = () => {
    if (useEpisodeMultiSelect) return [...selectedEpTags].sort((a, b) => a - b)
    if (epScope === 'episode' && episodeNumber) return [episodeNumber]
    if (
      epScope === 'all' &&
      (category === 'character' || category === 'scene' || category === 'prop') &&
      allEpisodeNumbers &&
      allEpisodeNumbers.length > 0
    ) {
      return [...allEpisodeNumbers].sort((a, b) => a - b)
    }
    return []
  }

  const draftVersions: AssetVersion[] = draftAsset?.versions || []
  const selectedVersion = useMemo(
    () => draftVersions.find((v) => v.id === selectedVersionId) || draftVersions[0] || null,
    [draftVersions, selectedVersionId],
  )

  const cleanupDraft = async (idToDelete: string | null) => {
    if (!projectId || !idToDelete) return
    try {
      await api.deleteAsset(projectId, idToDelete)
    } catch {
      // already removed
    }
  }

  const buildFallbackName = useCallback(() => {
    const base = lockCategory
      ? `${categoryLabel}未命名`
      : `${(sceneCode || '').trim() || `${episodeNumber || 1}-1`}未命名`
    const existing = new Set(assets.map((a) => (a.name || '').trim()))
    if (!existing.has(base)) return base
    let n = 1
    while (existing.has(`${base}（${n}）`) || existing.has(`${base}(${n})`)) {
      n += 1
    }
    return `${base}（${n}）`
  }, [lockCategory, categoryLabel, sceneCode, episodeNumber, assets])

  const defaultUnnamedPlaceholder = useMemo(() => buildFallbackName(), [buildFallbackName])

  const handleRequestClose = async () => {
    if (adopting || uploading) return
    // If generation is currently running and user closes the modal:
    // keep generating in background and auto-apply/save when finished!
    if (draftAssetId && isGenerating) {
      if (isReplaceMode && replaceAsset) {
        const finalName = name.trim() || replaceAsset.name
        try {
          await api.updateAsset(projectId, draftAssetId, {
            parent_id: `__replace__:${replaceAsset.id}`,
            name: finalName,
            prompt: prompt.trim() || replaceAsset.prompt || '',
          } as any)
          setDraftAssetId(null)
          setDraftAsset(null)
          notify(`已转入后台继续生图，完成后将自动同步替换「${replaceAsset.name}」`, 'info')
        } catch (err: any) {
          notify(err.message || '转入后台失败', 'error')
        }
        onClose()
        return
      }
      const episodeTags = resolveEpisodeTags()
      const finalName = name.trim() || buildFallbackName()
      try {
        const promoted = await api.updateAsset(projectId, draftAssetId, {
          category,
          name: finalName,
          role_type: category === 'character' ? roleType : null,
          prompt: prompt.trim(),
          episode_tags: episodeTags,
        })
        setDraftAssetId(null)
        setDraftAsset(null)
        await onSuccess(category, promoted)
        notify(`已转入后台继续生图，完成后将自动存入「${categoryLabel}」`, 'info')
      } catch (err: any) {
        notify(err.message || '转入后台失败', 'error')
      }
      onClose()
      return
    }
    if (draftAssetId && draftVersions.length > 0) {
      const ok = await confirmDelete({
        title: '放弃当前预览并关闭？',
        message: isReplaceMode
          ? `已生成 ${draftVersions.length} 版候选图尚未替换，关闭后将保留原资产不变。`
          : `已生成 ${draftVersions.length} 版预览图尚未采用，关闭后将不会保存到资产库。`,
        confirmLabel: '放弃并关闭',
      })
      if (!ok) return
      await cleanupDraft(draftAssetId)
    } else if (draftAssetId) {
      await cleanupDraft(draftAssetId)
    }
    setDraftAssetId(null)
    setDraftAsset(null)
    onClose()
  }

  const handleCategoryChange = (next: WorkbenchAssetCategory) => {
    setCategory(next)
    if (next === 'audio') {
      setMode('upload')
      if (file && !file.type.startsWith('audio/')) {
        setFile(null)
        if (previewUrl) URL.revokeObjectURL(previewUrl)
        setPreviewUrl(null)
      }
    } else if (file && file.type.startsWith('audio/')) {
      setFile(null)
      if (previewUrl) URL.revokeObjectURL(previewUrl)
      setPreviewUrl(null)
    }
  }

  const handleFileSelect = (picked: File | null) => {
    if (previewUrl) URL.revokeObjectURL(previewUrl)
    if (!picked) {
      setFile(null)
      setPreviewUrl(null)
      return
    }
    setFile(picked)
    setPreviewUrl(URL.createObjectURL(picked))
    if (!name.trim()) {
      const stem = picked.name.replace(/\.[^.]+$/, '').trim()
      if (stem) setName(stem)
    }
  }

  const handleGeneratePreview = async () => {
    if (!projectId) return
    if (category === 'audio') {
      notify('「音频」分区请使用自定义上传', 'info')
      setMode('upload')
      return
    }
    if (!prompt.trim()) {
      notify('请先填写生图提示词', 'error')
      return
    }
    const finalName = name.trim() || buildFallbackName()
    const episodeTags = resolveEpisodeTags()

    setEnqueuing(true)
    try {
      let targetId = draftAssetId
      if (!targetId) {
        const created = await api.createAsset(projectId, {
          category: '__draft__',
          parent_id: parentId || null,
          name: finalName,
          role_type: category === 'character' ? roleType : null,
          description: '',
          prompt: prompt.trim(),
          episode_tags: episodeTags,
        })
        targetId = created.id
        setDraftAssetId(created.id)
        setDraftAsset(created)
      } else {
        await api.updateAsset(projectId, targetId, {
          name: finalName,
          role_type: category === 'character' ? roleType : null,
          prompt: prompt.trim(),
          episode_tags: episodeTags,
        })
      }

      const refIds = extractAssetIdsFromPrompt(prompt)
      await api.generateAssetImage(projectId, targetId, {
        provider_id: modelKey || undefined,
        prompt: prompt.trim(),
        resolution,
        quality: showQualitySelect ? quality : '标准画质',
        ratio,
        mode: 'auto',
        reference_asset_ids: refIds,
      })
      await refreshTasks()
      await loadDraftAsset()
      notify(
        draftVersions.length > 0 ? '已开始生成新版本，请稍候对比效果' : '已开始生图，生成后可在此预览挑选',
        'info',
      )
    } catch (err: any) {
      notify(err.message || '提交生图失败', 'error')
    } finally {
      setEnqueuing(false)
    }
  }

  const handleAdoptSelectedVersion = async () => {
    if (!projectId || !draftAssetId || !selectedVersion) return
    setAdopting(true)
    try {
      if (isReplaceMode && replaceAsset) {
        const finalName = name.trim() || replaceAsset.name
        const replaced = await api.replaceAssetFromDraft(projectId, replaceAsset.id, {
          draft_asset_id: draftAssetId,
          version_id: selectedVersion.id,
          name: finalName,
          prompt: selectedVersion.prompt?.trim() || prompt.trim(),
        })
        setDraftAssetId(null)
        setDraftAsset(null)
        await onSuccess(category, replaced)
        notify(`已同步替换「${replaced.name}」`, 'success')
        onClose()
        return
      }
      const finalName = name.trim() || buildFallbackName()
      const episodeTags = resolveEpisodeTags()
      await api.selectAssetVersion(projectId, draftAssetId, selectedVersion.id)
      const promoted = await api.updateAsset(projectId, draftAssetId, {
        category,
        name: finalName,
        role_type: category === 'character' ? roleType : null,
        prompt: selectedVersion.prompt?.trim() || prompt.trim(),
        episode_tags: episodeTags,
      })
      setDraftAssetId(null)
      setDraftAsset(null)
      await onSuccess(category, promoted)
      notify(`已添加「${promoted.name}」`, 'success')
      onClose()
    } catch (err: any) {
      notify(err.message || (isReplaceMode ? '替换资产失败' : '保存资产失败'), 'error')
    } finally {
      setAdopting(false)
    }
  }

  const handleConfirmUpload = async () => {
    if (!projectId) return
    if (!file) {
      notify(category === 'audio' ? '请先选择要上传的音频文件' : '请先选择要上传的图片文件', 'error')
      return
    }
    const episodeTags = resolveEpisodeTags()
    const finalName = name.trim() || (replaceAsset ? replaceAsset.name : buildFallbackName())
    setUploading(true)
    try {
      if (draftAssetId) {
        await cleanupDraft(draftAssetId)
        setDraftAssetId(null)
        setDraftAsset(null)
      }
      if (isReplaceMode && replaceAsset) {
        let updated: Asset
        if (category === 'audio') {
          const fd = new FormData()
          fd.append('file', file)
          fd.append('voice_name', finalName)
          fd.append('sync_all_variants', 'false')
          updated = await api.uploadVoiceSample(projectId, replaceAsset.id, fd)
        } else {
          updated = await api.uploadAssetImage(projectId, replaceAsset.id, file, '替换上传')
        }
        if (finalName && finalName !== replaceAsset.name) {
          updated = await api.updateAsset(projectId, replaceAsset.id, { name: finalName })
        }
        await onSuccess(category, updated)
        notify(`已同步替换「${updated.name}」`, 'success')
        onClose()
        return
      }
      let created: Asset
      if (category === 'audio') {
        created = await api.uploadMaterial(projectId, file, finalName, 'audio')
        if (episodeTags.length > 0) {
          created = await api.updateAsset(projectId, created.id, { episode_tags: episodeTags })
        }
      } else {
        created = await api.createAsset(projectId, {
          category,
          parent_id: parentId || null,
          name: finalName,
          role_type: category === 'character' ? roleType : null,
          description: '本地上传素材',
          episode_tags: episodeTags,
        })
        created = await api.uploadAssetImage(projectId, created.id, file)
      }
      await onSuccess(category, created)
      notify(`已上传「${created.name}」`, 'success')
      onClose()
    } catch (err: any) {
      notify(err.message || (isReplaceMode ? '替换失败' : '上传失败'), 'error')
    } finally {
      setUploading(false)
    }
  }

  return (
    <>
      <Modal
        open={open}
        onClose={handleRequestClose}
        title={
          title ||
          (replaceAsset
            ? `替换资产 · ${replaceAsset.name}`
            : lockCategory
              ? `新增${categoryLabel}`
              : '新增资产 / 素材')
        }
        maxWidthClass={mode === 'generate' ? 'max-w-5xl' : 'max-w-2xl'}
        footer={
          <div className="flex w-full items-center justify-between gap-2">
            <button type="button" onClick={handleRequestClose} className="studio-btn text-xs">
              {mode === 'generate' && isGenerating ? '后台继续' : '取消'}
            </button>
            {mode === 'upload' ? (
              <button
                type="button"
                onClick={handleConfirmUpload}
                disabled={uploading || !file}
                className="studio-btn-primary text-xs"
              >
                {uploading ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />{' '}
                    {isReplaceMode ? '替换中...' : '上传中...'}
                  </>
                ) : (
                  <>
                    <Upload className="h-3.5 w-3.5" /> {isReplaceMode ? '确认替换' : '上传'}
                  </>
                )}
              </button>
            ) : (
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleGeneratePreview}
                  disabled={isGenerating || adopting || !prompt.trim()}
                  className={
                    selectedVersion ? 'studio-btn text-xs' : 'studio-btn-primary text-xs'
                  }
                >
                  {isGenerating ? (
                    <>
                      <Loader2 className="h-3.5 w-3.5 animate-spin" /> 生图中...
                    </>
                  ) : draftVersions.length > 0 ? (
                    <>
                      <RefreshCw className="h-3.5 w-3.5 text-[var(--accent)]" /> 重生
                    </>
                  ) : (
                    <>
                      <Sparkles className="h-3.5 w-3.5" /> 生图
                    </>
                  )}
                </button>
                <button
                  type="button"
                  onClick={handleAdoptSelectedVersion}
                  disabled={!selectedVersion || isGenerating || adopting}
                  className="studio-btn-primary text-xs"
                >
                  {adopting ? (
                    <>
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />{' '}
                      {isReplaceMode ? '替换中...' : '添加中...'}
                    </>
                  ) : (
                    <>
                      <Check className="h-3.5 w-3.5" /> {isReplaceMode ? '确认替换' : '添加'}
                    </>
                  )}
                </button>
              </div>
            )}
          </div>
        }
      >
        <div
          className={
            mode === 'generate'
              ? 'grid grid-cols-1 gap-5 lg:grid-cols-12'
              : 'space-y-4'
          }
        >
          {/* Left Form Column */}
          <div className={mode === 'generate' ? 'lg:col-span-7 space-y-3.5' : 'space-y-4'}>
            {/* Step 1: Mode Switch */}
            <div>
              <label className="mb-1.5 block text-xs text-[var(--text-secondary)]">
                {isReplaceMode ? '替换方式' : '添加方式'}
              </label>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  disabled={category === 'audio'}
                  onClick={() => setMode('generate')}
                  className={`flex items-center justify-center gap-1.5 rounded-xl px-3 py-2 text-xs font-medium transition cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed ${
                    mode === 'generate'
                      ? 'bg-[var(--accent)] text-white shadow-sm ring-1 ring-[var(--accent)]'
                      : 'bg-[var(--bg-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                  }`}
                  title={
                    category === 'audio'
                      ? '音频分区仅支持自定义上传'
                      : '选择生图模型生成多版预览，满意后再入库'
                  }
                >
                  <Sparkles className="h-3.5 w-3.5" /> 选模型生图
                </button>
                <button
                  type="button"
                  onClick={() => setMode('upload')}
                  className={`flex items-center justify-center gap-1.5 rounded-xl px-3 py-2 text-xs font-medium transition cursor-pointer ${
                    mode === 'upload'
                      ? 'bg-[var(--accent)] text-white shadow-sm ring-1 ring-[var(--accent)]'
                      : 'bg-[var(--bg-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <Upload className="h-3.5 w-3.5" /> 自定义上传
                </button>
              </div>
            </div>

            {/* Step 2: Target Partition (hidden when category is pre-locked or replacing) */}
            {!lockCategory && !isReplaceMode && (
              <div>
                <div className="mb-1.5 flex items-center justify-between gap-2">
                  <label className="text-xs text-[var(--text-secondary)]">存放分区</label>
                  {!useEpisodeMultiSelect && episodeNumber && (
                    <div className="inline-flex rounded-lg bg-[var(--bg-subtle)] p-0.5 text-[10.5px]">
                      <button
                        type="button"
                        onClick={() => setEpScope('episode')}
                        className={`rounded-md px-2 py-0.5 font-medium transition cursor-pointer ${
                          epScope === 'episode'
                            ? 'bg-[var(--accent)] text-white shadow-sm'
                            : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                        }`}
                      >
                        仅第{episodeNumber}集
                      </button>
                      <button
                        type="button"
                        onClick={() => setEpScope('all')}
                        className={`rounded-md px-2 py-0.5 font-medium transition cursor-pointer ${
                          epScope === 'all'
                            ? 'bg-[var(--accent)] text-white shadow-sm'
                            : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                        }`}
                      >
                        全剧通用
                      </button>
                    </div>
                  )}
                </div>
                <div className="grid grid-cols-6 gap-1.5">
                  {PARTITIONS.map((p) => {
                    const active = category === p.key
                    return (
                      <button
                        key={p.key}
                        type="button"
                        onClick={() => handleCategoryChange(p.key)}
                        className={`rounded-lg py-1.5 text-xs transition cursor-pointer ${
                          active
                            ? 'bg-[var(--accent)] font-semibold text-white shadow-sm ring-1 ring-[var(--accent)]'
                            : 'bg-[var(--bg-subtle)] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                        }`}
                      >
                        {p.label}
                      </button>
                    )
                  })}
                </div>
              </div>
            )}

            {/* Step 3: Name */}
            <div>
              <label className="mb-1 block text-xs text-[var(--text-secondary)]">名称</label>
              <input
                className="studio-input text-xs"
                placeholder={`留空默认：${defaultUnnamedPlaceholder}`}
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </div>

            {/* Role Classification (whenever category is character and creating) */}
            {category === 'character' && !isReplaceMode && (
              <div>
                <label className="mb-1.5 block text-xs text-[var(--text-secondary)]">
                  角色分类
                </label>
                <div className="grid grid-cols-4 gap-1.5">
                  {ROLE_TYPES.map((rt) => {
                    const active = roleType === rt
                    return (
                      <button
                        key={rt}
                        type="button"
                        onClick={() => setRoleType(rt)}
                        className={`rounded-lg py-1.5 text-xs transition cursor-pointer ${
                          active
                            ? 'bg-[var(--accent)] font-semibold text-white shadow-sm ring-1 ring-[var(--accent)]'
                            : 'bg-[var(--bg-subtle)] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                        }`}
                      >
                        {rt}
                      </button>
                    )
                  })}
                </div>
              </div>
            )}

            {/* Optional Multi-Episode Picker (for AssetsPage creating) */}
            {useEpisodeMultiSelect && episodes && !isReplaceMode && (
              <div>
                <div className="mb-1.5 flex items-center justify-between gap-2">
                  <label className="text-xs text-[var(--text-secondary)]">
                    关联集数
                    <span className="ml-1.5 text-[11px] font-medium text-[var(--accent-text)]">
                      （已选 {selectedEpTags.length} 集）
                    </span>
                  </label>
                  <div className="flex items-center gap-2 text-[11px]">
                    <button
                      type="button"
                      onClick={() => setSelectedEpTags(episodes.map((ep) => ep.episode_number))}
                      className="text-[var(--accent-text)] hover:underline cursor-pointer"
                    >
                      全选
                    </button>
                    {selectedEpTags.length > 0 && (
                      <button
                        type="button"
                        onClick={() => setSelectedEpTags([])}
                        className="text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                      >
                        清空
                      </button>
                    )}
                  </div>
                </div>
                <div className="flex max-h-24 flex-wrap gap-1.5 overflow-y-auto pr-0.5">
                  {episodes.map((ep) => {
                    const checked = selectedEpTags.includes(ep.episode_number)
                    return (
                      <button
                        key={ep.id}
                        type="button"
                        onClick={() =>
                          setSelectedEpTags((prev) =>
                            checked
                              ? prev.filter((x) => x !== ep.episode_number)
                              : [...prev, ep.episode_number],
                          )
                        }
                        className={`inline-flex items-center gap-1 rounded-lg px-2 py-0.5 text-[11px] transition cursor-pointer ${
                          checked
                            ? 'bg-[var(--accent)] font-semibold text-white shadow-sm ring-1 ring-[var(--accent)]'
                            : 'bg-[var(--bg-subtle)] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                        }`}
                      >
                        {checked && <Check className="h-2.5 w-2.5 shrink-0" />}
                        第{ep.episode_number}集
                      </button>
                    )
                  })}
                </div>
              </div>
            )}

            {/* Step 4A: Generate Fields */}
            {mode === 'generate' && (
              <div className="space-y-3">
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  <div className="sm:col-span-2">
                    <label className="mb-1 block text-xs text-[var(--text-secondary)]">
                      生图模型
                    </label>
                    <select
                      className="studio-input text-xs"
                      value={modelKey}
                      onChange={(e) => setModelKey(e.target.value)}
                    >
                      {imageCatalog.length === 0 ? (
                        <option value="">暂无可用生图模型（请先在模型与API配置）</option>
                      ) : (
                        imageCatalog.map((m) => (
                          <option key={m.key} value={m.key}>
                            {m.name}
                            {m.price_label ? ` · ${m.price_label}` : ''}
                          </option>
                        ))
                      )}
                    </select>
                  </div>
                  <div>
                    <label className="mb-1 block text-xs text-[var(--text-secondary)]">
                      画幅比例
                    </label>
                    <select
                      className="studio-input text-xs"
                      value={ratio}
                      onChange={(e) => setRatio(e.target.value)}
                    >
                      <option value="auto">自动（优先按提示词）</option>
                      {supportedRatios.map((r) => (
                        <option key={r} value={r}>
                          {r}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="mb-1 block text-xs text-[var(--text-secondary)]">
                      分辨率
                    </label>
                    <select
                      className="studio-input text-xs"
                      value={resolution}
                      onChange={(e) => setResolution(e.target.value)}
                    >
                      {supportedResolutions.map((r) => (
                        <option key={r} value={r}>
                          {r}
                        </option>
                      ))}
                    </select>
                  </div>
                  {showQualitySelect && (
                    <div className="sm:col-span-2">
                      <label className="mb-1 block text-xs text-[var(--text-secondary)]">画质</label>
                      <select
                        className="studio-input text-xs"
                        value={quality}
                        onChange={(e) => setQuality(e.target.value)}
                      >
                        <option value="标准画质">标准画质</option>
                        <option value="高清">高清</option>
                      </select>
                    </div>
                  )}
                </div>

                <div>
                  <label className="mb-1 block text-xs text-[var(--text-secondary)]">
                    生图提示词
                  </label>
                  <RichPromptEditor
                    value={prompt}
                    onChange={(val) => setPrompt(val)}
                    assets={assets.filter((a) => a.category !== 'audio')}
                    showSyncedVoices={false}
                    placeholder="输入提示词，按 @ 搜索并引用已有资产..."
                    editorClassName="min-h-[210px] max-h-[300px]"
                  />
                </div>
              </div>
            )}

            {/* Step 4B: Upload Fields */}
            {mode === 'upload' && (
              <div>
                <label className="mb-1.5 block text-xs text-[var(--text-secondary)]">
                  {category === 'audio' ? '选择音频文件' : '选择图片文件'}
                </label>
                <div className="card-subtle p-3">
                  {file && previewUrl ? (
                    <div className="flex items-center justify-between gap-3">
                      <div className="flex items-center gap-3 min-w-0 flex-1">
                        {category === 'audio' ? (
                          <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl bg-[var(--success-soft)] text-[var(--success)]">
                            <Volume2 className="h-5 w-5" />
                          </div>
                        ) : (
                          <img
                            src={previewUrl}
                            alt={file.name}
                            className="h-16 w-16 shrink-0 rounded-xl object-cover bg-[var(--bg-media)]"
                          />
                        )}
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="truncate text-xs font-medium text-[var(--text-primary)]">
                            {file.name}
                          </div>
                          {category === 'audio' ? (
                            <audio controls src={previewUrl} className="h-7 w-full max-w-[260px]" />
                          ) : (
                            <div className="text-[11px] text-[var(--text-muted)]">
                              {(file.size / 1024).toFixed(0)} KB ·{' '}
                              {isReplaceMode
                                ? '确认后将同步替换所有已引用的分镜与资产库'
                                : `确认后直接存入「${categoryLabel}」分区`}
                            </div>
                          )}
                        </div>
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <label className="studio-btn cursor-pointer px-2.5 py-1 text-[11px]">
                          重选
                          <input
                            type="file"
                            accept={category === 'audio' ? 'audio/*' : 'image/*'}
                            className="hidden"
                            onChange={(e) => {
                              const f = e.target.files?.[0] || null
                              e.target.value = ''
                              if (f) handleFileSelect(f)
                            }}
                          />
                        </label>
                        <button
                          type="button"
                          onClick={() => handleFileSelect(null)}
                          className="studio-icon-btn p-1.5 hover:text-[var(--danger)]"
                          title="移除文件"
                        >
                          <X className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>
                  ) : (
                    <label className="flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-[var(--hairline)] py-8 text-center cursor-pointer hover:border-[var(--accent)]/60 hover:bg-[var(--bg-hover)]/40 transition">
                      {category === 'audio' ? (
                        <Volume2 className="h-6 w-6 text-[var(--success)] opacity-80" />
                      ) : (
                        <ImagePlus className="h-6 w-6 text-[var(--accent)] opacity-80" />
                      )}
                      <div className="text-xs font-medium text-[var(--text-primary)]">
                        点击选择
                        {category === 'audio'
                          ? '音频文件（MP3 / WAV / M4A 等）'
                          : '本地图片（PNG / JPG / WEBP 等）'}
                      </div>
                      <div className="text-[11px] text-[var(--text-muted)]">
                        {isReplaceMode
                          ? '替换后将自动同步更新资产库以及所有引用该资产的分镜'
                          : `上传后将自动归入「${categoryLabel}」分区并支持在分镜提示词中 @ 引用`}
                      </div>
                      <input
                        type="file"
                        accept={category === 'audio' ? 'audio/*' : 'image/*'}
                        className="hidden"
                        onChange={(e) => {
                          const f = e.target.files?.[0] || null
                          e.target.value = ''
                          if (f) handleFileSelect(f)
                        }}
                      />
                    </label>
                  )}
                </div>
              </div>
            )}
          </div>

          {/* Right Preview & Multi-Version Picker Column (Generate mode only) */}
          {mode === 'generate' && (
            <div className="lg:col-span-5 flex flex-col gap-3">
              <div className="text-xs font-medium text-[var(--text-secondary)]">预览</div>

              {/* Main Preview Canvas */}
              <div
                className="relative flex min-h-[300px] flex-1 items-center justify-center overflow-hidden rounded-2xl border border-[var(--hairline)]"
                style={{ backgroundColor: 'var(--bg-media)' }}
              >
                {selectedVersion ? (
                  <>
                    <img
                      src={selectedVersion.image_url}
                      alt={selectedVersion.label}
                      onClick={() => setLightboxOpen(true)}
                      className="max-h-[360px] w-full object-contain cursor-zoom-in"
                    />
                    <span className="pointer-events-none absolute left-2.5 top-2.5 rounded-lg bg-black/65 px-2 py-0.5 text-[10.5px] font-medium text-white backdrop-blur-sm">
                      {selectedVersion.label}
                      {selectedVersion.resolution ? ` · ${selectedVersion.resolution}` : ''}
                    </span>
                  </>
                ) : !isGenerating && isReplaceMode && replaceAsset?.image_url ? (
                  <>
                    <img
                      src={replaceAsset.image_url}
                      alt={replaceAsset.name}
                      onClick={() => setLightboxOpen(true)}
                      className="max-h-[360px] w-full object-contain cursor-zoom-in opacity-90"
                    />
                    <span className="pointer-events-none absolute left-2.5 top-2.5 rounded-lg bg-black/65 px-2 py-0.5 text-[10.5px] font-medium text-white backdrop-blur-sm">
                      当前原图
                    </span>
                  </>
                ) : !isGenerating ? (
                  <div className="flex flex-col items-center justify-center gap-2 px-6 text-center text-[var(--text-muted)]">
                    <ImagePlus className="h-8 w-8 opacity-40" />
                    <div className="text-xs">暂无预览图</div>
                  </div>
                ) : null}

                {isGenerating && (
                  <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-black/50 text-white backdrop-blur-[2px]">
                    <Loader2 className="h-7 w-7 animate-spin" />
                    <div className="text-xs font-medium">生图中...</div>
                    {activeDraftTask?.progress ? (
                      <div className="text-[11px] opacity-80">{activeDraftTask.progress}%</div>
                    ) : null}
                  </div>
                )}
              </div>

              {/* Error banner if latest generation failed */}
              {!isGenerating && latestDraftTask?.status === 'failed' && (
                <div className="flex items-start gap-2 rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-[11px] text-rose-600 dark:text-rose-300">
                  <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <div className="min-w-0 break-words">
                    生图失败：{latestDraftTask.error_message || '请重试'}
                  </div>
                </div>
              )}

              {/* Candidate Versions Strip */}
              {draftVersions.length > 0 && (
                <div className="card-subtle p-2.5 space-y-2">
                  <div className="flex items-center justify-between text-[11px] text-[var(--text-secondary)]">
                    <span>候选版本</span>
                    {selectedVersion?.prompt?.trim() && (
                      <button
                        type="button"
                        onClick={() => {
                          setPrompt(selectedVersion.prompt)
                          notify('已填入提示词', 'info')
                        }}
                        className="text-[var(--accent-text)] hover:underline cursor-pointer"
                      >
                        填入提示词
                      </button>
                    )}
                  </div>
                  <div className="flex gap-2 overflow-x-auto pb-1">
                    {draftVersions.map((v, idx) => {
                      const picked = selectedVersion?.id === v.id
                      return (
                        <button
                          key={v.id}
                          type="button"
                          onClick={() => setSelectedVersionId(v.id)}
                          className={`relative w-20 shrink-0 overflow-hidden rounded-xl text-left transition cursor-pointer ${
                            picked
                              ? 'ring-2 ring-[var(--accent)] bg-[var(--accent-soft)]'
                              : 'bg-[var(--bg-surface)] opacity-80 hover:opacity-100'
                          }`}
                          title={`${v.label}（点击切换预览）`}
                        >
                          <div
                            className="h-14 w-full"
                            style={{ backgroundColor: 'var(--bg-media)' }}
                          >
                            <img
                              src={v.image_url}
                              alt={v.label}
                              className="h-full w-full object-cover"
                            />
                          </div>
                          {picked && (
                            <span className="absolute right-1 top-1 rounded-full bg-[var(--accent)] p-0.5 text-white shadow">
                              <Check className="h-2.5 w-2.5" />
                            </span>
                          )}
                          <div className="truncate px-1.5 py-1 text-center text-[10px] font-medium text-[var(--text-primary)]">
                            第 {draftVersions.length - idx} 版
                          </div>
                        </button>
                      )
                    })}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </Modal>

      <ImageLightboxModal
        open={lightboxOpen && Boolean(selectedVersion?.image_url || (isReplaceMode && replaceAsset?.image_url))}
        src={selectedVersion?.image_url || (isReplaceMode ? replaceAsset?.image_url || null : null)}
        title={
          selectedVersion
            ? `${name.trim() || categoryLabel} · ${selectedVersion.label}`
            : replaceAsset
              ? `${replaceAsset.name} · 当前原图`
              : undefined
        }
        onClose={() => setLightboxOpen(false)}
      />
    </>
  )
}
