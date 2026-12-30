import {
  ArrowLeftRight,
  BookOpen,
  Camera,
  Check,
  CheckSquare,
  Clock,
  Copy,
  Download,
  Eye,
  FileText,
  Film,
  History,
  LayoutGrid,
  Loader2,
  Mic,
  Minus,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Sparkles,
  Trash2,
  Upload,
  Volume2,
  ZoomIn,
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { api } from '../api/client'
import { AppLayout } from '../components/AppLayout'
import { CanvasImportToAssetModal } from '../components/CanvasImportToAssetModal'
import { DialogueCheckModal } from '../components/DialogueCheckModal'
import { ExportModal } from '../components/ExportModal'
import { ModelSelect } from '../components/ModelSelect'
import { FrameLabelerModal } from '../components/FrameLabelerModal'
import { ImageLightboxModal } from '../components/ImageLightboxModal'
import { InfiniteCanvasStudio } from '../components/InfiniteCanvasStudio'
import { Drawer, Modal } from '../components/OverlayPrimitives'
import { BatchScheduleModal, SingleShotScheduleModal } from '../components/ScheduleVideoModal'
import { QuickAddAssetModal, type WorkbenchAssetCategory } from '../components/QuickAddAssetModal'
import { SlateContinuityModal } from '../components/SlateContinuityModal'
import { VoiceBindModal } from '../components/VoiceBindModal'
import { VoiceExtractModal } from '../components/VoiceExtractModal'
import {
  extractAssetIdsFromPrompt,
  RichPromptEditor,
  type RichPromptEditorHandle,
  upgradeLegacyPromptTokens,
} from '../components/RichPromptEditor'
import { useStudio } from '../context/StudioContext'
import type { Asset, BoundAsset, CanvasNode, CatalogModelItem, Episode, Project, ScheduledVideoJob, Shot, ShotVersion } from '../types'
import { renderAssetDisplayName } from '../utils/assetDisplay'
import {
  endAssetDrag,
  isCanvasNodeDragEvent,
  readCanvasNodeDragPayload,
  startAssetDrag,
} from '../utils/canvasDrag'
import { getLastVideoModelKey, setLastVideoModelKey } from '../utils/modelPreferences'
import { AssetsPage } from './AssetsPage'

const DURATION_PRESETS = [4, 5, 8, 10, 15, 20, 25, 30]

const SHOT_EXCLUDED_VOICE_KEY_PREFIX = 'mk_shot_excluded_voices_v1:'

function readShotExcludedVoices(shotId: string): string[] {
  if (!shotId) return []
  try {
    const raw = localStorage.getItem(`${SHOT_EXCLUDED_VOICE_KEY_PREFIX}${shotId}`)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

function writeShotExcludedVoices(shotId: string, ids: string[]): void {
  if (!shotId) return
  try {
    const key = `${SHOT_EXCLUDED_VOICE_KEY_PREFIX}${shotId}`
    if (!ids.length) localStorage.removeItem(key)
    else localStorage.setItem(key, JSON.stringify(ids))
  } catch {
    // ignore storage errors
  }
}

type LeftAssetTab = WorkbenchAssetCategory

const LEFT_TABS: Array<{ key: LeftAssetTab; label: string }> = [
  { key: 'character', label: '人物' },
  { key: 'scene', label: '场景' },
  { key: 'prop', label: '道具' },
  { key: 'material', label: '截帧' },
  { key: 'audio', label: '音频' },
  { key: 'undefined', label: '未定义' },
]

export function ShotWorkbenchPage() {
  const { projectId, episodeId } = useParams<{ projectId: string; episodeId: string }>()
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
    splitCanvasOpen: showSplitCanvas,
    setSplitCanvasOpen: setShowSplitCanvas,
    splitCanvasMaximized: canvasMaximized,
    setSplitCanvasMaximized: setCanvasMaximized,
    splitLeftPct,
    setSplitLeftPct,
  } = useStudio()

  const [project, setProject] = useState<Project | null>(null)
  const [episodes, setEpisodes] = useState<Episode[]>([])
  const [assets, setAssets] = useState<Asset[]>([])
  const [shots, setShots] = useState<Shot[]>([])
  const [deletedShots, setDeletedShots] = useState<Shot[]>([])
  const [selectedShotId, setSelectedShotId] = useState<string>(searchParams.get('shotId') || '')

  // Left 5 Horizontal Tabs (人物 / 场景 / 道具 / 截帧 / 音频) + Episode Scope
  const [leftTab, setLeftTab] = useState<LeftAssetTab>('character')
  const [assetScope, setAssetScope] = useState<'episode' | 'all'>('episode')
  const [assetSearch, setAssetSearch] = useState('')

  const [sceneFilter, setSceneFilter] = useState('all')
  const [multiSelectMode, setMultiSelectMode] = useState(false)
  const [selectedBatchIds, setSelectedBatchIds] = useState<string[]>([])

  const [draftShotId, setDraftShotId] = useState('')
  const [draftSceneTitle, setDraftSceneTitle] = useState('')
  const [draftPrompt, setDraftPrompt] = useState('')
  const [draftVideoModel, setDraftVideoModel] = useState('') // composite key: provider_id::model_id
  const [draftRes, setDraftRes] = useState('720P')
  const [draftRatio, setDraftRatio] = useState('9:16')
  const [draftDuration, setDraftDuration] = useState(5)
  const [excludedVoiceIds, setExcludedVoiceIds] = useState<string[]>([])
  const [videoCatalog, setVideoCatalog] = useState<CatalogModelItem[]>([])
  const [refreshingModels, setRefreshingModels] = useState(false)
  const [showDurationPopover, setShowDurationPopover] = useState(false)

  const [showVersionDrawer, setShowVersionDrawer] = useState(false)
  const [inspectingVersion, setInspectingVersion] = useState<ShotVersion | null>(null)
  const [expandedVersionPrompts, setExpandedVersionPrompts] = useState<Record<string, boolean>>({})
  const [showScriptDrawer, setShowScriptDrawer] = useState(false)
  const [showLedgerDrawer, setShowLedgerDrawer] = useState(false)
  const [showSlateModal, setShowSlateModal] = useState(searchParams.get('openSlate') === '1')
  const [showExportModal, setShowExportModal] = useState(false)
  const [showTrashModal, setShowTrashModal] = useState(false)
  const [showLabelerModal, setShowLabelerModal] = useState(false)
  const [showVoiceExtractModal, setShowVoiceExtractModal] = useState(false)
  const [showQuickAddAssetModal, setShowQuickAddAssetModal] = useState(false)
  const [replacingAsset, setReplacingAsset] = useState<Asset | null>(null)
  const [editingAssetId, setEditingAssetId] = useState<string | null>(null)
  const [downloadingEpAssets, setDownloadingEpAssets] = useState(false)
  const [compressingVideo, setCompressingVideo] = useState(false)
  const [voicePreviewAssetId, setVoicePreviewAssetId] = useState<string | null>(null)
  const [voiceBindAsset, setVoiceBindAsset] = useState<Asset | null>(null)
  const [lightbox, setLightbox] = useState<{ src: string; title: string } | null>(null)
  const [renamingAsset, setRenamingAsset] = useState<Asset | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  const [renameSaving, setRenameSaving] = useState(false)
  const [voiceBusy, setVoiceBusy] = useState(false)
  const voiceReplaceInputRef = useRef<HTMLInputElement | null>(null)
  const [singleScheduleShot, setSingleScheduleShot] = useState<Shot | null>(null)
  const [showBatchScheduleModal, setShowBatchScheduleModal] = useState(false)
  const splitContainerRef = useRef<HTMLDivElement | null>(null)
  const [canvasDropAssetId, setCanvasDropAssetId] = useState<string | null>(null)
  const [canvasSidebarDropOver, setCanvasSidebarDropOver] = useState(false)
  const [canvasPromptDropOver, setCanvasPromptDropOver] = useState(false)
  const [pendingCanvasImport, setPendingCanvasImport] = useState<{
    mediaUrl: string
    mediaPath?: string | null
    name: string
    prompt?: string | null
  } | null>(null)
  const [schedules, setSchedules] = useState<ScheduledVideoJob[]>([])
  const [labelerFrameUrl, setLabelerFrameUrl] = useState<string | null>(null)
  const [labelerTimestamp, setLabelerTimestamp] = useState(0)
  const [labelerFps, setLabelerFps] = useState(24)
  const [labelerVideoDur, setLabelerVideoDur] = useState(0)
  const [labelerSeeking, setLabelerSeeking] = useState(false)
  const [autoChainPlay, setAutoChainPlay] = useState(false)
  const [submittingShotIds, setSubmittingShotIds] = useState<string[]>([])

  const activeTaskByShotId = useMemo(() => {
    const m = new Map<string, (typeof tasks)[number]>()
    for (const t of tasks) {
      if (
        t.target_type === 'shot' &&
        t.target_id &&
        (t.status === 'queued' || t.status === 'running')
      ) {
        m.set(t.target_id, t)
      }
    }
    return m
  }, [tasks])

  const activeAssetIdsGenerating = useMemo(() => {
    const s = new Set<string>()
    for (const t of tasks) {
      if (
        t.target_type === 'asset' &&
        t.target_id &&
        (t.status === 'queued' || t.status === 'running')
      ) {
        s.add(t.target_id)
      }
    }
    return s
  }, [tasks])

  const isShotGenerating = (shot: Shot | null | undefined) =>
    Boolean(
      shot &&
        (submittingShotIds.includes(shot.id) ||
          shot.status === 'generating' ||
          activeTaskByShotId.has(shot.id)),
    )

  const videoRef = useRef<HTMLVideoElement | null>(null)
  const richEditorRef = useRef<RichPromptEditorHandle | null>(null)
  const durPopoverRef = useRef<HTMLDivElement | null>(null)
  const [autoSaveState, setAutoSaveState] = useState<'idle' | 'saving' | 'saved'>('idle')
  const savedSnapshotRef = useRef<string>('')
  const autoSaveTimerRef = useRef<number | null>(null)
  const pendingPayloadRef = useRef<{
    shotId: string
    payload: {
      scene_title: string
      prompt: string
      bound_assets: BoundAsset[]
      generation_mode: 'multi_ref' | 'first_last_frame'
      video_model_id?: string
      resolution: string
      duration: number
    }
    snapshot: string
  } | null>(null)

  const loadVideoCatalog = async (forceRefresh = false) => {
    setRefreshingModels(true)
    try {
      const list = await api.listModelCatalog('video', forceRefresh)
      setVideoCatalog(list)
      if (forceRefresh) notify(`已刷新 ${list.length} 款可用视频模型`, 'success')
    } catch {
      // ignore
    } finally {
      setRefreshingModels(false)
    }
  }

  useEffect(() => {
    loadVideoCatalog(false)
  }, [providers])

  useEffect(() => {
    if (!showDurationPopover) return
    const onDown = (e: MouseEvent) => {
      if (durPopoverRef.current && !durPopoverRef.current.contains(e.target as Node)) {
        setShowDurationPopover(false)
      }
    }
    window.addEventListener('mousedown', onDown)
    return () => window.removeEventListener('mousedown', onDown)
  }, [showDurationPopover])

  const loadSchedules = async () => {
    if (!projectId || !episodeId) return
    try {
      setSchedules(await api.listShotSchedules(projectId, episodeId))
    } catch {
      // ignore
    }
  }

  const loadData = async () => {
    if (!projectId || !episodeId) return
    try {
      const [proj, eps, asts, allShots, schs] = await Promise.all([
        api.getProject(projectId),
        api.listEpisodes(projectId),
        api.listAssets(projectId),
        api.listShots(projectId, episodeId, true),
        api.listShotSchedules(projectId, episodeId).catch(() => [] as ScheduledVideoJob[]),
      ])
      setProject(proj)
      setDraftRatio(proj.video_ratio || '9:16')
      setEpisodes(eps)
      setAssets(asts)
      setSchedules(schs)
      const activeShots = allShots.filter((s) => !s.deleted_at)
      setShots(activeShots)
      setDeletedShots(allShots.filter((s) => Boolean(s.deleted_at)))
      if (activeShots.length > 0) {
        setSelectedShotId((prev) =>
          activeShots.some((s) => s.id === prev) ? prev : activeShots[0].id,
        )
      }
    } catch (e: any) {
      notify(e.message, 'error')
    }
  }

  useEffect(() => {
    setSceneFilter('all')
  }, [episodeId])

  useEffect(() => {
    loadData()
  }, [projectId, episodeId, taskVersion, dataSyncVersion])

  // Real-time silent asset & voice sync from other open studio tabs/windows (never overwrites active prompt draft!)
  useEffect(() => {
    if (!projectId || assetSyncVersion === 0) return
    let cancelled = false
    api
      .listAssets(projectId)
      .then((asts) => {
        if (!cancelled) setAssets(asts)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [projectId, assetSyncVersion])

  // Poll schedules gently when there are pending scheduled jobs so UI reflects exact trigger immediately
  const pendingSchedulesCount = useMemo(
    () => schedules.filter((s) => s.status === 'pending').length,
    [schedules],
  )
  const scheduledTimeByShotId = useMemo(() => {
    const map = new Map<string, string>()
    for (const sch of schedules) {
      if (sch.status !== 'pending') continue
      const hhmm = (sch.scheduled_label.split(' ')[1] || sch.scheduled_label).slice(0, 5)
      for (const sid of sch.shot_ids) {
        if (!map.has(sid)) map.set(sid, hhmm)
      }
    }
    return map
  }, [schedules])

  useEffect(() => {
    if (pendingSchedulesCount === 0) return
    const timer = window.setInterval(() => {
      loadSchedules()
      refreshTasks()
    }, 5000)
    return () => window.clearInterval(timer)
  }, [pendingSchedulesCount, projectId, episodeId])

  const currentEp = episodes.find((e) => e.id === episodeId) || episodes[0]
  const currentShot = shots.find((s) => s.id === selectedShotId) || shots[0] || null

  const resolveCatalogModelKey = (rawModelId?: string | null): string | null => {
    const raw = (rawModelId || '').trim()
    if (!raw || videoCatalog.length === 0) return null
    const exact = videoCatalog.find((m) => m.key === raw)
    if (exact) return exact.key
    const stripped = raw.includes('::') ? raw.split('::')[1] : raw
    const byModelId = videoCatalog.find((m) => m.model_id === stripped)
    if (byModelId) return byModelId.key
    return null
  }

  const getVersionModelShortName = (rawModelId?: string | null): string => {
    const raw = (rawModelId || '').trim()
    if (!raw) return ''
    const matched =
      videoCatalog.find((m) => m.key === raw) ||
      videoCatalog.find((m) => m.model_id === (raw.includes('::') ? raw.split('::')[1] : raw))
    if (matched) return matched.name
    if (raw.includes('::')) return raw.split('::')[1]
    return ''
  }

  const latestEpisodeVideoModel = useMemo(() => {
    const sorted = [...shots].sort((a, b) =>
      String(b.updated_at || '').localeCompare(String(a.updated_at || '')),
    )
    for (const s of sorted) {
      const vers = (s.versions || []).filter(
        (v) => v.kind === 'video' || v.kind === 'upscale' || v.kind === 'de_subtitle',
      )
      const sel = vers.find((v) => v.is_selected) || vers[0]
      const cand = sel?.model_id || s.video_model_id || ''
      if (cand) return cand
    }
    return ''
  }, [shots])

  useEffect(() => {
    if (!currentShot) return
    const upgradedPrompt = upgradeLegacyPromptTokens(currentShot.prompt, currentShot.bound_assets)
    const shotVidVers = currentShot.versions.filter(
      (v) => v.kind === 'video' || v.kind === 'upscale' || v.kind === 'de_subtitle',
    )
    const activeVer = shotVidVers.find((v) => v.is_selected) || shotVidVers[0] || null
    const nextRes = activeVer?.resolution || currentShot.resolution || project?.video_resolution || '720P'
    const nextDur = Math.min(30, Math.max(4, activeVer?.duration || currentShot.duration || 5))
    const lastVideoPref = getLastVideoModelKey()
    const pickFirstValid = (...cands: Array<string | null | undefined>) => {
      for (const c of cands) {
        const raw = (c || '').trim()
        if (!raw) continue
        const resolved = resolveCatalogModelKey(raw)
        if (resolved) return resolved
        if (videoCatalog.length === 0 && raw.includes('::')) return raw
      }
      return videoCatalog[0]?.key || ''
    }
    // Generated shot: display the exact model that produced its active video version.
    // Pending / new shot: ALWAYS default to the user's last selected video model (fallback to episode's latest used model).
    const preferredModel = activeVer?.model_id
      ? pickFirstValid(activeVer.model_id, currentShot.video_model_id, lastVideoPref, latestEpisodeVideoModel)
      : pickFirstValid(lastVideoPref, latestEpisodeVideoModel, currentShot.video_model_id)
    setDraftShotId(currentShot.id)
    setDraftSceneTitle(currentShot.scene_title)
    setDraftPrompt(upgradedPrompt)
    setDraftRes(nextRes)
    setDraftDuration(nextDur)
    setExcludedVoiceIds(readShotExcludedVoices(currentShot.id))
    setDraftVideoModel(preferredModel)
    savedSnapshotRef.current = JSON.stringify({
      id: currentShot.id,
      scene_title: currentShot.scene_title,
      prompt: upgradedPrompt,
      resolution: nextRes,
      duration: nextDur,
      video_model_id: preferredModel,
    })
    pendingPayloadRef.current = null
    setAutoSaveState('idle')
  }, [currentShot?.id])

  // Fill/resolve video model once catalog loads without ever overwriting user's prompt/title
  useEffect(() => {
    if (!currentShot || videoCatalog.length === 0) return
    const shotVidVers = currentShot.versions.filter(
      (v) => v.kind === 'video' || v.kind === 'upscale' || v.kind === 'de_subtitle',
    )
    const activeVer = shotVidVers.find((v) => v.is_selected) || shotVidVers[0] || null
    const lastVideoPref = getLastVideoModelKey()
    const resolved = activeVer?.model_id
      ? resolveCatalogModelKey(activeVer.model_id) ||
        resolveCatalogModelKey(currentShot.video_model_id) ||
        resolveCatalogModelKey(lastVideoPref) ||
        resolveCatalogModelKey(latestEpisodeVideoModel)
      : resolveCatalogModelKey(lastVideoPref) ||
        resolveCatalogModelKey(latestEpisodeVideoModel) ||
        resolveCatalogModelKey(currentShot.video_model_id)
    setDraftVideoModel((prev) => {
      if (prev && videoCatalog.some((m) => m.key === prev)) return prev
      return resolved || videoCatalog[0]?.key || prev
    })
  }, [videoCatalog.length, currentShot?.id, latestEpisodeVideoModel])

  const flushPendingSave = (useKeepalive = false) => {
    if (autoSaveTimerRef.current) {
      window.clearTimeout(autoSaveTimerRef.current)
      autoSaveTimerRef.current = null
    }
    const pending = pendingPayloadRef.current
    if (!pending || !projectId) return
    pendingPayloadRef.current = null
    savedSnapshotRef.current = pending.snapshot

    if (useKeepalive) {
      fetch(`/api/projects/${projectId}/shots/${pending.shotId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(pending.payload),
        keepalive: true,
      }).catch(() => {})
      return
    }

    setAutoSaveState('saving')
    api
      .updateShot(projectId, pending.shotId, pending.payload)
      .then((updated) => {
        setShots((prev) => prev.map((s) => (s.id === updated.id ? updated : s)))
        setAutoSaveState('saved')
      })
      .catch(() => {
        setAutoSaveState('idle')
      })
  }

  const handleSelectShot = (nextShotId: string) => {
    if (nextShotId === selectedShotId) return
    flushPendingSave(false)
    setSelectedShotId(nextShotId)
  }

  // Auto-save whenever prompt, scene title, model, resolution, or duration changes (500ms debounce)
  // Strictly gated by `draftShotId === currentShot.id` so switching shots or initial mount can NEVER overwrite another shot!
  useEffect(() => {
    if (!projectId || !currentShot || draftShotId !== currentShot.id) return
    const snap = JSON.stringify({
      id: currentShot.id,
      scene_title: draftSceneTitle,
      prompt: draftPrompt,
      resolution: draftRes,
      duration: draftDuration,
      video_model_id: draftVideoModel,
    })
    if (!savedSnapshotRef.current || snap === savedSnapshotRef.current) {
      return
    }
    const bound = buildBoundAssetsFromPrompt(draftPrompt)
    const genMode: 'multi_ref' | 'first_last_frame' =
      activeCatalogModel?.reference_mode === 'first_last_frame' ? 'first_last_frame' : 'multi_ref'
    pendingPayloadRef.current = {
      shotId: currentShot.id,
      payload: {
        scene_title: draftSceneTitle,
        prompt: draftPrompt,
        bound_assets: bound,
        generation_mode: genMode,
        video_model_id: draftVideoModel || undefined,
        resolution: draftRes,
        duration: draftDuration,
      },
      snapshot: snap,
    }
    setAutoSaveState('saving')
    if (autoSaveTimerRef.current) {
      window.clearTimeout(autoSaveTimerRef.current)
    }
    autoSaveTimerRef.current = window.setTimeout(() => {
      flushPendingSave(false)
    }, 500)
    return () => {
      if (autoSaveTimerRef.current) {
        window.clearTimeout(autoSaveTimerRef.current)
        autoSaveTimerRef.current = null
      }
    }
  }, [draftShotId, draftPrompt, draftSceneTitle, draftRes, draftDuration, draftVideoModel, currentShot?.id, projectId])

  // Flush unsaved edits immediately on page refresh / close / unmount
  useEffect(() => {
    const onUnload = () => flushPendingSave(true)
    window.addEventListener('beforeunload', onUnload)
    return () => {
      window.removeEventListener('beforeunload', onUnload)
      flushPendingSave(true)
    }
  }, [projectId])

  const activeCatalogModel = videoCatalog.find((m) => m.key === draftVideoModel) || videoCatalog[0]
  const supportedResolutions: string[] = activeCatalogModel?.resolutions || ['720P', '1080P']
  const allowedDurations: number[] =
    activeCatalogModel?.allowed_durations?.filter((d) => d <= 30) ||
    Array.from({ length: 27 }, (_, i) => i + 4)
  const minDur = allowedDurations[0] || 4
  const maxDur = Math.min(30, allowedDurations[allowedDurations.length - 1] || 30)

  const estimatedVideoCost = useMemo(() => {
    if (!activeCatalogModel) return ''
    const opts = activeCatalogModel.resolution_options || []
    const resOpt = opts.find((o) => String(o.value).toUpperCase() === draftRes.toUpperCase()) || opts[0]
    const label = activeCatalogModel.price_label || ''
    const unit = label.includes('算力') ? '算力' : label.includes('积分') ? '积分' : label.includes('$') ? '$' : ''
    if (resOpt && typeof resOpt.price === 'number' && resOpt.price > 0) {
      if (activeCatalogModel.billing_mode === 'per_second') {
        const total = resOpt.price * draftDuration
        const formatted = total < 1 ? total.toFixed(3).replace(/0+$/, '').replace(/\.$/, '') : total.toFixed(2).replace(/\.?0+$/, '')
        return `预估 ${formatted}${unit || '元'}`
      }
      const p = resOpt.price
      const formatted = p < 1 ? p.toFixed(3).replace(/0+$/, '').replace(/\.$/, '') : p.toFixed(2).replace(/\.?0+$/, '')
      return `${formatted}${unit || ''}/次`
    }
    return label
  }, [activeCatalogModel, draftRes, draftDuration])

  const handleModelChange = (nextKey: string) => {
    setDraftVideoModel(nextKey)
    setLastVideoModelKey(nextKey)
    const found = videoCatalog.find((m) => m.key === nextKey)
    if (!found) return
    if (found.resolutions.length > 0 && !found.resolutions.includes(draftRes)) {
      setDraftRes(found.resolutions[0])
    }
    const validDurs = found.allowed_durations.filter((d) => d <= 30)
    if (validDurs.length > 0 && !validDurs.includes(draftDuration)) {
      const clamped = Math.min(validDurs[validDurs.length - 1], Math.max(validDurs[0], draftDuration))
      setDraftDuration(clamped)
    }
  }

  const scriptScenes = useMemo(() => {
    const text = currentEp?.script_content || ''
    const found: Array<{ code: string; title: string }> = []
    const seen = new Set<string>()
    const re = /^(?:\s*【场次\s*)?(\d{1,3}-\d{1,3})(?:】)?[\s:：]+([^\n]+)$/gm
    let m
    while ((m = re.exec(text))) {
      const code = m[1].trim()
      const rest = m[2].trim()
      const title = `${code} ${rest}`.trim()
      if (!seen.has(title)) {
        seen.add(title)
        found.push({ code, title })
      }
    }
    return found
  }, [currentEp?.script_content])

  const sceneGroups = useMemo(() => {
    const map = new Map<string, number>()
    for (const sc of scriptScenes) {
      map.set(sc.title, 0)
    }
    for (const s of shots) {
      map.set(s.scene_title, (map.get(s.scene_title) || 0) + 1)
    }
    return Array.from(map.entries())
  }, [scriptScenes, shots])

  const filteredTimelineShots = useMemo(
    () => (sceneFilter === 'all' ? shots : shots.filter((s) => s.scene_title === sceneFilter)),
    [shots, sceneFilter],
  )

  // Assets strictly scoped to current episode (for inline @chip replacement picker)
  const episodeOnlyAssets = useMemo(() => {
    const epNum = currentEp?.episode_number
    if (!epNum) return assets
    return assets.filter((a) => {
      if (a.category === 'audio' || a.category === 'undefined') {
        return a.episode_tags.length === 0 || a.episode_tags.includes(epNum)
      }
      return a.episode_tags.includes(epNum)
    })
  }, [assets, currentEp?.episode_number])

  // Scope assets strictly to current episode by default (while keeping material/audio/undefined accessible)
  const scopedAssets = useMemo(() => {
    if (assetScope === 'all') return assets
    return episodeOnlyAssets
  }, [assets, assetScope, episodeOnlyAssets])

  const tabCounts = useMemo(() => {
    const c: Record<LeftAssetTab, number> = {
      character: 0,
      scene: 0,
      prop: 0,
      material: 0,
      audio: 0,
      undefined: 0,
    }
    for (const a of scopedAssets) {
      if (a.category in c) c[a.category as LeftAssetTab] += 1
    }
    return c
  }, [scopedAssets])

  const leftFilteredAssets = useMemo(() => {
    return scopedAssets.filter((a) => {
      if (a.category !== leftTab) return false
      if (assetSearch.trim() && !a.name.toLowerCase().includes(assetSearch.trim().toLowerCase())) {
        return false
      }
      return true
    })
  }, [scopedAssets, leftTab, assetSearch])

  const buildBoundAssetsFromPrompt = (promptText: string): BoundAsset[] => {
    const ids = extractAssetIdsFromPrompt(promptText)
    const out: BoundAsset[] = []
    ids.forEach((id) => {
      const a = assets.find((x) => x.id === id)
      if (a) {
        out.push({
          slot: out.length + 1,
          asset_id: a.id,
          name: a.name,
          category: a.category,
          image_url: a.image_url || undefined,
        })
      }
    })
    return out
  }

  const handleSaveShot = async (silent = false, promptOverride?: string) => {
    if (!projectId || !currentShot) return
    if (autoSaveTimerRef.current) {
      window.clearTimeout(autoSaveTimerRef.current)
      autoSaveTimerRef.current = null
    }
    pendingPayloadRef.current = null
    const nextPrompt = promptOverride !== undefined ? promptOverride : draftPrompt
    const bound = buildBoundAssetsFromPrompt(nextPrompt)
    setAutoSaveState('saving')
    try {
      const updated = await api.updateShot(projectId, currentShot.id, {
        scene_title: draftSceneTitle,
        prompt: nextPrompt,
        bound_assets: bound,
        generation_mode:
          activeCatalogModel?.reference_mode === 'first_last_frame'
            ? 'first_last_frame'
            : 'multi_ref',
        video_model_id: draftVideoModel || undefined,
        resolution: draftRes,
        duration: draftDuration,
      })
      savedSnapshotRef.current = JSON.stringify({
        id: currentShot.id,
        scene_title: draftSceneTitle,
        prompt: nextPrompt,
        resolution: draftRes,
        duration: draftDuration,
        video_model_id: draftVideoModel,
      })
      setShots((prev) => prev.map((s) => (s.id === updated.id ? updated : s)))
      setAutoSaveState('saved')
      if (!silent) notify('分镜已保存', 'success')
    } catch (e: any) {
      setAutoSaveState('idle')
      notify(e.message, 'error')
    }
  }

  const handleInsertAssetIntoPrompt = (asset: Asset) => {
    if (!currentShot) return
    richEditorRef.current?.insertAsset(asset)
    const withVoice = asset.category === 'character' && Boolean(asset.voice_config?.sample_audio_url)
    notify(
      withVoice
        ? `已引用无损图 + 人物音色：${asset.name}`
        : `已引用无损资产：${asset.name}`,
      'success',
    )
  }

  const handleGenerateVideo = async () => {
    if (!projectId || !currentShot) return
    if (draftVideoModel) setLastVideoModelKey(draftVideoModel)
    const sid = currentShot.id
    setSubmittingShotIds((prev) => (prev.includes(sid) ? prev : [...prev, sid]))
    try {
      await handleSaveShot(true)
      await api.generateShotVideo(projectId, sid, {
        provider_id: activeCatalogModel?.provider_id || draftVideoModel || undefined,
        model_name: activeCatalogModel?.model_id || undefined,
        prompt: draftPrompt,
        resolution: draftRes,
        ratio: draftRatio,
        duration: draftDuration,
        generation_mode:
          activeCatalogModel?.reference_mode === 'first_last_frame'
            ? 'first_last_frame'
            : 'multi_ref',
        excluded_voice_asset_ids: excludedVoiceIds,
      })
      await refreshTasks()
      await loadData()
      notify(`已提交片段 ${currentShot.order_index} 视频生成任务`, 'success')
    } catch (e: any) {
      notify(e.message, 'error')
    } finally {
      setSubmittingShotIds((prev) => prev.filter((x) => x !== sid))
    }
  }

  const handleOpenFrameLabeler = async () => {
    if (!projectId || !currentShot || !currentShot.video_url) return
    const v = videoRef.current
    const ts = v?.currentTime || 0
    v?.pause()
    setLabelerTimestamp(ts)
    setLabelerSeeking(true)

    try {
      // Primary: decode exact lossless RGB24 PNG directly from source MP4 via backend FFmpeg (1x original frame)
      const res = await api.extractShotFramePreview(projectId, currentShot.id, ts, false)
      setLabelerFrameUrl(res.image_data_url)
      setLabelerTimestamp(res.timestamp_sec)
      setLabelerFps(res.fps || 24)
      setLabelerVideoDur(res.duration_sec || v?.duration || 0)
      setShowLabelerModal(true)
      return
    } catch {
      // Fallback to browser video canvas if backend preview endpoint is temporarily unavailable
    } finally {
      setLabelerSeeking(false)
    }

    if (v && v.videoWidth > 0 && v.videoHeight > 0) {
      try {
        const canvas = document.createElement('canvas')
        canvas.width = v.videoWidth
        canvas.height = v.videoHeight
        const ctx = canvas.getContext('2d')!
        ctx.drawImage(v, 0, 0, canvas.width, canvas.height)
        setLabelerFrameUrl(canvas.toDataURL('image/png'))
        setLabelerFps(24)
        setLabelerVideoDur(v.duration || 0)
        setShowLabelerModal(true)
        return
      } catch {
        // Fallback below
      }
    }

    notify('截取当前帧失败，请确认视频已生成完毕', 'error')
  }

  const handleSeekLabelerFrame = async (nextTs: number) => {
    if (!projectId || !currentShot) return
    setLabelerSeeking(true)
    try {
      const res = await api.extractShotFramePreview(projectId, currentShot.id, nextTs, false)
      setLabelerFrameUrl(res.image_data_url)
      setLabelerTimestamp(res.timestamp_sec)
      if (res.fps) setLabelerFps(res.fps)
      if (res.duration_sec) setLabelerVideoDur(res.duration_sec)
      if (videoRef.current && Number.isFinite(res.timestamp_sec)) {
        videoRef.current.currentTime = res.timestamp_sec
      }
    } catch (e: any) {
      notify(e?.message || '切换帧失败', 'error')
    } finally {
      setLabelerSeeking(false)
    }
  }

  const handleAddShot = async (orderIndex?: number, explicitSceneTitle?: string) => {
    if (!projectId || !episodeId) return
    const fallbackCode = `${currentEp?.episode_number || 1}-1`
    const targetTitle =
      explicitSceneTitle ||
      (sceneFilter !== 'all' ? sceneFilter : '') ||
      currentShot?.scene_title ||
      scriptScenes[0]?.title ||
      `${fallbackCode} 场次`
    const matchedScene = scriptScenes.find((sc) => sc.title === targetTitle)
    const targetCode =
      matchedScene?.code ||
      targetTitle.match(/^(\d{1,3}-\d{1,3})/)?.[1] ||
      currentShot?.scene_code ||
      fallbackCode
    try {
      const created = await api.createShot(projectId, {
        episode_id: episodeId,
        order_index: orderIndex,
        scene_code: targetCode,
        scene_title: targetTitle,
        prompt: '',
        generation_mode: 'multi_ref',
        resolution: project?.video_resolution || '720P',
        duration: 5,
      })
      await loadData()
      setSelectedShotId(created.id)
      notify(`已插入片段 #${created.order_index}`, 'success')
    } catch (e: any) {
      notify(e.message, 'error')
    }
  }

  const handleDownloadEpisodeAssets = async () => {
    if (!projectId || !currentEp || downloadingEpAssets) return
    setDownloadingEpAssets(true)
    try {
      const res = await api.downloadEpisodeAssetsZip(projectId, currentEp.episode_number)
      const link = document.createElement('a')
      link.href = `${res.zip_url}?t=${Date.now()}`
      link.download = res.filename
      document.body.appendChild(link)
      link.click()
      link.remove()
      const parts = Object.entries(res.breakdown || {})
        .filter(([, n]) => n > 0)
        .map(([k, n]) => `${k}${n}`)
        .join(' / ')
      notify(
        `已开始下载「${res.filename}」（共 ${res.count} 个文件${parts ? `：${parts}` : ''}）`,
        'success',
      )
    } catch (err: any) {
      notify(err.message || '打包下载本集资产失败', 'error')
    } finally {
      setDownloadingEpAssets(false)
    }
  }

  const handleBatchGenerate = async () => {
    if (!projectId || selectedBatchIds.length === 0) return
    try {
      const res = await api.batchGenerateShots(projectId, {
        shot_ids: selectedBatchIds,
        provider_id: draftVideoModel || undefined,
        resolution: draftRes,
      })
      await refreshTasks()
      setMultiSelectMode(false)
      setSelectedBatchIds([])
      notify(`已批量提交 ${res.count} 个视频任务`, 'success')
    } catch (e: any) {
      notify(e.message, 'error')
    }
  }

  const currentVideoVersions = useMemo(
    () =>
      (currentShot?.versions || []).filter(
        (v) => v.kind === 'video' || v.kind === 'upscale' || v.kind === 'de_subtitle',
      ),
    [currentShot],
  )

  const activeVideoVersion = useMemo(
    () => currentVideoVersions.find((v) => v.is_selected) || currentVideoVersions[0] || null,
    [currentVideoVersions],
  )

  const renderReadablePrompt = (raw: string) => {
    const text = (raw || '').trim()
    if (!text) {
      return <span className="text-[var(--text-muted)]">（该版本未记录提示词）</span>
    }
    const parts: React.ReactNode[] = []
    const re = /\[\[asset:([^|\]]+)\|([^\]]+)\]\]/g
    let lastIdx = 0
    let m: RegExpExecArray | null
    let keyIdx = 0
    while ((m = re.exec(text))) {
      if (m.index > lastIdx) {
        parts.push(<span key={`t-${keyIdx++}`}>{text.slice(lastIdx, m.index)}</span>)
      }
      const aid = m[1]
      const fallbackName = m[2]
      const matched = assets.find((a) => a.id === aid)
      const displayName = matched?.name || fallbackName
      const isAudio = matched?.category === 'audio'
      parts.push(
        <span
          key={`c-${keyIdx++}`}
          className={`inline-flex items-center gap-1 align-middle mx-0.5 my-0.5 rounded-md px-1.5 py-0.5 text-[11px] font-medium ${
            isAudio
              ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
              : 'bg-[var(--accent-soft)] text-[var(--accent-text)]'
          }`}
        >
          {isAudio ? (
            <span>🔊</span>
          ) : matched?.image_url ? (
            <img
              src={matched.image_url}
              alt={displayName}
              className="h-3.5 w-3.5 rounded object-cover"
            />
          ) : null}
          <span>@{displayName}</span>
        </span>,
      )
      lastIdx = re.lastIndex
    }
    if (lastIdx < text.length) {
      parts.push(<span key={`t-${keyIdx++}`}>{text.slice(lastIdx)}</span>)
    }
    return parts
  }

  const copyVersionPromptText = async (raw: string) => {
    const clean = (raw || '').replace(/\[\[asset:[^|\]]+\|([^\]]+)\]\]/g, '@$1').trim()
    if (!clean) {
      notify('该版本暂无可复制的提示词', 'info')
      return
    }
    try {
      await navigator.clipboard.writeText(clean)
      notify('已复制该版本提示词', 'success')
    } catch {
      notify('复制失败，请手动选中复制', 'error')
    }
  }

  const applyVersionPromptToEditor = (v: ShotVersion) => {
    if (!v.prompt || !v.prompt.trim()) {
      notify('该版本未记录提示词', 'info')
      return
    }
    setDraftPrompt(v.prompt)
    setInspectingVersion(null)
    setShowVersionDrawer(false)
    notify(`已将「${v.label}」当时的提示词填入编辑框`, 'success')
  }

  const materialAssets = useMemo(
    () =>
      assets
        .filter((a) => a.category === 'material')
        .sort((a, b) => (b.created_at || '').localeCompare(a.created_at || '')),
    [assets],
  )

  const currentContinuityLedger = String(
    currentShot?.staging_config?.continuity_ledger || '',
  ).trim()
  const currentSlateCode = String(currentShot?.staging_config?.slate_code || '').trim()

  const totalEpSec = shots.reduce((acc, s) => acc + (s.duration || 0), 0)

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
      notify(`已从画布无损替换「${targetAsset.name}」原图（旧图已保留至历史版本）`, 'success')
    } catch (e: any) {
      notify(e?.message || '从画布替换资产图失败', 'error')
    }
  }

  const handleCanvasDropIntoPrompt = async (payload: {
    mediaUrl: string
    mediaPath?: string | null
    name: string
    prompt?: string | null
  }) => {
    if (!projectId) return
    try {
      const res = await api.importCanvasMediaToAsset({
        project_id: projectId,
        media_url: payload.mediaUrl,
        media_path: payload.mediaPath || undefined,
        mode: 'create',
        category: 'material',
        name: payload.name || '画布参考图',
        episode_tags: currentEp?.episode_number ? [currentEp.episode_number] : [],
        prompt: payload.prompt || undefined,
      })
      await loadData()
      richEditorRef.current?.insertAsset(res.asset)
      notify(`已无损入库「${res.asset.name}」并插入到提示词`, 'success')
    } catch (e: any) {
      notify(e?.message || '拖入提示词失败', 'error')
    }
  }

  return (
    <AppLayout
      project={project}
      backTo={`/projects/${projectId}/episodes`}
      backLabel="全集"
      onRatioChange={async (ratio) => {
        if (!projectId) return
        const p = await api.updateProject(projectId, { video_ratio: ratio })
        setProject(p)
        setDraftRatio(p.video_ratio || ratio)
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
              showSplitCanvas ? 'bg-[var(--accent)] text-white shadow-sm' : 'studio-btn'
            }`}
            title="开启/关闭右侧本项目通用画布分屏（本项目所有集共用同一画布，支持无损双向拖拽）"
          >
            <LayoutGrid className="h-3.5 w-3.5" /> {showSplitCanvas ? '关闭画布分屏' : '画布分屏'}
          </button>
          <button
            onClick={() => setShowExportModal(true)}
            disabled={shots.every((s) => !s.video_url)}
            className="studio-btn-primary text-xs"
          >
            <Download className="h-3.5 w-3.5" /> 导出
          </button>
        </div>
      }
    >
      {/* Split-Screen Root Container: Left = Shot Workbench | Right = Episode Infinite Canvas */}
      <div ref={splitContainerRef} className="flex h-full w-full overflow-hidden">
        {(!showSplitCanvas || !canvasMaximized) && (
          <div
            style={showSplitCanvas ? { width: `${splitLeftPct}%` } : undefined}
            className={`${showSplitCanvas ? 'shrink-0' : 'flex-1'} flex h-full min-w-0 overflow-hidden`}
          >
        <nav
          aria-label="分集切换"
          className="flex w-[68px] shrink-0 flex-col border-r border-[var(--hairline)] bg-[var(--bg-surface)]/80"
        >
          <div className="border-b border-[var(--hairline)] py-2.5 text-center text-[10px] font-semibold tracking-wider text-[var(--text-muted)]">
            分集
          </div>
          <div className="flex-1 overflow-y-auto p-1.5 space-y-1">
            {episodes.map((ep) => {
              const active = ep.id === episodeId
              return (
                <button
                  key={ep.id}
                  type="button"
                  onClick={() => {
                    if (active) return
                    flushPendingSave(true)
                    navigate(`/projects/${projectId}/episodes/${ep.id}/video`)
                  }}
                  title={`第${ep.episode_number}集 · ${ep.title}（${ep.shots_ready}/${ep.shots_total} 镜）`}
                  className={`w-full rounded-xl py-2 px-1 text-center text-[11px] leading-tight transition cursor-pointer ${
                    active
                      ? 'bg-[var(--accent)] text-white font-semibold shadow-sm'
                      : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] font-medium'
                  }`}
                >
                  第{ep.episode_number}集
                </button>
              )
            })}
          </div>
        </nav>

        <div className="flex flex-1 min-w-0 flex-col overflow-hidden">
          <div className="flex flex-1 min-h-0 overflow-x-auto overflow-y-hidden">
            {/* Left Column: 5 Horizontal Category Tabs (人物 / 场景 / 道具 / 截帧 / 音频) */}
            <aside className="flex w-[308px] shrink-0 flex-col border-r border-[var(--hairline)] bg-[var(--bg-surface)]/55">
              <div className="p-3.5 space-y-2.5 border-b border-[var(--hairline)]">
                <div className="flex items-center justify-between gap-1.5">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span className="text-xs font-semibold text-[var(--text-primary)] whitespace-nowrap">
                      资产与音频
                    </span>
                    <div className="inline-flex rounded-lg bg-[var(--bg-subtle)] p-0.5 text-[10px]">
                      <button
                        type="button"
                        onClick={() => setAssetScope('episode')}
                        className={`rounded-md px-1.5 py-0.5 font-medium transition ${
                          assetScope === 'episode'
                            ? 'bg-[var(--bg-surface)] text-[var(--accent-text)] shadow-sm'
                            : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                        }`}
                        title="仅显示当前分集出现的资产"
                      >
                        本集
                      </button>
                      <button
                        type="button"
                        onClick={() => setAssetScope('all')}
                        className={`rounded-md px-1.5 py-0.5 font-medium transition ${
                          assetScope === 'all'
                            ? 'bg-[var(--bg-surface)] text-[var(--accent-text)] shadow-sm'
                            : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                        }`}
                        title="查看全剧所有资产"
                      >
                        全部
                      </button>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => setShowQuickAddAssetModal(true)}
                    className="studio-btn cursor-pointer px-2 py-1 text-[11px] shrink-0"
                    title="新增资产：支持选模型生图或自定义上传，并选择存放分区"
                  >
                    <Plus className="h-3 w-3 text-[var(--accent)]" /> 新增
                  </button>
                </div>

                {/* 6 Category Partition Tabs (2 neat rows of 3) */}
                <div className="grid grid-cols-3 gap-1 rounded-xl bg-[var(--bg-subtle)] p-1 text-[10.5px]">
                  {LEFT_TABS.map((t) => {
                    const active = leftTab === t.key
                    return (
                      <button
                        key={t.key}
                        onClick={() => setLeftTab(t.key)}
                        className={`rounded-lg py-1.5 font-medium transition text-center whitespace-nowrap cursor-pointer ${
                          active
                            ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-sm'
                            : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                        }`}
                      >
                        {t.label}
                        <span className="ml-0.5 text-[9.5px] opacity-65">{tabCounts[t.key]}</span>
                      </button>
                    )
                  })}
                </div>

                <div className="relative">
                  <Search className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-[var(--text-muted)]" />
                  <input
                    className="studio-input py-1.5 pl-9 text-xs"
                    placeholder={`搜索${LEFT_TABS.find((t) => t.key === leftTab)?.label || '资产'}...`}
                    value={assetSearch}
                    onChange={(e) => setAssetSearch(e.target.value)}
                  />
                </div>
              </div>

              {/* Active Partition Grid Only */}
              <div
                onDragOver={(e) => {
                  if (!isCanvasNodeDragEvent(e)) return
                  e.preventDefault()
                  e.dataTransfer.dropEffect = 'copy'
                  if (!canvasSidebarDropOver) setCanvasSidebarDropOver(true)
                }}
                onDragLeave={(e) => {
                  if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                    setCanvasSidebarDropOver(false)
                  }
                }}
                onDrop={(e) => {
                  if (!isCanvasNodeDragEvent(e)) return
                  e.preventDefault()
                  setCanvasSidebarDropOver(false)
                  setCanvasDropAssetId(null)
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
                className={`flex-1 overflow-y-auto p-3 transition ${
                  canvasSidebarDropOver
                    ? 'ring-2 ring-inset ring-[var(--accent)] bg-[var(--accent)]/5'
                    : ''
                }`}
              >
                {leftFilteredAssets.length === 0 ? (
                  <div className="flex h-44 flex-col items-center justify-center text-center text-xs text-[var(--text-muted)] gap-1.5">
                    <span>
                      当前「{LEFT_TABS.find((t) => t.key === leftTab)?.label}」分区暂无内容
                    </span>
                    {leftTab === 'material' && (
                      <span className="text-[11px] opacity-75">
                        点击右侧「截帧自动标人」将自动存到这里
                      </span>
                    )}
                    {leftTab === 'audio' && (
                      <span className="text-[11px] opacity-75">
                        点击右上角「新增」可上传独立音色 / 音效，并在提示词中 @ 引用
                      </span>
                    )}
                    {leftTab === 'undefined' && (
                      <span className="text-[11px] opacity-75">
                        点击右上角「新增」可生图或上传临时/未分类参考图到此处
                      </span>
                    )}
                  </div>
                ) : (
                  <div className="grid grid-cols-2 gap-2.5">
                    {leftFilteredAssets.map((a) => {
                      const assetGen = a.status === 'generating' || activeAssetIdsGenerating.has(a.id)
                      const isAudio = a.category === 'audio'
                      const hasVoice =
                        (a.category === 'character' || isAudio) &&
                        Boolean(a.voice_config?.sample_audio_url)
                      const isDropHere = canvasDropAssetId === a.id
                      return (
                        <div
                          key={a.id}
                          draggable={!isAudio && Boolean(a.image_url)}
                          onDragStart={(e) => {
                            if (isAudio || !a.image_url) return
                            startAssetDrag(e, {
                              kind: 'image',
                              assetId: a.id,
                              projectId,
                              category: a.category,
                              name: a.name,
                              mediaUrl: a.image_url,
                              hasVoice,
                              voiceName: a.voice_config?.name,
                              sampleAudioUrl: a.voice_config?.sample_audio_url,
                            })
                          }}
                          onDragEnd={endAssetDrag}
                          onDragOver={(e) => {
                            if (isAudio || !isCanvasNodeDragEvent(e)) return
                            e.preventDefault()
                            e.stopPropagation()
                            e.dataTransfer.dropEffect = 'copy'
                            setCanvasSidebarDropOver(false)
                            if (canvasDropAssetId !== a.id) setCanvasDropAssetId(a.id)
                          }}
                          onDragLeave={(e) => {
                            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                              if (canvasDropAssetId === a.id) setCanvasDropAssetId(null)
                            }
                          }}
                          onDrop={(e) => {
                            if (isAudio || !isCanvasNodeDragEvent(e)) return
                            e.preventDefault()
                            e.stopPropagation()
                            setCanvasDropAssetId(null)
                            setCanvasSidebarDropOver(false)
                            const payload = readCanvasNodeDragPayload(e)
                            if (payload && payload.kind === 'image') {
                              handleCanvasDropReplaceAsset(a, payload)
                            }
                          }}
                          title={
                            !isAudio && a.image_url
                              ? `${a.name}（可直接拖到右侧画布，或从画布拖图至此无损替换）`
                              : a.name
                          }
                          className={`relative overflow-hidden rounded-xl bg-[var(--bg-subtle)] transition hover:shadow-md ${
                            isDropHere ? 'ring-2 ring-[var(--accent)] scale-[1.02]' : ''
                          }`}
                        >
                          {isDropHere && (
                            <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center bg-[var(--accent)]/20 backdrop-blur-[1px]">
                              <span className="rounded-lg bg-[var(--accent)] px-2 py-1 text-[10px] font-semibold text-white shadow">
                                松手无损替换
                              </span>
                            </div>
                          )}
                          <div
                            className="group relative h-20 w-full overflow-hidden"
                            style={{
                              backgroundColor: isAudio ? 'var(--success-soft)' : 'var(--bg-media)',
                            }}
                          >
                            {isAudio ? (
                              <div className="flex h-full flex-col items-center justify-center gap-1 text-[var(--success)]">
                                <Volume2 className="h-6 w-6" />
                                <span className="text-[10px] font-medium opacity-80">参考音频</span>
                              </div>
                            ) : a.image_url ? (
                              <img
                                src={a.image_url}
                                alt={a.name}
                                className="h-full w-full object-cover"
                              />
                            ) : !assetGen ? (
                              <div className="flex h-full items-center justify-center text-[10px] text-[var(--text-muted)]">
                                待出图
                              </div>
                            ) : null}
                            {assetGen && (
                              <div className="absolute inset-0 flex flex-col items-center justify-center gap-1 bg-black/45 text-[10px] font-medium text-white backdrop-blur-[1px]">
                                <Loader2 className="h-4 w-4 animate-spin" />
                                <span>生成中...</span>
                              </div>
                            )}

                            <div className="absolute inset-0 flex flex-col items-center justify-end gap-1 bg-black/62 opacity-0 transition group-hover:opacity-100 p-1.5">
                              <button
                                type="button"
                                onClick={async (e) => {
                                  e.stopPropagation()
                                  if (!projectId) return
                                  const kindLabel =
                                    a.category === 'audio'
                                      ? '音频'
                                      : a.category === 'material'
                                        ? '截帧/上传素材'
                                        : a.category === 'undefined'
                                          ? '未定义素材'
                                          : '资产'
                                  const ok = await confirmDelete({
                                    title: `删除${kindLabel}「${a.name}」？`,
                                    message: `删除后该${kindLabel}将从项目中永久移除，不可恢复。`,
                                    confirmLabel: '确认删除',
                                  })
                                  if (!ok) return
                                  try {
                                    await api.deleteAsset(projectId, a.id)
                                    await loadData()
                                    notify(`已删除：${a.name}`, 'info')
                                  } catch (err: any) {
                                    notify(err.message || '删除失败', 'error')
                                  }
                                }}
                                className="absolute left-1.5 top-1.5 rounded-lg bg-black/65 p-1 text-white/85 hover:bg-rose-600 hover:text-white transition"
                                title={`删除${a.category === 'audio' ? '该音频' : a.category === 'material' ? '该截帧/素材' : '该资产'}`}
                              >
                                <Trash2 className="h-3 w-3" />
                              </button>
                              {!isAudio && a.image_url && (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    setLightbox({ src: a.image_url!, title: a.name })
                                  }}
                                  className="absolute left-8 top-1.5 rounded-lg bg-black/65 p-1 text-white/85 hover:bg-[var(--accent)] hover:text-white transition cursor-pointer"
                                  title="放大查看原图"
                                >
                                  <ZoomIn className="h-3 w-3" />
                                </button>
                              )}
                              {a.category === 'character' && !hasVoice && !assetGen && (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    setVoiceBindAsset(a)
                                  }}
                                  className="absolute right-1.5 top-1.5 inline-flex items-center gap-0.5 rounded-lg bg-emerald-600/95 px-1.5 py-0.5 text-[9.5px] font-semibold text-white shadow-sm hover:bg-emerald-500 active:scale-95 transition cursor-pointer"
                                  title={`为「${a.name}」上传音色音频（自动同步同人物所有服装）`}
                                >
                                  <Mic className="h-2.5 w-2.5" /> 上传音色
                                </button>
                              )}

                              {!a.image_url && !isAudio ? (
                                <div className="flex w-full items-center gap-1">
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation()
                                      videoRef.current?.pause()
                                      setEditingAssetId(a.id)
                                    }}
                                    className="flex-1 min-w-0 truncate rounded-lg bg-amber-500 py-1 px-1.5 text-[10.5px] font-medium text-white shadow hover:bg-amber-400 active:scale-95 transition inline-flex items-center justify-center gap-1 cursor-pointer"
                                    title="弹窗打开完整资产编辑页，上传或生成定妆图（关闭后返回当前页面）"
                                  >
                                    <Upload className="h-3 w-3 shrink-0" /> 去上传 / 生图
                                  </button>
                                  {currentShot && (
                                    <button
                                      type="button"
                                      onClick={() => handleInsertAssetIntoPrompt(a)}
                                      className="shrink-0 rounded-lg bg-[var(--accent)] py-1 px-1.5 text-[10.5px] font-medium text-white shadow hover:opacity-90 active:scale-95 transition inline-flex items-center justify-center gap-0.5 cursor-pointer"
                                    >
                                      + 引用
                                    </button>
                                  )}
                                </div>
                              ) : (
                                <div className="flex w-full items-center gap-1">
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation()
                                      if (isAudio) {
                                        setReplacingAsset(a)
                                      } else {
                                        videoRef.current?.pause()
                                        setEditingAssetId(a.id)
                                      }
                                    }}
                                    className="shrink-0 rounded-lg bg-white/95 px-2 py-1 text-[10.5px] font-semibold text-slate-800 shadow-sm ring-1 ring-black/12 hover:bg-white active:scale-95 transition inline-flex items-center justify-center gap-0.5 cursor-pointer"
                                    title={
                                      isAudio
                                        ? '替换该音频文件（全项目同步更新）'
                                        : '弹窗打开完整资产编辑页（支持上传、选模型生图、洗图、标注重绘，关闭后返回当前页面）'
                                    }
                                  >
                                    <RefreshCw className="h-2.5 w-2.5 text-[var(--accent)]" /> 替换
                                  </button>
                                  {currentShot && (
                                    <button
                                      type="button"
                                      onClick={() => handleInsertAssetIntoPrompt(a)}
                                      className={`flex-1 min-w-0 truncate rounded-lg py-1 px-1.5 text-[10.5px] font-medium text-white shadow hover:opacity-90 active:scale-95 transition inline-flex items-center justify-center gap-1 cursor-pointer ${
                                        hasVoice ? 'bg-emerald-600' : 'bg-[var(--accent)]'
                                      }`}
                                    >
                                      {isAudio ? (
                                        <>
                                          <Volume2 className="h-3 w-3 shrink-0" /> 引用
                                        </>
                                      ) : hasVoice ? (
                                        <>
                                          <Volume2 className="h-3 w-3 shrink-0" /> 图+音色
                                        </>
                                      ) : (
                                        '+ 引用'
                                      )}
                                    </button>
                                  )}
                                </div>
                              )}
                            </div>

                            {hasVoice && !assetGen && (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation()
                                  setVoicePreviewAssetId(a.id)
                                }}
                                className="absolute right-1 top-1 z-20 inline-flex items-center gap-0.5 rounded-full bg-emerald-600/95 px-1.5 py-0.5 text-[9px] font-medium text-white shadow-sm hover:bg-emerald-500 active:scale-95 transition cursor-pointer"
                                title={`点击试听：${a.voice_config?.name || a.name}`}
                              >
                                <Volume2 className="h-2.5 w-2.5" /> {isAudio ? '试听' : '音色'}
                              </button>
                            )}
                          </div>

                          <button
                            type="button"
                            onClick={() => {
                              setRenamingAsset(a)
                              setRenameDraft(a.name)
                            }}
                            title={`${a.name}（点击查看完整名称或修改）`}
                            className="block w-full truncate px-2 py-1.5 text-left text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] hover:text-[var(--accent-text)] transition cursor-pointer"
                          >
                            {renderAssetDisplayName(a.name, a.category)}
                          </button>
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>

              {currentEp && (
                <div className="shrink-0 border-t border-[var(--hairline)] bg-[var(--bg-surface)]/80 p-2.5">
                  <button
                    type="button"
                    onClick={handleDownloadEpisodeAssets}
                    disabled={downloadingEpAssets}
                    className="studio-btn w-full justify-center py-2 text-xs font-medium cursor-pointer disabled:opacity-60"
                    title="打包下载本集人物、场景、道具、截帧、未定义及所有人物音色参考音频"
                  >
                    {downloadingEpAssets ? (
                      <>
                        <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent)]" />{' '}
                        正在打包...
                      </>
                    ) : (
                      <>
                        <Download className="h-3.5 w-3.5 text-[var(--accent)]" /> 下载第
                        {currentEp.episode_number}集所有资产
                      </>
                    )}
                  </button>
                </div>
              )}
            </aside>

            {/* Center Column: Ultra-Clean Full-Space Rich Prompt Editor (No Keyframes / No Staging / No Redundant Strip) */}
            <section className="flex flex-1 flex-col min-w-[440px] overflow-hidden">
              {!currentShot ? (
                <div className="flex flex-1 flex-col items-center justify-center gap-3 text-xs text-[var(--text-muted)]">
                  <Film className="h-10 w-10 opacity-35" />
                  <span>当前分集暂无分镜</span>
                  <div className="flex items-center gap-2">
                    <button
                      onClick={() => setShowSlateModal(true)}
                      className="studio-btn-primary text-xs"
                    >
                      <Sparkles className="h-3.5 w-3.5" /> 逐镜拆镜导入
                    </button>
                    <button onClick={() => handleAddShot(1)} className="studio-btn text-xs">
                      <Plus className="h-3.5 w-3.5" /> 手动新增片段
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  {/* Clean Shot Header (Only Scene Title + Version History + Script Preview) */}
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--hairline)] px-5 py-2.5">
                    <div className="flex items-center gap-2 min-w-0 flex-1">
                      <span className="pill-badge pill-accent font-mono shrink-0">
                        片段 {currentShot.order_index}
                      </span>
                      <input
                        list="script-scenes-datalist"
                        className="w-full max-w-md rounded-lg bg-transparent px-2 py-1 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-subtle)] focus:bg-[var(--bg-input)] focus:outline-none"
                        value={draftSceneTitle}
                        onChange={(e) => setDraftSceneTitle(e.target.value)}
                        onBlur={() => handleSaveShot(true)}
                        placeholder="输入或选择场次名称..."
                      />
                      {scriptScenes.length > 0 && (
                        <datalist id="script-scenes-datalist">
                          {scriptScenes.map((sc) => (
                            <option key={sc.title} value={sc.title} />
                          ))}
                        </datalist>
                      )}
                    </div>
                    <div className="flex items-center gap-1.5">
                      {currentContinuityLedger && (
                        <button
                          onClick={() => setShowLedgerDrawer(true)}
                          className="studio-btn text-xs py-1.5 px-2.5"
                          title="查看本镜裁掉的【连戏锚点 / 账本终态】"
                        >
                          <BookOpen className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" /> 接戏账本
                        </button>
                      )}
                      <button
                        onClick={() => setShowVersionDrawer(true)}
                        className="studio-btn text-xs py-1.5 px-2.5"
                      >
                        <History className="h-3.5 w-3.5 text-[var(--accent)]" /> 版本 (
                        {currentShot.versions.length})
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          videoRef.current?.pause()
                          setShowScriptDrawer(true)
                        }}
                        className="studio-btn text-xs py-1.5 px-2.5 cursor-pointer"
                        title="弹出原剧本并与视频语音实时对照核查台词"
                      >
                        <FileText className="h-3.5 w-3.5 text-[var(--accent)]" /> 对照台词
                      </button>
                    </div>
                  </div>

                  {/* Full-Height Rich Prompt Editor with Inline Lossless Image Chips & @ Mention Menu */}
                  <div
                    onDragOver={(e) => {
                      if (!isCanvasNodeDragEvent(e)) return
                      e.preventDefault()
                      e.dataTransfer.dropEffect = 'copy'
                      if (!canvasPromptDropOver) setCanvasPromptDropOver(true)
                    }}
                    onDragLeave={(e) => {
                      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                        setCanvasPromptDropOver(false)
                      }
                    }}
                    onDrop={(e) => {
                      if (!isCanvasNodeDragEvent(e)) return
                      e.preventDefault()
                      setCanvasPromptDropOver(false)
                      const payload = readCanvasNodeDragPayload(e)
                      if (payload && payload.kind === 'image') {
                        handleCanvasDropIntoPrompt(payload)
                      }
                    }}
                    className="flex flex-1 flex-col min-h-0 p-5"
                  >
                    <div
                      className={`card-surface flex flex-1 flex-col min-h-0 p-4 gap-3 transition ${
                        canvasPromptDropOver ? 'ring-2 ring-[var(--accent)]' : ''
                      }`}
                    >
                      <div className="flex items-center justify-between">
                        <div className="flex items-center gap-2">
                          <span className="text-xs font-semibold text-[var(--text-secondary)]">
                            分镜提示词
                          </span>
                          {(() => {
                            const charCount = draftPrompt
                              .replace(/\[\[asset:[^|\]]+\|([^\]]+)\]\]/g, '@$1')
                              .trim().length
                            const refIds = extractAssetIdsFromPrompt(draftPrompt)
                            let imgAssetCount = 0
                            let pendingImgCount = 0
                            const excludedSet = new Set(excludedVoiceIds)
                            const activeVoiceUrls = new Set<string>()
                            const activeVoiceNames: string[] = []
                            const mutedVoiceUrls = new Set<string>()
                            const mutedVoiceNames: string[] = []
                            for (const rid of refIds) {
                              const found = assets.find((a) => a.id === rid)
                              if (!found) {
                                imgAssetCount += 1
                                continue
                              }
                              const audioUrl = found.voice_config?.sample_audio_url || ''
                              if (found.category === 'audio') {
                                if (audioUrl && !activeVoiceUrls.has(audioUrl)) {
                                  activeVoiceUrls.add(audioUrl)
                                  activeVoiceNames.push(found.voice_config?.name || found.name)
                                }
                                continue
                              }
                              imgAssetCount += 1
                              if (!found.image_url) pendingImgCount += 1
                              if (found.category === 'character' && audioUrl) {
                                if (excludedSet.has(found.id)) {
                                  if (!mutedVoiceUrls.has(audioUrl)) {
                                    mutedVoiceUrls.add(audioUrl)
                                    mutedVoiceNames.push(found.voice_config?.name || found.name)
                                  }
                                } else if (!activeVoiceUrls.has(audioUrl)) {
                                  activeVoiceUrls.add(audioUrl)
                                  activeVoiceNames.push(found.voice_config?.name || found.name)
                                }
                              }
                            }
                            const activeVoiceCount = activeVoiceUrls.size
                            const mutedVoiceCount = mutedVoiceUrls.size
                            const modelMaxImg = activeCatalogModel?.max_images || 0
                            const overLimit = modelMaxImg > 0 && imgAssetCount > modelMaxImg
                            const modelMaxAudio =
                              typeof activeCatalogModel?.max_audios === 'number'
                                ? activeCatalogModel.max_audios
                                : null
                            const audioOverLimit =
                              modelMaxAudio !== null && activeVoiceCount > modelMaxAudio
                            return (
                              <>
                                <span
                                  className={`font-mono text-[11px] ${
                                    charCount > 6000
                                      ? 'text-amber-600 dark:text-amber-400 font-medium'
                                      : 'text-[var(--text-muted)]'
                                  }`}
                                  title="当前分镜提示词总字数"
                                >
                                  {charCount.toLocaleString()} 字
                                </span>
                                <span
                                  className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 font-mono text-[11px] ${
                                    overLimit
                                      ? 'bg-amber-500/15 font-semibold text-amber-700 dark:text-amber-300'
                                      : imgAssetCount > 0
                                        ? 'bg-[var(--accent-soft)] font-medium text-[var(--accent-text)]'
                                        : 'bg-[var(--bg-subtle)] text-[var(--text-muted)]'
                                  }`}
                                  title={
                                    `当前分镜共引用 ${imgAssetCount} 张资产图（已按资产去重，不含纯音频）` +
                                    (pendingImgCount > 0 ? `，其中 ${pendingImgCount} 张待出图` : '') +
                                    (modelMaxImg > 0
                                      ? `；当前模型标称参考图上限为 ${modelMaxImg} 张${overLimit ? '（已超出，提交时仍会全量上传，接口可能报错）' : ''}`
                                      : '')
                                  }
                                >
                                  {imgAssetCount} 张资产图
                                  {pendingImgCount > 0 && (
                                    <span className="text-[10px] opacity-80">({pendingImgCount}待图)</span>
                                  )}
                                </span>
                                <span
                                  className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 font-mono text-[11px] ${
                                    audioOverLimit
                                      ? 'bg-rose-500/15 font-semibold text-rose-600 dark:text-rose-400'
                                      : activeVoiceCount > 0
                                        ? 'bg-emerald-500/12 font-medium text-emerald-700 dark:text-emerald-300'
                                        : 'bg-[var(--bg-subtle)] text-[var(--text-muted)]'
                                  }`}
                                  title={
                                    `当前分镜将上传 ${activeVoiceCount} 个音色` +
                                    (activeVoiceNames.length > 0 ? `：${activeVoiceNames.join('、')}` : '') +
                                    (mutedVoiceCount > 0
                                      ? `；本镜已手动关闭 ${mutedVoiceCount} 个：${mutedVoiceNames.join('、')}`
                                      : '') +
                                    (modelMaxAudio !== null
                                      ? `；当前模型参考音频上限为 ${modelMaxAudio} 个${audioOverLimit ? '（已超出！请点击提示词内人物小喇叭关闭无台词角色音色，或切换 10 音全参模型）' : ''}`
                                      : '') +
                                    '。点击提示词里人物标签的 🔊 可单独关闭/恢复本镜音色。'
                                  }
                                >
                                  <Volume2 className="h-3 w-3 shrink-0" />
                                  {activeVoiceCount} 个音色
                                  {mutedVoiceCount > 0 && (
                                    <span className="text-[10px] opacity-80">(已关{mutedVoiceCount})</span>
                                  )}
                                </span>
                              </>
                            )
                          })()}
                          {autoSaveState === 'saving' && (
                            <span className="text-[11px] text-[var(--accent-text)]">自动保存中...</span>
                          )}
                          {autoSaveState === 'saved' && (
                            <span className="text-[11px] text-[var(--success)]">已自动保存</span>
                          )}
                        </div>
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => {
                              flushPendingSave(true)
                              setShowSlateModal(true)
                            }}
                            className="studio-btn text-xs py-1 px-2.5"
                            title="v4.4.20 逐镜接戏：复制本集备料给 Gemini / 粘贴单条母带自动绑图建镜"
                          >
                            <Sparkles className="h-3.5 w-3.5 text-[var(--accent)]" /> 逐镜拆镜
                          </button>
                          <button
                            onClick={async () => {
                              const ok = await richEditorRef.current?.copyAll()
                              if (ok) {
                                notify('已复制完整提示词（含资产图与音色引用），粘贴到其他分镜自动还原', 'success')
                              }
                            }}
                            className="studio-icon-btn"
                            title="复制完整提示词（含资产与音色引用）"
                          >
                            <Copy className="h-3.5 w-3.5" />
                          </button>
                          <button
                            onClick={() => handleSaveShot(false)}
                            className="studio-icon-btn"
                            title="保存分镜"
                          >
                            <Save className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>

                      <RichPromptEditor
                        ref={richEditorRef}
                        value={draftPrompt}
                        onChange={(nextVal) => setDraftPrompt(nextVal)}
                        assets={assets}
                        mentionAssets={scopedAssets}
                        episodeAssets={episodeOnlyAssets}
                        showSyncedVoices={true}
                        excludedVoiceAssetIds={excludedVoiceIds}
                        onExcludedVoiceAssetIdsChange={(nextIds) => {
                          setExcludedVoiceIds(nextIds)
                          if (currentShot?.id) {
                            writeShotExcludedVoices(currentShot.id, nextIds)
                          }
                        }}
                      />
                    </div>
                  </div>

                  {/* Bottom Video Model Bar */}
                  <div className="bg-[var(--bg-surface)] border-t border-[var(--hairline)] px-5 py-3">
                    <div className="flex flex-wrap items-center gap-2">
                      {/* Concrete Live Video Model Selector */}
                      <div className="flex items-center gap-1">
                        <ModelSelect
                          capability="video"
                          models={videoCatalog}
                          compact
                          className="max-w-[300px] rounded-xl px-3 py-1.5 text-xs"
                          value={draftVideoModel}
                          onChange={(nextKey) => handleModelChange(nextKey)}
                          title="选择具体视频生成模型"
                        />
                        <button
                          type="button"
                          onClick={() => loadVideoCatalog(true)}
                          disabled={refreshingModels}
                          className="studio-icon-btn bg-[var(--bg-subtle)] p-1.5"
                          title="刷新 API 模型列表"
                        >
                          <RefreshCw
                            className={`h-3.5 w-3.5 ${refreshingModels ? 'animate-spin' : ''}`}
                          />
                        </button>
                      </div>

                      {/* Dynamic Model Resolution Selector */}
                      <select
                        className="rounded-xl bg-[var(--bg-subtle)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-primary)] focus:outline-none"
                        value={draftRes}
                        onChange={(e) => setDraftRes(e.target.value)}
                        title="视频清晰度"
                      >
                        {supportedResolutions.map((r) => (
                          <option key={r} value={r}>
                            {r}
                          </option>
                        ))}
                      </select>

                      {/* Video Aspect Ratio Selector */}
                      <select
                        className="rounded-xl bg-[var(--bg-subtle)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-primary)] focus:outline-none"
                        value={draftRatio}
                        onChange={(e) => setDraftRatio(e.target.value)}
                        title="视频尺寸比例（默认跟随项目比例，可单镜修改）"
                      >
                        {['9:16', '16:9', '1:1', '3:4', '4:3', '21:9'].map((r) => (
                          <option key={r} value={r}>
                            {r}
                          </option>
                        ))}
                      </select>

                      {/* Clean 4–30s Stepper + Popover Slider */}
                      <div ref={durPopoverRef} className="relative">
                        <div className="inline-flex items-center rounded-xl bg-[var(--bg-subtle)] p-0.5 text-xs">
                          <button
                            type="button"
                            onClick={() => setDraftDuration((d) => Math.max(minDur, d - 1))}
                            disabled={draftDuration <= minDur}
                            className="studio-icon-btn h-7 w-7 p-0"
                            title="减 1 秒"
                          >
                            <Minus className="h-3 w-3" />
                          </button>
                          <button
                            type="button"
                            onClick={() => setShowDurationPopover((v) => !v)}
                            className="min-w-[54px] rounded-lg px-2 py-1 text-center font-mono text-xs font-semibold text-[var(--text-primary)] hover:bg-[var(--bg-surface)] transition"
                            title="点击展开 4–30s 滑块设置"
                          >
                            {draftDuration}s
                          </button>
                          <button
                            type="button"
                            onClick={() => setDraftDuration((d) => Math.min(maxDur, d + 1))}
                            disabled={draftDuration >= maxDur}
                            className="studio-icon-btn h-7 w-7 p-0"
                            title="加 1 秒"
                          >
                            <Plus className="h-3 w-3" />
                          </button>
                        </div>

                        {showDurationPopover && (
                          <div
                            style={{
                              backgroundColor: 'var(--bg-elevated)',
                              boxShadow: 'var(--shadow-modal)',
                            }}
                            className="absolute bottom-11 left-0 z-40 w-72 rounded-2xl border border-[var(--hairline)] p-4 space-y-3 backdrop-blur-xl"
                          >
                            <div className="flex items-center justify-between text-xs">
                              <span className="font-semibold text-[var(--text-primary)]">
                                片段时长
                              </span>
                              <span className="font-mono font-semibold text-[var(--accent-text)]">
                                {draftDuration} 秒（{minDur}–{maxDur}s）
                              </span>
                            </div>
                            <input
                              type="range"
                              min={minDur}
                              max={maxDur}
                              step={1}
                              value={draftDuration}
                              onChange={(e) => setDraftDuration(Number(e.target.value))}
                              className="w-full accent-[var(--accent)]"
                            />
                            <div className="grid grid-cols-4 gap-1.5">
                              {DURATION_PRESETS.map((d) => {
                                const disabled = d < minDur || d > maxDur
                                return (
                                  <button
                                    key={d}
                                    type="button"
                                    disabled={disabled}
                                    onClick={() => {
                                      setDraftDuration(d)
                                      setShowDurationPopover(false)
                                    }}
                                    className={`rounded-lg py-1.5 text-xs font-medium transition ${
                                      draftDuration === d
                                        ? 'bg-[var(--accent)] text-white'
                                        : 'bg-[var(--bg-subtle)] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]'
                                    } disabled:opacity-35 disabled:cursor-not-allowed`}
                                  >
                                    {d}s
                                  </button>
                                )
                              })}
                            </div>
                          </div>
                        )}
                      </div>

                      {estimatedVideoCost && (
                        <span
                          className="rounded-lg bg-amber-500/12 px-2 py-1 font-mono text-[11px] font-semibold text-amber-700 dark:text-amber-300 whitespace-nowrap"
                          title="按当前所选模型、分辨率与秒数实时估算的费用"
                        >
                          {estimatedVideoCost}
                        </span>
                      )}

                      <div className="ml-auto flex items-center gap-2">
                        <label
                          className="studio-icon-btn cursor-pointer bg-[var(--bg-subtle)]"
                          title={currentShot.video_url ? '替换本地视频片段' : '上传本地视频片段'}
                        >
                          <Upload className="h-4 w-4" />
                          <input
                            type="file"
                            accept="video/*"
                            className="hidden"
                            onChange={async (e) => {
                              const f = e.target.files?.[0]
                              if (!f || !projectId) return
                              await api.uploadShotVideo(projectId, currentShot.id, f)
                              await loadData()
                              notify('本地视频已导入', 'success')
                            }}
                          />
                        </label>
                        <button
                          type="button"
                          onClick={() => {
                            flushPendingSave(false)
                            if (currentShot) setSingleScheduleShot(currentShot)
                          }}
                          className="studio-btn text-xs px-2.5 py-1.5"
                          title="单个分镜定时生成"
                        >
                          <Clock className="h-3.5 w-3.5 text-[var(--accent)]" /> 定时
                        </button>
                        <button
                          onClick={handleGenerateVideo}
                          disabled={isShotGenerating(currentShot)}
                          className="studio-btn-primary text-xs px-4 py-1.5 disabled:opacity-75"
                        >
                          {isShotGenerating(currentShot) ? (
                            <>
                              <Loader2 className="h-3.5 w-3.5 animate-spin" /> 生成中...
                            </>
                          ) : (
                            <>
                              <Sparkles className="h-3.5 w-3.5" /> 生成视频
                            </>
                          )}
                        </button>
                      </div>
                    </div>
                  </div>
                </>
              )}
            </section>

            {/* Right Column: Large Full-Height Video Preview + Frame Capture & Voice Extract */}
            <aside className="flex w-[420px] xl:w-[460px] 2xl:w-[500px] shrink-0 flex-col border-l border-[var(--hairline)] bg-[var(--bg-surface)]/55">
              <div className="flex items-center justify-between border-b border-[var(--hairline)] px-4 py-2.5 shrink-0">
                <span className="text-xs font-semibold text-[var(--text-primary)]">画面预览</span>
                <div className="flex items-center gap-2">
                  {showSplitCanvas && currentShot?.video_url && (
                    <div
                      draggable
                      onDragStart={(e) =>
                        startAssetDrag(e, {
                          kind: 'video',
                          projectId,
                          name: `第${currentEp?.episode_number || 1}集_片段${currentShot.order_index}`,
                          mediaUrl: currentShot.video_url!,
                        })
                      }
                      onDragEnd={endAssetDrag}
                      title="按住拖到右侧画布，可在画布内抽帧或做参考"
                      className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent-soft)] px-2 py-0.5 text-[10.5px] font-semibold text-[var(--accent-text)] cursor-grab active:cursor-grabbing"
                    >
                      <ArrowLeftRight className="h-3 w-3" /> 拖视频到画布
                    </div>
                  )}
                  <label className="inline-flex items-center gap-1.5 text-[11px] text-[var(--text-secondary)] cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={autoChainPlay}
                      onChange={(e) => setAutoChainPlay(e.target.checked)}
                      className="rounded accent-[var(--accent)]"
                    />
                    连播
                  </label>
                </div>
              </div>

              <div className="flex flex-1 min-h-0 flex-col p-3.5 gap-3 overflow-hidden">
                <div
                  className="relative flex flex-1 min-h-0 w-full items-center justify-center overflow-hidden rounded-2xl"
                  style={{ backgroundColor: 'var(--bg-media)', boxShadow: 'var(--shadow-card)' }}
                >
                  {currentShot?.video_url ? (
                    <video
                      ref={videoRef}
                      key={currentShot.video_url}
                      src={currentShot.video_url}
                      controls
                      playsInline
                      preload="auto"
                      style={{ transform: 'translateZ(0)' }}
                      onEnded={() => {
                        if (!autoChainPlay || !currentShot) return
                        const idx = shots.findIndex((s) => s.id === currentShot.id)
                        if (idx >= 0 && idx + 1 < shots.length) {
                          handleSelectShot(shots[idx + 1].id)
                        }
                      }}
                      className={`h-full w-full bg-black object-contain transition ${
                        isShotGenerating(currentShot) ? 'opacity-40' : ''
                      }`}
                    />
                  ) : !isShotGenerating(currentShot) ? (
                    <div className="text-center text-xs text-[var(--text-muted)] space-y-1.5">
                      <Film className="mx-auto h-8 w-8 opacity-35" />
                      <div>暂无视频画面</div>
                    </div>
                  ) : null}

                  {isShotGenerating(currentShot) && (
                    <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-3 bg-black/35 backdrop-blur-[3px] px-4 text-center">
                      <div
                        className="flex h-12 w-12 items-center justify-center rounded-2xl shadow-lg"
                        style={{ backgroundColor: 'var(--bg-elevated)' }}
                      >
                        <Loader2 className="h-6 w-6 animate-spin text-[var(--accent)]" />
                      </div>
                      <div className="rounded-full bg-black/65 px-3.5 py-1 text-xs font-medium text-white backdrop-blur-md">
                        {currentShot && activeTaskByShotId.get(currentShot.id)?.status === 'queued'
                          ? '视频排队生成中...'
                          : '视频正在生成中...'}
                      </div>
                      <span className="text-[11px] text-white/80">
                        完成后将自动载入最新成片
                      </span>
                    </div>
                  )}
                </div>

                {currentShot && (
                  <div className="grid grid-cols-2 gap-2 shrink-0">
                    <button
                      disabled={!currentShot.video_url}
                      onClick={handleOpenFrameLabeler}
                      className="studio-btn w-full py-2 text-xs font-medium"
                      title="截取当前画面帧并离线自动识别标人"
                    >
                      <Camera className="h-3.5 w-3.5 text-[var(--accent)]" /> 截帧自动标人
                    </button>
                    <button
                      disabled={!currentShot.video_url}
                      onClick={() => {
                        videoRef.current?.pause()
                        setShowVoiceExtractModal(true)
                      }}
                      className="studio-btn w-full py-2 text-xs font-medium"
                      title="裁剪当前视频指定片段的人声，支持下载或直接绑定给本集人物作为音色参考"
                    >
                      <Mic className="h-3.5 w-3.5 text-[var(--success)]" /> 提取人物音色
                    </button>
                  </div>
                )}

                {currentVideoVersions.length > 0 && currentShot && (
                  <div className="shrink-0 space-y-1.5">
                    <div className="flex items-center justify-between text-[11px] text-[var(--text-secondary)]">
                      <span>抽卡版本 · {currentVideoVersions.length}</span>
                      <div className="flex items-center gap-2.5">
                        {activeVideoVersion && (
                          <button
                            type="button"
                            onClick={() => setInspectingVersion(activeVideoVersion)}
                            className="inline-flex items-center gap-1 font-medium text-[var(--text-secondary)] hover:text-[var(--accent-text)] transition"
                            title="查看当前成片生成时使用的完整提示词"
                          >
                            <Eye className="h-3 w-3" /> 查看提示词
                          </button>
                        )}
                        {currentShot.video_url && (
                          <>
                            <a
                              href={currentShot.video_url}
                              download={`${
                                activeVideoVersion?.label ||
                                `${currentEp?.episode_number || 1}-${currentShot.order_index}`
                              }.mp4`}
                              className="font-medium text-[var(--accent-text)] hover:underline"
                              title="下载原始分辨率原片 MP4"
                            >
                              下载原片
                            </a>
                            <button
                              type="button"
                              disabled={compressingVideo}
                              onClick={async () => {
                                if (!projectId || !currentShot || compressingVideo) return
                                setCompressingVideo(true)
                                try {
                                  const res = await api.compressShotVideo(
                                    projectId,
                                    currentShot.id,
                                    activeVideoVersion?.id || null,
                                    480,
                                  )
                                  const a = document.createElement('a')
                                  a.href = res.video_url
                                  a.download = res.filename
                                  document.body.appendChild(a)
                                  a.click()
                                  a.remove()
                                  notify(
                                    `已下载 480P 压缩版「${res.filename}」（${res.original_mb}MB → ${res.compressed_mb}MB，体积缩小 ${res.saved_pct}%）`,
                                    'success',
                                  )
                                } catch (e: any) {
                                  notify(e.message || '压缩下载失败', 'error')
                                } finally {
                                  setCompressingVideo(false)
                                }
                              }}
                              className="inline-flex items-center gap-1 font-medium text-emerald-600 dark:text-emerald-400 hover:underline disabled:opacity-50 cursor-pointer"
                              title="压缩为 480P 轻量 MP4（体积大幅缩小），方便快速上传给 Gemini / AI Studio 参考"
                            >
                              {compressingVideo ? (
                                <>
                                  <Loader2 className="h-3 w-3 animate-spin" /> 压缩中...
                                </>
                              ) : (
                                '480P压缩下载'
                              )}
                            </button>
                          </>
                        )}
                      </div>
                    </div>
                    <div className="max-h-24 overflow-y-auto space-y-1 pr-0.5">
                      {currentVideoVersions.map((v) => {
                        const verModelName = getVersionModelShortName(v.model_id)
                        return (
                          <div
                            key={v.id}
                            onClick={async () => {
                              if (!projectId) return
                              const updated = await api.selectShotVersion(
                                projectId,
                                currentShot.id,
                                v.id,
                              )
                              setShots((p) => p.map((s) => (s.id === updated.id ? updated : s)))
                              const matchedKey = resolveCatalogModelKey(v.model_id)
                              const nextModel = matchedKey || draftVideoModel
                              const nextRes = v.resolution || draftRes
                              const nextDur = v.duration
                                ? Math.min(30, Math.max(4, v.duration))
                                : draftDuration
                              if (matchedKey) setDraftVideoModel(matchedKey)
                              if (v.resolution) setDraftRes(v.resolution)
                              if (v.duration) setDraftDuration(nextDur)
                              savedSnapshotRef.current = JSON.stringify({
                                id: currentShot.id,
                                scene_title: draftSceneTitle,
                                prompt: draftPrompt,
                                resolution: nextRes,
                                duration: nextDur,
                                video_model_id: nextModel,
                              })
                              notify(
                                verModelName
                                  ? `已切换：${v.label}（${verModelName}）`
                                  : `已切换：${v.label}`,
                                'success',
                              )
                            }}
                            className={`row-item flex w-full cursor-pointer items-center justify-between gap-2 px-3 py-1.5 text-left text-xs ${
                              v.is_selected
                                ? 'bg-[var(--success-soft)] text-[var(--success)] font-medium'
                                : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                            }`}
                          >
                            <div className="flex min-w-0 items-center gap-1.5">
                              <span className="truncate shrink-0">{v.label}</span>
                              {verModelName && (
                                <span
                                  className="truncate rounded bg-black/5 dark:bg-white/10 px-1.5 py-0.5 text-[9.5px] font-normal text-[var(--text-muted)]"
                                  title={`生成模型：${verModelName}`}
                                >
                                  {verModelName}
                                </span>
                              )}
                            </div>
                            <div className="flex shrink-0 items-center gap-1.5">
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation()
                                  setInspectingVersion(v)
                                }}
                                className="rounded-md px-1.5 py-0.5 text-[10px] text-[var(--text-muted)] hover:bg-[var(--bg-surface)] hover:text-[var(--accent-text)] transition"
                                title="查看该版本当时使用的提示词"
                              >
                                提示词
                              </button>
                              <span className="text-[10px]">
                                {v.resolution} {v.is_selected ? '✓' : ''}
                              </span>
                              <button
                                type="button"
                                onClick={async (e) => {
                                  e.stopPropagation()
                                  if (!projectId || !currentShot) return
                                  const ok = await confirmDelete({
                                    title: '删除视频版本',
                                    message: `确定永久删除版本「${v.label}」吗？\n删除后会同步清理对应的本地视频文件，不可恢复。`,
                                    confirmLabel: '确认删除',
                                  })
                                  if (!ok) return
                                  try {
                                    const updated = await api.deleteShotVersion(
                                      projectId,
                                      currentShot.id,
                                      v.id,
                                    )
                                    setShots((p) =>
                                      p.map((s) => (s.id === updated.id ? updated : s)),
                                    )
                                    notify(`已删除版本：${v.label}`, 'success')
                                  } catch (err: any) {
                                    notify(err?.message || '删除版本失败', 'error')
                                  }
                                }}
                                className="rounded-md p-0.5 text-[var(--text-muted)] hover:bg-[var(--danger-soft)] hover:text-[var(--danger)] transition cursor-pointer"
                                title="删除该视频版本并释放硬盘空间"
                              >
                                <Trash2 className="h-3 w-3" />
                              </button>
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  </div>
                )}
              </div>
            </aside>
          </div>

          {/* Bottom Shot Timeline Strip */}
          <div className="bg-[var(--bg-surface)] flex h-40 shrink-0 flex-col border-t border-[var(--hairline)]">
            <div className="flex items-center justify-between border-b border-[var(--hairline)] px-5 py-2">
              <div className="flex items-center gap-1.5 overflow-x-auto">
                <button
                  onClick={() => setSceneFilter('all')}
                  className={`shrink-0 rounded-lg px-2.5 py-1 text-[11px] font-medium transition ${
                    sceneFilter === 'all'
                      ? 'bg-[var(--accent)] text-white'
                      : 'bg-[var(--bg-subtle)] text-[var(--text-secondary)]'
                  }`}
                >
                  全部 {shots.length} 镜 · {totalEpSec}s
                </button>
                {sceneGroups.map(([title, count]) => (
                  <button
                    key={title}
                    onClick={() => {
                      setSceneFilter(title)
                      const firstInScene = shots.find((s) => s.scene_title === title)
                      if (firstInScene) {
                        handleSelectShot(firstInScene.id)
                      }
                    }}
                    className={`shrink-0 rounded-lg px-2.5 py-1 text-[11px] transition ${
                      sceneFilter === title
                        ? 'bg-[var(--accent-soft)] text-[var(--accent-text)] font-medium'
                        : 'bg-[var(--bg-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    {title} ({count})
                  </button>
                ))}
              </div>

              <div className="flex items-center gap-2 shrink-0 pl-3">
                {deletedShots.length > 0 && (
                  <button
                    onClick={() => setShowTrashModal(true)}
                    className="studio-btn text-[11px] py-1 px-2.5"
                  >
                    <History className="h-3 w-3" /> 找回 ({deletedShots.length})
                  </button>
                )}

                {multiSelectMode ? (
                  <>
                    <button
                      onClick={() => setSelectedBatchIds(shots.map((s) => s.id))}
                      className="studio-btn text-[11px] py-1 px-2.5"
                    >
                      全选
                    </button>
                    <button
                      onClick={handleBatchGenerate}
                      disabled={selectedBatchIds.length === 0}
                      className="studio-btn-primary text-[11px] py-1 px-2.5"
                    >
                      批量生成 ({selectedBatchIds.length})
                    </button>
                    <button
                      onClick={() => {
                        setMultiSelectMode(false)
                        setSelectedBatchIds([])
                      }}
                      className="studio-btn text-[11px] py-1 px-2.5"
                    >
                      取消
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      onClick={() => {
                        flushPendingSave(false)
                        setShowBatchScheduleModal(true)
                      }}
                      className={`studio-btn text-[11px] py-1 px-2.5 ${
                        pendingSchedulesCount > 0
                          ? 'bg-[var(--accent-soft)] text-[var(--accent-text)]'
                          : ''
                      }`}
                      title="批量定时生成分镜视频"
                    >
                      <Clock className="h-3 w-3 text-[var(--accent)]" />
                      批量定时{pendingSchedulesCount > 0 ? ` (${pendingSchedulesCount})` : ''}
                    </button>
                    <button
                      onClick={() => setMultiSelectMode(true)}
                      className="studio-btn text-[11px] py-1 px-2.5"
                    >
                      <CheckSquare className="h-3 w-3 text-[var(--accent)]" /> 批量生成
                    </button>
                  </>
                )}
              </div>
            </div>

            <div className="flex flex-1 items-center gap-2 overflow-x-auto px-5 py-2.5">
              <button
                onClick={() =>
                  handleAddShot(
                    sceneFilter === 'all' ? 1 : shots.length + 1,
                    sceneFilter === 'all' ? undefined : sceneFilter,
                  )
                }
                className="studio-btn h-24 w-10 shrink-0 p-0"
                title={
                  sceneFilter === 'all' ? '在开头插入分镜' : `在「${sceneFilter}」新建分镜`
                }
              >
                <Plus className="h-4 w-4" />
              </button>

              {filteredTimelineShots.length === 0 && sceneFilter !== 'all' && (
                <button
                  type="button"
                  onClick={() => handleAddShot(shots.length + 1, sceneFilter)}
                  className="flex h-24 shrink-0 items-center gap-1.5 rounded-xl border border-dashed border-[var(--hairline-strong)] px-4 text-xs text-[var(--text-secondary)] hover:border-[var(--accent)] hover:text-[var(--accent-text)] transition"
                >
                  <Plus className="h-3.5 w-3.5" /> 在「{sceneFilter}」新建第 1 条分镜
                </button>
              )}

              {filteredTimelineShots.map((s) => {
                const active = s.id === currentShot?.id
                const batchChecked = selectedBatchIds.includes(s.id)
                const shotGen = isShotGenerating(s)
                return (
                  <div key={s.id} className="flex items-center gap-1.5 shrink-0">
                    <div
                      onClick={() => {
                        if (multiSelectMode) {
                          setSelectedBatchIds((prev) =>
                            batchChecked ? prev.filter((x) => x !== s.id) : [...prev, s.id],
                          )
                        } else {
                          handleSelectShot(s.id)
                        }
                      }}
                      className={`group relative flex h-24 w-36 cursor-pointer flex-col overflow-hidden rounded-xl transition-all duration-150 ${
                        active && !multiSelectMode
                          ? 'border-2 border-[var(--accent)] -translate-y-0.5 bg-[var(--bg-surface)] z-10'
                          : batchChecked
                            ? 'border-2 border-[var(--success)] bg-[var(--success-soft)]'
                            : 'border border-transparent opacity-80 hover:opacity-100 bg-[var(--bg-surface)] hover:bg-[var(--bg-hover)]'
                      }`}
                      style={{
                        boxShadow:
                          active && !multiSelectMode
                            ? '0 0 0 3px var(--accent-soft), 0 8px 18px rgba(79, 70, 229, 0.22)'
                            : 'var(--shadow-card)',
                      }}
                    >
                      <div
                        className="relative flex-1 overflow-hidden"
                        style={{ backgroundColor: 'var(--bg-media)' }}
                      >
                        {s.video_url ? (
                          <video
                            src={s.video_url}
                            muted
                            preload="metadata"
                            playsInline
                            disablePictureInPicture
                            className="h-full w-full object-cover pointer-events-none"
                          />
                        ) : !shotGen ? (
                          <div className="flex h-full items-center justify-center text-[10px] text-[var(--text-muted)]">
                            待生成
                          </div>
                        ) : null}
                        {shotGen && (
                          <div className="absolute inset-0 flex flex-col items-center justify-center gap-1 bg-black/45 text-[10px] font-medium text-white backdrop-blur-[1px]">
                            <Loader2 className="h-4 w-4 animate-spin" />
                            <span>生成中...</span>
                          </div>
                        )}
                        <span
                          className={`absolute left-1.5 top-1 rounded-md px-1.5 py-0.5 font-mono text-[10px] ${
                            active && !multiSelectMode
                              ? 'bg-[var(--accent)] text-white font-bold shadow-sm'
                              : 'bg-black/75 text-white'
                          }`}
                        >
                          {active && !multiSelectMode ? `当前 #${s.order_index}` : `#${s.order_index}`}
                        </span>
                        <span className="absolute right-1.5 top-1 rounded-md bg-black/75 px-1.5 py-0.5 text-[10px] text-white/95">
                          {s.duration}s
                        </span>
                        {!multiSelectMode && !shotGen && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation()
                              flushPendingSave(false)
                              setSingleScheduleShot(s)
                            }}
                            className={`absolute bottom-1 left-1.5 inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 font-mono text-[9px] font-semibold shadow-sm transition ${
                              scheduledTimeByShotId.has(s.id)
                                ? 'bg-amber-500/95 text-white hover:bg-amber-600'
                                : 'bg-black/65 text-white/85 opacity-0 hover:bg-[var(--accent)] hover:text-white group-hover:opacity-100'
                            }`}
                            title={
                              scheduledTimeByShotId.has(s.id)
                                ? `已定时于 ${scheduledTimeByShotId.get(s.id)}（点击修改或取消）`
                                : `定时生成片段 #${s.order_index}`
                            }
                          >
                            <Clock className="h-2.5 w-2.5" />
                            {scheduledTimeByShotId.get(s.id) || ''}
                          </button>
                        )}
                        {multiSelectMode && batchChecked && (
                          <span className="absolute bottom-1 right-1 rounded-full bg-[var(--success)] p-0.5 text-white">
                            <Check className="h-3 w-3" />
                          </span>
                        )}
                        {!multiSelectMode && (
                          <button
                            onClick={async (e) => {
                              e.stopPropagation()
                              if (!projectId) return
                              const ok = await confirmDelete({
                                title: `删除片段 #${s.order_index}？`,
                                message: `片段「${s.scene_title}」将移入回收站（可从底部「找回」按钮恢复）。`,
                                confirmLabel: '确认删除',
                              })
                              if (!ok) return
                              await api.deleteShot(projectId, s.id)
                              await loadData()
                              notify(`已删除 #${s.order_index}`, 'info')
                            }}
                            className="absolute bottom-1 right-1 rounded-lg bg-black/65 p-1 text-white/80 opacity-0 transition hover:bg-rose-600 hover:text-white group-hover:opacity-100"
                          >
                            <Trash2 className="h-3 w-3" />
                          </button>
                        )}
                      </div>
                      <div
                        className={`flex items-center justify-between px-2 py-1 text-[10px] ${
                          active && !multiSelectMode
                            ? 'bg-[var(--accent)] text-white font-semibold'
                            : ''
                        }`}
                      >
                        <span
                          className={`truncate ${
                            active && !multiSelectMode ? 'text-white' : 'text-[var(--text-secondary)]'
                          }`}
                        >
                          {s.scene_code}
                        </span>
                        <span
                          style={
                            active && !multiSelectMode
                              ? { color: '#FFFFFF' }
                              : {
                                  color: shotGen
                                    ? 'var(--accent)'
                                    : s.status === 'ready'
                                      ? 'var(--success)'
                                      : 'var(--warning)',
                                }
                          }
                        >
                          {shotGen
                            ? '生成中...'
                            : s.status === 'ready'
                              ? `${s.versions.filter((v) => v.kind !== 'first_frame' && v.kind !== 'last_frame').length}版`
                              : '待出片'}
                        </span>
                      </div>
                    </div>

                    <button
                      onClick={() => handleAddShot(s.order_index + 1)}
                      className="studio-icon-btn h-10 w-6 p-0"
                      title="插入分镜"
                    >
                      <Plus className="h-3.5 w-3.5" />
                    </button>
                  </div>
                )
              })}
            </div>
          </div>
        </div>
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
              episodeId={episodeId}
              episodeNumber={currentEp?.episode_number}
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
          defaultCategory={
            leftTab === 'character' || leftTab === 'scene' || leftTab === 'prop'
              ? leftTab
              : 'material'
          }
          defaultEpisodeNumber={currentEp?.episode_number}
          defaultPrompt={pendingCanvasImport.prompt}
          existingAssets={assets}
          onImported={async () => {
            await loadData()
          }}
          onNotify={notify}
        />
      )}

      {/* Version History Drawer */}
      <Drawer
        open={showVersionDrawer && Boolean(currentShot)}
        onClose={() => setShowVersionDrawer(false)}
        title={`片段 #${currentShot?.order_index || ''} 版本历史`}
        subtitle={`共 ${currentShot?.versions.length || 0} 个历史记录（含各版本生成时提示词）`}
      >
        <div className="space-y-3">
          {(currentShot?.versions || []).map((v) => {
            const expanded = Boolean(expandedVersionPrompts[v.id])
            const verModelName = getVersionModelShortName(v.model_id)
            return (
              <div
                key={v.id}
                className={`card-subtle p-3 space-y-2.5 ${
                  v.is_selected ? 'ring-1 ring-[var(--success)]' : ''
                }`}
              >
                <div className="flex items-center justify-between gap-2 text-xs">
                  <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
                    <span className="font-semibold text-[var(--text-primary)] truncate">
                      {v.label}
                    </span>
                    {verModelName && (
                      <span className="rounded bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--accent-text)]">
                        {verModelName}
                      </span>
                    )}
                    <span className="text-[10px] text-[var(--text-muted)] shrink-0">
                      {v.resolution || ''}
                      {v.duration ? ` · ${v.duration}s` : ''}
                    </span>
                  </div>
                  <button
                    onClick={async () => {
                      if (!projectId || !currentShot) return
                      const updated = await api.selectShotVersion(projectId, currentShot.id, v.id)
                      setShots((p) => p.map((s) => (s.id === updated.id ? updated : s)))
                      const matchedKey = resolveCatalogModelKey(v.model_id)
                      const nextModel = matchedKey || draftVideoModel
                      const nextRes = v.resolution || draftRes
                      const nextDur = v.duration
                        ? Math.min(30, Math.max(4, v.duration))
                        : draftDuration
                      if (matchedKey) setDraftVideoModel(matchedKey)
                      if (v.resolution) setDraftRes(v.resolution)
                      if (v.duration) setDraftDuration(nextDur)
                      savedSnapshotRef.current = JSON.stringify({
                        id: currentShot.id,
                        scene_title: draftSceneTitle,
                        prompt: draftPrompt,
                        resolution: nextRes,
                        duration: nextDur,
                        video_model_id: nextModel,
                      })
                      notify(
                        verModelName
                          ? `已采纳 ${v.label}（${verModelName}）`
                          : `已采纳 ${v.label}`,
                        'success',
                      )
                    }}
                    className="shrink-0 font-medium text-[var(--accent-text)] hover:underline cursor-pointer"
                  >
                    {v.is_selected ? '当前使用' : '切换使用'}
                  </button>
                </div>
                {v.kind === 'first_frame' || v.kind === 'last_frame' ? (
                  <img src={v.media_url} className="max-h-40 rounded-xl object-contain bg-black" />
                ) : (
                  <video
                    src={v.media_url}
                    controls
                    preload="metadata"
                    className="max-h-44 w-full rounded-xl bg-black"
                  />
                )}

                <div className="rounded-xl bg-[var(--bg-surface)]/80 p-2.5 space-y-1.5 border border-[var(--hairline)]">
                  <div className="flex items-center justify-between gap-2 text-[10.5px]">
                    <span className="font-medium text-[var(--text-secondary)]">当时提示词</span>
                    <div className="flex items-center gap-2">
                      {v.prompt && v.prompt.length > 90 && (
                        <button
                          type="button"
                          onClick={() =>
                            setExpandedVersionPrompts((prev) => ({
                              ...prev,
                              [v.id]: !prev[v.id],
                            }))
                          }
                          className="text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                        >
                          {expanded ? '收起' : '展开全文'}
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => copyVersionPromptText(v.prompt)}
                        className="text-[var(--text-muted)] hover:text-[var(--accent-text)]"
                      >
                        复制
                      </button>
                      <button
                        type="button"
                        onClick={() => applyVersionPromptToEditor(v)}
                        className="font-medium text-[var(--accent-text)] hover:underline"
                      >
                        填入编辑框
                      </button>
                    </div>
                  </div>
                  <div
                    className={`whitespace-pre-wrap break-words text-[11.5px] leading-relaxed text-[var(--text-primary)] ${
                      expanded ? 'max-h-72 overflow-y-auto pr-1' : 'line-clamp-4'
                    }`}
                  >
                    {renderReadablePrompt(v.prompt)}
                  </div>
                </div>
              </div>
            )
          })}
        </div>
      </Drawer>

      {/* Single Video Version Prompt Inspector Modal */}
      <Modal
        open={Boolean(inspectingVersion)}
        onClose={() => setInspectingVersion(null)}
        title={`视频提示词 · ${inspectingVersion?.label || ''}`}
        subtitle={
          inspectingVersion
            ? `${inspectingVersion.resolution || '720P'}${inspectingVersion.duration ? ` · ${inspectingVersion.duration}s` : ''}${inspectingVersion.created_at ? ` · ${inspectingVersion.created_at.replace('T', ' ').slice(0, 16)}` : ''}`
            : ''
        }
        maxWidthClass="max-w-2xl"
        footer={
          inspectingVersion ? (
            <div className="flex w-full items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => copyVersionPromptText(inspectingVersion.prompt)}
                className="studio-btn text-xs"
              >
                <Copy className="h-3.5 w-3.5 text-[var(--accent)]" /> 复制提示词
              </button>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => applyVersionPromptToEditor(inspectingVersion)}
                  className="studio-btn text-xs"
                >
                  填入当前编辑框
                </button>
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
          <div className="max-h-[60vh] overflow-y-auto rounded-2xl bg-[var(--bg-subtle)] p-4 whitespace-pre-wrap break-words text-xs leading-7 text-[var(--text-primary)]">
            {renderReadablePrompt(inspectingVersion.prompt)}
          </div>
        )}
      </Modal>

      {/* Dialogue Check & Live Script Sync Modal */}
      {projectId && (
        <DialogueCheckModal
          open={showScriptDrawer && Boolean(currentEp)}
          onClose={() => setShowScriptDrawer(false)}
          projectId={projectId}
          episode={currentEp}
          shot={currentShot}
        />
      )}

      {/* Deleted Shots Restore Modal */}
      <Modal
        open={showTrashModal}
        onClose={() => setShowTrashModal(false)}
        title="已删除分镜"
        subtitle="点击恢复至时间轴"
        maxWidthClass="max-w-md"
      >
        <div className="space-y-1.5">
          {deletedShots.map((s) => (
            <div key={s.id} className="row-item flex items-center justify-between px-3 py-2 text-xs">
              <span className="truncate text-[var(--text-primary)]">
                #{s.order_index} · {s.scene_title}
              </span>
              <button
                onClick={async () => {
                  if (!projectId) return
                  await api.restoreShot(projectId, s.id)
                  await loadData()
                  notify('已恢复分镜', 'success')
                }}
                className="inline-flex items-center gap-1 font-medium text-[var(--accent-text)] hover:underline"
              >
                <RotateCcw className="h-3.5 w-3.5" /> 恢复
              </button>
            </div>
          ))}
        </div>
      </Modal>

      {currentShot && projectId && (
        <FrameLabelerModal
          open={showLabelerModal}
          onClose={() => setShowLabelerModal(false)}
          frameDataUrl={labelerFrameUrl}
          timestampSec={labelerTimestamp}
          fps={labelerFps}
          videoDuration={labelerVideoDur}
          seekingFrame={labelerSeeking}
          onSeekFrame={handleSeekLabelerFrame}
          shotOrderIndex={currentShot.order_index}
          shotPrompt={draftPrompt}
          episodeNumber={currentEp?.episode_number}
          characters={assets.filter((a) => a.category === 'character')}
          onSave={async (payload) => {
            const res = await api.saveLabeledFrame(projectId, currentShot.id, payload)
            await loadData()
            setLeftTab('material')
            notify(
              res.applied_to_next_shot_id
                ? '高清标人图已存入「截帧」分区，并挂入下一镜参考！'
                : '高清标人图已存入「截帧」分区',
              'success',
            )
          }}
        />
      )}

      {currentShot && currentShot.video_url && projectId && (
        <VoiceExtractModal
          open={showVoiceExtractModal}
          onClose={() => setShowVoiceExtractModal(false)}
          projectId={projectId}
          shotId={currentShot.id}
          shotOrderIndex={currentShot.order_index}
          videoUrl={currentShot.video_url}
          episodeNumber={currentEp?.episode_number}
          characters={assets.filter((a) => a.category === 'character')}
          onBound={loadData}
          onNotify={notify}
        />
      )}

      {currentEp && projectId && (
        <SingleShotScheduleModal
          open={Boolean(singleScheduleShot)}
          onClose={() => setSingleScheduleShot(null)}
          projectId={projectId}
          episodeId={currentEp.id}
          shot={singleScheduleShot}
          videoCatalog={videoCatalog}
          defaultModelKey={draftVideoModel}
          defaultRes={draftRes}
          excludedVoiceIds={singleScheduleShot?.id === currentShot?.id ? excludedVoiceIds : []}
          schedules={schedules}
          onChanged={loadSchedules}
          onNotify={notify}
        />
      )}

      {currentEp && projectId && (
        <BatchScheduleModal
          open={showBatchScheduleModal}
          onClose={() => setShowBatchScheduleModal(false)}
          projectId={projectId}
          episodeId={currentEp.id}
          shots={shots}
          videoCatalog={videoCatalog}
          defaultModelKey={draftVideoModel}
          defaultRes={draftRes}
          schedules={schedules}
          onChanged={loadSchedules}
          onNotify={notify}
        />
      )}

      {(() => {
        const previewAsset = voicePreviewAssetId
          ? assets.find((x) => x.id === voicePreviewAssetId) || null
          : null
        const sampleUrl = previewAsset?.voice_config?.sample_audio_url || ''
        return (
          <Modal
            open={Boolean(previewAsset && sampleUrl)}
            onClose={() => setVoicePreviewAssetId(null)}
            title="音色预览"
            maxWidthClass="max-w-md"
            footer={
              previewAsset ? (
                <div className="flex items-center justify-between w-full gap-2">
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={voiceBusy}
                      onClick={() => {
                        if (previewAsset.category === 'character') {
                          setVoicePreviewAssetId(null)
                          setVoiceBindAsset(previewAsset)
                        } else {
                          voiceReplaceInputRef.current?.click()
                        }
                      }}
                      className="studio-btn text-xs"
                    >
                      <Upload className="h-3.5 w-3.5" /> 替换音频
                    </button>
                    <button
                      type="button"
                      disabled={voiceBusy}
                      onClick={async () => {
                        if (!projectId || !previewAsset) return
                        const isAudio = previewAsset.category === 'audio'
                        const ok = await confirmDelete({
                          title: isAudio
                            ? `删除音频「${previewAsset.name}」？`
                            : `删除「${previewAsset.name}」的绑定音色？`,
                          message: isAudio
                            ? '删除后该独立参考音频将从音频分区永久移除。'
                            : '删除后该角色及换装形态绑定的参考音色将被清除。',
                          confirmLabel: isAudio ? '确认删除音频' : '确认删除音色',
                        })
                        if (!ok) return
                        setVoiceBusy(true)
                        try {
                          if (isAudio) {
                            await api.deleteAsset(projectId, previewAsset.id)
                          } else {
                            await api.deleteVoiceSample(projectId, previewAsset.id, true)
                          }
                          await loadData()
                          setVoicePreviewAssetId(null)
                          notify(isAudio ? `已删除音频「${previewAsset.name}」` : `已删除「${previewAsset.name}」的音色`, 'info')
                        } catch (err: any) {
                          notify(err.message || '删除失败', 'error')
                        } finally {
                          setVoiceBusy(false)
                        }
                      }}
                      className="studio-btn text-xs text-[var(--danger)] hover:bg-[var(--danger-soft)]"
                    >
                      <Trash2 className="h-3.5 w-3.5" /> {previewAsset.category === 'audio' ? '删除音频' : '删除音色'}
                    </button>
                  </div>
                  <button
                    type="button"
                    onClick={() => setVoicePreviewAssetId(null)}
                    className="studio-btn-primary text-xs px-4"
                  >
                    完成
                  </button>
                </div>
              ) : null
            }
          >
            {previewAsset && sampleUrl && (
              <div className="space-y-4">
                <div className="flex items-center gap-3">
                  <div
                    className="h-12 w-12 shrink-0 overflow-hidden rounded-xl flex items-center justify-center"
                    style={{ backgroundColor: 'var(--bg-media)' }}
                  >
                    {previewAsset.image_url ? (
                      <img
                        src={previewAsset.image_url}
                        alt={previewAsset.name}
                        className="h-full w-full object-cover"
                      />
                    ) : (
                      <Volume2 className="h-5 w-5 text-[var(--success)]" />
                    )}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm font-semibold text-[var(--text-primary)]">
                      {previewAsset.name}
                    </div>
                    <div className="truncate text-xs text-[var(--text-secondary)] inline-flex items-center gap-1 mt-0.5">
                      <Volume2 className="h-3.5 w-3.5 text-[var(--success)] shrink-0" />
                      {previewAsset.voice_config?.name || `${previewAsset.name}·原声音色`}
                    </div>
                  </div>
                </div>

                <audio
                  key={sampleUrl}
                  controls
                  autoPlay
                  src={sampleUrl}
                  className="h-10 w-full"
                />

                <input
                  ref={voiceReplaceInputRef}
                  type="file"
                  accept="audio/*"
                  className="hidden"
                  onChange={async (e) => {
                    const file = e.target.files?.[0]
                    e.target.value = ''
                    if (!file || !projectId || !previewAsset) return
                    setVoiceBusy(true)
                    try {
                      const fd = new FormData()
                      fd.append('file', file)
                      fd.append(
                        'voice_name',
                        previewAsset.voice_config?.name || `${previewAsset.name}·原声音色`,
                      )
                      fd.append('sync_all_variants', 'true')
                      await api.uploadVoiceSample(projectId, previewAsset.id, fd)
                      await loadData()
                      notify(`已替换「${previewAsset.name}」的音色音频`, 'success')
                    } catch (err: any) {
                      notify(err.message || '替换音色失败', 'error')
                    } finally {
                      setVoiceBusy(false)
                    }
                  }}
                />
              </div>
            )}
          </Modal>
        )
      })()}

      {currentEp && projectId && (
        <ExportModal
          open={showExportModal}
          onClose={() => setShowExportModal(false)}
          projectId={projectId}
          projectName={project?.name || ''}
          episode={currentEp}
          shots={shots}
        />
      )}

      {currentEp && projectId && (
        <SlateContinuityModal
          open={showSlateModal}
          onClose={() => setShowSlateModal(false)}
          projectId={projectId}
          project={project}
          episode={currentEp}
          shots={shots}
          currentShot={currentShot}
          materialAssets={materialAssets}
          onImported={async (savedShot) => {
            await loadData()
            setSelectedShotId(savedShot.id)
            const upgradedPrompt = upgradeLegacyPromptTokens(
              savedShot.prompt,
              savedShot.bound_assets,
            )
            const nextDur = Math.min(30, Math.max(4, savedShot.duration || 15))
            const nextRes = savedShot.resolution || draftRes || '720P'
            setDraftShotId(savedShot.id)
            setDraftSceneTitle(savedShot.scene_title)
            setDraftPrompt(upgradedPrompt)
            setDraftDuration(nextDur)
            setDraftRes(nextRes)
            savedSnapshotRef.current = JSON.stringify({
              id: savedShot.id,
              scene_title: savedShot.scene_title,
              prompt: upgradedPrompt,
              resolution: nextRes,
              duration: nextDur,
              video_model_id: draftVideoModel,
            })
            pendingPayloadRef.current = null
            setAutoSaveState('idle')
          }}
        />
      )}

      <Drawer
        open={showLedgerDrawer}
        onClose={() => setShowLedgerDrawer(false)}
        title={`接戏账本 · 片段 ${currentShot?.order_index || ''}${currentSlateCode ? ` (${currentSlateCode})` : ''}`}
        subtitle="已从视频提示词中自动裁掉，仅供下镜接戏核对或喂回 Gemini 续镜"
      >
        <div className="space-y-3">
          <div className="flex justify-end">
            <button
              type="button"
              onClick={async () => {
                if (!currentContinuityLedger) return
                await navigator.clipboard.writeText(currentContinuityLedger)
                notify('已复制本镜接戏账本', 'success')
              }}
              className="studio-btn text-xs"
            >
              <Copy className="h-3.5 w-3.5 text-[var(--accent)]" /> 复制账本
            </button>
          </div>
          <pre className="whitespace-pre-wrap rounded-2xl bg-[var(--bg-subtle)] p-4 font-mono text-xs leading-7 text-[var(--text-primary)]">
            {currentContinuityLedger || '暂无接戏账本'}
          </pre>
        </div>
      </Drawer>

      {projectId && (
        <QuickAddAssetModal
          open={showQuickAddAssetModal}
          onClose={() => setShowQuickAddAssetModal(false)}
          projectId={projectId}
          dockLeftPct={showSplitCanvas && !canvasMaximized ? splitLeftPct : null}
          episodeNumber={currentEp?.episode_number ?? null}
          allEpisodeNumbers={episodes.map((e) => e.episode_number)}
          sceneCode={(() => {
            const pickCode = (text?: string | null) =>
              (text || '').trim().match(/(\d{1,3}-\d{1,3})/)?.[1] || ''
            if (sceneFilter !== 'all') {
              const fromFilter = pickCode(sceneFilter)
              if (fromFilter) return fromFilter
            }
            const fromShot = pickCode(currentShot?.scene_title)
            if (fromShot) return fromShot
            if (scriptScenes[0]?.code) return scriptScenes[0].code
            return `${currentEp?.episode_number || 1}-1`
          })()}
          defaultCategory={leftTab}
          defaultResolution={project?.image_resolution || '2K'}
          assets={assets}
          onSuccess={async (targetCategory) => {
            setLeftTab(targetCategory)
            await loadData()
          }}
        />
      )}

      {projectId && editingAssetId && (
        <AssetsPage
          modalProjectId={projectId}
          modalAssetId={editingAssetId}
          modalDockLeftPct={showSplitCanvas && !canvasMaximized ? splitLeftPct : null}
          onModalClose={() => {
            setEditingAssetId(null)
            loadData()
          }}
          onModalAssetsChanged={() => {
            loadData()
          }}
        />
      )}

      {projectId && (
        <QuickAddAssetModal
          open={Boolean(replacingAsset)}
          onClose={() => setReplacingAsset(null)}
          projectId={projectId}
          dockLeftPct={showSplitCanvas && !canvasMaximized ? splitLeftPct : null}
          replaceAsset={replacingAsset}
          defaultCategory={(replacingAsset?.category as WorkbenchAssetCategory) || leftTab}
          defaultResolution={project?.image_resolution || '2K'}
          assets={assets}
          onSuccess={async () => {
            await loadData()
          }}
        />
      )}

      {projectId && (
        <VoiceBindModal
          open={Boolean(voiceBindAsset)}
          asset={voiceBindAsset}
          assets={assets}
          projectId={projectId}
          onClose={() => setVoiceBindAsset(null)}
          onSaved={loadData}
        />
      )}

      <ImageLightboxModal
        open={Boolean(lightbox)}
        src={lightbox?.src || null}
        title={lightbox?.title}
        onClose={() => setLightbox(null)}
      />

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
          <div className="text-[11px] text-[var(--text-muted)]">完整名称（修改后将同步更新至资产库与引用标签）</div>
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
    </AppLayout>
  )
}
