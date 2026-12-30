import {
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  Eraser,
  Eye,
  FileSpreadsheet,
  FolderOpen,
  History,
  ImagePlus,
  Layers,
  LayoutGrid,
  Loader2,
  Mic,
  Minus,
  Pencil,
  Plus,
  RotateCcw,
  ScanFace,
  Search,
  Sparkles,
  Trash2,
  Upload,
  Volume2,
  Wand2,
  X,
  ZoomIn,
} from 'lucide-react'
import React, { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { api } from '../api/client'
import { AppLayout } from '../components/AppLayout'
import { AssetImageEditorModal } from '../components/AssetImageEditorModal'
import { CanvasImportToAssetModal } from '../components/CanvasImportToAssetModal'
import { ImageLightboxModal } from '../components/ImageLightboxModal'
import { InfiniteCanvasStudio } from '../components/InfiniteCanvasStudio'
import { ModelSelect } from '../components/ModelSelect'
import { Modal } from '../components/OverlayPrimitives'
import { QuickAddAssetModal } from '../components/QuickAddAssetModal'
import { VoiceBindModal } from '../components/VoiceBindModal'
import {
  extractAssetIdsFromPrompt,
  RichPromptEditor,
  type RichPromptEditorHandle,
} from '../components/RichPromptEditor'
import { useStudio } from '../context/StudioContext'
import type { Asset, AssetVersion, CanvasNode, CatalogModelItem, Episode, Project } from '../types'
import {
  buildCharacterCardStyleMap,
  getCharacterBaseName,
  renderAssetDisplayName,
  syncNameWithEpisodes,
} from '../utils/assetDisplay'
import {
  endAssetDrag,
  isCanvasNodeDragEvent,
  readCanvasNodeDragPayload,
  startAssetDrag,
} from '../utils/canvasDrag'
import { extractClipboardImageFiles } from '../utils/clipboardImage'
import {
  getDefaultImageModelParams,
  getLastImageModelKey,
  isDapengyouImageModel,
  resolvePreferredCatalogKey,
  setLastImageModelKey,
} from '../utils/modelPreferences'
import { WASH_PRESETS } from '../utils/washPresets'

type CategoryTab = 'character' | 'scene' | 'prop'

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

export interface AssetsPageProps {
  modalProjectId?: string
  modalAssetId?: string | null
  modalDockLeftPct?: number | null
  onModalClose?: () => void
  onModalAssetsChanged?: () => void
}

export function AssetsPage({
  modalProjectId,
  modalAssetId,
  modalDockLeftPct = null,
  onModalClose,
  onModalAssetsChanged,
}: AssetsPageProps = {}) {
  const isModalMode = Boolean(modalProjectId && onModalClose)
  const isModalDockedLeft = Boolean(isModalMode && modalDockLeftPct && modalDockLeftPct > 0)
  const { projectId: routeProjectId } = useParams<{ projectId: string }>()
  const projectId = modalProjectId || routeProjectId
  const [searchParams] = useSearchParams()
  const navigate = useNavigate()
  const {
    notify,
    confirmDelete,
    refreshTasks,
    taskVersion,
    assetSyncVersion,
    dataSyncVersion,
    providers,
    tasks,
    splitCanvasOpen,
    setSplitCanvasOpen,
    splitCanvasMaximized,
    setSplitCanvasMaximized,
    splitLeftPct,
    setSplitLeftPct,
  } = useStudio()

  const [project, setProject] = useState<Project | null>(null)
  const [episodes, setEpisodes] = useState<Episode[]>([])
  const [assets, setAssets] = useState<Asset[]>([])
  const [initialLoading, setInitialLoading] = useState(true)
  const [tab, setTab] = useState<CategoryTab>(
    (searchParams.get('category') as CategoryTab) || 'character',
  )
  const [episodeFilter, setEpisodeFilter] = useState<string>(searchParams.get('episode') || 'all')
  const [search, setSearch] = useState('')
  const [expandedParents, setExpandedParents] = useState<Record<string, boolean>>({})

  const returnTo = isModalMode ? '' : searchParams.get('returnTo') || ''
  const [selectedAssetId, setSelectedAssetId] = useState<string | null>(
    modalAssetId ?? searchParams.get('assetId') ?? null,
  )
  const hasLoadedOnceRef = useRef(false)
  const onModalAssetsChangedRef = useRef(onModalAssetsChanged)
  onModalAssetsChangedRef.current = onModalAssetsChanged
  const [draftAssetId, setDraftAssetId] = useState('')
  const [detailPrompt, setDetailPrompt] = useState('')
  const [detailModelId, setDetailModelId] = useState('')
  const [imageCatalog, setImageCatalog] = useState<CatalogModelItem[]>([])
  const [detailRes, setDetailRes] = useState('2K')
  const [detailRatio, setDetailRatio] = useState('auto')
  const [detailQuality, setDetailQuality] = useState('标准画质')
  const [detailFormat, setDetailFormat] = useState('png')
  const [refTab, setRefTab] = useState<'peers' | 'upload'>('peers')
  const [refDragging, setRefDragging] = useState(false)
  const [refUploading, setRefUploading] = useState(false)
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
    // Prefer floating to the left of the right-hand inspector so it never covers the reference list
    const left =
      rect.left >= cardW + 20
        ? rect.left - cardW - 12
        : Math.max(12, Math.min(vw - cardW - 12, rect.right + 12))
    const top = Math.max(12, Math.min(vh - cardH - 12, rect.top - 36))
    setHoverRefPreview({ src, name, top, left })
  }
  const detailEditorRef = useRef<RichPromptEditorHandle | null>(null)
  const [promptSaveState, setPromptSaveState] = useState<'idle' | 'saving' | 'saved'>('idle')
  const savedDetailPromptRef = useRef<string>('')
  const detailSaveTimerRef = useRef<number | null>(null)

  const [showCreateModal, setShowCreateModal] = useState(false)
  const [createParentId, setCreateParentId] = useState<string | null>(null)
  const [createCategory, setCreateCategory] = useState<CategoryTab>('character')
  const [createDefaultName, setCreateDefaultName] = useState('')
  const [createDefaultPrompt, setCreateDefaultPrompt] = useState('')
  const [createDefaultRoleType, setCreateDefaultRoleType] = useState('主角')
  const [createDefaultEpTags, setCreateDefaultEpTags] = useState<number[]>([1])

  const [voiceAsset, setVoiceAsset] = useState<Asset | null>(null)
  const [editorOpen, setEditorOpen] = useState(false)
  const [editorAutoMask, setEditorAutoMask] = useState(false)
  const [showWashModal, setShowWashModal] = useState(false)
  const [washModelId, setWashModelId] = useState('')
  const [washRes, setWashRes] = useState('2K')
  const [washRatio, setWashRatio] = useState('16:9')
  const [washQuality, setWashQuality] = useState('标准画质')
  const [washFormat, setWashFormat] = useState('png')
  const [washPresetId, setWashPresetId] = useState('banana_char')
  const [washPrompt, setWashPrompt] = useState(WASH_PRESETS[0].prompt)
  const [washSubmitting, setWashSubmitting] = useState(false)
  const [submittingAssetIds, setSubmittingAssetIds] = useState<string[]>([])
  const [showBatchModal, setShowBatchModal] = useState(false)
  const [batchModelId, setBatchModelId] = useState('')
  const [batchRatio, setBatchRatio] = useState('auto')
  const [batchRes, setBatchRes] = useState('2K')
  const [batchQuality, setBatchQuality] = useState('标准画质')
  const [batchFormat, setBatchFormat] = useState('png')
  const [batchCatFilter, setBatchCatFilter] = useState<'all' | CategoryTab>('character')
  const [batchSearch, setBatchSearch] = useState('')
  const [batchSelectedIds, setBatchSelectedIds] = useState<string[]>([])
  const [inspectingVersion, setInspectingVersion] = useState<AssetVersion | null>(null)
  const [lightbox, setLightbox] = useState<{ src: string; title: string } | null>(null)
  const [renamingAsset, setRenamingAsset] = useState<Asset | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  const [renameSaving, setRenameSaving] = useState(false)
  const [editingEpAsset, setEditingEpAsset] = useState<Asset | null>(null)
  const [editingEpDraft, setEditingEpDraft] = useState<number[]>([])
  const [editingEpSaving, setEditingEpSaving] = useState(false)
  const [showExcelModal, setShowExcelModal] = useState(false)
  const [excelLayout, setExcelLayout] = useState<'stacked' | 'single_row'>('stacked')
  const [excelExportPhase, setExcelExportPhase] = useState<'idle' | 'picking' | 'exporting'>('idle')
  const [zipExportPhase, setZipExportPhase] = useState<'idle' | 'picking' | 'packing'>('idle')
  const showSplitCanvas = isModalMode ? false : splitCanvasOpen
  const setShowSplitCanvas = setSplitCanvasOpen
  const canvasMaximized = isModalMode ? false : splitCanvasMaximized
  const setCanvasMaximized = setSplitCanvasMaximized
  const splitContainerRef = useRef<HTMLDivElement | null>(null)
  const [canvasDropTargetId, setCanvasDropTargetId] = useState<string | null>(null)
  const [canvasGridDropOver, setCanvasGridDropOver] = useState(false)
  const [pendingCanvasImport, setPendingCanvasImport] = useState<{
    mediaUrl: string
    mediaPath?: string | null
    name: string
    prompt?: string | null
  } | null>(null)
  const excelExporting = excelExportPhase !== 'idle'
  const [excelExportResult, setExcelExportResult] = useState<{
    file_path: string
    filename: string
    counts: {
      character_groups: number
      scene_groups: number
      prop_groups: number
      embedded_images: number
    }
  } | null>(null)
  const [excelImporting, setExcelImporting] = useState(false)
  const [excelImportDragOver, setExcelImportDragOver] = useState(false)
  const [excelImportResult, setExcelImportResult] = useState<{
    created: number
    updated: number
    images_imported: number
    per_category: { character: number; scene: number; prop: number }
  } | null>(null)
  const excelFileInputRef = useRef<HTMLInputElement | null>(null)
  const [showTrashModal, setShowTrashModal] = useState(false)
  const [deletedAssets, setDeletedAssets] = useState<Asset[]>([])
  const [trashCatFilter, setTrashCatFilter] = useState<'all' | 'character' | 'scene' | 'prop' | 'other'>('all')
  const [trashBusyId, setTrashBusyId] = useState<string | null>(null)
  const [clearingTrash, setClearingTrash] = useState(false)
  const [detailPreviewDragOver, setDetailPreviewDragOver] = useState(false)
  const detailUploadInputRef = useRef<HTMLInputElement | null>(null)

  const activeTaskByAssetId = useMemo(() => {
    const m = new Map<string, (typeof tasks)[number]>()
    for (const t of tasks) {
      if (
        t.target_type === 'asset' &&
        t.target_id &&
        (t.status === 'queued' || t.status === 'running')
      ) {
        m.set(t.target_id, t)
      }
    }
    return m
  }, [tasks])

  const isAssetGenerating = (asset: Asset) =>
    submittingAssetIds.includes(asset.id) ||
    asset.status === 'generating' ||
    activeTaskByAssetId.has(asset.id)

  useEffect(() => {
    api
      .listModelCatalog('image')
      .then((list) => {
        setImageCatalog(list)
        setDetailModelId((prev) =>
          resolvePreferredCatalogKey(list, prev, getLastImageModelKey()),
        )
      })
      .catch(() => {})
  }, [providers])

  const activeImageModel = imageCatalog.find((m) => m.key === detailModelId) || imageCatalog[0]
  const supportedImageRes = activeImageModel?.resolutions || ['1K', '2K', '4K']
  const supportedImageRatios = useMemo(() => {
    const raw = (activeImageModel?.allowed_ratios || ['16:9', '9:16', '1:1', '4:3', '3:4', '3:2', '2:3']).filter(
      (r) => r && r !== 'auto',
    )
    return raw.length > 0 ? raw : ['16:9', '9:16', '1:1', '4:3', '3:4']
  }, [activeImageModel])

  const loadData = async () => {
    if (!projectId) return
    try {
      const [proj, eps, asts, trashed] = await Promise.all([
        api.getProject(projectId),
        api.listEpisodes(projectId),
        api.listAssets(projectId),
        api.listDeletedAssets(projectId).catch(() => [] as Asset[]),
      ])
      setProject(proj)
      setEpisodes(eps)
      setAssets(asts)
      setDeletedAssets(trashed)
      setDetailRes((prev) => prev || proj.image_resolution || '2K')
      if (hasLoadedOnceRef.current) {
        onModalAssetsChangedRef.current?.()
      } else {
        hasLoadedOnceRef.current = true
      }
    } catch (e: any) {
      notify(e.message, 'error')
    } finally {
      setInitialLoading(false)
    }
  }

  useEffect(() => {
    setInitialLoading(true)
    hasLoadedOnceRef.current = false
  }, [projectId])

  useEffect(() => {
    if (isModalMode && modalAssetId) {
      setSelectedAssetId(modalAssetId)
    }
  }, [isModalMode, modalAssetId])

  useEffect(() => {
    loadData()
  }, [projectId, taskVersion, assetSyncVersion, dataSyncVersion])

  const selectedAsset = useMemo(
    () => assets.find((a) => a.id === selectedAssetId) || null,
    [assets, selectedAssetId],
  )

  useEffect(() => {
    if (selectedAsset) {
      const nextP = selectedAsset.prompt || selectedAsset.description || ''
      setDraftAssetId(selectedAsset.id)
      setDetailPrompt(nextP)
      savedDetailPromptRef.current = `${selectedAsset.id}::${nextP}`
      setPromptSaveState('idle')
      setDetailRatio('auto')
      if (
        selectedAsset.category === 'character' ||
        selectedAsset.category === 'scene' ||
        selectedAsset.category === 'prop'
      ) {
        setTab(selectedAsset.category)
      }
    }
  }, [selectedAsset?.id])

  const handleCloseModal = () => {
    if (detailSaveTimerRef.current && projectId && selectedAsset && draftAssetId === selectedAsset.id) {
      window.clearTimeout(detailSaveTimerRef.current)
      detailSaveTimerRef.current = null
      const key = `${selectedAsset.id}::${detailPrompt}`
      if (savedDetailPromptRef.current && key !== savedDetailPromptRef.current) {
        savedDetailPromptRef.current = key
        api.updateAsset(projectId, selectedAsset.id, { prompt: detailPrompt }).catch(() => {})
      }
    }
    onModalAssetsChangedRef.current?.()
    onModalClose?.()
  }

  useEffect(() => {
    if (!isModalMode) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      if (
        editorOpen ||
        showWashModal ||
        showCreateModal ||
        voiceAsset ||
        inspectingVersion ||
        lightbox ||
        renamingAsset ||
        editingEpAsset
      ) {
        return
      }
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
      handleCloseModal()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [
    isModalMode,
    editorOpen,
    showWashModal,
    showCreateModal,
    voiceAsset,
    inspectingVersion,
    lightbox,
    renamingAsset,
    editingEpAsset,
  ])

  // Support Ctrl+V pasting clipboard image directly in Asset Detail Workbench
  // (when on 'upload' reference tab -> adds reference image; otherwise -> uploads/replaces this asset's image)
  useEffect(() => {
    if (!selectedAsset || !projectId) return
    if (
      editorOpen ||
      showWashModal ||
      showCreateModal ||
      voiceAsset ||
      inspectingVersion ||
      lightbox ||
      renamingAsset ||
      editingEpAsset
    ) {
      return
    }
    const onPaste = async (e: ClipboardEvent) => {
      const files = extractClipboardImageFiles(e)
      if (files.length === 0) return
      e.preventDefault()
      if (refTab === 'upload') {
        if (refUploading) return
        setRefUploading(true)
        try {
          const uploaded: Asset[] = []
          for (const f of files) {
            const created = await api.uploadMaterial(projectId, f, f.name, 'material')
            uploaded.push(created)
            detailEditorRef.current?.insertAsset(created)
          }
          await loadData()
          notify(
            uploaded.length === 1
              ? `已粘贴上传参考图并自动引用：${uploaded[0].name}`
              : `已粘贴上传并引用 ${uploaded.length} 张参考图`,
            'success',
          )
        } catch (err: any) {
          notify(err?.message || '粘贴上传参考图失败', 'error')
        } finally {
          setRefUploading(false)
        }
      } else {
        await handleUploadImage(selectedAsset.id, files[0])
      }
    }
    window.addEventListener('paste', onPaste)
    return () => window.removeEventListener('paste', onPaste)
  }, [
    selectedAsset?.id,
    projectId,
    refTab,
    refUploading,
    editorOpen,
    showWashModal,
    showCreateModal,
    voiceAsset,
    inspectingVersion,
    lightbox,
    renamingAsset,
    editingEpAsset,
  ])

  // Auto-save asset prompt on any change (500ms debounce, strictly gated by draftAssetId === selectedAsset.id)
  useEffect(() => {
    if (!projectId || !selectedAsset || draftAssetId !== selectedAsset.id) return
    const key = `${selectedAsset.id}::${detailPrompt}`
    if (!savedDetailPromptRef.current || key === savedDetailPromptRef.current) return
    const targetId = selectedAsset.id
    setPromptSaveState('saving')
    if (detailSaveTimerRef.current) window.clearTimeout(detailSaveTimerRef.current)
    detailSaveTimerRef.current = window.setTimeout(() => {
      savedDetailPromptRef.current = key
      api
        .updateAsset(projectId, targetId, { prompt: detailPrompt })
        .then((updated) => {
          setAssets((prev) => prev.map((a) => (a.id === updated.id ? updated : a)))
          setPromptSaveState('saved')
        })
        .catch(() => setPromptSaveState('idle'))
    }, 500)
    return () => {
      if (detailSaveTimerRef.current) {
        window.clearTimeout(detailSaveTimerRef.current)
        detailSaveTimerRef.current = null
      }
    }
  }, [draftAssetId, detailPrompt, selectedAsset?.id, projectId])

  const nonMaterialAssets = assets.filter(
    (a) => a.category !== 'material' && a.category !== 'audio' && a.category !== 'undefined',
  )
  const countByCat = (cat: CategoryTab) => {
    const list = nonMaterialAssets.filter((a) => a.category === cat)
    return { ready: list.filter((a) => a.status === 'ready').length, total: list.length }
  }

  const characterCardStyleMap = useMemo(() => buildCharacterCardStyleMap(assets), [assets])

  const filteredRoots = useMemo(() => {
    return nonMaterialAssets.filter((a) => {
      if (a.category !== tab || a.parent_id) return false
      if (episodeFilter !== 'all') {
        const epNum = Number(episodeFilter)
        if (!a.episode_tags.includes(epNum)) return false
      }
      if (search.trim()) {
        const q = search.trim().toLowerCase()
        const children = nonMaterialAssets.filter((c) => c.parent_id === a.id)
        const matchSelf =
          a.name.toLowerCase().includes(q) || a.description.toLowerCase().includes(q)
        const matchChild = children.some((c) => c.name.toLowerCase().includes(q))
        if (!matchSelf && !matchChild) return false
      }
      return true
    })
  }, [nonMaterialAssets, tab, episodeFilter, search])

  const getVariants = (parentId: string) =>
    nonMaterialAssets.filter((a) => a.parent_id === parentId)

  const pendingCount = nonMaterialAssets.filter(
    (a) => a.category === tab && a.status !== 'ready',
  ).length
  const totalReady = nonMaterialAssets.filter((a) => a.status === 'ready').length

  const openEditEpisodes = (asset: Asset) => {
    setEditingEpAsset(asset)
    setEditingEpDraft([...asset.episode_tags].sort((a, b) => a - b))
  }

  const handleSaveEpisodes = async () => {
    if (!projectId || !editingEpAsset || editingEpSaving) return
    const sorted = Array.from(new Set(editingEpDraft)).sort((a, b) => a - b)
    const syncedName = syncNameWithEpisodes(editingEpAsset.name, sorted, false)
    setEditingEpSaving(true)
    try {
      await api.updateAsset(projectId, editingEpAsset.id, {
        episode_tags: sorted,
        ...(syncedName && syncedName !== editingEpAsset.name ? { name: syncedName } : {}),
      })
      setEditingEpAsset(null)
      await loadData()
      notify(`已更新「${syncedName || editingEpAsset.name}」关联集数，名称与分集视频已同步`, 'success')
    } catch (e: any) {
      notify(e.message || '更新集数失败', 'error')
    } finally {
      setEditingEpSaving(false)
    }
  }

  const handleRemoveEpisodeTag = async (asset: Asset, epNum: number) => {
    if (!projectId) return
    const ok = await confirmDelete({
      title: `移除「第${epNum}集」关联？`,
      message: `确认将「${asset.name}」从第 ${epNum} 集移除？移除后该资产将同步不再出现在第 ${epNum} 集的分集视频中。`,
      confirmLabel: '确认移除',
    })
    if (!ok) return
    const nextTags = asset.episode_tags.filter((x) => x !== epNum).sort((a, b) => a - b)
    const syncedName = syncNameWithEpisodes(asset.name, nextTags, false)
    try {
      await api.updateAsset(projectId, asset.id, {
        episode_tags: nextTags,
        ...(syncedName && syncedName !== asset.name ? { name: syncedName } : {}),
      })
      await loadData()
      notify(`已将「${syncedName || asset.name}」从第 ${epNum} 集移除`, 'info')
    } catch (e: any) {
      notify(e.message || '移除集数失败', 'error')
    }
  }

  const openCreate = (parentId: string | null = null) => {
    const parent = parentId ? assets.find((a) => a.id === parentId) : null
    const targetCat: CategoryTab =
      parent && (parent.category === 'character' || parent.category === 'scene' || parent.category === 'prop')
        ? parent.category
        : tab
    const filterEp = episodeFilter !== 'all' && /^\d+$/.test(episodeFilter) ? Number(episodeFilter) : null
    const defaultEps =
      parent && parent.episode_tags && parent.episode_tags.length > 0
        ? [...parent.episode_tags]
        : filterEp !== null
          ? [filterEp]
          : episodes.length > 0
            ? [episodes[0].episode_number]
            : [1]

    setCreateParentId(parentId)
    setCreateCategory(targetCat)
    setCreateDefaultName(parent ? parent.name : '')
    setCreateDefaultPrompt(parent ? parent.prompt || parent.versions?.[0]?.prompt || '' : '')
    setCreateDefaultRoleType(parent?.role_type || '主角')
    setCreateDefaultEpTags(defaultEps)
    setShowCreateModal(true)
  }

  const handleQuickGenerate = async (asset: Asset) => {
    if (!projectId) return
    const aid = asset.id
    setSubmittingAssetIds((prev) => (prev.includes(aid) ? prev : [...prev, aid]))
    try {
      await api.generateAssetImage(projectId, aid, {
        provider_id: detailModelId || undefined,
        resolution: detailRes || project?.image_resolution || '2K',
        ratio: 'auto',
      })
      await refreshTasks()
      await loadData()
      notify(`已加入生图队列：${asset.name}`, 'info')
    } catch (e: any) {
      notify(e.message, 'error')
    } finally {
      setSubmittingAssetIds((prev) => prev.filter((x) => x !== aid))
    }
  }

  const batchEligibleAssets = useMemo(
    () =>
      nonMaterialAssets.filter(
        (a) => a.category === 'character' || a.category === 'scene' || a.category === 'prop',
      ),
    [nonMaterialAssets],
  )

  const batchVisibleAssets = useMemo(() => {
    const q = batchSearch.trim().toLowerCase()
    return batchEligibleAssets.filter((a) => {
      if (batchCatFilter !== 'all' && a.category !== batchCatFilter) return false
      if (q && !a.name.toLowerCase().includes(q)) return false
      return true
    })
  }, [batchEligibleAssets, batchCatFilter, batchSearch])

  const openBatchModal = () => {
    const defaultKey = resolvePreferredCatalogKey(
      imageCatalog,
      getLastImageModelKey(),
      detailModelId,
    )
    setBatchModelId(defaultKey)
    const m = imageCatalog.find((x) => x.key === defaultKey)
    setBatchRes(m?.resolutions?.[0] || project?.image_resolution || '2K')
    setBatchRatio('auto')
    setBatchCatFilter(tab)
    setBatchSearch('')
    const pendingInCurrent = batchEligibleAssets
      .filter((a) => a.category === tab && a.status !== 'ready')
      .map((a) => a.id)
    setBatchSelectedIds(
      pendingInCurrent.length > 0
        ? pendingInCurrent
        : batchEligibleAssets.filter((a) => a.status !== 'ready').map((a) => a.id),
    )
    setShowBatchModal(true)
  }

  const handleBatchGenerate = async () => {
    if (!projectId || batchSelectedIds.length === 0) return
    try {
      const batchModelObj = imageCatalog.find((x) => x.key === (batchModelId || detailModelId))
      const bqOpts = batchModelObj?.quality_options || []
      const bfOpts = batchModelObj?.format_options || []
      const res = await api.batchGenerateAssets(
        projectId,
        undefined,
        batchModelId || detailModelId || undefined,
        batchRatio,
        batchRes,
        batchSelectedIds,
        bqOpts.length > 0 ? (bqOpts.find((o) => o.value === batchQuality)?.value || bqOpts[0].value) : undefined,
        bfOpts.length > 0 ? (bfOpts.find((o) => o.value === batchFormat)?.value || bfOpts[0].value) : undefined,
      )
      setShowBatchModal(false)
      await refreshTasks()
      await loadData()
      notify(`已批量加入 ${res.count} 项生图任务`, 'success')
    } catch (e: any) {
      notify(e.message, 'error')
    }
  }

  const handleDownloadZip = async () => {
    if (!projectId || zipExportPhase !== 'idle') return
    const hasAnyVoice = assets.some((a) => Boolean(a.voice_config?.sample_audio_url))
    if (totalReady === 0 && !hasAnyVoice) {
      notify('暂无可打包的已生成资产图或音色文件', 'error')
      return
    }
    const safeName = (project?.name || '短剧项目').replace(/[\\/:*?"<>|]/g, '_').trim() || '短剧项目'
    const defaultName = `${safeName}_资产库.zip`
    try {
      setZipExportPhase('picking')
      const picked = await api.pickSaveFile(
        '另存为资产库压缩包 (.zip)',
        defaultName,
        '',
        'ZIP 压缩包 (*.zip)|*.zip|所有文件 (*.*)|*.*',
      )
      if (picked.cancelled || !picked.path) return
      setZipExportPhase('packing')
      const res = await api.downloadAssetsZip(projectId, undefined, picked.path)
      if (res.count === 0) {
        notify('暂无可打包资产图', 'error')
        return
      }
      const voicePart = res.voice_count ? `，含 ${res.voice_count} 个音色` : ''
      notify(
        `已保存「${res.filename}」（共 ${res.count} 个文件${voicePart}）到：${res.file_path || picked.path}`,
        'success',
      )
    } catch (e: any) {
      notify(e.message || '打包下载资产库失败', 'error')
    } finally {
      setZipExportPhase('idle')
    }
  }

  const handleExportAssetsExcel = async () => {
    if (!projectId || excelExportPhase !== 'idle') return
    const safeName = (project?.name || '短剧项目').replace(/[\\/:*?"<>|]/g, '_').trim() || '短剧项目'
    const suffix = excelLayout === 'single_row' ? '单行多维表版' : '资产审核总表'
    const defaultName = `${safeName}_${suffix}.xlsx`
    try {
      setExcelExportPhase('picking')
      const picked = await api.pickSaveFile(
        '另存为资产审核总表 (.xlsx)',
        defaultName,
        '',
        'Excel 工作簿 (*.xlsx)|*.xlsx|所有文件 (*.*)|*.*',
      )
      if (picked.cancelled || !picked.path) return
      setExcelExportPhase('exporting')
      const res = await api.exportAssetsExcel(projectId, excelLayout, picked.path)
      setExcelExportResult({
        file_path: res.file_path,
        filename: res.filename,
        counts: res.counts,
      })
      notify(
        `已无损导出表格（人物 ${res.counts.character_groups} · 场景 ${res.counts.scene_groups} · 道具 ${res.counts.prop_groups} · 原图 ${res.counts.embedded_images} 张）`,
        'success',
      )
    } catch (e: any) {
      notify(e.message || '导出资产表格失败', 'error')
    } finally {
      setExcelExportPhase('idle')
    }
  }

  const handleImportAssetsExcel = async (file: File | null | undefined) => {
    if (!projectId || !file || excelImporting) return
    if (!file.name.toLowerCase().endsWith('.xlsx')) {
      notify('请选择 .xlsx 格式的 Excel 表格文件', 'error')
      return
    }
    setExcelImporting(true)
    setExcelImportResult(null)
    try {
      const res = await api.importAssetsExcel(projectId, file)
      setExcelImportResult({
        created: res.created,
        updated: res.updated,
        images_imported: res.images_imported,
        per_category: res.per_category,
      })
      await loadData()
      notify(
        `表格导入完成：新建 ${res.created} 项，更新 ${res.updated} 项，无损导入 ${res.images_imported} 张原图`,
        'success',
      )
    } catch (e: any) {
      notify(e.message || '导入资产表格失败', 'error')
    } finally {
      setExcelImporting(false)
      if (excelFileInputRef.current) excelFileInputRef.current.value = ''
    }
  }

  const handleUploadImage = async (assetId: string, file: File) => {
    if (!projectId) return
    try {
      await api.uploadAssetImage(projectId, assetId, file)
      await loadData()
      notify('图片上传成功', 'success')
    } catch (e: any) {
      notify(e.message, 'error')
    }
  }

  const handleDetailGenerate = async () => {
    if (!projectId || !selectedAsset) return
    const aid = selectedAsset.id
    const refIds = extractAssetIdsFromPrompt(detailPrompt)
    setSubmittingAssetIds((prev) => (prev.includes(aid) ? prev : [...prev, aid]))
    try {
      await api.updateAsset(projectId, aid, { prompt: detailPrompt })
      const dqOpts = activeImageModel?.quality_options || []
      const dfOpts = activeImageModel?.format_options || []
      const effDetailQ =
        dqOpts.length > 0
          ? dqOpts.find((o) => o.value === detailQuality)?.value ||
            dqOpts.find((o) => o.value === 'medium' || o.value === '标准画质')?.value ||
            dqOpts[0].value
          : detailQuality
      const effDetailFmt =
        dfOpts.length > 0 ? dfOpts.find((o) => o.value === detailFormat)?.value || dfOpts[0].value : ''
      await api.generateAssetImage(projectId, aid, {
        provider_id: detailModelId || undefined,
        prompt: detailPrompt,
        resolution: detailRes,
        quality: effDetailQ,
        output_format: effDetailFmt,
        ratio: detailRatio,
        reference_asset_ids: refIds,
      })
      await refreshTasks()
      await loadData()
      notify(`已提交「${selectedAsset.name}」生图任务`, 'info')
    } catch (e: any) {
      notify(e.message, 'error')
    } finally {
      setSubmittingAssetIds((prev) => prev.filter((x) => x !== aid))
    }
  }

  const handleClearAssetImage = async (target: Asset) => {
    if (!projectId || !target.image_url) return
    const ok = await confirmDelete({
      title: `清除「${target.name}」的资产图？`,
      message: '仅清除当前预览图并恢复为「待生成」状态，资产名称、提示词、集数和音色均会保留。',
      confirmLabel: '确认清除',
    })
    if (!ok) return
    try {
      await api.clearAssetImage(projectId, target.id)
      await loadData()
      notify(`已清除「${target.name}」的图片`, 'info')
    } catch (e: any) {
      notify(e.message || '清除图片失败', 'error')
    }
  }

  const handleDeleteAsset = async (target: Asset) => {
    if (!projectId) return
    const isSub = Boolean(target.parent_id)
    const ok = await confirmDelete({
      title: isSub ? `删除子形态「${target.name}」？` : `删除资产「${target.name}」？`,
      message: isSub
        ? '删除后将移入「回收站」，可随时点击右上角「回收站」一键找回，原图与历史版本均会完整保留。'
        : '删除后该资产及其子形态将移入「回收站」，可随时点击右上角「回收站」一键找回，原图与历史版本均会完整保留。',
      confirmLabel: '移入回收站',
    })
    if (!ok) return
    try {
      await api.deleteAsset(projectId, target.id)
      if (selectedAssetId === target.id) {
        if (isModalMode && !target.parent_id) {
          notify(`已移入回收站：${target.name}（可在资产库右上角「回收站」找回）`, 'info')
          onModalAssetsChangedRef.current?.()
          onModalClose?.()
          return
        }
        setSelectedAssetId(target.parent_id || null)
      }
      await loadData()
      notify(`已移入回收站：${target.name}（可随时在右上角「回收站」找回）`, 'info')
    } catch (e: any) {
      notify(e.message || '删除失败', 'error')
    }
  }

  const handleRestoreAsset = async (target: Asset) => {
    if (!projectId || trashBusyId) return
    setTrashBusyId(target.id)
    try {
      await api.restoreAsset(projectId, target.id)
      await loadData()
      notify(`已找回「${target.name}」`, 'success')
    } catch (e: any) {
      notify(e.message || '找回资产失败', 'error')
    } finally {
      setTrashBusyId(null)
    }
  }

  const handlePermanentDeleteAsset = async (target: Asset) => {
    if (!projectId || trashBusyId) return
    const ok = await confirmDelete({
      title: `彻底删除「${target.name}」？`,
      message: '彻底删除后无法再从回收站找回，请确认是否继续。',
      confirmLabel: '彻底删除',
    })
    if (!ok) return
    setTrashBusyId(target.id)
    try {
      await api.deleteAsset(projectId, target.id, true)
      await loadData()
      notify(`已彻底删除：${target.name}`, 'info')
    } catch (e: any) {
      notify(e.message || '彻底删除失败', 'error')
    } finally {
      setTrashBusyId(null)
    }
  }

  const handleClearAssetTrash = async () => {
    if (!projectId || clearingTrash || deletedAssets.length === 0) return
    const ok = await confirmDelete({
      title: `清空回收站（共 ${deletedAssets.length} 项）？`,
      message: '清空后回收站内所有已删除资产将被永久移除，无法再找回。',
      confirmLabel: '确认清空',
    })
    if (!ok) return
    setClearingTrash(true)
    try {
      const res = await api.clearAssetTrash(projectId)
      await loadData()
      notify(`已清空回收站（移除 ${res.removed} 项）`, 'info')
    } catch (e: any) {
      notify(e.message || '清空回收站失败', 'error')
    } finally {
      setClearingTrash(false)
    }
  }

  const handleOpenVoice = (asset: Asset) => {
    setVoiceAsset(asset)
  }

  const handleDeleteVoice = async (asset: Asset, syncAll = true) => {
    if (!projectId) return
    const ok = await confirmDelete({
      title: `删除「${asset.name}」的参考音色？`,
      message: syncAll
        ? '将同时清除该角色及其所有换装形态绑定的参考音频，后续需重新上传或从视频提取。'
        : '将清除当前卡片绑定的参考音频，后续需重新上传。',
      confirmLabel: '确认删除音色',
    })
    if (!ok) return
    try {
      await api.deleteVoiceSample(projectId, asset.id, syncAll)
      await loadData()
      if (voiceAsset?.id === asset.id) {
        setVoiceAsset(null)
      }
      notify(`已删除「${asset.name}」参考音色`, 'info')
    } catch (err: any) {
      notify(err.message, 'error')
    }
  }

  const handleCanvasDropReplaceAsset = async (
    targetAsset: Asset,
    payload: { mediaUrl: string; mediaPath?: string | null; prompt?: string | null },
  ) => {
    if (!projectId) return
    try {
      await api.importCanvasMediaToAsset({
        project_id: projectId,
        media_url: payload.mediaUrl,
        media_path: payload.mediaPath || undefined,
        mode: 'replace',
        target_asset_id: targetAsset.id,
        prompt: payload.prompt || undefined,
      })
      await loadData()
      onModalAssetsChangedRef.current?.()
      notify(`已从画布无损替换「${targetAsset.name}」原图（旧图已保留至历史版本）`, 'success')
    } catch (e: any) {
      notify(e?.message || '从画布无损替换资产图失败', 'error')
    }
  }

  const startSplitResize = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault()
    const cont = splitContainerRef.current
    if (!cont) return
    const rect = cont.getBoundingClientRect()
    const onMove = (ev: PointerEvent) => {
      const pct = ((ev.clientX - rect.left) / Math.max(1, rect.width)) * 100
      setSplitLeftPct(Math.max(26, Math.min(74, Math.round(pct))))
    }
    const onUp = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  }

  const detailFamily = useMemo(() => {
    if (!selectedAsset) return []
    const rootId = selectedAsset.parent_id || selectedAsset.id
    const root = assets.find((a) => a.id === rootId)
    const kids = assets.filter((a) => a.parent_id === rootId)
    return root ? [root, ...kids] : [selectedAsset]
  }, [selectedAsset, assets])

  const catLabel = tab === 'character' ? '角色' : tab === 'scene' ? '场景' : '道具'
  const detailCatLabel =
    selectedAsset?.category === 'character'
      ? '角色'
      : selectedAsset?.category === 'scene'
        ? '场景'
        : selectedAsset?.category === 'prop'
          ? '道具'
          : selectedAsset?.category === 'material'
            ? '截帧'
            : '资产'

  const innerContent = (
    <>
      {initialLoading && assets.length === 0 && selectedAssetId ? (
        <div className="flex h-full flex-col items-center justify-center gap-3 text-center">
          <Loader2 className="h-7 w-7 animate-spin text-[var(--accent)]" />
          <div className="text-xs font-medium text-[var(--text-secondary)]">正在加载...</div>
        </div>
      ) : selectedAsset ? (
        /* ================== Asset Detail Workbench ================== */
        <div className="flex h-full flex-col overflow-hidden">
          <div className="flex items-center justify-between border-b border-[var(--hairline)] px-6 py-3">
            <div className="flex items-center gap-3 min-w-0">
              {!isModalMode && (
                <button onClick={() => setSelectedAssetId(null)} className="studio-btn text-xs">
                  <ArrowLeft className="h-3.5 w-3.5" /> 资产库
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  setRenamingAsset(selectedAsset)
                  setRenameDraft(selectedAsset.name)
                }}
                title={`${selectedAsset.name}（点击查看完整名称或修改）`}
                className="inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-sm font-semibold text-[var(--text-primary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--accent-text)] transition cursor-pointer min-w-0"
              >
                <span className="truncate">{renderAssetDisplayName(selectedAsset.name, selectedAsset.category)}</span>
                <Pencil className="h-3 w-3 shrink-0 opacity-60" />
              </button>
              <span className="pill-badge shrink-0">{selectedAsset.parent_id ? '子形态' : '主形象'}</span>
              {selectedAsset.category === 'character' && (
                <button onClick={() => handleOpenVoice(selectedAsset)} className="studio-btn text-xs shrink-0">
                  <Mic className="h-3.5 w-3.5 text-[var(--success)]" />
                  {selectedAsset.voice_config?.name || '绑定音色'}
                </button>
              )}
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => handleDeleteAsset(selectedAsset)}
                className="studio-btn text-xs text-[var(--text-secondary)] hover:bg-[var(--danger-soft)] hover:text-[var(--danger)] cursor-pointer"
                title={selectedAsset.parent_id ? '删除当前子形态' : '删除当前资产'}
              >
                <Trash2 className="h-3.5 w-3.5" />
                {selectedAsset.parent_id ? '删除子形态' : '删除资产'}
              </button>
              {isModalMode && (
                <button
                  type="button"
                  onClick={handleCloseModal}
                  className="inline-flex items-center gap-1 rounded-xl border border-[var(--hairline)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] transition cursor-pointer"
                  title="关闭弹窗返回原页面 (Esc)"
                >
                  <X className="h-3.5 w-3.5" /> 关闭
                </button>
              )}
            </div>
          </div>

          <div className="flex flex-1 overflow-hidden">
            {/* Center Preview + Bottom Variant & Version Strips */}
            <div
              className={`flex flex-1 min-w-0 flex-col overflow-hidden ${
                isModalDockedLeft || showSplitCanvas ? 'p-3.5 gap-3' : 'p-5 gap-4'
              }`}
            >
              <div
                onDragOver={(e) => {
                  e.preventDefault()
                  e.stopPropagation()
                  if (isCanvasNodeDragEvent(e)) {
                    e.dataTransfer.dropEffect = 'copy'
                  }
                  if (!detailPreviewDragOver) setDetailPreviewDragOver(true)
                }}
                onDragLeave={(e) => {
                  if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                    setDetailPreviewDragOver(false)
                  }
                }}
                onDrop={(e) => {
                  e.preventDefault()
                  e.stopPropagation()
                  setDetailPreviewDragOver(false)
                  if (isCanvasNodeDragEvent(e)) {
                    const payload = readCanvasNodeDragPayload(e)
                    if (payload && payload.kind === 'image') {
                      handleCanvasDropReplaceAsset(selectedAsset, payload)
                      return
                    }
                  }
                  const files = Array.from(e.dataTransfer.files || [])
                  const imgFile = files.find(
                    (f) =>
                      f.type.startsWith('image/') ||
                      /\.(png|jpe?g|webp|bmp|gif)$/i.test(f.name),
                  )
                  if (!imgFile) {
                    if (files.length > 0) notify('请拖入图片文件（PNG / JPG / WebP 等）', 'error')
                    return
                  }
                  handleUploadImage(selectedAsset.id, imgFile)
                }}
                className={`group relative flex flex-1 items-center justify-center overflow-hidden rounded-2xl transition ${
                  detailPreviewDragOver ? 'ring-2 ring-[var(--accent)]' : ''
                }`}
                style={{ backgroundColor: 'var(--bg-media)', boxShadow: 'var(--shadow-card)' }}
              >
                {detailPreviewDragOver && (
                  <div className="pointer-events-none absolute inset-0 z-20 flex flex-col items-center justify-center gap-2 bg-[var(--accent)]/15 backdrop-blur-[2px]">
                    <div
                      className="inline-flex items-center gap-2 rounded-2xl px-5 py-3 text-xs font-semibold text-[var(--accent-text)] shadow-lg"
                      style={{ backgroundColor: 'var(--bg-elevated)' }}
                    >
                      <Upload className="h-4 w-4" />
                      {selectedAsset.image_url ? '松手即可替换当前资产图（原图自动保留至历史版本）' : '松手即可上传本地资产图'}
                    </div>
                  </div>
                )}
                {selectedAsset.image_url ? (
                  <>
                    <img
                      src={selectedAsset.image_url}
                      alt={selectedAsset.name}
                      draggable
                      onDragStart={(e) =>
                        startAssetDrag(e, {
                          kind: 'image',
                          assetId: selectedAsset.id,
                          projectId,
                          category: selectedAsset.category,
                          name: selectedAsset.name,
                          mediaUrl: selectedAsset.image_url!,
                          hasVoice: Boolean(selectedAsset.voice_config?.sample_audio_url),
                          voiceName: selectedAsset.voice_config?.name,
                          sampleAudioUrl: selectedAsset.voice_config?.sample_audio_url,
                        })
                      }
                      onDragEnd={endAssetDrag}
                      onClick={() =>
                        setLightbox({ src: selectedAsset.image_url!, title: selectedAsset.name })
                      }
                      title="点击放大查看无损原图（支持滚轮缩放、拖拽图片至此替换或 Ctrl+V 粘贴）"
                      className={`max-h-full max-w-full object-contain transition cursor-zoom-in ${
                        isAssetGenerating(selectedAsset) ? 'opacity-45 scale-[0.99]' : ''
                      }`}
                    />
                    {!isAssetGenerating(selectedAsset) && (
                      <button
                        type="button"
                        onClick={() =>
                          setLightbox({ src: selectedAsset.image_url!, title: selectedAsset.name })
                        }
                        className="absolute bottom-3.5 left-3.5 inline-flex items-center gap-1.5 rounded-xl bg-black/55 px-2.5 py-1 text-[11px] font-medium text-white/90 opacity-0 backdrop-blur-md transition group-hover:opacity-100 hover:bg-black/75"
                      >
                        <ZoomIn className="h-3.5 w-3.5" /> 点击放大看原图
                      </button>
                    )}
                  </>
                ) : !isAssetGenerating(selectedAsset) ? (
                  <button
                    type="button"
                    onClick={() => detailUploadInputRef.current?.click()}
                    className="flex flex-col items-center justify-center gap-2 rounded-2xl border border-dashed border-transparent px-10 py-8 text-center text-[var(--text-muted)] transition hover:border-[var(--accent)]/50 hover:text-[var(--text-secondary)] cursor-pointer"
                  >
                    <ImagePlus className="mx-auto h-10 w-10 opacity-45" />
                    <div className="text-xs font-medium">暂无定妆图</div>
                    <div className="text-[11px] opacity-80">
                      点击选择、拖拽图片到此处，或直接 Ctrl+V 粘贴上传
                    </div>
                  </button>
                ) : null}

                {isAssetGenerating(selectedAsset) && (
                  <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-3 bg-black/25 backdrop-blur-[3px]">
                    <div
                      className="flex h-14 w-14 items-center justify-center rounded-2xl shadow-lg"
                      style={{ backgroundColor: 'var(--bg-elevated)' }}
                    >
                      <Loader2 className="h-7 w-7 animate-spin text-[var(--accent)]" />
                    </div>
                    <div className="rounded-full bg-black/65 px-4 py-1.5 text-xs font-medium text-white backdrop-blur-md">
                      {activeTaskByAssetId.get(selectedAsset.id)?.status === 'queued'
                        ? '正在排队生图中...'
                        : '正在生成资产图中...'}
                    </div>
                  </div>
                )}

                {/* Floating Contrast-Safe Controls */}
                <div className="absolute right-4 top-4 flex items-center gap-2">
                  {selectedAsset.image_url && (
                    <button
                      type="button"
                      onClick={() => {
                        const defaultPreset =
                          selectedAsset.category === 'scene' ? WASH_PRESETS[3] : WASH_PRESETS[0]
                        setWashPresetId(defaultPreset.id)
                        setWashPrompt(defaultPreset.prompt)
                        const chosenModel = resolvePreferredCatalogKey(
                          imageCatalog,
                          getLastImageModelKey(),
                          detailModelId,
                        )
                        setWashModelId(chosenModel)
                        const mObj = imageCatalog.find((x) => x.key === chosenModel)
                        setWashRes(mObj?.resolutions?.[1] || mObj?.resolutions?.[0] || detailRes || '2K')
                        setWashRatio(selectedAsset.category === 'prop' ? '1:1' : '16:9')
                        setWashQuality(detailQuality || '标准画质')
                        setShowWashModal(true)
                      }}
                      className="rounded-xl px-3 py-1.5 text-xs font-medium text-white backdrop-blur-md transition inline-flex items-center gap-1.5 hover:brightness-110"
                      style={{ backgroundColor: 'rgba(16, 185, 129, 0.9)' }}
                      title="以当前图片为无损参考进行高清洗图与质感修复"
                    >
                      <Wand2 className="h-3.5 w-3.5" /> 洗图
                    </button>
                  )}
                  {selectedAsset.image_url && selectedAsset.category === 'character' && (
                    <button
                      type="button"
                      onClick={() => {
                        setEditorAutoMask(true)
                        setEditorOpen(true)
                      }}
                      className="rounded-xl px-3 py-1.5 text-xs font-medium text-white backdrop-blur-md transition inline-flex items-center gap-1.5 hover:brightness-110"
                      style={{ backgroundColor: 'rgba(79, 70, 229, 0.88)' }}
                      title="自动识别并遮盖全身正面与侧面的小脸（保留左侧大特写与背面头）"
                    >
                      <ScanFace className="h-3.5 w-3.5" /> 一键去小头
                    </button>
                  )}
                  {selectedAsset.image_url && (
                    <button
                      type="button"
                      onClick={() => {
                        setEditorAutoMask(false)
                        setEditorOpen(true)
                      }}
                      className="rounded-xl bg-black/60 px-3 py-1.5 text-xs font-medium text-white backdrop-blur-md hover:bg-black/75 transition inline-flex items-center gap-1.5"
                      title="在图片上画笔、箭头、矩形框、圆框、色块标注或去小头"
                    >
                      <Pencil className="h-3.5 w-3.5" /> 编辑
                    </button>
                  )}
                  <label
                    className="cursor-pointer rounded-xl bg-black/60 px-3 py-1.5 text-xs font-medium text-white backdrop-blur-md hover:bg-black/75 transition inline-flex items-center gap-1.5"
                    title="点击选择本地图片，或拖拽图片到画面 / 按 Ctrl+V 粘贴上传"
                  >
                    <Upload className="h-3.5 w-3.5" /> {selectedAsset.image_url ? '替换' : '上传'}
                    <input
                      ref={detailUploadInputRef}
                      type="file"
                      accept="image/*"
                      className="hidden"
                      onChange={(e) => {
                        const f = e.target.files?.[0]
                        if (f) handleUploadImage(selectedAsset.id, f)
                        e.target.value = ''
                      }}
                    />
                  </label>
                  {selectedAsset.image_url && !isAssetGenerating(selectedAsset) && (
                    <button
                      type="button"
                      onClick={() => handleClearAssetImage(selectedAsset)}
                      className="rounded-xl bg-black/60 px-3 py-1.5 text-xs font-medium text-white backdrop-blur-md hover:bg-rose-600/90 transition inline-flex items-center gap-1.5 cursor-pointer"
                      title="仅清除当前图片（保留资产名称、提示词、集数与音色）"
                    >
                      <Eraser className="h-3.5 w-3.5" /> 清除
                    </button>
                  )}
                  {selectedAsset.image_url && (() => {
                    const cleanUrl = selectedAsset.image_url.split('?')[0].split('#')[0]
                    const mExt = cleanUrl.match(/\.(png|jpe?g|webp|gif|bmp)$/i)
                    const ext = mExt ? `.${mExt[1].toLowerCase().replace('jpeg', 'jpg')}` : '.png'
                    const base = selectedAsset.name
                      .replace(/[\\/:*?"<>|]/g, '_')
                      .replace(/\.(png|jpe?g|webp|gif|bmp)$/i, '')
                    return (
                      <a
                        href={selectedAsset.image_url}
                        download={`${base || 'asset'}${ext}`}
                        className="rounded-xl bg-black/60 p-2 text-white backdrop-blur-md hover:bg-black/75 transition"
                        title="下载原图"
                      >
                        <Download className="h-3.5 w-3.5" />
                      </a>
                    )
                  })()}
                </div>
              </div>

              <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                <div className="card-surface p-3.5">
                  <div className="mb-2.5 flex items-center justify-between text-xs text-[var(--text-secondary)]">
                    <span>主形象与子形态 · {detailFamily.length}</span>
                    <button
                      onClick={() => openCreate(selectedAsset.parent_id || selectedAsset.id)}
                      className="inline-flex items-center gap-1 font-medium text-[var(--accent-text)] hover:underline"
                    >
                      <Plus className="h-3.5 w-3.5" /> 新增子{catLabel}
                    </button>
                  </div>
                  <div className="flex gap-2.5 overflow-x-auto pb-1">
                    {detailFamily.map((item) => {
                      const itemGenerating = isAssetGenerating(item)
                      return (
                        <div
                          key={item.id}
                          onClick={() => setSelectedAssetId(item.id)}
                          role="button"
                          tabIndex={0}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault()
                              setSelectedAssetId(item.id)
                            }
                          }}
                          className={`group/var flex w-28 shrink-0 flex-col overflow-hidden rounded-xl text-left transition cursor-pointer ${
                            item.id === selectedAsset.id
                              ? 'ring-2 ring-[var(--accent)] bg-[var(--accent-soft)]'
                              : 'bg-[var(--bg-subtle)] hover:bg-[var(--bg-hover)]'
                          }`}
                        >
                          <div
                            className="relative h-16 w-full"
                            style={{ backgroundColor: 'var(--bg-media)' }}
                          >
                            {item.image_url ? (
                              <img src={item.image_url} className="h-full w-full object-cover" />
                            ) : !itemGenerating ? (
                              <div className="flex h-full items-center justify-center text-[10px] text-[var(--text-muted)]">
                                待生成
                              </div>
                            ) : null}
                            {itemGenerating && (
                              <div className="absolute inset-0 flex flex-col items-center justify-center gap-1 bg-black/45 text-[10px] font-medium text-white backdrop-blur-[1px]">
                                <Loader2 className="h-4 w-4 animate-spin" />
                                <span>生成中...</span>
                              </div>
                            )}
                            {!item.parent_id ? (
                              <span className="absolute left-1.5 top-1.5 rounded-md bg-black/65 px-1.5 py-0.5 text-[9px] text-white">
                                主
                              </span>
                            ) : (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation()
                                  handleDeleteAsset(item)
                                }}
                                title={`删除子形态「${item.name}」`}
                                className="absolute right-1 top-1 z-10 rounded-md bg-black/65 p-1 text-white/90 opacity-0 transition group-hover/var:opacity-100 hover:bg-rose-600 cursor-pointer"
                              >
                                <Trash2 className="h-3 w-3" />
                              </button>
                            )}
                          </div>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation()
                              setRenamingAsset(item)
                              setRenameDraft(item.name)
                            }}
                            title={`${item.name}（点击查看完整名称或修改）`}
                            className="block w-full truncate px-2 py-1.5 text-left text-[11px] font-medium text-[var(--text-primary)] hover:bg-black/5 hover:text-[var(--accent-text)] transition cursor-pointer"
                          >
                            {item.name}
                          </button>
                        </div>
                      )
                    })}
                  </div>
                </div>

                <div className="card-surface p-3.5 space-y-2.5">
                  <div className="flex items-center justify-between gap-2 text-xs text-[var(--text-secondary)]">
                    <span className="inline-flex items-center gap-1.5">
                      <History className="h-3.5 w-3.5" /> 历史版本 · {selectedAsset.versions.length}
                    </span>
                    {(() => {
                      const activeVer =
                        selectedAsset.versions.find((v) => v.is_selected) ||
                        selectedAsset.versions[0]
                      if (!activeVer) return null
                      return (
                        <button
                          type="button"
                          onClick={() => setInspectingVersion(activeVer)}
                          className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--accent-text)] hover:underline"
                          title="查看当前选中版本生成时的完整提示词"
                        >
                          <Eye className="h-3 w-3" /> 查看当前提示词
                        </button>
                      )
                    })()}
                  </div>

                  <div className="flex gap-2.5 overflow-x-auto pb-1">
                    {selectedAsset.versions.length === 0 && (
                      <div className="py-6 text-xs text-[var(--text-muted)]">暂无历史记录</div>
                    )}
                    {selectedAsset.versions.map((v) => (
                      <div
                        key={v.id}
                        onClick={async () => {
                          if (!projectId) return
                          await api.selectAssetVersion(projectId, selectedAsset.id, v.id)
                          await loadData()
                          notify(`已切换至 ${v.label}`, 'success')
                        }}
                        className={`group relative flex w-28 shrink-0 cursor-pointer flex-col overflow-hidden rounded-xl text-left transition ${
                          v.is_selected
                            ? 'ring-2 ring-[var(--success)] bg-[var(--success-soft)]'
                            : 'bg-[var(--bg-subtle)] hover:bg-[var(--bg-hover)]'
                        }`}
                      >
                        <img src={v.image_url} className="h-16 w-full object-cover" />
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation()
                            setInspectingVersion(v)
                          }}
                          className="absolute left-1 top-1 rounded-md bg-black/65 px-1.5 py-0.5 text-[9.5px] font-medium text-white opacity-0 backdrop-blur-sm transition hover:bg-[var(--accent)] group-hover:opacity-100"
                          title="查看该版本当时使用的提示词"
                        >
                          提示词
                        </button>
                        {v.is_selected && (
                          <span className="absolute right-1.5 top-1.5 rounded-full bg-[var(--success)] p-0.5 text-white">
                            <Check className="h-2.5 w-2.5" />
                          </span>
                        )}
                        <div className="truncate px-2 py-1.5 text-[10px] font-medium text-[var(--text-primary)]">
                          {v.label}
                        </div>
                      </div>
                    ))}
                  </div>

                  {/* Inline prompt preview for currently selected historical version */}
                  {(() => {
                    const activeVer =
                      selectedAsset.versions.find((v) => v.is_selected) ||
                      selectedAsset.versions[0]
                    if (!activeVer) return null
                    const readablePrompt = (activeVer.prompt || '')
                      .replace(/\[\[asset:[^|\]]+\|([^\]]+)\]\]/g, '@$1')
                      .trim()
                    return (
                      <div className="rounded-xl bg-[var(--bg-subtle)]/80 px-3 py-2 space-y-1">
                        <div className="flex items-center justify-between gap-2 text-[10.5px]">
                          <span className="font-medium text-[var(--text-secondary)] truncate">
                            {activeVer.label}
                            {activeVer.resolution ? ` · ${activeVer.resolution}` : ''} · 当时提示词
                          </span>
                          <div className="flex shrink-0 items-center gap-2">
                            <button
                              type="button"
                              onClick={() => setInspectingVersion(activeVer)}
                              className="text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                            >
                              展开全文
                            </button>
                            <button
                              type="button"
                              onClick={async () => {
                                if (!readablePrompt) return
                                await navigator.clipboard.writeText(readablePrompt)
                                notify('已复制该版本提示词', 'success')
                              }}
                              className="text-[var(--text-muted)] hover:text-[var(--accent-text)]"
                            >
                              复制
                            </button>
                            {activeVer.prompt?.trim() && (
                              <button
                                type="button"
                                onClick={() => {
                                  setDetailPrompt(activeVer.prompt)
                                  notify(`已将 ${activeVer.label} 的提示词填入编辑框`, 'success')
                                }}
                                className="font-medium text-[var(--accent-text)] hover:underline"
                              >
                                填入编辑框
                              </button>
                            )}
                          </div>
                        </div>
                        <div className="line-clamp-2 whitespace-pre-wrap break-words text-[11px] leading-relaxed text-[var(--text-primary)]/90">
                          {readablePrompt || '（该版本为手动上传或未记录提示词）'}
                        </div>
                      </div>
                    )
                  })()}
                </div>
              </div>
            </div>

            {/* Right Inspector */}
            <aside
              className={`flex shrink-0 flex-col border-l border-[var(--hairline)] bg-[var(--bg-surface)]/70 overflow-y-auto space-y-4 ${
                isModalDockedLeft || showSplitCanvas
                  ? 'w-[280px] xl:w-[320px] p-3.5'
                  : 'w-[420px] p-5'
              }`}
            >
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-semibold text-[var(--text-primary)]">生成参数</h3>
              </div>

              {/* 2-Category Multi-Reference & Fast-Switch Picker: 同实体其他形态 / 本地上传 */}
              {(() => {
                const selectedRootId = selectedAsset.parent_id || selectedAsset.id
                const selectedRootAsset =
                  assets.find((a) => a.id === selectedRootId) || selectedAsset
                const selectedEntityKeys = new Set(
                  [getAssetEntityKey(selectedAsset), getAssetEntityKey(selectedRootAsset)].filter(
                    Boolean,
                  ),
                )
                // Collect all matched root family IDs so every matched scene/character/prop also pulls in ALL its sub-variants
                const matchedRootIds = new Set<string>([selectedRootId])
                for (const a of assets) {
                  if (a.category !== selectedAsset.category) continue
                  const aKey = getAssetEntityKey(a)
                  if (aKey && selectedEntityKeys.has(aKey)) {
                    matchedRootIds.add(a.parent_id || a.id)
                  }
                }
                const peerCandidates = assets
                  .filter((a) => {
                    if (a.id === selectedAsset.id || a.category !== selectedAsset.category) {
                      return false
                    }
                    const aRootId = a.parent_id || a.id
                    const aKey = getAssetEntityKey(a)
                    return (
                      matchedRootIds.has(aRootId) ||
                      (Boolean(aKey) && selectedEntityKeys.has(aKey))
                    )
                  })
                  .sort((a, b) => {
                    const rank = (item: Asset) =>
                      item.image_url ? 0 : isAssetGenerating(item) ? 1 : 2
                    const diff = rank(a) - rank(b)
                    if (diff !== 0) return diff
                    const subDiff = (a.parent_id ? 1 : 0) - (b.parent_id ? 1 : 0)
                    if (subDiff !== 0) return subDiff
                    return a.name.localeCompare(b.name, 'zh-CN')
                  })
                const uploadCandidates = assets.filter(
                  (a) => a.category === 'material' && Boolean(a.image_url),
                )
                const peerTabLabel =
                  selectedAsset.category === 'character'
                    ? '同人物服装'
                    : selectedAsset.category === 'scene'
                      ? '同场景形态'
                      : '同道具形态'
                const peerEmptyText =
                  selectedAsset.category === 'character'
                    ? '该人物暂无其他服装（可在左下角新增子角色）'
                    : selectedAsset.category === 'scene'
                      ? '该场景暂无其他形态（可在左下角新增子场景）'
                      : '该道具暂无其他形态（可在左下角新增子道具）'
                const list = refTab === 'peers' ? peerCandidates : uploadCandidates

                return (
                  <div className="space-y-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <div className="inline-flex rounded-xl bg-[var(--bg-subtle)] p-1 text-[11px]">
                        <button
                          type="button"
                          onClick={() => setRefTab('peers')}
                          className={`rounded-lg px-2.5 py-1 font-medium transition ${
                            refTab === 'peers'
                              ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-sm'
                              : 'text-[var(--text-secondary)]'
                          }`}
                        >
                          {peerTabLabel}
                          {peerCandidates.length > 0 ? ` · ${peerCandidates.length}` : ''}
                        </button>
                        <button
                          type="button"
                          onClick={() => setRefTab('upload')}
                          className={`rounded-lg px-2.5 py-1 font-medium transition ${
                            refTab === 'upload'
                              ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-sm'
                              : 'text-[var(--text-secondary)]'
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
                            disabled={refUploading}
                            className="hidden"
                            onChange={async (e) => {
                              const fl = e.target.files
                              if (!fl || fl.length === 0 || !projectId) return
                              const files = Array.from(fl).filter((f) => f.type.startsWith('image/'))
                              e.target.value = ''
                              if (files.length === 0) return
                              setRefUploading(true)
                              try {
                                const uploaded: Asset[] = []
                                for (const f of files) {
                                  const created = await api.uploadMaterial(
                                    projectId,
                                    f,
                                    f.name,
                                    'material',
                                  )
                                  uploaded.push(created)
                                  detailEditorRef.current?.insertAsset(created)
                                }
                                await loadData()
                                notify(
                                  uploaded.length === 1
                                    ? `已上传并引用：${uploaded[0].name}`
                                    : `已批量上传并引用 ${uploaded.length} 张参考图`,
                                  'success',
                                )
                              } catch (err: any) {
                                notify(err.message || '上传失败', 'error')
                              } finally {
                                setRefUploading(false)
                              }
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
                      onDrop={async (e) => {
                        if (refTab !== 'upload') return
                        e.preventDefault()
                        e.stopPropagation()
                        setRefDragging(false)
                        if (!projectId) return
                        const files = Array.from(e.dataTransfer.files || []).filter((f) =>
                          f.type.startsWith('image/'),
                        )
                        if (files.length === 0) {
                          notify('请拖入图片文件（PNG / JPG / WEBP 等）', 'error')
                          return
                        }
                        setRefUploading(true)
                        try {
                          const uploaded: Asset[] = []
                          for (const f of files) {
                            const created = await api.uploadMaterial(
                              projectId,
                              f,
                              f.name,
                              'material',
                            )
                            uploaded.push(created)
                            detailEditorRef.current?.insertAsset(created)
                          }
                          await loadData()
                          notify(
                            uploaded.length === 1
                              ? `已上传并引用：${uploaded[0].name}`
                              : `已批量上传并引用 ${uploaded.length} 张参考图`,
                            'success',
                          )
                        } catch (err: any) {
                          notify(err.message || '上传失败', 'error')
                        } finally {
                          setRefUploading(false)
                        }
                      }}
                      onScroll={() => setHoverRefPreview(null)}
                      onMouseLeave={() => setHoverRefPreview(null)}
                      className={`card-subtle relative max-h-48 overflow-y-auto p-2 transition ${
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
                      {list.length === 0 ? (
                        <div className="py-5 text-center text-[11px] text-[var(--text-muted)]">
                          {refTab === 'peers'
                            ? peerEmptyText
                            : '暂无本地上传参考图，可拖拽图片到此处或点击右上角上传'}
                        </div>
                      ) : (
                        <div className="grid grid-cols-2 gap-1.5">
                          {list.map((a) => {
                            const hasImg = Boolean(a.image_url)
                            const itemGenerating = isAssetGenerating(a)
                            if (refTab === 'peers' && !hasImg) {
                              return (
                                <div
                                  key={a.id}
                                  onClick={() => setSelectedAssetId(a.id)}
                                  role="button"
                                  tabIndex={0}
                                  onKeyDown={(e) => {
                                    if (e.key === 'Enter' || e.key === ' ') {
                                      e.preventDefault()
                                      setSelectedAssetId(a.id)
                                    }
                                  }}
                                  title={`${a.name}（${itemGenerating ? '生成中' : '未上传'}，点击跳转到该资产生成/上传页）`}
                                  className="group relative flex items-center gap-1.5 rounded-xl border border-dashed border-[var(--hairline)] bg-[var(--bg-subtle)]/45 p-1.5 text-[11px] text-[var(--text-secondary)] hover:border-[var(--accent)]/60 hover:bg-[var(--bg-hover)] transition cursor-pointer"
                                >
                                  <div
                                    className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg"
                                    style={{ backgroundColor: 'var(--bg-media)' }}
                                  >
                                    {itemGenerating ? (
                                      <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent)]" />
                                    ) : (
                                      <ImagePlus className="h-3.5 w-3.5 text-[var(--text-muted)] opacity-75" />
                                    )}
                                  </div>
                                  <div className="min-w-0 flex-1">
                                    <div className="truncate text-[11px] text-[var(--text-secondary)]">
                                      {a.name}
                                    </div>
                                    <div className="text-[9.5px] text-[var(--text-muted)]">
                                      {itemGenerating ? '生成中...' : '未上传'}
                                    </div>
                                  </div>
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation()
                                      setSelectedAssetId(a.id)
                                    }}
                                    className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded-lg bg-[var(--accent)] px-2 py-1 text-[10px] font-medium text-white opacity-0 shadow-sm transition group-hover:opacity-100 hover:opacity-95"
                                    title={`跳转到「${a.name}」的生成/上传页面`}
                                  >
                                    去上传
                                  </button>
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
                                    detailEditorRef.current?.insertAsset(a)
                                    notify(`已引用参考图：${a.name}`, 'success')
                                  }}
                                  className="flex flex-1 min-w-0 items-center gap-2 text-left cursor-pointer"
                                  title={`${a.name}（点击直接引用到提示词作为参考图）`}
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
                                  <span className="truncate">{a.name}</span>
                                </button>
                                {refTab === 'peers' && (
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation()
                                      setSelectedAssetId(a.id)
                                    }}
                                    className="shrink-0 rounded-md p-1 text-[var(--text-muted)] opacity-0 transition hover:bg-[var(--accent-soft)] hover:text-[var(--accent-text)] group-hover:opacity-100"
                                    title={`跳转到「${a.name}」详情页`}
                                  >
                                    <ArrowUpRight className="h-3 w-3" />
                                  </button>
                                )}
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
                                        await loadData()
                                        notify(`已删除参考图：${a.name}`, 'info')
                                      } catch (err: any) {
                                        notify(err.message || '删除失败', 'error')
                                      }
                                    }}
                                    className="shrink-0 rounded-md p-1 text-[var(--text-muted)] opacity-0 transition hover:bg-[var(--danger-soft)] hover:text-[var(--danger)] group-hover:opacity-100"
                                    title="删除该上传参考图"
                                  >
                                    <Trash2 className="h-3 w-3" />
                                  </button>
                                )}
                              </div>
                            )
                          })}
                        </div>
                      )}
                    </div>
                  </div>
                )
              })()}

              <div className="flex flex-col space-y-1.5">
                <div className="flex items-center justify-between">
                  <label className="block text-xs text-[var(--text-secondary)]">提示词</label>
                  {promptSaveState === 'saving' && (
                    <span className="text-[11px] text-[var(--accent-text)]">自动保存中...</span>
                  )}
                  {promptSaveState === 'saved' && (
                    <span className="text-[11px] text-[var(--success)]">已自动保存</span>
                  )}
                </div>
                <RichPromptEditor
                  ref={detailEditorRef}
                  value={detailPrompt}
                  onChange={(val) => setDetailPrompt(val)}
                  assets={assets.filter((a) => a.id !== selectedAsset.id)}
                  showSyncedVoices={false}
                  placeholder="输入生图提示词；点击上方参考图或按 @ 键插入无损参考图..."
                  className="min-h-[210px]"
                />
              </div>

              <div>
                <div className="mb-1.5 flex items-center justify-between gap-2">
                  <label className="text-xs text-[var(--text-secondary)]">生图模型</label>
                  {activeImageModel?.price_label && (
                    <span
                      className="rounded-md bg-amber-500/12 px-1.5 py-0.5 font-mono text-[10.5px] font-semibold text-amber-700 dark:text-amber-300"
                      title="实时模型单价"
                    >
                      {activeImageModel.price_label}
                    </span>
                  )}
                </div>
                <ModelSelect
                  capability="image"
                  models={imageCatalog}
                  value={detailModelId}
                  onChange={(nextKey) => {
                    setDetailModelId(nextKey)
                    setLastImageModelKey(nextKey)
                    const m = imageCatalog.find((x) => x.key === nextKey)
                    const defs = getDefaultImageModelParams(m)
                    const forceDp = isDapengyouImageModel(m)
                    if (forceDp || (m && m.resolutions.length > 0 && !m.resolutions.includes(detailRes))) {
                      setDetailRes(defs.resolution)
                    }
                    const qOpts = m?.quality_options || []
                    if (forceDp || (qOpts.length > 0 && !qOpts.some((o) => o.value === detailQuality))) {
                      setDetailQuality(defs.quality)
                    }
                    const fOpts = m?.format_options || []
                    if (forceDp || (fOpts.length > 0 && !fOpts.some((o) => o.value === detailFormat))) {
                      setDetailFormat(defs.outputFormat || 'png')
                    }
                    const validRatios = (m?.allowed_ratios || []).filter((r) => r && r !== 'auto')
                    if (detailRatio !== 'auto' && validRatios.length > 0 && !validRatios.includes(detailRatio)) {
                      setDetailRatio('auto')
                    }
                  }}
                />
              </div>

              {(() => {
                const detailQOpts = activeImageModel?.quality_options || []
                const detailFOpts = activeImageModel?.format_options || []
                const effQ =
                  detailQOpts.find((o) => o.value === detailQuality)?.value ||
                  detailQOpts.find((o) => o.value === 'medium' || o.value === '标准画质')?.value ||
                  detailQOpts[0]?.value ||
                  ''
                const effF =
                  detailFOpts.find((o) => o.value === detailFormat)?.value ||
                  detailFOpts[0]?.value ||
                  ''
                const colCount = 2 + (detailQOpts.length > 0 ? 1 : 0) + (detailFOpts.length > 0 ? 1 : 0)
                return (
                  <div className={`grid gap-2 ${colCount === 2 ? 'grid-cols-2' : colCount === 3 ? 'grid-cols-3' : 'grid-cols-2 sm:grid-cols-4'}`}>
                    <div>
                      <label className="mb-1.5 block text-xs text-[var(--text-secondary)]">尺寸比例</label>
                      <select
                        className="studio-input text-xs"
                        value={detailRatio}
                        onChange={(e) => setDetailRatio(e.target.value)}
                        title="自动：读取提示词内尺寸；指定具体比例时优先按此处比例生成"
                      >
                        <option value="auto">自动</option>
                        {supportedImageRatios.map((r) => (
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
                        value={detailRes}
                        onChange={(e) => setDetailRes(e.target.value)}
                      >
                        {supportedImageRes.map((r) => (
                          <option key={r} value={r}>
                            {r}
                          </option>
                        ))}
                      </select>
                    </div>
                    {detailQOpts.length > 0 && (
                      <div>
                        <label className="mb-1.5 block text-xs text-[var(--text-secondary)]">生成质量</label>
                        <select
                          className="studio-input text-xs"
                          value={effQ}
                          onChange={(e) => setDetailQuality(e.target.value)}
                        >
                          {detailQOpts.map((q) => (
                            <option key={q.value} value={q.value}>
                              {q.label}
                            </option>
                          ))}
                        </select>
                      </div>
                    )}
                    {detailFOpts.length > 0 && (
                      <div>
                        <label className="mb-1.5 block text-xs text-[var(--text-secondary)]">输出格式</label>
                        <select
                          className="studio-input text-xs"
                          value={effF}
                          onChange={(e) => setDetailFormat(e.target.value)}
                        >
                          {detailFOpts.map((f) => (
                            <option key={f.value} value={f.value}>
                              {f.label}
                            </option>
                          ))}
                        </select>
                      </div>
                    )}
                  </div>
                )
              })()}

              <button
                onClick={handleDetailGenerate}
                disabled={isAssetGenerating(selectedAsset)}
                className="studio-btn-primary w-full py-2.5 text-sm disabled:opacity-75"
              >
                {isAssetGenerating(selectedAsset) ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" /> 正在生成中...
                  </>
                ) : (
                  <>
                    <Sparkles className="h-4 w-4" /> 生成{detailCatLabel}形象
                  </>
                )}
              </button>

              {!isModalMode && returnTo && (
                <button
                  type="button"
                  onClick={() => navigate(returnTo)}
                  className="studio-btn w-full py-2.5 text-xs"
                >
                  <ArrowLeft className="h-3.5 w-3.5" /> 返回分集工作台
                </button>
              )}
            </aside>
          </div>
        </div>
      ) : (
        /* ================== Asset Library Grid ================== */
        <div className="flex h-full flex-col overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--hairline)] px-6 py-3">
            <div className="inline-flex rounded-xl bg-[var(--bg-subtle)] p-1 gap-1">
              {(['character', 'scene', 'prop'] as CategoryTab[]).map((cat) => {
                const c = countByCat(cat)
                const label = cat === 'character' ? '角色' : cat === 'scene' ? '场景' : '道具'
                return (
                  <button
                    key={cat}
                    onClick={() => setTab(cat)}
                    className={`rounded-lg px-3.5 py-1.5 text-xs font-medium transition ${
                      tab === cat
                        ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-sm'
                        : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    {label} {c.ready}/{c.total}
                  </button>
                )
              })}
            </div>

            <div className="flex flex-wrap items-center gap-2.5">
              <div className="relative w-52">
                <Search className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-[var(--text-muted)]" />
                <input
                  className="studio-input py-1.5 pl-9 text-xs"
                  placeholder={`搜索${catLabel}...`}
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
              </div>

              <select
                className="rounded-xl bg-[var(--bg-subtle)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] focus:outline-none"
                value={episodeFilter}
                onChange={(e) => setEpisodeFilter(e.target.value)}
              >
                <option value="all">全部集数</option>
                {episodes.map((ep) => (
                  <option key={ep.id} value={String(ep.episode_number)}>
                    第{ep.episode_number}集
                  </option>
                ))}
              </select>

              <button onClick={() => openCreate(null)} className="studio-btn text-xs">
                <Plus className="h-3.5 w-3.5 text-[var(--accent)]" /> 新增{catLabel}
              </button>
            </div>
          </div>

          <div
            onDragOver={(e) => {
              if (!isCanvasNodeDragEvent(e)) return
              e.preventDefault()
              e.dataTransfer.dropEffect = 'copy'
              if (!canvasGridDropOver) setCanvasGridDropOver(true)
            }}
            onDragLeave={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                setCanvasGridDropOver(false)
              }
            }}
            onDrop={(e) => {
              if (!isCanvasNodeDragEvent(e)) return
              e.preventDefault()
              setCanvasGridDropOver(false)
              setCanvasDropTargetId(null)
              const payload = readCanvasNodeDragPayload(e)
              if (payload && payload.kind === 'image') {
                setPendingCanvasImport({
                  mediaUrl: payload.mediaUrl,
                  mediaPath: payload.mediaPath,
                  name: payload.name,
                  prompt: payload.prompt,
                })
              }
            }}
            className={`flex-1 overflow-y-auto px-7 py-6 transition ${
              canvasGridDropOver ? 'ring-2 ring-inset ring-[var(--accent)] bg-[var(--accent)]/5' : ''
            }`}
          >
            {initialLoading && assets.length === 0 ? (
              <div className="card-surface flex flex-col items-center justify-center py-24 text-center space-y-3">
                <Loader2 className="h-7 w-7 animate-spin text-[var(--accent)]" />
                <div className="text-xs font-medium text-[var(--text-secondary)]">正在加载...</div>
              </div>
            ) : filteredRoots.length === 0 ? (
              <div className="card-surface flex flex-col items-center justify-center py-20 text-center space-y-3">
                <Layers className="h-9 w-9 text-[var(--text-muted)] opacity-45" />
                <div className="text-xs text-[var(--text-muted)]">暂无{catLabel}资产</div>
                <button onClick={() => openCreate(null)} className="studio-btn-primary text-xs">
                  <Plus className="h-3.5 w-3.5" /> 新增{catLabel}
                </button>
              </div>
            ) : (
              <div
                className={`grid grid-cols-1 gap-4 ${
                  showSplitCanvas
                    ? 'xl:grid-cols-2'
                    : 'md:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4'
                }`}
              >
                {filteredRoots.map((asset) => {
                  const variants = getVariants(asset.id)
                  const expanded = expandedParents[asset.id] ?? true
                  const generating = isAssetGenerating(asset)
                  const isCanvasDropHere = canvasDropTargetId === asset.id
                  const cardTintStyle =
                    asset.category === 'character'
                      ? characterCardStyleMap.get(getCharacterBaseName(asset.name))
                      : undefined
                  return (
                    <div
                      key={asset.id}
                      style={cardTintStyle}
                      onDragOver={(e) => {
                        if (!isCanvasNodeDragEvent(e)) return
                        e.preventDefault()
                        e.stopPropagation()
                        e.dataTransfer.dropEffect = 'copy'
                        setCanvasGridDropOver(false)
                        if (canvasDropTargetId !== asset.id) setCanvasDropTargetId(asset.id)
                      }}
                      onDragLeave={(e) => {
                        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                          if (canvasDropTargetId === asset.id) setCanvasDropTargetId(null)
                        }
                      }}
                      onDrop={(e) => {
                        if (!isCanvasNodeDragEvent(e)) return
                        e.preventDefault()
                        e.stopPropagation()
                        setCanvasDropTargetId(null)
                        setCanvasGridDropOver(false)
                        const payload = readCanvasNodeDragPayload(e)
                        if (payload && payload.kind === 'image') {
                          handleCanvasDropReplaceAsset(asset, payload)
                        }
                      }}
                      className={`card-surface relative flex flex-col overflow-hidden transition ${
                        isCanvasDropHere ? 'ring-2 ring-[var(--accent)] scale-[1.01]' : ''
                      }`}
                    >
                      {isCanvasDropHere && (
                        <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center bg-[var(--accent)]/15 backdrop-blur-[1px]">
                          <span className="rounded-xl bg-[var(--accent)] px-3 py-1.5 text-xs font-semibold text-white shadow-lg">
                            松手无损替换「{asset.name.slice(0, 14)}」原图
                          </span>
                        </div>
                      )}
                      <div className="flex gap-3.5 p-4">
                        <div
                          draggable={Boolean(asset.image_url)}
                          onDragStart={(e) => {
                            if (!asset.image_url) return
                            startAssetDrag(e, {
                              kind: 'image',
                              assetId: asset.id,
                              projectId,
                              category: asset.category,
                              name: asset.name,
                              mediaUrl: asset.image_url,
                              hasVoice: Boolean(asset.voice_config?.sample_audio_url),
                              voiceName: asset.voice_config?.name,
                              sampleAudioUrl: asset.voice_config?.sample_audio_url,
                            })
                          }}
                          onDragEnd={endAssetDrag}
                          onClick={() => {
                            if (asset.image_url) {
                              setLightbox({ src: asset.image_url, title: asset.name })
                            } else {
                              setSelectedAssetId(asset.id)
                            }
                          }}
                          className={`relative h-28 w-28 shrink-0 overflow-hidden rounded-xl group ${
                            asset.image_url ? 'cursor-zoom-in' : 'cursor-pointer'
                          }`}
                          style={{ backgroundColor: 'var(--bg-media)' }}
                          title={
                            asset.image_url
                              ? '点击放大查看原图；可直接拖拽到右侧画布（无损原图）'
                              : '进入详情生图'
                          }
                        >
                          {asset.image_url ? (
                            <>
                              <img
                                src={asset.image_url}
                                alt={asset.name}
                                className="h-full w-full object-cover transition duration-300 group-hover:scale-105"
                              />
                              {!generating && (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    handleClearAssetImage(asset)
                                  }}
                                  title="仅清除当前图片（保留资产条目）"
                                  className="absolute right-1.5 top-1.5 z-10 inline-flex items-center gap-0.5 rounded-lg bg-black/65 px-1.5 py-0.5 text-[10px] font-medium text-white opacity-0 backdrop-blur-sm transition group-hover:opacity-100 hover:bg-rose-600 cursor-pointer"
                                >
                                  <Eraser className="h-2.5 w-2.5" /> 清除
                                </button>
                              )}
                              <span className="pointer-events-none absolute bottom-1.5 right-1.5 rounded-lg bg-black/60 p-1 text-white opacity-0 backdrop-blur-sm transition group-hover:opacity-100">
                                <ZoomIn className="h-3 w-3" />
                              </span>
                            </>
                          ) : !generating ? (
                            <div className="flex h-full flex-col items-center justify-center gap-1 text-[11px] text-[var(--text-muted)]">
                              <ImagePlus className="h-5 w-5 opacity-50" />
                              待生成
                            </div>
                          ) : null}
                          {generating && (
                            <div className="absolute inset-0 flex flex-col items-center justify-center gap-1.5 bg-black/45 text-[11px] font-medium text-white backdrop-blur-[2px]">
                              <Loader2 className="h-5 w-5 animate-spin" />
                              <span>生成中...</span>
                            </div>
                          )}
                          <span
                            className={`absolute left-1.5 top-1.5 rounded-full px-2 py-0.5 text-[10px] font-medium backdrop-blur-md ${
                              generating
                                ? 'bg-indigo-600/90 text-white'
                                : asset.status === 'ready'
                                  ? 'bg-emerald-600/85 text-white'
                                  : 'bg-amber-600/85 text-white'
                            }`}
                          >
                            {generating
                              ? '生成中'
                              : asset.status === 'ready'
                                ? '已定妆'
                                : '待生成'}
                          </span>
                        </div>

                        <div className="flex flex-1 flex-col justify-between min-w-0">
                          <div>
                            <div className="flex items-center justify-between gap-2">
                              <button
                                type="button"
                                onClick={() => {
                                  setRenamingAsset(asset)
                                  setRenameDraft(asset.name)
                                }}
                                title={`${asset.name}（点击查看完整名称或修改）`}
                                className="truncate text-left text-sm font-semibold text-[var(--text-primary)] hover:text-[var(--accent-text)] hover:underline transition cursor-pointer"
                              >
                                {renderAssetDisplayName(asset.name, asset.category)}
                              </button>
                              <div className="flex items-center gap-1 shrink-0">
                                {asset.role_type && (
                                  <span className="pill-badge pill-accent">{asset.role_type}</span>
                                )}
                                <button
                                  onClick={async () => {
                                    if (!projectId) return
                                    const ok = await confirmDelete({
                                      title: `删除资产「${asset.name}」？`,
                                      message: '删除后该资产及其历史出图版本将被移除，不可恢复。',
                                      confirmLabel: '确认删除',
                                    })
                                    if (!ok) return
                                    await api.deleteAsset(projectId, asset.id)
                                    loadData()
                                  }}
                                  className="studio-icon-btn p-1 hover:text-[var(--danger)]"
                                  title="删除"
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                </button>
                              </div>
                            </div>
                            <p className="mt-1 truncate text-xs text-[var(--text-secondary)]">
                              {asset.description || asset.prompt}
                            </p>
                            <div className="mt-1.5 flex flex-wrap items-center gap-1">
                              {[...asset.episode_tags]
                                .sort((a, b) => a - b)
                                .map((ep) => (
                                  <button
                                    key={ep}
                                    type="button"
                                    onClick={() => handleRemoveEpisodeTag(asset, ep)}
                                    title={`点击从第 ${ep} 集移除该资产`}
                                    className="group/ep pill-badge inline-flex items-center gap-0.5 text-[10px] hover:bg-rose-500/15 hover:text-rose-600 dark:hover:text-rose-300 transition cursor-pointer"
                                  >
                                    <span>第{ep}集</span>
                                    <Minus className="hidden h-2.5 w-2.5 stroke-[2.5] group-hover/ep:inline" />
                                  </button>
                                ))}
                              <button
                                type="button"
                                onClick={() => openEditEpisodes(asset)}
                                title="添加或修改关联集数"
                                className="inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-full border border-dashed border-[var(--accent)]/55 px-1 text-[10px] font-semibold text-[var(--accent-text)] hover:border-[var(--accent)] hover:bg-[var(--accent)] hover:text-white transition cursor-pointer"
                              >
                                <Plus className="h-2.5 w-2.5 stroke-[2.5]" />
                              </button>
                            </div>
                          </div>

                          <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                            <button
                              onClick={() => handleQuickGenerate(asset)}
                              className="studio-btn-primary text-[11px] px-2.5 py-1"
                            >
                              <Sparkles className="h-3 w-3" /> 生图
                            </button>
                            <label className="studio-btn cursor-pointer text-[11px] px-2.5 py-1">
                              <Upload className="h-3 w-3" /> {asset.image_url ? '替换' : '上传'}
                              <input
                                type="file"
                                accept="image/*"
                                className="hidden"
                                onChange={(e) => {
                                  const f = e.target.files?.[0]
                                  if (f) handleUploadImage(asset.id, f)
                                }}
                              />
                            </label>
                            {asset.category === 'character' && (
                              <button
                                onClick={() => handleOpenVoice(asset)}
                                className="studio-btn text-[11px] px-2.5 py-1"
                              >
                                <Mic className="h-3 w-3 text-[var(--success)]" /> 音色
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => setSelectedAssetId(asset.id)}
                              className="ml-auto inline-flex items-center gap-1.5 rounded-xl bg-[var(--accent)] px-4 py-1.5 text-[12.5px] font-semibold text-white shadow-sm transition hover:opacity-90 active:scale-[0.98] cursor-pointer"
                            >
                              <Pencil className="h-3.5 w-3.5" />
                              <span>进入编辑</span>
                            </button>
                          </div>
                        </div>
                      </div>

                      {asset.category === 'character' && asset.voice_config?.sample_audio_url && (
                        <div className="flex items-center justify-between gap-2 border-t border-[var(--hairline)] bg-[var(--bg-subtle)]/55 px-4 py-2 text-[11px] text-[var(--text-secondary)]">
                          <span className="inline-flex items-center gap-1.5 truncate min-w-0">
                            <Volume2 className="h-3.5 w-3.5 text-[var(--success)] shrink-0" />
                            <span className="truncate">{asset.voice_config.name}</span>
                          </span>
                          <div className="flex items-center gap-1.5 shrink-0">
                            <audio
                              controls
                              src={asset.voice_config.sample_audio_url}
                              className="h-7 w-44"
                            />
                            <button
                              type="button"
                              onClick={() => handleOpenVoice(asset)}
                              className="rounded-lg px-1.5 py-0.5 text-[10px] text-[var(--accent-text)] hover:bg-[var(--accent-soft)] transition"
                              title="替换角色音色音频"
                            >
                              替换
                            </button>
                            <button
                              type="button"
                              onClick={() => handleDeleteVoice(asset, true)}
                              className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--danger-soft)] hover:text-[var(--danger)] transition"
                              title="删除角色音色"
                            >
                              <Trash2 className="h-3 w-3" />
                            </button>
                          </div>
                        </div>
                      )}

                      <div className="border-t border-[var(--hairline)] bg-[var(--bg-subtle)]/35 px-4 py-2.5">
                        <div className="flex items-center justify-between text-[11px] text-[var(--text-secondary)]">
                          <button
                            onClick={() =>
                              setExpandedParents((prev) => ({ ...prev, [asset.id]: !expanded }))
                            }
                            className="inline-flex items-center gap-1 hover:text-[var(--text-primary)]"
                          >
                            {expanded ? (
                              <ChevronDown className="h-3.5 w-3.5" />
                            ) : (
                              <ChevronRight className="h-3.5 w-3.5" />
                            )}
                            子形态 · {variants.length}
                          </button>
                          <button
                            onClick={() => openCreate(asset.id)}
                            className="font-medium text-[var(--accent-text)] hover:underline"
                          >
                            + 新增
                          </button>
                        </div>

                        {expanded && variants.length > 0 && (
                          <div className="mt-2 space-y-1">
                            {variants.map((v) => (
                              <div
                                key={v.id}
                                draggable={Boolean(v.image_url)}
                                onDragStart={(e) => {
                                  if (!v.image_url) return
                                  e.stopPropagation()
                                  startAssetDrag(e, {
                                    kind: 'image',
                                    assetId: v.id,
                                    projectId,
                                    category: v.category,
                                    name: v.name,
                                    mediaUrl: v.image_url,
                                    hasVoice: Boolean(v.voice_config?.sample_audio_url),
                                    voiceName: v.voice_config?.name,
                                    sampleAudioUrl: v.voice_config?.sample_audio_url,
                                  })
                                }}
                                onDragEnd={endAssetDrag}
                                onDragOver={(e) => {
                                  if (!isCanvasNodeDragEvent(e)) return
                                  e.preventDefault()
                                  e.stopPropagation()
                                  e.dataTransfer.dropEffect = 'copy'
                                  setCanvasDropTargetId(v.id)
                                }}
                                onDragLeave={(e) => {
                                  if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                                    if (canvasDropTargetId === v.id) setCanvasDropTargetId(null)
                                  }
                                }}
                                onDrop={(e) => {
                                  if (!isCanvasNodeDragEvent(e)) return
                                  e.preventDefault()
                                  e.stopPropagation()
                                  setCanvasDropTargetId(null)
                                  const payload = readCanvasNodeDragPayload(e)
                                  if (payload && payload.kind === 'image') {
                                    handleCanvasDropReplaceAsset(v, payload)
                                  }
                                }}
                                className={`row-item flex items-center justify-between px-2 py-1.5 transition ${
                                  canvasDropTargetId === v.id ? 'ring-2 ring-[var(--accent)] bg-[var(--accent-soft)]' : ''
                                }`}
                              >
                                <div className="flex items-center gap-2 min-w-0 flex-1">
                                  <button
                                    type="button"
                                    onClick={() => setSelectedAssetId(v.id)}
                                    title="点击进入该子形态详情"
                                    className="shrink-0 cursor-pointer"
                                  >
                                    {v.image_url ? (
                                      <img
                                        src={v.image_url}
                                        className="h-7 w-7 rounded-lg object-cover shrink-0"
                                      />
                                    ) : (
                                      <div
                                        className="h-7 w-7 rounded-lg shrink-0"
                                        style={{ backgroundColor: 'var(--bg-media)' }}
                                      />
                                    )}
                                  </button>
                                  <div className="min-w-0 flex-1">
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setRenamingAsset(v)
                                        setRenameDraft(v.name)
                                      }}
                                      title={`${v.name}（点击查看完整名称或修改）`}
                                      className="block w-full truncate text-left text-xs text-[var(--text-primary)] hover:text-[var(--accent-text)] hover:underline transition cursor-pointer"
                                    >
                                      {renderAssetDisplayName(v.name, v.category)}
                                    </button>
                                    <div className="mt-0.5 flex flex-wrap items-center gap-1">
                                      {[...v.episode_tags]
                                        .sort((a, b) => a - b)
                                        .map((ep) => (
                                          <button
                                            key={ep}
                                            type="button"
                                            onClick={() => handleRemoveEpisodeTag(v, ep)}
                                            title={`点击从第 ${ep} 集移除该子形态`}
                                            className="group/ep inline-flex items-center gap-0.5 rounded bg-[var(--bg-subtle)] px-1 py-0.2 text-[9px] text-[var(--text-muted)] hover:bg-rose-500/15 hover:text-rose-600 dark:hover:text-rose-300 transition cursor-pointer"
                                          >
                                            <span>第{ep}集</span>
                                            <Minus className="hidden h-2 w-2 stroke-[2.5] group-hover/ep:inline" />
                                          </button>
                                        ))}
                                      <button
                                        type="button"
                                        onClick={() => openEditEpisodes(v)}
                                        title="添加或修改子形态关联集数"
                                        className="inline-flex h-4 w-4 items-center justify-center rounded-full border border-dashed border-[var(--accent)]/55 text-[var(--accent-text)] hover:border-[var(--accent)] hover:bg-[var(--accent)] hover:text-white transition cursor-pointer"
                                      >
                                        <Plus className="h-2.5 w-2.5 stroke-[2.5]" />
                                      </button>
                                    </div>
                                  </div>
                                </div>
                                <div className="flex items-center gap-1 shrink-0">
                                  {v.image_url && (
                                    <button
                                      type="button"
                                      onClick={() => handleClearAssetImage(v)}
                                      className="rounded-lg px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-muted)] hover:bg-rose-500/15 hover:text-rose-600 dark:hover:text-rose-300 transition cursor-pointer"
                                      title="仅清除该子形态图片（保留条目）"
                                    >
                                      清除
                                    </button>
                                  )}
                                  <button
                                    onClick={() => handleQuickGenerate(v)}
                                    className="pill-badge pill-accent hover:opacity-85 cursor-pointer"
                                  >
                                    {v.status === 'ready' ? '重绘' : '生成'}
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => handleDeleteAsset(v)}
                                    className="studio-icon-btn p-1 text-[var(--text-muted)] hover:text-[var(--danger)] cursor-pointer"
                                    title={`删除子形态「${v.name}」`}
                                  >
                                    <Trash2 className="h-3 w-3" />
                                  </button>
                                </div>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </div>

          <div className="glass-bar flex items-center justify-between border-t border-[var(--hairline)] px-6 py-3">
            <div className="text-xs text-[var(--text-secondary)]">
              已完成 <strong className="text-[var(--success)]">{totalReady}</strong> /{' '}
              {nonMaterialAssets.length} 项定妆
            </div>
            <button
              onClick={() => navigate(`/projects/${projectId}/episodes`)}
              className="studio-btn-primary text-xs px-4 py-2"
            >
              下一步：分集视频 <ArrowRight className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* Create Asset Modal (Unified 2-Mode Generate-Preview + Local Upload, Locked Category + Multi-Episode Picker) */}
      {projectId && (
        <QuickAddAssetModal
          open={showCreateModal}
          onClose={() => setShowCreateModal(false)}
          projectId={projectId}
          dockLeftPct={
            showSplitCanvas && !canvasMaximized
              ? splitLeftPct
              : isModalDockedLeft
                ? modalDockLeftPct
                : null
          }
          defaultCategory={createCategory}
          lockCategory
          title={
            createParentId
              ? `新增子${createCategory === 'character' ? '角色' : createCategory === 'scene' ? '场景' : '道具'}`
              : `新增${createCategory === 'character' ? '角色' : createCategory === 'scene' ? '场景' : '道具'}`
          }
          parentId={createParentId}
          defaultName={createDefaultName}
          defaultPrompt={createDefaultPrompt}
          defaultRoleType={createDefaultRoleType}
          episodes={episodes}
          defaultEpisodeTags={createDefaultEpTags}
          defaultResolution={project?.image_resolution || '2K'}
          assets={assets}
          onAssetsChanged={loadData}
          onSuccess={async () => {
            if (createParentId) {
              setExpandedParents((prev) => ({ ...prev, [createParentId]: true }))
            }
            await loadData()
          }}
        />
      )}

      {/* Voice Binding Modal (Smart Default Name + Conflict/Replace Audition Dialog) */}
      {projectId && (
        <VoiceBindModal
          open={Boolean(voiceAsset)}
          asset={voiceAsset}
          assets={assets}
          projectId={projectId}
          onClose={() => setVoiceAsset(null)}
          onSaved={loadData}
          onDeleteVoice={handleDeleteVoice}
        />
      )}

      {/* Batch Generate Selective Picker Modal */}
      <Modal
        open={showBatchModal}
        onClose={() => setShowBatchModal(false)}
        title={`批量生图（已选 ${batchSelectedIds.length} 项）`}
        maxWidthClass="max-w-2xl"
        footer={
          <div className="flex w-full items-center justify-between gap-2">
            <span className="text-xs text-[var(--text-secondary)]">
              已勾选 <strong className="text-[var(--text-primary)]">{batchSelectedIds.length}</strong> /{' '}
              {batchEligibleAssets.length} 项
              {(() => {
                const m = imageCatalog.find((x) => x.key === batchModelId)
                const opt =
                  m?.resolution_options?.find((o) => o.value === batchRes) ||
                  m?.resolution_options?.[0]
                if (opt && opt.price > 0 && batchSelectedIds.length > 0) {
                  const isRmb = Boolean(m?.price_label?.includes('¥'))
                  const isUsd = !isRmb && Boolean(m?.price_label?.includes('$'))
                  const unit =
                    isRmb || isUsd
                      ? ''
                      : m?.price_label?.includes('算力')
                        ? '算力'
                        : m?.price_label?.includes('积分')
                          ? '积分'
                          : ''
                  const total = opt.price * batchSelectedIds.length
                  const fmt = isRmb
                    ? `¥${total.toFixed(2)}`
                    : isUsd
                      ? `$${total < 0.1 ? total.toFixed(3).replace(/0+$/, '').replace(/\.$/, '') : total.toFixed(2)}`
                      : total < 1
                        ? total.toFixed(3).replace(/0+$/, '').replace(/\.$/, '')
                        : total.toFixed(2).replace(/\.?0+$/, '')
                  return (
                    <span className="ml-2 rounded-md bg-amber-500/12 px-1.5 py-0.5 font-mono text-[11px] font-semibold text-amber-700 dark:text-amber-300">
                      预估 {fmt}
                      {unit}
                    </span>
                  )
                }
                return null
              })()}
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setShowBatchModal(false)}
                className="studio-btn text-xs"
              >
                取消
              </button>
              <button
                type="button"
                onClick={handleBatchGenerate}
                disabled={batchSelectedIds.length === 0}
                className="studio-btn-primary text-xs"
              >
                <Sparkles className="h-3.5 w-3.5" /> 开始批量生图 ({batchSelectedIds.length})
              </button>
            </div>
          </div>
        }
      >
        <div className="space-y-3.5">
          {/* Model + Ratio + Resolution */}
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-12">
            <div className="sm:col-span-6">
              <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">生图模型</label>
              <ModelSelect
                capability="image"
                models={imageCatalog}
                className="py-1.5"
                value={batchModelId}
                onChange={(nextKey) => {
                  setBatchModelId(nextKey)
                  setLastImageModelKey(nextKey)
                  const m = imageCatalog.find((x) => x.key === nextKey)
                  const defs = getDefaultImageModelParams(m)
                  const forceDp = isDapengyouImageModel(m)
                  if (forceDp || (m && m.resolutions.length > 0 && !m.resolutions.includes(batchRes))) {
                    setBatchRes(defs.resolution)
                  }
                  const qOpts = m?.quality_options || []
                  if (forceDp || (qOpts.length > 0 && !qOpts.some((o) => o.value === batchQuality))) {
                    setBatchQuality(defs.quality)
                  }
                  const fOpts = m?.format_options || []
                  if (forceDp || (fOpts.length > 0 && !fOpts.some((o) => o.value === batchFormat))) {
                    setBatchFormat(defs.outputFormat || 'png')
                  }
                }}
              />
            </div>
            <div className="sm:col-span-3">
              <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">尺寸比例</label>
              <select
                className="studio-input text-xs py-1.5"
                value={batchRatio}
                onChange={(e) => setBatchRatio(e.target.value)}
              >
                <option value="auto">自动</option>
                {(
                  imageCatalog.find((x) => x.key === batchModelId)?.allowed_ratios || [
                    '16:9',
                    '9:16',
                    '1:1',
                    '4:3',
                    '3:4',
                  ]
                )
                  .filter((r) => r && r !== 'auto')
                  .map((r) => (
                    <option key={r} value={r}>
                      {r}
                    </option>
                  ))}
              </select>
            </div>
            <div className="sm:col-span-3">
              <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">分辨率</label>
              <select
                className="studio-input text-xs py-1.5"
                value={batchRes}
                onChange={(e) => setBatchRes(e.target.value)}
              >
                {(
                  imageCatalog.find((x) => x.key === batchModelId)?.resolutions || [
                    '1K',
                    '2K',
                    '4K',
                  ]
                ).map((r) => (
                  <option key={r} value={r}>
                    {r}
                  </option>
                ))}
              </select>
            </div>
            {(() => {
              const bm = imageCatalog.find((x) => x.key === batchModelId)
              const bqOpts = bm?.quality_options || []
              const bfOpts = bm?.format_options || []
              if (bqOpts.length === 0 && bfOpts.length === 0) return null
              const effBq =
                bqOpts.find((o) => o.value === batchQuality)?.value ||
                bqOpts.find((o) => o.value === 'medium' || o.value === '标准画质')?.value ||
                bqOpts[0]?.value ||
                ''
              const effBf =
                bfOpts.find((o) => o.value === batchFormat)?.value || bfOpts[0]?.value || ''
              return (
                <>
                  {bqOpts.length > 0 && (
                    <div className="sm:col-span-6">
                      <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">
                        生成质量
                      </label>
                      <select
                        className="studio-input text-xs py-1.5"
                        value={effBq}
                        onChange={(e) => setBatchQuality(e.target.value)}
                      >
                        {bqOpts.map((q) => (
                          <option key={q.value} value={q.value}>
                            {q.label}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}
                  {bfOpts.length > 0 && (
                    <div className="sm:col-span-6">
                      <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">
                        输出格式
                      </label>
                      <select
                        className="studio-input text-xs py-1.5"
                        value={effBf}
                        onChange={(e) => setBatchFormat(e.target.value)}
                      >
                        {bfOpts.map((f) => (
                          <option key={f.value} value={f.value}>
                            {f.label}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}
                </>
              )
            })()}
          </div>

          {/* Category Filter + Quick Select Controls */}
          <div className="card-subtle p-3 space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="inline-flex rounded-xl bg-[var(--bg-surface)] p-0.5 text-[11px]">
                {(
                  [
                    ['all', `全部 (${batchEligibleAssets.length})`],
                    [
                      'character',
                      `角色 (${batchEligibleAssets.filter((a) => a.category === 'character').length})`,
                    ],
                    [
                      'scene',
                      `场景 (${batchEligibleAssets.filter((a) => a.category === 'scene').length})`,
                    ],
                    [
                      'prop',
                      `道具 (${batchEligibleAssets.filter((a) => a.category === 'prop').length})`,
                    ],
                  ] as const
                ).map(([k, lbl]) => (
                  <button
                    key={k}
                    type="button"
                    onClick={() => setBatchCatFilter(k)}
                    className={`rounded-lg px-2.5 py-1 font-medium transition ${
                      batchCatFilter === k
                        ? 'bg-[var(--accent)] text-white shadow-sm'
                        : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    {lbl}
                  </button>
                ))}
              </div>

              <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                <button
                  type="button"
                  onClick={() => {
                    const visPending = batchVisibleAssets
                      .filter((a) => a.status !== 'ready')
                      .map((a) => a.id)
                    setBatchSelectedIds((prev) => Array.from(new Set([...prev, ...visPending])))
                  }}
                  className="rounded-lg bg-[var(--bg-surface)] px-2 py-1 text-[var(--text-secondary)] hover:text-[var(--accent-text)] transition"
                >
                  选当前待生图
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const visIds = batchVisibleAssets.map((a) => a.id)
                    setBatchSelectedIds((prev) => Array.from(new Set([...prev, ...visIds])))
                  }}
                  className="rounded-lg bg-[var(--bg-surface)] px-2 py-1 text-[var(--text-secondary)] hover:text-[var(--accent-text)] transition"
                >
                  全选当前
                </button>
                <button
                  type="button"
                  onClick={() => setBatchSelectedIds(batchEligibleAssets.map((a) => a.id))}
                  className="rounded-lg bg-[var(--bg-surface)] px-2 py-1 text-[var(--text-secondary)] hover:text-[var(--accent-text)] transition"
                >
                  全选全部
                </button>
                <button
                  type="button"
                  onClick={() => setBatchSelectedIds([])}
                  className="rounded-lg bg-[var(--bg-surface)] px-2 py-1 text-[var(--text-muted)] hover:text-[var(--danger)] transition"
                >
                  清空
                </button>
              </div>
            </div>

            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-[var(--text-muted)]" />
              <input
                className="studio-input py-1 pl-8 text-xs"
                placeholder="筛选角色 / 场景 / 道具名称..."
                value={batchSearch}
                onChange={(e) => setBatchSearch(e.target.value)}
              />
            </div>

            <div className="grid max-h-64 grid-cols-1 gap-1.5 overflow-y-auto pr-0.5 sm:grid-cols-2">
              {batchVisibleAssets.map((a) => {
                const checked = batchSelectedIds.includes(a.id)
                const catTag =
                  a.category === 'character' ? '角色' : a.category === 'scene' ? '场景' : '道具'
                return (
                  <label
                    key={a.id}
                    className={`flex cursor-pointer items-center gap-2 rounded-xl border px-2.5 py-2 text-xs transition select-none ${
                      checked
                        ? 'border-[var(--accent)] bg-[var(--accent-soft)]/60 text-[var(--text-primary)]'
                        : 'border-transparent bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() =>
                        setBatchSelectedIds((prev) =>
                          prev.includes(a.id) ? prev.filter((x) => x !== a.id) : [...prev, a.id],
                        )
                      }
                      className="h-3.5 w-3.5 shrink-0 accent-[var(--accent)] rounded"
                    />
                    <div
                      className="h-7 w-7 shrink-0 overflow-hidden rounded-lg flex items-center justify-center text-[9px] text-[var(--text-muted)]"
                      style={{ backgroundColor: 'var(--bg-media)' }}
                    >
                      {a.image_url ? (
                        <img src={a.image_url} alt={a.name} className="h-full w-full object-cover" />
                      ) : (
                        '待图'
                      )}
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-medium text-[11.5px] text-[var(--text-primary)]">
                        {a.name}
                      </div>
                      <div className="flex items-center gap-1.5 text-[10px]">
                        <span className="text-[var(--text-muted)]">{catTag}</span>
                        <span
                          className={
                            a.status === 'ready'
                              ? 'text-[var(--success)]'
                              : 'text-amber-600 dark:text-amber-400'
                          }
                        >
                          {a.status === 'ready' ? '已出图' : '待生图'}
                        </span>
                      </div>
                    </div>
                  </label>
                )
              })}
              {batchVisibleAssets.length === 0 && (
                <div className="col-span-full py-6 text-center text-xs text-[var(--text-muted)]">
                  没有匹配的资产
                </div>
              )}
            </div>
          </div>
        </div>
      </Modal>

      {/* Wash Image (洗图) Modal */}
      <Modal
        open={showWashModal && Boolean(selectedAsset)}
        onClose={() => setShowWashModal(false)}
        title={`洗图 · ${selectedAsset?.name || ''}`}
        subtitle="以当前图片为无损参考重新精修画质与材质，原图保留在历史版本中"
        maxWidthClass="max-w-3xl"
        footer={
          <div className="flex w-full items-center justify-end gap-2">
            <button
              type="button"
              onClick={() => setShowWashModal(false)}
              className="studio-btn text-xs"
            >
              取消
            </button>
            <button
              type="button"
              disabled={washSubmitting || !washPrompt.trim()}
              onClick={async () => {
                if (!projectId || !selectedAsset) return
                setWashSubmitting(true)
                const aid = selectedAsset.id
                setSubmittingAssetIds((prev) => (prev.includes(aid) ? prev : [...prev, aid]))
                try {
                  const chosen = imageCatalog.find((m) => m.key === washModelId)
                  const wqOpts = chosen?.quality_options || []
                  const wfOpts = chosen?.format_options || []
                  await api.generateAssetImage(projectId, aid, {
                    provider_id: washModelId || undefined,
                    prompt: washPrompt.trim(),
                    resolution: washRes,
                    quality:
                      wqOpts.length > 0
                        ? wqOpts.find((o) => o.value === washQuality)?.value || wqOpts[0].value
                        : undefined,
                    output_format:
                      wfOpts.length > 0
                        ? wfOpts.find((o) => o.value === washFormat)?.value || wfOpts[0].value
                        : '',
                    ratio: washRatio,
                    mode: 'wash',
                    reference_asset_ids: [aid],
                  })
                  setShowWashModal(false)
                  await refreshTasks()
                  await loadData()
                  notify(`已提交洗图任务 · ${selectedAsset.name}`, 'success')
                } catch (err: any) {
                  notify(err.message || '提交洗图失败', 'error')
                } finally {
                  setWashSubmitting(false)
                  setSubmittingAssetIds((prev) => prev.filter((x) => x !== aid))
                }
              }}
              className="studio-btn-primary text-xs px-5"
            >
              {washSubmitting ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Wand2 className="h-3.5 w-3.5" />
              )}
              {washSubmitting ? '提交中...' : '开始洗图'}
            </button>
          </div>
        }
      >
        {(() => {
          const washModelObj = imageCatalog.find((x) => x.key === washModelId) || imageCatalog[0]
          const washQOpts = washModelObj?.quality_options || []
          const washFOpts = washModelObj?.format_options || []
          const effWashQ =
            washQOpts.find((o) => o.value === washQuality)?.value ||
            washQOpts.find((o) => o.value === 'medium' || o.value === '标准画质')?.value ||
            washQOpts[0]?.value ||
            ''
          const effWashF =
            washFOpts.find((o) => o.value === washFormat)?.value || washFOpts[0]?.value || ''
          const washRatios = (
            washModelObj?.allowed_ratios || ['16:9', '9:16', '1:1', '4:3', '3:4']
          ).filter((r) => r && r !== 'auto')
          const washResList = washModelObj?.resolutions || ['1K', '2K', '4K']
          return (
            <div className="space-y-4">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-12">
                <div className="sm:col-span-6">
                  <label className="mb-1.5 block text-xs text-[var(--text-secondary)]">洗图模型</label>
                  <ModelSelect
                    capability="image"
                    models={imageCatalog}
                    value={washModelId}
                    onChange={(nextKey) => {
                      setWashModelId(nextKey)
                      setLastImageModelKey(nextKey)
                      const found = imageCatalog.find((x) => x.key === nextKey)
                      const defs = getDefaultImageModelParams(found)
                      const forceDp = isDapengyouImageModel(found)
                      if (forceDp || (found && found.resolutions.length > 0 && !found.resolutions.includes(washRes))) {
                        setWashRes(defs.resolution)
                      }
                      const qOpts = found?.quality_options || []
                      if (forceDp || (qOpts.length > 0 && !qOpts.some((o) => o.value === washQuality))) {
                        setWashQuality(defs.quality)
                      }
                      const fOpts = found?.format_options || []
                      if (forceDp || (fOpts.length > 0 && !fOpts.some((o) => o.value === washFormat))) {
                        setWashFormat(defs.outputFormat || 'png')
                      }
                    }}
                  />
                </div>
                <div className="sm:col-span-3">
                  <label className="mb-1.5 block text-xs text-[var(--text-secondary)]">尺寸比例</label>
                  <select
                    className="studio-input text-xs"
                    value={washRatio}
                    onChange={(e) => setWashRatio(e.target.value)}
                  >
                    <option value="auto">自动（按提示词）</option>
                    {washRatios.map((r) => (
                      <option key={r} value={r}>
                        {r}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="sm:col-span-3">
                  <label className="mb-1.5 block text-xs text-[var(--text-secondary)]">分辨率</label>
                  <select
                    className="studio-input text-xs"
                    value={washRes}
                    onChange={(e) => setWashRes(e.target.value)}
                  >
                    {washResList.map((r) => (
                      <option key={r} value={r}>
                        {r}
                      </option>
                    ))}
                  </select>
                </div>
                {washQOpts.length > 0 && (
                  <div className="sm:col-span-6">
                    <label className="mb-1.5 block text-xs text-[var(--text-secondary)]">生成质量</label>
                    <select
                      className="studio-input text-xs"
                      value={effWashQ}
                      onChange={(e) => setWashQuality(e.target.value)}
                    >
                      {washQOpts.map((q) => (
                        <option key={q.value} value={q.value}>
                          {q.label}
                        </option>
                      ))}
                    </select>
                  </div>
                )}
                {washFOpts.length > 0 && (
                  <div className="sm:col-span-6">
                    <label className="mb-1.5 block text-xs text-[var(--text-secondary)]">输出格式</label>
                    <select
                      className="studio-input text-xs"
                      value={effWashF}
                      onChange={(e) => setWashFormat(e.target.value)}
                    >
                      {washFOpts.map((f) => (
                        <option key={f.value} value={f.value}>
                          {f.label}
                        </option>
                      ))}
                    </select>
                  </div>
                )}
              </div>

              <div className="space-y-1.5">
                <div className="text-xs text-[var(--text-secondary)]">
                  快捷洗图提示词（点击填入，支持下方自由修改）
                </div>
                <div className="grid grid-cols-2 gap-2">
                  {WASH_PRESETS.map((p) => {
                    const active = washPresetId === p.id
                    return (
                      <button
                        key={p.id}
                        type="button"
                        onClick={() => {
                          setWashPresetId(p.id)
                          setWashPrompt(p.prompt)
                        }}
                        className={`rounded-xl px-3 py-2 text-left text-xs font-medium transition border ${
                          active
                            ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent-text)] shadow-sm'
                            : 'border-[var(--hairline)] bg-[var(--bg-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                        }`}
                      >
                        {p.label}
                      </button>
                    )
                  })}
                </div>
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-xs text-[var(--text-secondary)]">
                  <span>洗图提示词</span>
                  <span className="text-[11px] text-[var(--text-muted)]">{washPrompt.length} 字</span>
                </div>
                <textarea
                  rows={10}
                  value={washPrompt}
                  onChange={(e) => setWashPrompt(e.target.value)}
                  className="studio-input font-mono text-xs leading-6 resize-y"
                  placeholder="点击上方候选洗图提示词，或直接编辑..."
                />
              </div>
            </div>
          )
        })()}
      </Modal>

      {/* Asset Version Prompt Inspector Modal */}
      <Modal
        open={Boolean(inspectingVersion)}
        onClose={() => setInspectingVersion(null)}
        title={`历史版本提示词 · ${inspectingVersion?.label || ''}`}
        subtitle={
          inspectingVersion
            ? `${inspectingVersion.resolution || ''}${inspectingVersion.quality ? ` · ${inspectingVersion.quality}` : ''}${inspectingVersion.created_at ? ` · ${inspectingVersion.created_at.replace('T', ' ').slice(0, 16)}` : ''}`
            : ''
        }
        maxWidthClass="max-w-2xl"
        footer={
          inspectingVersion ? (
            <div className="flex w-full items-center justify-between gap-2">
              <button
                type="button"
                onClick={async () => {
                  const clean = (inspectingVersion.prompt || '')
                    .replace(/\[\[asset:[^|\]]+\|([^\]]+)\]\]/g, '@$1')
                    .trim()
                  if (!clean) {
                    notify('该版本暂无提示词', 'info')
                    return
                  }
                  await navigator.clipboard.writeText(clean)
                  notify('已复制该版本提示词', 'success')
                }}
                className="studio-btn text-xs"
              >
                <Copy className="h-3.5 w-3.5 text-[var(--accent)]" /> 复制提示词
              </button>
              <div className="flex items-center gap-2">
                {inspectingVersion.prompt?.trim() && (
                  <button
                    type="button"
                    onClick={() => {
                      setDetailPrompt(inspectingVersion.prompt)
                      setInspectingVersion(null)
                      notify(`已将 ${inspectingVersion.label} 的提示词填入编辑框`, 'success')
                    }}
                    className="studio-btn text-xs"
                  >
                    填入提示词框
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setInspectingVersion(null)}
                  className="studio-btn-primary text-xs"
                >
                  关闭
                </button>
              </div>
            </div>
          ) : null
        }
      >
        {inspectingVersion && (
          <div className="space-y-3">
            {inspectingVersion.image_url && (
              <div
                className="flex max-h-56 items-center justify-center overflow-hidden rounded-2xl p-2"
                style={{ backgroundColor: 'var(--bg-media)' }}
              >
                <img
                  src={inspectingVersion.image_url}
                  alt={inspectingVersion.label}
                  onClick={() =>
                    setLightbox({
                      src: inspectingVersion.image_url,
                      title: `${selectedAsset?.name || ''} · ${inspectingVersion.label}`,
                    })
                  }
                  title="点击放大查看原图"
                  className="max-h-52 cursor-zoom-in object-contain rounded-xl"
                />
              </div>
            )}
            <div className="max-h-[45vh] overflow-y-auto rounded-2xl bg-[var(--bg-subtle)] p-4 whitespace-pre-wrap break-words text-xs leading-7 text-[var(--text-primary)]">
              {(inspectingVersion.prompt || '')
                .replace(/\[\[asset:[^|\]]+\|([^\]]+)\]\]/g, '@$1')
                .trim() || '（该版本为手动上传或未记录提示词）'}
            </div>
          </div>
        )}
      </Modal>

      {/* Asset Image Editor & One-Click Small Head Masking & AI Redraw */}
      {selectedAsset?.image_url && (
        <AssetImageEditorModal
          open={editorOpen}
          onClose={() => {
            setEditorOpen(false)
            setEditorAutoMask(false)
          }}
          imageUrl={selectedAsset.image_url}
          assetName={selectedAsset.name}
          isCharacter={selectedAsset.category === 'character'}
          autoMaskOnOpen={editorAutoMask}
          onNotify={notify}
          projectId={projectId}
          asset={selectedAsset}
          assets={assets}
          imageCatalog={imageCatalog}
          defaultModelKey={detailModelId}
          defaultRes={detailRes}
          defaultRatio={detailRatio}
          defaultQuality={detailQuality}
          onRegenerateSubmitted={async () => {
            await refreshTasks()
            await loadData()
          }}
          onSave={async (file, versionLabel) => {
            if (!projectId) return
            await api.uploadAssetImage(projectId, selectedAsset.id, file, versionLabel)
            await loadData()
            notify(`已保存新版本（${versionLabel}），历史原图已保留`, 'success')
          }}
        />
      )}

      <ImageLightboxModal
        open={Boolean(lightbox)}
        src={lightbox?.src || null}
        title={lightbox?.title}
        onClose={() => setLightbox(null)}
      />

      {/* Edit Episode Tags Modal */}
      <Modal
        open={Boolean(editingEpAsset)}
        onClose={() => setEditingEpAsset(null)}
        title="选择关联集数"
        subtitle={editingEpAsset?.name}
        maxWidthClass="max-w-lg"
        footer={
          <div className="flex w-full justify-end gap-2">
            <button
              type="button"
              onClick={() => setEditingEpAsset(null)}
              className="studio-btn text-xs"
            >
              取消
            </button>
            <button
              type="button"
              disabled={editingEpSaving}
              onClick={handleSaveEpisodes}
              className="studio-btn-primary text-xs"
            >
              {editingEpSaving ? '保存中...' : '保存并同步'}
            </button>
          </div>
        }
      >
        <div className="space-y-3">
          <div className="flex items-center justify-between text-xs text-[var(--text-secondary)]">
            <span>
              已选 <strong className="text-[var(--accent-text)]">{editingEpDraft.length}</strong> 集
              （保存后自动按从小到大排列并同步到分集视频）
            </span>
            <div className="flex items-center gap-2.5 text-[11px]">
              <button
                type="button"
                onClick={() => setEditingEpDraft(episodes.map((e) => e.episode_number))}
                className="text-[var(--accent-text)] hover:underline cursor-pointer"
              >
                全选
              </button>
              {editingEpDraft.length > 0 && (
                <button
                  type="button"
                  onClick={() => setEditingEpDraft([])}
                  className="text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                >
                  清空
                </button>
              )}
            </div>
          </div>
          <div className="flex max-h-60 flex-wrap gap-1.5 overflow-y-auto pr-0.5">
            {episodes.map((ep) => {
              const checked = editingEpDraft.includes(ep.episode_number)
              return (
                <button
                  key={ep.id}
                  type="button"
                  onClick={() =>
                    setEditingEpDraft((prev) =>
                      checked
                        ? prev.filter((x) => x !== ep.episode_number)
                        : [...prev, ep.episode_number].sort((a, b) => a - b),
                    )
                  }
                  className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs transition cursor-pointer ${
                    checked
                      ? 'bg-[var(--accent)] font-semibold text-white shadow-sm ring-1 ring-[var(--accent)]'
                      : 'bg-[var(--bg-subtle)] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  {checked && <Check className="h-3 w-3 shrink-0" />}
                  第{ep.episode_number}集
                </button>
              )
            })}
          </div>
        </div>
      </Modal>

      {/* View Full Asset Name & Rename Modal */}
      <Modal
        open={Boolean(renamingAsset)}
        onClose={() => setRenamingAsset(null)}
        title="查看与修改名称"
        maxWidthClass="max-w-md"
        footer={
          <div className="flex w-full justify-end gap-2">
            <button
              type="button"
              onClick={() => setRenamingAsset(null)}
              className="studio-btn text-xs"
            >
              取消
            </button>
            <button
              type="button"
              disabled={!renameDraft.trim() || renameSaving}
              onClick={async () => {
                if (!projectId || !renamingAsset || !renameDraft.trim()) return
                setRenameSaving(true)
                try {
                  const nextName = renameDraft.trim()
                  await api.updateAsset(projectId, renamingAsset.id, { name: nextName })
                  setRenamingAsset(null)
                  await loadData()
                  notify(`已更名为「${nextName}」`, 'success')
                } catch (e: any) {
                  notify(e.message || '修改名称失败', 'error')
                } finally {
                  setRenameSaving(false)
                }
              }}
              className="studio-btn-primary text-xs"
            >
              {renameSaving ? '保存中...' : '保存名称'}
            </button>
          </div>
        }
      >
        <div className="space-y-2.5">
          <div className="text-[11px] text-[var(--text-muted)]">完整名称（修改后将同步更新至所有引用处）</div>
          <input
            autoFocus
            className="studio-input text-xs"
            value={renameDraft}
            onChange={(e) => setRenameDraft(e.target.value)}
            onKeyDown={async (e) => {
              if (e.key === 'Enter' && renameDraft.trim() && !renameSaving && projectId && renamingAsset) {
                e.preventDefault()
                setRenameSaving(true)
                try {
                  const nextName = renameDraft.trim()
                  await api.updateAsset(projectId, renamingAsset.id, { name: nextName })
                  setRenamingAsset(null)
                  await loadData()
                  notify(`已更名为「${nextName}」`, 'success')
                } catch (err: any) {
                  notify(err.message || '修改名称失败', 'error')
                } finally {
                  setRenameSaving(false)
                }
              }
            }}
          />
        </div>
      </Modal>

      {/* Lossless Asset Excel Export & Import Modal */}
      <Modal
        open={showExcelModal}
        onClose={() => {
          if (!excelExporting && !excelImporting) setShowExcelModal(false)
        }}
        title="资产总表 (.xlsx) 原图无损导出 / 导入"
        maxWidthClass="max-w-xl"
      >
        <div className="space-y-5">
          {/* Export section */}
          <div className="rounded-2xl border border-[var(--hairline)] bg-[var(--bg-subtle)]/55 p-4 space-y-3">
            <div className="flex items-start justify-between gap-2">
              <div>
                <div className="text-xs font-semibold text-[var(--text-primary)]">
                  一、导出资产审核总表（原图无损内嵌）
                </div>
                <div className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                  自动分「人物资产 / 场景资产 / 道具资产」3 个工作表，100% 原始无损图片内嵌单元格（音频暂不导出）。
                </div>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2.5">
              <button
                type="button"
                onClick={() => setExcelLayout('stacked')}
                className={`rounded-xl border p-3 text-left transition cursor-pointer ${
                  excelLayout === 'stacked'
                    ? 'border-[var(--accent)] bg-[var(--accent-soft)] ring-1 ring-[var(--accent)]'
                    : 'border-[var(--hairline)] bg-[var(--bg-surface)] hover:bg-[var(--bg-hover)]'
                }`}
              >
                <div className="flex items-center justify-between gap-1">
                  <span className="text-xs font-semibold text-[var(--text-primary)]">
                    上下标注版（推荐）
                  </span>
                  {excelLayout === 'stacked' && (
                    <Check className="h-3.5 w-3.5 shrink-0 text-[var(--accent-text)]" />
                  )}
                </div>
                <p className="mt-1 text-[11px] leading-relaxed text-[var(--text-muted)]">
                  每张图正上方标注对应资产名与集数，下方单元格无损内嵌原图，适合 Excel / WPS 审核与无损互导。
                </p>
              </button>

              <button
                type="button"
                onClick={() => setExcelLayout('single_row')}
                className={`rounded-xl border p-3 text-left transition cursor-pointer ${
                  excelLayout === 'single_row'
                    ? 'border-[var(--accent)] bg-[var(--accent-soft)] ring-1 ring-[var(--accent)]'
                    : 'border-[var(--hairline)] bg-[var(--bg-surface)] hover:bg-[var(--bg-hover)]'
                }`}
              >
                <div className="flex items-center justify-between gap-1">
                  <span className="text-xs font-semibold text-[var(--text-primary)]">
                    单行多维表版
                  </span>
                  {excelLayout === 'single_row' && (
                    <Check className="h-3.5 w-3.5 shrink-0 text-[var(--accent-text)]" />
                  )}
                </div>
                <p className="mt-1 text-[11px] leading-relaxed text-[var(--text-muted)]">
                  每个角色/场景/道具严格占 1 行，每张图左侧紧跟集数说明列，适合直接导入飞书多维表格。
                </p>
              </button>
            </div>

            <div className="flex items-center justify-between gap-2 pt-0.5">
              <div className="text-[11px] text-[var(--text-muted)]">
                导出时将弹出系统「另存为」窗口自由选择保存目录
              </div>
              <button
                type="button"
                onClick={handleExportAssetsExcel}
                disabled={excelExporting}
                className="studio-btn-primary text-xs shrink-0"
              >
                {excelExportPhase === 'picking' ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin" /> 等待选择保存位置...
                  </>
                ) : excelExportPhase === 'exporting' ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin" /> 正在打包无损原图...
                  </>
                ) : (
                  <>
                    <Download className="h-3.5 w-3.5" /> 选择位置并导出 .xlsx
                  </>
                )}
              </button>
            </div>

            {excelExportResult && (
              <div className="flex items-center justify-between gap-3 rounded-xl border border-emerald-500/25 bg-emerald-500/8 px-3 py-2.5 text-[11px]">
                <div className="min-w-0 space-y-0.5">
                  <div className="font-medium text-emerald-700 dark:text-emerald-300">
                    导出成功 · 人物 {excelExportResult.counts.character_groups} 组 · 场景{' '}
                    {excelExportResult.counts.scene_groups} 组 · 道具{' '}
                    {excelExportResult.counts.prop_groups} 组 · 无损嵌入{' '}
                    {excelExportResult.counts.embedded_images} 张原图
                  </div>
                  <div
                    className="truncate text-[10.5px] text-[var(--text-muted)]"
                    title={excelExportResult.file_path}
                  >
                    {excelExportResult.file_path}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    const lastSep = Math.max(
                      excelExportResult.file_path.lastIndexOf('\\'),
                      excelExportResult.file_path.lastIndexOf('/'),
                    )
                    const folder =
                      lastSep > 0
                        ? excelExportResult.file_path.slice(0, lastSep)
                        : excelExportResult.file_path
                    api.openFolder(folder).catch((err: any) => notify(err.message || '打开文件夹失败', 'error'))
                  }}
                  className="studio-btn shrink-0 text-[11px]"
                >
                  <FolderOpen className="h-3.5 w-3.5" /> 打开所在文件夹
                </button>
              </div>
            )}
          </div>

          {/* Import section */}
          <div className="rounded-2xl border border-[var(--hairline)] bg-[var(--bg-subtle)]/55 p-4 space-y-3">
            <div>
              <div className="text-xs font-semibold text-[var(--text-primary)]">
                二、导入资产总表（原图无损入库）
              </div>
              <div className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                支持本软件导出的 .xlsx（100% 完整还原原图、提示词、简介、主/子形态与集数，可直接传给同事同步资产库），也兼容 Excel 365、WPS 与飞书导出表格；同名资产自动保留历史版本不覆盖原图。
              </div>
            </div>

            <input
              ref={excelFileInputRef}
              type="file"
              accept=".xlsx"
              className="hidden"
              onChange={(e) => handleImportAssetsExcel(e.target.files?.[0])}
            />

            <div
              onClick={() => !excelImporting && excelFileInputRef.current?.click()}
              onDragOver={(e) => {
                e.preventDefault()
                if (!excelImporting) setExcelImportDragOver(true)
              }}
              onDragLeave={() => setExcelImportDragOver(false)}
              onDrop={(e) => {
                e.preventDefault()
                setExcelImportDragOver(false)
                if (excelImporting) return
                const dropped = e.dataTransfer.files?.[0]
                if (dropped) handleImportAssetsExcel(dropped)
              }}
              className={`flex flex-col items-center justify-center gap-2 rounded-xl border-2 border-dashed px-4 py-6 text-center transition cursor-pointer ${
                excelImportDragOver
                  ? 'border-[var(--accent)] bg-[var(--accent-soft)]'
                  : 'border-[var(--hairline)] bg-[var(--bg-surface)] hover:border-[var(--accent)]/60 hover:bg-[var(--bg-hover)]'
              }`}
            >
              {excelImporting ? (
                <>
                  <Loader2 className="h-6 w-6 animate-spin text-[var(--accent)]" />
                  <div className="text-xs font-medium text-[var(--text-primary)]">
                    正在解析表格并无损导入原图...
                  </div>
                </>
              ) : (
                <>
                  <Upload className="h-6 w-6 text-[var(--text-muted)]" />
                  <div className="text-xs font-medium text-[var(--text-primary)]">
                    点击选择或拖拽 .xlsx 资产表格到此处导入
                  </div>
                  <div className="text-[11px] text-[var(--text-muted)]">
                    自动识别「人物资产 / 场景资产 / 道具资产」工作表与集数标注
                  </div>
                </>
              )}
            </div>

            {excelImportResult && (
              <div className="rounded-xl border border-emerald-500/25 bg-emerald-500/8 px-3 py-2.5 text-[11px] text-emerald-700 dark:text-emerald-300">
                导入完成：新建 {excelImportResult.created} 项 · 更新 {excelImportResult.updated} 项 ·
                共无损导入 {excelImportResult.images_imported} 张原图（人物{' '}
                {excelImportResult.per_category.character} / 场景{' '}
                {excelImportResult.per_category.scene} / 道具 {excelImportResult.per_category.prop}）
              </div>
            )}
          </div>
        </div>
      </Modal>

      {/* Asset Recycle Bin / Recovery Modal */}
      <Modal
        open={showTrashModal}
        onClose={() => setShowTrashModal(false)}
        title="资产回收站 · 一键找回"
        subtitle="误删的角色、场景、道具及其子形态和历史原图都会保存在这里，随时可一键恢复"
        maxWidthClass="max-w-3xl"
      >
        <div className="space-y-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="inline-flex rounded-xl bg-[var(--bg-subtle)] p-1 gap-1">
              {(
                [
                  { key: 'all', label: '全部' },
                  { key: 'character', label: '角色' },
                  { key: 'scene', label: '场景' },
                  { key: 'prop', label: '道具' },
                  { key: 'other', label: '其他' },
                ] as const
              ).map((item) => {
                const cnt = deletedAssets.filter((a) =>
                  item.key === 'all'
                    ? true
                    : item.key === 'other'
                      ? !['character', 'scene', 'prop'].includes(a.category)
                      : a.category === item.key,
                ).length
                return (
                  <button
                    key={item.key}
                    type="button"
                    onClick={() => setTrashCatFilter(item.key)}
                    className={`rounded-lg px-2.5 py-1 text-xs font-medium transition cursor-pointer ${
                      trashCatFilter === item.key
                        ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-sm'
                        : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    {item.label} {cnt}
                  </button>
                )
              })}
            </div>

            {deletedAssets.length > 0 && (
              <button
                type="button"
                disabled={clearingTrash}
                onClick={handleClearAssetTrash}
                className="studio-btn text-xs text-rose-600 hover:bg-rose-500/10 cursor-pointer disabled:opacity-50"
              >
                <Trash2 className="h-3.5 w-3.5" /> {clearingTrash ? '清空中...' : '清空回收站'}
              </button>
            )}
          </div>

          {(() => {
            const filteredTrash = deletedAssets.filter((a) =>
              trashCatFilter === 'all'
                ? true
                : trashCatFilter === 'other'
                  ? !['character', 'scene', 'prop'].includes(a.category)
                  : a.category === trashCatFilter,
            )
            if (filteredTrash.length === 0) {
              return (
                <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-[var(--hairline)] py-14 text-center space-y-2 text-[var(--text-muted)]">
                  <RotateCcw className="h-8 w-8 opacity-35" />
                  <div className="text-xs">
                    {deletedAssets.length === 0 ? '回收站暂无已删除的资产' : '当前分类下没有已删除的资产'}
                  </div>
                </div>
              )
            }
            return (
              <div className="max-h-[54vh] space-y-2 overflow-y-auto pr-1">
                {filteredTrash.map((item) => {
                  const catName =
                    item.category === 'character'
                      ? '角色'
                      : item.category === 'scene'
                        ? '场景'
                        : item.category === 'prop'
                          ? '道具'
                          : item.category === 'material'
                            ? '截帧'
                            : item.category === 'audio'
                              ? '音频'
                              : '其他'
                  const delTime = item.deleted_at
                    ? new Date(item.deleted_at).toLocaleString('zh-CN', {
                        month: '2-digit',
                        day: '2-digit',
                        hour: '2-digit',
                        minute: '2-digit',
                      })
                    : ''
                  const busy = trashBusyId === item.id
                  return (
                    <div
                      key={item.id}
                      className="flex items-center gap-3 rounded-2xl border border-[var(--hairline)] bg-[var(--bg-surface)] p-2.5 transition hover:border-[var(--accent)]/40"
                    >
                      <div
                        className="h-16 w-24 shrink-0 overflow-hidden rounded-xl flex items-center justify-center"
                        style={{ backgroundColor: 'var(--bg-media)' }}
                      >
                        {item.image_url ? (
                          <img
                            src={item.image_url}
                            alt={item.name}
                            className="h-full w-full object-cover cursor-zoom-in"
                            onClick={() => setLightbox({ src: item.image_url!, title: item.name })}
                          />
                        ) : (
                          <span className="text-[10px] text-[var(--text-muted)]">无图</span>
                        )}
                      </div>

                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="pill-badge text-[10px]">{catName}</span>
                          {item.parent_id && (
                            <span className="pill-badge text-[10px]">子形态</span>
                          )}
                          <span className="truncate text-xs font-semibold text-[var(--text-primary)]">
                            {item.name}
                          </span>
                        </div>
                        {(item.description || item.prompt) && (
                          <div className="truncate text-[11px] text-[var(--text-muted)]">
                            {item.description || item.prompt}
                          </div>
                        )}
                        <div className="flex items-center gap-2 text-[10.5px] text-[var(--text-muted)]">
                          {delTime && <span>删除于 {delTime}</span>}
                          {item.versions?.length > 0 && <span>· {item.versions.length} 个历史版本</span>}
                        </div>
                      </div>

                      <div className="flex shrink-0 items-center gap-1.5">
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => handleRestoreAsset(item)}
                          className="studio-btn-primary text-xs px-3 py-1.5"
                        >
                          {busy ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <RotateCcw className="h-3.5 w-3.5" />
                          )}
                          找回
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => handlePermanentDeleteAsset(item)}
                          className="studio-icon-btn p-1.5 text-[var(--text-muted)] hover:text-rose-600"
                          title="彻底删除（不可恢复）"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>
                  )
                })}
              </div>
            )
          })()}
        </div>
      </Modal>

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

  if (isModalMode) {
    return createPortal(
      <div
        className={`fixed top-0 bottom-0 left-0 z-40 flex items-center justify-center ${
          isModalDockedLeft ? 'p-2.5' : 'right-0 p-4'
        }`}
        style={{
          width: isModalDockedLeft ? `${modalDockLeftPct}%` : undefined,
          backgroundColor: isModalDockedLeft
            ? 'rgba(15, 23, 42, 0.32)'
            : 'rgba(15, 23, 42, 0.56)',
        }}
        onMouseDown={(e) => {
          if (
            e.button === 0 &&
            e.target === e.currentTarget &&
            !editorOpen &&
            !showWashModal &&
            !showCreateModal &&
            !voiceAsset &&
            !inspectingVersion &&
            !lightbox &&
            !renamingAsset &&
            !editingEpAsset
          ) {
            handleCloseModal()
          }
        }}
      >
        <div
          className={`flex flex-col overflow-hidden border border-[var(--hairline)] ${
            isModalDockedLeft
              ? 'h-[95vh] w-full rounded-2xl'
              : 'h-[94vh] w-[96vw] max-w-[1520px] rounded-3xl'
          }`}
          style={{
            backgroundColor: 'var(--bg-canvas)',
            boxShadow: 'var(--shadow-modal)',
          }}
        >
          {innerContent}
        </div>
      </div>,
      document.body,
    )
  }

  return (
    <AppLayout
      project={project}
      backTo={selectedAsset ? undefined : `/projects/${projectId}/script`}
      backLabel={selectedAsset ? undefined : '剧本'}
      onRatioChange={async (ratio) => {
        if (!projectId) return
        const p = await api.updateProject(projectId, { video_ratio: ratio })
        setProject(p)
      }}
      topRight={
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => {
              setShowSplitCanvas((v) => !v)
              setCanvasMaximized(false)
            }}
            className={`inline-flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-semibold transition cursor-pointer ${
              showSplitCanvas
                ? 'bg-[var(--accent)] text-white shadow-sm'
                : 'studio-btn'
            }`}
            title="开启/关闭右侧本项目通用画布分屏（本项目所有集共用同一画布，支持双向无损原图拖拽）"
          >
            <LayoutGrid className="h-3.5 w-3.5" /> {showSplitCanvas ? '关闭画布分屏' : '画布分屏'}
          </button>
          {!selectedAsset && (
            <>
              <button
                onClick={async () => {
                  if (projectId) {
                    api.listDeletedAssets(projectId).then(setDeletedAssets).catch(() => {})
                  }
                  setShowTrashModal(true)
                }}
                className="studio-btn text-xs"
                title="查看误删资产并一键找回"
              >
                <RotateCcw className="h-3.5 w-3.5 text-[var(--accent)]" /> 回收站
                {deletedAssets.length > 0 && (
                  <span className="ml-0.5 rounded-full bg-[var(--accent)] px-1.5 py-0.2 text-[10px] font-semibold text-white">
                    {deletedAssets.length}
                  </span>
                )}
              </button>
              <button
                onClick={() => {
                  setExcelExportResult(null)
                  setExcelImportResult(null)
                  setShowExcelModal(true)
                }}
                className="studio-btn text-xs"
                title="按资产审核总表格式原图无损导出 / 导入 .xlsx"
              >
                <FileSpreadsheet className="h-3.5 w-3.5 text-emerald-600" /> 导出 / 导入表格
              </button>
              <button
                onClick={handleDownloadZip}
                disabled={zipExportPhase !== 'idle'}
                className="studio-btn text-xs disabled:opacity-60"
                title="选择保存位置，打包导出整套资产库压缩包"
              >
                {zipExportPhase !== 'idle' ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Download className="h-3.5 w-3.5" />
                )}
                {zipExportPhase === 'picking'
                  ? '选择位置中...'
                  : zipExportPhase === 'packing'
                    ? '打包中...'
                    : '打包下载'}
              </button>
              <button
                onClick={openBatchModal}
                disabled={batchEligibleAssets.length === 0}
                className="studio-btn-primary text-xs"
              >
                <Sparkles className="h-3.5 w-3.5" /> 批量生图 ({pendingCount})
              </button>
            </>
          )}
        </div>
      }
    >
      <div ref={splitContainerRef} className="flex h-full w-full overflow-hidden">
        {(!showSplitCanvas || !canvasMaximized) && (
          <div
            style={showSplitCanvas ? { width: `${splitLeftPct}%` } : undefined}
            className={`${showSplitCanvas ? 'shrink-0' : 'flex-1'} flex h-full min-w-0 flex-col overflow-hidden`}
          >
            {innerContent}
          </div>
        )}
        {showSplitCanvas && !canvasMaximized && (
          <div
            onPointerDown={startSplitResize}
            title="拖动调整左右分屏宽度"
            className="w-1.5 shrink-0 cursor-col-resize bg-[var(--hairline)] hover:bg-[var(--accent)] transition"
          />
        )}
        {showSplitCanvas && projectId && (
          <div className="flex-1 min-w-0 h-full overflow-hidden">
            <InfiniteCanvasStudio
              scope="project"
              projectId={projectId}
              projectAssets={assets}
              isSplit={true}
              isMaximized={canvasMaximized}
              onToggleMaximize={() => setCanvasMaximized((v) => !v)}
              onClose={() => {
                setShowSplitCanvas(false)
                setCanvasMaximized(false)
              }}
              onRequestImportToLeft={(node: CanvasNode) => {
                if (!node.mediaUrl) return
                setPendingCanvasImport({
                  mediaUrl: node.mediaUrl,
                  mediaPath: node.mediaPath,
                  name: node.title,
                  prompt: node.prompt,
                })
              }}
            />
          </div>
        )}
      </div>

      {projectId && pendingCanvasImport && (
        <CanvasImportToAssetModal
          open={true}
          onClose={() => setPendingCanvasImport(null)}
          projectId={projectId}
          mediaUrl={pendingCanvasImport.mediaUrl}
          mediaPath={pendingCanvasImport.mediaPath}
          defaultName={pendingCanvasImport.name}
          defaultCategory={tab}
          defaultPrompt={pendingCanvasImport.prompt}
          existingAssets={assets}
          onImported={async () => {
            await loadData()
          }}
          onNotify={notify}
        />
      )}
    </AppLayout>
  )
}
