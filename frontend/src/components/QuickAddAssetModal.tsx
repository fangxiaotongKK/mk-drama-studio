import {
  AlertCircle,
  Check,
  FolderPlus,
  ImagePlus,
  Loader2,
  RefreshCw,
  Search,
  Sparkles,
  Trash2,
  Upload,
  Volume2,
  X,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { api } from '../api/client'
import { useStudio } from '../context/StudioContext'
import type { Asset, AssetVersion, CatalogModelItem, Episode } from '../types'
import { ImageLightboxModal } from './ImageLightboxModal'
import { ModelSelect } from './ModelSelect'
import { Modal } from './OverlayPrimitives'
import {
  extractAssetIdsFromPrompt,
  RichPromptEditor,
  type RichPromptEditorHandle,
} from './RichPromptEditor'
import { syncNameWithEpisodes } from '../utils/assetDisplay'
import { extractClipboardImageFiles } from '../utils/clipboardImage'
import {
  getLastImageModelKey,
  resolvePreferredCatalogKey,
  setLastImageModelKey,
} from '../utils/modelPreferences'
import { isCanvasNodeDragEvent, readCanvasNodeDragPayload } from '../utils/canvasDrag'

function getAssetEntityKey(asset: Pick<Asset, 'category' | 'name'>): string {
  const raw = (asset.name || '').trim()
  if (!raw) return ''
  if (asset.category === 'character') {
    const stripped = raw.replace(/^(?:人物|角色|群像)[_\-\s·]+/, '')
    const base = stripped.split(/[_\-·（(\s]/)[0]?.trim() || stripped
    return base.toLowerCase()
  }
  if (asset.category === 'scene') {
    let stripped = raw.replace(
      /^(?:(?:反打|正打|左侧?|右侧?|前|后|内|外|远景|近景|特写|俯拍|仰拍|全景|中景)[\s_\-·]*)?场景[_\-\s·]+/,
      '',
    )
    stripped = stripped.replace(/^第[\d+\-,、~～]+集[_\-\s·]+/, '')
    const base = stripped.split(/[_\-·（(\s]/)[0]?.trim() || stripped
    return base.toLowerCase()
  }
  if (asset.category === 'prop') {
    let stripped = raw.replace(/^道具[_\-\s·]+/, '')
    stripped = stripped.replace(/^第[\d+\-,、~～]+集[_\-\s·]+/, '')
    const base = stripped.split(/[_\-·（(\s]/)[0]?.trim() || stripped
    return base.toLowerCase()
  }
  return raw.toLowerCase()
}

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
  defaultPrompt?: string
  defaultRoleType?: string
  episodes?: Episode[]
  defaultEpisodeTags?: number[]
  defaultResolution?: string
  replaceAsset?: Asset | null
  dockLeftPct?: number | null
  assets: Asset[]
  onAssetsChanged?: () => Promise<void> | void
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
  defaultPrompt = '',
  defaultRoleType = '主角',
  episodes,
  defaultEpisodeTags,
  defaultResolution = '2K',
  replaceAsset = null,
  dockLeftPct = null,
  assets,
  onAssetsChanged,
  onSuccess,
}: QuickAddAssetModalProps) {
  const { notify, confirmDelete, providers, tasks, taskVersion, refreshTasks } = useStudio()
  const isReplaceMode = Boolean(replaceAsset)
  const canPickFromOtherEp = Boolean(episodeNumber && !isReplaceMode && !lockCategory && !parentId)

  const [mode, setMode] = useState<'generate' | 'upload' | 'from_other_ep'>(
    defaultCategory === 'audio' ? 'upload' : 'generate',
  )
  // "从其他集添加" picker state
  const [otherEpFilter, setOtherEpFilter] = useState<string>('all')
  const [otherCatFilter, setOtherCatFilter] = useState<'all' | WorkbenchAssetCategory>('all')
  const [otherSearch, setOtherSearch] = useState('')
  const [otherSelectedIds, setOtherSelectedIds] = useState<string[]>([])
  const [otherAdding, setOtherAdding] = useState(false)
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

  // Reference image picker state (同人物服装 / 本地上传) for generate mode
  const promptEditorRef = useRef<RichPromptEditorHandle | null>(null)
  const [refTab, setRefTab] = useState<'peers' | 'upload'>('peers')
  const [localUploadedRefs, setLocalUploadedRefs] = useState<Asset[]>([])
  const [removedRefIds, setRemovedRefIds] = useState<string[]>([])
  const [refDragging, setRefDragging] = useState(false)
  const [refUploading, setRefUploading] = useState(false)
  const [uploadDragging, setUploadDragging] = useState(false)
  const [canvasDropOver, setCanvasDropOver] = useState(false)
  const [hoverRefPreview, setHoverRefPreview] = useState<{
    src: string
    name: string
    top: number
    left: number
  } | null>(null)

  const openRefHoverPreview = (e: React.MouseEvent<HTMLElement>, src: string, name: string) => {
    const rect = e.currentTarget.getBoundingClientRect()
    const cardW = 304
    const cardH = 264
    const vw = window.innerWidth
    const vh = window.innerHeight
    const spaceRight = vw - rect.right - 16
    const left =
      spaceRight >= cardW
        ? rect.right + 12
        : rect.left >= cardW + 20
          ? rect.left - cardW - 12
          : Math.max(12, Math.min(vw - cardW - 12, rect.left))
    const top = Math.max(12, Math.min(vh - cardH - 12, rect.top - 40))
    setHoverRefPreview({ src, name, top, left })
  }

  const handleUploadRefFiles = useCallback(
    async (fileList: FileList | File[] | null) => {
      if (!fileList || !projectId) return
      const files = Array.from(fileList).filter((f) => f.type.startsWith('image/'))
      if (files.length === 0) {
        notify('请拖入或选择图片文件（PNG / JPG / WEBP 等）', 'error')
        return
      }
      setRefUploading(true)
      try {
        const uploaded: Asset[] = []
        for (const f of files) {
          const created = await api.uploadMaterial(projectId, f, f.name, 'material')
          uploaded.push(created)
          setLocalUploadedRefs((prev) => [created, ...prev])
          promptEditorRef.current?.insertAsset(created)
        }
        await onAssetsChanged?.()
        notify(
          uploaded.length === 1
            ? `已上传并引用：${uploaded[0].name}`
            : `已批量上传并引用 ${uploaded.length} 张参考图`,
          'success',
        )
      } catch (err: any) {
        notify(err.message || '上传参考图失败', 'error')
      } finally {
        setRefUploading(false)
      }
    },
    [projectId, onAssetsChanged, notify],
  )

  const effectiveAssets = useMemo(() => {
    const removedSet = new Set(removedRefIds)
    const base = assets.filter((a) => !removedSet.has(a.id))
    const seen = new Set(base.map((a) => a.id))
    const merged = [...base]
    for (const extra of localUploadedRefs) {
      if (!seen.has(extra.id) && !removedSet.has(extra.id)) {
        merged.push(extra)
        seen.add(extra.id)
      }
    }
    return merged
  }, [assets, localUploadedRefs, removedRefIds])

  const parentAsset = useMemo(
    () => (parentId ? effectiveAssets.find((a) => a.id === parentId) || null : null),
    [parentId, effectiveAssets],
  )

  const peerCandidates = useMemo(() => {
    if (category !== 'character' && category !== 'scene' && category !== 'prop') return []
    const anchorAsset = parentAsset || replaceAsset
    const anchorRootId = anchorAsset ? anchorAsset.parent_id || anchorAsset.id : null
    const anchorRootAsset = anchorRootId
      ? effectiveAssets.find((a) => a.id === anchorRootId) || anchorAsset
      : anchorAsset
    const anchorKeys = new Set<string>(
      [
        anchorAsset ? getAssetEntityKey(anchorAsset) : '',
        anchorRootAsset ? getAssetEntityKey(anchorRootAsset) : '',
        name.trim() ? getAssetEntityKey({ category, name }) : '',
      ].filter(Boolean),
    )
    if (!anchorRootId && anchorKeys.size === 0) return []
    // Pull in entire parent/sub-variant family for every matched peer entity
    const matchedRootIds = new Set<string>(anchorRootId ? [anchorRootId] : [])
    for (const a of effectiveAssets) {
      if (a.category !== category) continue
      const aKey = getAssetEntityKey(a)
      if (aKey && anchorKeys.has(aKey)) {
        matchedRootIds.add(a.parent_id || a.id)
      }
    }
    return effectiveAssets
      .filter((a) => {
        if (a.category !== category) return false
        if (replaceAsset && a.id === replaceAsset.id) return false
        const aRootId = a.parent_id || a.id
        const aKey = getAssetEntityKey(a)
        return matchedRootIds.has(aRootId) || (Boolean(aKey) && anchorKeys.has(aKey))
      })
      .sort((a, b) => {
        if (parentAsset) {
          if (a.id === parentAsset.id) return -1
          if (b.id === parentAsset.id) return 1
        }
        const rank = (item: Asset) => (item.image_url ? 0 : item.status === 'generating' ? 1 : 2)
        const diff = rank(a) - rank(b)
        if (diff !== 0) return diff
        const subDiff = (a.parent_id ? 1 : 0) - (b.parent_id ? 1 : 0)
        if (subDiff !== 0) return subDiff
        return a.name.localeCompare(b.name, 'zh-CN')
      })
  }, [effectiveAssets, category, parentAsset, replaceAsset, name])

  const uploadCandidates = useMemo(
    () => effectiveAssets.filter((a) => a.category === 'material' && Boolean(a.image_url)),
    [effectiveAssets],
  )

  useEffect(() => {
    if (!open) return
    const initCat = ((replaceAsset?.category as WorkbenchAssetCategory) || defaultCategory) as WorkbenchAssetCategory
    setCategory(initCat)
    setMode(initCat === 'audio' ? 'upload' : 'generate')
    setEpScope(episodeNumber ? 'episode' : 'all')
    setSelectedEpTags(defaultEpisodeTags ? [...defaultEpisodeTags] : [])
    setRoleType(replaceAsset?.role_type || defaultRoleType || '主角')
    setName(replaceAsset ? replaceAsset.name : defaultName || '')
    setPrompt(replaceAsset ? replaceAsset.prompt || '' : defaultPrompt || '')
    setRatio('auto')
    setRefTab('peers')
    setLocalUploadedRefs([])
    setRemovedRefIds([])
    setHoverRefPreview(null)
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
    setOtherEpFilter(episodeNumber && episodeNumber > 1 ? String(episodeNumber - 1) : 'all')
    setOtherCatFilter('all')
    setOtherSearch('')
    setOtherSelectedIds([])
    setOtherAdding(false)
  }, [
    open,
    replaceAsset,
    defaultCategory,
    episodeNumber,
    defaultName,
    defaultPrompt,
    defaultRoleType,
    defaultEpisodeTags,
  ])

  useEffect(() => {
    if (!open) return
    api
      .listModelCatalog('image')
      .then((list) => {
        setImageCatalog(list)
        setModelKey((prev) =>
          resolvePreferredCatalogKey(list, getLastImageModelKey(), prev),
        )
      })
      .catch(() => {})
  }, [open, providers])

  useEffect(() => {
    return () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl)
    }
  }, [previewUrl])

  // Support Ctrl+V pasting clipboard images directly in both Upload mode and Reference Upload tab
  useEffect(() => {
    if (!open) return
    const onPaste = (e: ClipboardEvent) => {
      const files = extractClipboardImageFiles(e)
      if (files.length === 0) return
      if (mode === 'upload') {
        if (category === 'audio') {
          notify('当前选择的是音频分区，请选择或拖入音频文件', 'info')
          return
        }
        e.preventDefault()
        handleFileSelect(files[0])
        notify('已从剪贴板粘贴图片，点击「上传」即可保存', 'success')
      } else if (mode === 'generate') {
        e.preventDefault()
        setRefTab('upload')
        handleUploadRefFiles(files)
      }
    }
    window.addEventListener('paste', onPaste)
    return () => window.removeEventListener('paste', onPaste)
  }, [open, mode, category, handleUploadRefFiles, notify])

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

  const updateSelectedEpTags = useCallback((nextRaw: number[]) => {
    const sorted = Array.from(new Set(nextRaw)).sort((a, b) => a - b)
    setSelectedEpTags(sorted)
    setName((prev) => syncNameWithEpisodes(prev, sorted, true))
  }, [])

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

  const otherEpisodeNumbers = useMemo(() => {
    const nums = new Set<number>()
    for (const n of allEpisodeNumbers || []) {
      if (Number.isFinite(n) && n !== episodeNumber) nums.add(n)
    }
    for (const a of effectiveAssets) {
      if ((a.category as string) === '__draft__') continue
      for (const n of a.episode_tags || []) {
        if (Number.isFinite(n) && n !== episodeNumber) nums.add(n)
      }
    }
    return Array.from(nums).sort((a, b) => a - b)
  }, [allEpisodeNumbers, effectiveAssets, episodeNumber])

  const otherEpisodeEligibleBase = useMemo(() => {
    if (!episodeNumber) return []
    return effectiveAssets.filter((a) => {
      if ((a.category as string) === '__draft__') return false
      const tags = a.episode_tags || []
      // Exclude assets already associated with the current episode
      if (tags.includes(episodeNumber)) return false
      if (otherEpFilter !== 'all') {
        const targetEp = Number(otherEpFilter)
        if (!tags.includes(targetEp)) return false
      }
      return true
    })
  }, [effectiveAssets, episodeNumber, otherEpFilter])

  const otherCatCounts = useMemo(() => {
    const counts: Record<string, number> = {
      all: otherEpisodeEligibleBase.length,
      character: 0,
      scene: 0,
      prop: 0,
      material: 0,
      audio: 0,
      undefined: 0,
    }
    for (const a of otherEpisodeEligibleBase) {
      if (a.category in counts) counts[a.category] += 1
    }
    return counts
  }, [otherEpisodeEligibleBase])

  const otherFilteredAssets = useMemo(() => {
    const q = otherSearch.trim().toLowerCase()
    const list = otherEpisodeEligibleBase.filter((a) => {
      if (otherCatFilter !== 'all' && a.category !== otherCatFilter) return false
      if (q && !a.name.toLowerCase().includes(q)) return false
      return true
    })
    return [...list].sort((a, b) => {
      if (a.category === 'material' && b.category === 'material') {
        return (b.created_at || b.updated_at || '').localeCompare(a.created_at || a.updated_at || '')
      }
      const hasA = a.image_url || a.category === 'audio' ? 0 : 1
      const hasB = b.image_url || b.category === 'audio' ? 0 : 1
      if (hasA !== hasB) return hasA - hasB
      return (b.created_at || b.updated_at || '').localeCompare(a.created_at || a.updated_at || '')
    })
  }, [otherEpisodeEligibleBase, otherCatFilter, otherSearch])

  const handleConfirmAddFromOtherEp = async () => {
    if (!projectId || !episodeNumber || otherSelectedIds.length === 0) return
    setOtherAdding(true)
    try {
      const targetAssets = effectiveAssets.filter((a) => otherSelectedIds.includes(a.id))
      let lastUpdated: Asset | null = null
      let firstCat: WorkbenchAssetCategory = defaultCategory
      for (let i = 0; i < targetAssets.length; i++) {
        const a = targetAssets[i]
        const nextEps = Array.from(new Set([...(a.episode_tags || []), episodeNumber])).sort(
          (x, y) => x - y,
        )
        const nextName = syncNameWithEpisodes(a.name, nextEps)
        const updated = await api.updateAsset(projectId, a.id, {
          episode_tags: nextEps,
          ...(nextName && nextName !== a.name ? { name: nextName } : {}),
        })
        if (i === 0) firstCat = (updated.category as WorkbenchAssetCategory) || defaultCategory
        lastUpdated = updated
      }
      await onAssetsChanged?.()
      if (lastUpdated) {
        await onSuccess(firstCat, lastUpdated)
      }
      notify(`已将 ${targetAssets.length} 项资产添加到第${episodeNumber}集`, 'success')
      onClose()
    } catch (err: any) {
      notify(err?.message || '添加到本集失败', 'error')
    } finally {
      setOtherAdding(false)
    }
  }

  const handleCanvasDropOnModal = async (e: React.DragEvent) => {
    if (!isCanvasNodeDragEvent(e)) return
    e.preventDefault()
    e.stopPropagation()
    setCanvasDropOver(false)
    setUploadDragging(false)
    const payload = readCanvasNodeDragPayload(e)
    if (!payload || !payload.mediaUrl) return
    if (category === 'audio') {
      notify('当前分区为音频，请上传音频文件', 'error')
      return
    }
    if (payload.kind !== 'image') {
      notify('请从右侧画布拖入图片节点', 'error')
      return
    }
    try {
      const resp = await fetch(payload.mediaUrl)
      if (!resp.ok) throw new Error('读取画布原图失败')
      const blob = await resp.blob()
      const ext =
        blob.type.includes('jpeg') || blob.type.includes('jpg')
          ? '.jpg'
          : blob.type.includes('webp')
            ? '.webp'
            : '.png'
      const rawTitle = (payload.name || 'canvas_image').replace(/[\\/:*?"<>|]/g, '_').trim()
      const fileName = rawTitle.endsWith(ext) ? rawTitle : `${rawTitle}${ext}`
      const f = new File([blob], fileName, { type: blob.type || 'image/png' })
      setMode('upload')
      handleFileSelect(f)
      notify(
        isReplaceMode
          ? '已从画布无损拖入原图，点击「确认替换」即可保存'
          : '已从画布无损拖入原图，点击「上传」即可保存到子形态',
        'success',
      )
    } catch (err: any) {
      notify(err?.message || '拖入画布原图失败', 'error')
    }
  }

  return (
    <>
      <Modal
        open={open}
        onClose={handleRequestClose}
        dockLeftPct={dockLeftPct}
        title={
          title ||
          (replaceAsset
            ? `替换资产 · ${replaceAsset.name}`
            : lockCategory
              ? `新增${categoryLabel}`
              : '新增资产 / 素材')
        }
        maxWidthClass={
          dockLeftPct
            ? 'max-w-full'
            : mode === 'generate'
              ? 'max-w-5xl'
              : mode === 'from_other_ep'
                ? 'max-w-3xl'
                : 'max-w-2xl'
        }
        footer={
          <div className="flex w-full items-center justify-between gap-2">
            <button type="button" onClick={handleRequestClose} className="studio-btn text-xs">
              {mode === 'generate' && isGenerating ? '后台继续' : '取消'}
            </button>
            {mode === 'from_other_ep' ? (
              <div className="flex items-center gap-3">
                {otherSelectedIds.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setOtherSelectedIds([])}
                    className="text-xs text-[var(--text-muted)] hover:text-[var(--text-primary)] underline cursor-pointer"
                  >
                    清空已选 ({otherSelectedIds.length})
                  </button>
                )}
                <button
                  type="button"
                  onClick={handleConfirmAddFromOtherEp}
                  disabled={otherAdding || otherSelectedIds.length === 0}
                  className="studio-btn-primary text-xs"
                >
                  {otherAdding ? (
                    <>
                      <Loader2 className="h-3.5 w-3.5 animate-spin" /> 添加中...
                    </>
                  ) : (
                    <>
                      <Check className="h-3.5 w-3.5" /> 添加到第{episodeNumber}集
                      {otherSelectedIds.length > 0 ? ` (${otherSelectedIds.length})` : ''}
                    </>
                  )}
                </button>
              </div>
            ) : mode === 'upload' ? (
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
          onDragOver={(e) => {
            if (isCanvasNodeDragEvent(e)) {
              e.preventDefault()
              e.stopPropagation()
              e.dataTransfer.dropEffect = 'copy'
              if (!canvasDropOver) setCanvasDropOver(true)
            }
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
              setCanvasDropOver(false)
            }
          }}
          onDrop={handleCanvasDropOnModal}
          className={`relative ${
            mode === 'generate'
              ? dockLeftPct
                ? 'grid grid-cols-1 gap-4 xl:grid-cols-12'
                : 'grid grid-cols-1 gap-5 lg:grid-cols-12'
              : 'space-y-4'
          }`}
        >
          {canvasDropOver && (
            <div className="pointer-events-none absolute inset-0 z-30 flex items-center justify-center rounded-2xl border-2 border-dashed border-[var(--accent)] bg-[var(--accent-soft)]/70 backdrop-blur-[2px]">
              <div className="rounded-xl bg-[var(--bg-elevated)] px-4 py-2.5 text-xs font-semibold text-[var(--accent-text)] shadow-lg">
                松开即可将画布无损原图上传为当前{categoryLabel}
              </div>
            </div>
          )}
          {/* Left Form Column */}
          <div
            className={
              mode === 'generate'
                ? dockLeftPct
                  ? 'xl:col-span-7 space-y-3.5'
                  : 'lg:col-span-7 space-y-3.5'
                : 'space-y-4'
            }
          >
            {/* Step 1: Mode Switch */}
            <div>
              <label className="mb-1.5 block text-xs text-[var(--text-secondary)]">
                {isReplaceMode ? '替换方式' : '添加方式'}
              </label>
              <div className={`grid gap-2 ${canPickFromOtherEp ? 'grid-cols-3' : 'grid-cols-2'}`}>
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
                {canPickFromOtherEp && (
                  <button
                    type="button"
                    onClick={() => setMode('from_other_ep')}
                    className={`flex items-center justify-center gap-1.5 rounded-xl px-3 py-2 text-xs font-medium transition cursor-pointer ${
                      mode === 'from_other_ep'
                        ? 'bg-[var(--accent)] text-white shadow-sm ring-1 ring-[var(--accent)]'
                        : 'bg-[var(--bg-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                    }`}
                    title="直接从上一集或其他分集里挑选已有资产添加到本集（不重复创建）"
                  >
                    <FolderPlus className="h-3.5 w-3.5" /> 选取其他集资产
                  </button>
                )}
              </div>
            </div>

            {mode === 'from_other_ep' ? (
              <div className="space-y-3">
                {/* Episode Selector Strip */}
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl bg-[var(--bg-subtle)]/75 px-3 py-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[11px] font-medium text-[var(--text-secondary)]">来源分集</span>
                    {episodeNumber && episodeNumber > 1 && (
                      <button
                        type="button"
                        onClick={() => setOtherEpFilter(String(episodeNumber - 1))}
                        className={`rounded-lg px-2.5 py-1 text-[11px] font-medium transition cursor-pointer ${
                          otherEpFilter === String(episodeNumber - 1)
                            ? 'bg-[var(--accent)] text-white shadow-sm'
                            : 'bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                        }`}
                      >
                        上一集（第{episodeNumber - 1}集）
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setOtherEpFilter('all')}
                      className={`rounded-lg px-2.5 py-1 text-[11px] font-medium transition cursor-pointer ${
                        otherEpFilter === 'all'
                          ? 'bg-[var(--accent)] text-white shadow-sm'
                          : 'bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                      }`}
                    >
                      全部其他集
                    </button>
                    {otherEpisodeNumbers.length > 0 && (
                      <select
                        className="rounded-lg bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] focus:outline-none border border-[var(--hairline)]"
                        value={otherEpFilter}
                        onChange={(e) => setOtherEpFilter(e.target.value)}
                      >
                        <option value="all">按具体集数筛选...</option>
                        {otherEpisodeNumbers.map((epNo) => (
                          <option key={epNo} value={String(epNo)}>
                            第{epNo}集{episodeNumber && epNo === episodeNumber - 1 ? '（上一集）' : ''}
                          </option>
                        ))}
                      </select>
                    )}
                  </div>
                  <span className="text-[11px] text-[var(--text-muted)]">
                    已过滤本集已有资产
                  </span>
                </div>

                {/* Partition Filter Tabs + Search */}
                <div className="flex flex-wrap items-center gap-2">
                  <div className="inline-flex flex-wrap gap-1 rounded-xl bg-[var(--bg-subtle)] p-1 text-[11px]">
                    <button
                      type="button"
                      onClick={() => setOtherCatFilter('all')}
                      className={`rounded-lg px-2.5 py-1 font-medium transition cursor-pointer ${
                        otherCatFilter === 'all'
                          ? 'bg-[var(--bg-surface)] text-[var(--accent-text)] shadow-sm'
                          : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                      }`}
                    >
                      全部 {otherCatCounts.all}
                    </button>
                    {PARTITIONS.map((p) => (
                      <button
                        key={p.key}
                        type="button"
                        onClick={() => setOtherCatFilter(p.key)}
                        className={`rounded-lg px-2 py-1 font-medium transition cursor-pointer ${
                          otherCatFilter === p.key
                            ? 'bg-[var(--bg-surface)] text-[var(--accent-text)] shadow-sm'
                            : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                        }`}
                      >
                        {p.label} {otherCatCounts[p.key] || 0}
                      </button>
                    ))}
                  </div>
                  <div className="relative flex-1 min-w-[160px]">
                    <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
                    <input
                      type="text"
                      value={otherSearch}
                      onChange={(e) => setOtherSearch(e.target.value)}
                      placeholder="搜索资产名称..."
                      className="studio-input py-1.5 pl-8 text-xs"
                    />
                  </div>
                </div>

                {/* Multi-select Asset Cards */}
                {otherFilteredAssets.length === 0 ? (
                  <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-[var(--hairline)] py-12 text-center text-xs text-[var(--text-muted)] space-y-1.5">
                    <FolderPlus className="h-7 w-7 opacity-40" />
                    <div>
                      {otherEpFilter !== 'all'
                        ? `第${otherEpFilter}集暂无未添加到本集的资产，可点击上方「全部其他集」查看`
                        : '暂无可添加的其他集资产'}
                    </div>
                  </div>
                ) : (
                  <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 max-h-[45vh] overflow-y-auto pr-1">
                    {otherFilteredAssets.map((a) => {
                      const checked = otherSelectedIds.includes(a.id)
                      const isAudio = a.category === 'audio'
                      const catName =
                        PARTITIONS.find((p) => p.key === a.category)?.label || '资产'
                      const epTags = [...(a.episode_tags || [])].sort((x, y) => x - y)
                      return (
                        <button
                          key={a.id}
                          type="button"
                          onClick={() =>
                            setOtherSelectedIds((prev) =>
                              prev.includes(a.id)
                                ? prev.filter((x) => x !== a.id)
                                : [...prev, a.id],
                            )
                          }
                          className={`group relative flex flex-col overflow-hidden rounded-2xl border text-left transition cursor-pointer ${
                            checked
                              ? 'border-[var(--accent)] bg-[var(--accent-soft)]/45 ring-2 ring-[var(--accent)]/40'
                              : 'border-[var(--hairline)] bg-[var(--bg-subtle)]/50 hover:border-[var(--accent)]/45 hover:bg-[var(--bg-hover)]/45'
                          }`}
                        >
                          <div
                            className="relative flex h-28 w-full items-center justify-center overflow-hidden"
                            style={{ backgroundColor: 'var(--bg-media)' }}
                          >
                            {isAudio ? (
                              <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-[var(--success-soft)] text-[var(--success)]">
                                <Volume2 className="h-5 w-5" />
                              </div>
                            ) : a.image_url ? (
                              <img
                                src={a.image_url}
                                alt={a.name}
                                className={`h-full w-full ${
                                  a.category === 'material' ? 'object-contain' : 'object-cover'
                                }`}
                              />
                            ) : (
                              <span className="text-[11px] text-[var(--text-muted)]">待出图</span>
                            )}
                            <div className="absolute left-1.5 top-1.5 flex flex-wrap items-center gap-1">
                              <span className="rounded-md bg-black/65 px-1.5 py-0.5 text-[9.5px] font-medium text-white">
                                {catName}
                              </span>
                              {epTags.length > 0 && (
                                <span className="rounded-md bg-black/55 px-1.5 py-0.5 text-[9.5px] text-white/90">
                                  第{epTags[epTags.length - 1]}集
                                  {epTags.length > 1 ? `等${epTags.length}集` : ''}
                                </span>
                              )}
                            </div>
                            <span
                              className={`absolute right-1.5 top-1.5 flex h-5 w-5 items-center justify-center rounded-full border transition ${
                                checked
                                  ? 'border-[var(--accent)] bg-[var(--accent)] text-white shadow-sm'
                                  : 'border-white/75 bg-black/45 text-transparent group-hover:border-white'
                              }`}
                            >
                              <Check className="h-3 w-3 stroke-[2.8]" />
                            </span>
                          </div>
                          <div className="px-2.5 py-2">
                            <div
                              className="truncate text-[11px] font-medium text-[var(--text-primary)]"
                              title={a.name}
                            >
                              {a.name}
                            </div>
                          </div>
                        </button>
                      )
                    })}
                  </div>
                )}
              </div>
            ) : (
              <>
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
                      onClick={() => updateSelectedEpTags(episodes.map((ep) => ep.episode_number))}
                      className="text-[var(--accent-text)] hover:underline cursor-pointer"
                    >
                      全选
                    </button>
                    {selectedEpTags.length > 0 && (
                      <button
                        type="button"
                        onClick={() => updateSelectedEpTags([])}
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
                          updateSelectedEpTags(
                            checked
                              ? selectedEpTags.filter((x) => x !== ep.episode_number)
                              : [...selectedEpTags, ep.episode_number],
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
                    <ModelSelect
                      capability="image"
                      models={imageCatalog}
                      value={modelKey}
                      placeholder="暂无可用生图模型（请先在「配置」中设置）"
                      onChange={(nextKey) => {
                        setModelKey(nextKey)
                        setLastImageModelKey(nextKey)
                      }}
                    />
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

                {/* 2-Tab Reference Image Picker (同人物服装 / 本地上传), matching Detail Inspector */}
                {(Boolean(parentId) ||
                  peerCandidates.length > 0 ||
                  category === 'character' ||
                  category === 'scene' ||
                  category === 'prop') && (
                  <div className="space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <div className="inline-flex rounded-xl bg-[var(--bg-subtle)] p-1 text-[11px]">
                        <button
                          type="button"
                          onClick={() => setRefTab('peers')}
                          className={`rounded-lg px-2.5 py-1 font-medium transition cursor-pointer ${
                            refTab === 'peers'
                              ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-sm'
                              : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                          }`}
                        >
                          {category === 'character'
                            ? '同人物服装'
                            : category === 'scene'
                              ? '同场景形态'
                              : '同道具形态'}
                          {peerCandidates.length > 0 ? ` · ${peerCandidates.length}` : ''}
                        </button>
                        <button
                          type="button"
                          onClick={() => setRefTab('upload')}
                          className={`rounded-lg px-2.5 py-1 font-medium transition cursor-pointer ${
                            refTab === 'upload'
                              ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-sm'
                              : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                          }`}
                        >
                          本地上传
                          {uploadCandidates.length > 0 ? ` · ${uploadCandidates.length}` : ''}
                        </button>
                      </div>

                      {refTab === 'upload' && (
                        <label className="studio-btn cursor-pointer px-2.5 py-1 text-[11px]">
                          {refUploading ? (
                            <Loader2 className="h-3 w-3 animate-spin text-[var(--accent)]" />
                          ) : (
                            <Upload className="h-3 w-3 text-[var(--accent)]" />
                          )}{' '}
                          {refUploading ? '上传中...' : '上传参考图'}
                          <input
                            type="file"
                            accept="image/*"
                            multiple
                            className="hidden"
                            disabled={refUploading}
                            onChange={(e) => {
                              const fl = e.target.files
                              if (fl && fl.length > 0) handleUploadRefFiles(fl)
                              e.target.value = ''
                            }}
                          />
                        </label>
                      )}
                    </div>

                    <div
                      onDragEnter={(e) => {
                        if (refTab !== 'upload') return
                        e.preventDefault()
                        e.stopPropagation()
                        setRefDragging(true)
                      }}
                      onDragOver={(e) => {
                        if (refTab !== 'upload') return
                        e.preventDefault()
                        e.stopPropagation()
                        e.dataTransfer.dropEffect = 'copy'
                        if (!refDragging) setRefDragging(true)
                      }}
                      onDragLeave={(e) => {
                        if (refTab !== 'upload') return
                        e.preventDefault()
                        e.stopPropagation()
                        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                          setRefDragging(false)
                        }
                      }}
                      onDrop={(e) => {
                        if (refTab !== 'upload') return
                        e.preventDefault()
                        e.stopPropagation()
                        setRefDragging(false)
                        if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
                          handleUploadRefFiles(e.dataTransfer.files)
                        }
                      }}
                      onScroll={() => setHoverRefPreview(null)}
                      onMouseLeave={() => setHoverRefPreview(null)}
                      className={`card-subtle relative max-h-36 overflow-y-auto p-2 transition ${
                        refTab === 'upload' && refDragging
                          ? 'ring-2 ring-[var(--accent)] bg-[var(--accent-soft)]/35'
                          : ''
                      }`}
                    >
                      {refTab === 'upload' && refDragging && (
                        <div className="pointer-events-none sticky inset-0 z-10 flex items-center justify-center rounded-xl border border-dashed border-[var(--accent)] bg-[var(--bg-elevated)]/90 py-6 text-xs font-medium text-[var(--accent-text)]">
                          <Upload className="mr-1.5 h-4 w-4" /> 松手上传参考图并自动引用
                        </div>
                      )}
                      {(() => {
                        const list = refTab === 'peers' ? peerCandidates : uploadCandidates
                        if (list.length === 0) {
                          return (
                            <div className="py-4 text-center text-[11px] text-[var(--text-muted)]">
                              {refTab === 'peers'
                                ? category === 'character'
                                  ? '暂无同人物其他服装参考图（可在名称输入人物名自动匹配，或切换「本地上传」）'
                                  : '暂无同形态参考图，可切换「本地上传」'
                                : '暂无本地上传参考图，可拖拽、Ctrl+V 粘贴或点击右上角上传'}
                            </div>
                          )
                        }
                        return (
                          <div className="grid grid-cols-2 gap-1.5">
                            {list.map((a) => {
                              const hasImg = Boolean(a.image_url)
                              const isMainParent = Boolean(parentAsset && a.id === parentAsset.id)
                              if (refTab === 'peers' && !hasImg) {
                                return (
                                  <div
                                    key={a.id}
                                    title={`${a.name}（尚未上传或生成图片）`}
                                    className="flex items-center gap-1.5 rounded-xl border border-dashed border-[var(--hairline)] bg-[var(--bg-subtle)]/45 p-1.5 text-[11px] text-[var(--text-secondary)]"
                                  >
                                    <div
                                      className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg"
                                      style={{ backgroundColor: 'var(--bg-media)' }}
                                    >
                                      <ImagePlus className="h-3.5 w-3.5 text-[var(--text-muted)] opacity-75" />
                                    </div>
                                    <div className="min-w-0 flex-1">
                                      <div className="truncate text-[11px] text-[var(--text-secondary)]">
                                        {a.name}
                                      </div>
                                      <div className="text-[9.5px] text-[var(--text-muted)]">
                                        {a.status === 'generating' ? '生成中...' : '未上传'}
                                      </div>
                                    </div>
                                  </div>
                                )
                              }
                              return (
                                <div
                                  key={a.id}
                                  className="group row-item flex items-center gap-1.5 p-1.5 text-[11px] text-[var(--text-primary)]"
                                >
                                  <button
                                    type="button"
                                    onClick={() => {
                                      promptEditorRef.current?.insertAsset(a)
                                      notify(`已引用参考图：${a.name}`, 'success')
                                    }}
                                    className="flex flex-1 min-w-0 items-center gap-2 text-left cursor-pointer"
                                    title={`${a.name}（点击直接引用到生图提示词作为参考图）`}
                                  >
                                    <img
                                      src={a.image_url!}
                                      alt={a.name}
                                      onMouseEnter={(e) =>
                                        openRefHoverPreview(e, a.image_url!, a.name)
                                      }
                                      onMouseLeave={() => setHoverRefPreview(null)}
                                      className="h-7 w-7 shrink-0 rounded-lg object-cover ring-1 ring-transparent hover:ring-[var(--accent)] transition"
                                    />
                                    <span className="truncate flex-1">{a.name}</span>
                                    {isMainParent && (
                                      <span className="shrink-0 rounded-md bg-[var(--accent-soft)] px-1 py-0.5 text-[9.5px] font-semibold text-[var(--accent-text)]">
                                        主形象
                                      </span>
                                    )}
                                  </button>
                                  {refTab === 'upload' && (
                                    <button
                                      type="button"
                                      onClick={async (e) => {
                                        e.stopPropagation()
                                        if (!projectId) return
                                        const ok = await confirmDelete({
                                          title: `删除上传参考图「${a.name}」？`,
                                          message: '删除后该上传素材将无法再被生图或分镜引用。',
                                          confirmLabel: '确认删除',
                                        })
                                        if (!ok) return
                                        try {
                                          await api.deleteAsset(projectId, a.id)
                                          setRemovedRefIds((prev) => [...prev, a.id])
                                          await onAssetsChanged?.()
                                          notify(`已删除参考图：${a.name}`, 'info')
                                        } catch (err: any) {
                                          notify(err.message || '删除失败', 'error')
                                        }
                                      }}
                                      className="shrink-0 rounded-md p-1 text-[var(--text-muted)] opacity-0 transition hover:bg-[var(--danger-soft)] hover:text-[var(--danger)] group-hover:opacity-100 cursor-pointer"
                                      title="删除该上传参考图"
                                    >
                                      <Trash2 className="h-3 w-3" />
                                    </button>
                                  )}
                                </div>
                              )
                            })}
                          </div>
                        )
                      })()}
                    </div>
                  </div>
                )}

                <div>
                  <label className="mb-1 block text-xs text-[var(--text-secondary)]">
                    生图提示词
                  </label>
                  <RichPromptEditor
                    ref={promptEditorRef}
                    value={prompt}
                    onChange={(val) => setPrompt(val)}
                    assets={effectiveAssets.filter((a) => a.category !== 'audio')}
                    showSyncedVoices={false}
                    placeholder="输入提示词，点击上方参考图或按 @ 搜索并引用已有资产..."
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
                <div
                  onDragEnter={(e) => {
                    e.preventDefault()
                    e.stopPropagation()
                    setUploadDragging(true)
                  }}
                  onDragOver={(e) => {
                    e.preventDefault()
                    e.stopPropagation()
                    e.dataTransfer.dropEffect = 'copy'
                    if (!uploadDragging) setUploadDragging(true)
                  }}
                  onDragLeave={(e) => {
                    e.preventDefault()
                    e.stopPropagation()
                    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                      setUploadDragging(false)
                    }
                  }}
                  onDrop={(e) => {
                    if (isCanvasNodeDragEvent(e)) {
                      void handleCanvasDropOnModal(e)
                      return
                    }
                    e.preventDefault()
                    e.stopPropagation()
                    setUploadDragging(false)
                    const dropped = e.dataTransfer.files?.[0]
                    if (!dropped) return
                    const expectAudio = category === 'audio'
                    if (expectAudio && !dropped.type.startsWith('audio/')) {
                      notify('请拖入音频文件（MP3 / WAV / M4A 等）', 'error')
                      return
                    }
                    if (!expectAudio && !dropped.type.startsWith('image/')) {
                      notify('请拖入图片文件（PNG / JPG / WEBP 等）', 'error')
                      return
                    }
                    handleFileSelect(dropped)
                  }}
                  className={`card-subtle p-3 transition ${
                    uploadDragging ? 'ring-2 ring-[var(--accent)] bg-[var(--accent-soft)]/30' : ''
                  }`}
                >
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
                    <label
                      className={`flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed py-8 text-center cursor-pointer transition ${
                        uploadDragging
                          ? 'border-[var(--accent)] bg-[var(--accent-soft)]/35'
                          : 'border-[var(--hairline)] hover:border-[var(--accent)]/60 hover:bg-[var(--bg-hover)]/40'
                      }`}
                    >
                      {category === 'audio' ? (
                        <Volume2 className="h-6 w-6 text-[var(--success)] opacity-80" />
                      ) : (
                        <ImagePlus className="h-6 w-6 text-[var(--accent)] opacity-80" />
                      )}
                      <div className="text-xs font-medium text-[var(--text-primary)]">
                        {uploadDragging
                          ? '松手即可导入文件'
                          : category === 'audio'
                            ? '点击选择或拖拽上传音频文件（MP3 / WAV / M4A 等）'
                            : '点击选择、拖拽或 Ctrl+V 粘贴本地图片（PNG / JPG / WEBP 等）'}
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
              </>
            )}
          </div>

          {/* Right Preview & Multi-Version Picker Column (Generate mode only) */}
          {mode === 'generate' && (
            <div className={`${dockLeftPct ? 'xl:col-span-5' : 'lg:col-span-5'} flex flex-col gap-3`}>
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
                    {dockLeftPct ? (
                      <div className="text-[11px] text-[var(--accent-text)]">
                        可直接从右侧画布拖入图片到此弹窗无损上传
                      </div>
                    ) : null}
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

      {hoverRefPreview &&
        createPortal(
          <div
            style={{
              top: hoverRefPreview.top,
              left: hoverRefPreview.left,
              backgroundColor: 'var(--bg-elevated)',
              boxShadow: 'var(--shadow-modal)',
            }}
            className="pointer-events-none fixed z-[140] w-[304px] overflow-hidden rounded-2xl border border-[var(--hairline)] p-2.5"
          >
            <img
              src={hoverRefPreview.src}
              alt={hoverRefPreview.name}
              className="h-52 w-full rounded-xl bg-black/15 object-contain"
            />
            <div className="mt-2 truncate px-1 text-xs font-medium text-[var(--text-primary)]">
              {hoverRefPreview.name}
            </div>
          </div>,
          document.body,
        )}
    </>
  )
}
