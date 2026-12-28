import {
  ArrowLeftRight,
  Camera,
  Copy,
  Download,
  Film,
  FolderOpen,
  Image as ImageIcon,
  Layers,
  Loader2,
  Maximize2,
  Minimize2,
  Pencil,
  Plus,
  Redo2,
  RotateCcw,
  Search,
  Sparkles,
  Trash2,
  Undo2,
  Upload,
  Video,
  Volume2,
  VolumeX,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react'
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api } from '../api/client'
import { useStudio } from '../context/StudioContext'
import type {
  Asset,
  CanvasBrowseAsset,
  CanvasDoc,
  CanvasEdge,
  CanvasNode,
  CanvasViewport,
  CatalogModelItem,
} from '../types'
import {
  endCanvasNodeDrag,
  isAssetDragEvent,
  readAssetDragPayload,
  startCanvasNodeDrag,
} from '../utils/canvasDrag'
import { extractClipboardImageFiles } from '../utils/clipboardImage'
import {
  getLastImageModelKey,
  getLastVideoModelKey,
  resolvePreferredCatalogKey,
  setLastImageModelKey,
  setLastVideoModelKey,
} from '../utils/modelPreferences'
import { AssetImageEditorModal } from './AssetImageEditorModal'
import { ImageLightboxModal } from './ImageLightboxModal'

interface InfiniteCanvasStudioProps {
  canvasId?: string
  scope?: 'global' | 'project' | 'episode'
  projectId?: string
  episodeId?: string
  episodeNumber?: number
  projectAssets?: Asset[]
  isSplit?: boolean
  isMaximized?: boolean
  onToggleMaximize?: () => void
  onClose?: () => void
  onCanvasUpdated?: (doc: CanvasDoc) => void
  onRequestImportToLeft?: (node: CanvasNode) => void
}

interface Snapshot {
  nodes: CanvasNode[]
  edges: CanvasEdge[]
}

const CAT_OPTIONS: Array<{ key: string; label: string }> = [
  { key: 'all', label: '全部' },
  { key: 'character', label: '人物' },
  { key: 'scene', label: '场景' },
  { key: 'prop', label: '道具' },
  { key: 'material', label: '截帧' },
]

function makeId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`
}

function getFileExtFromUrl(url?: string): string {
  if (!url) return '.png'
  const clean = url.split('?')[0].split('#')[0]
  const m = clean.match(/\.(png|jpe?g|webp|gif|bmp|mp4|mov|webm)$/i)
  if (!m) return '.png'
  return `.${m[1].toLowerCase().replace('jpeg', 'jpg')}`
}

export function InfiniteCanvasStudio({
  canvasId,
  scope = 'global',
  projectId,
  episodeId,
  episodeNumber,
  projectAssets = [],
  isSplit = false,
  isMaximized = false,
  onToggleMaximize,
  onClose,
  onCanvasUpdated,
  onRequestImportToLeft,
}: InfiniteCanvasStudioProps) {
  const { notify, refreshTasks, taskVersion, assetSyncVersion } = useStudio()

  const [doc, setDoc] = useState<CanvasDoc | null>(null)
  const [loading, setLoading] = useState(true)
  const [nodes, setNodes] = useState<CanvasNode[]>([])
  const [edges, setEdges] = useState<CanvasEdge[]>([])
  const [viewport, setViewport] = useState<CanvasViewport>({ x: 80, y: 60, zoom: 0.9 })
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null)
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved'>('idle')

  // History for Undo/Redo
  const historyRef = useRef<Snapshot[]>([{ nodes: [], edges: [] }])
  const historyIdxRef = useRef<number>(0)
  const [historyMeta, setHistoryMeta] = useState({ canUndo: false, canRedo: false })

  // Model catalogs
  const [imageCatalog, setImageCatalog] = useState<CatalogModelItem[]>([])
  const [videoCatalog, setVideoCatalog] = useState<CatalogModelItem[]>([])

  // Asset Browser Drawer inside Canvas
  const [showAssetDrawer, setShowAssetDrawer] = useState<boolean>(!isSplit)
  const [browseProjectId, setBrowseProjectId] = useState<string>(projectId || 'all')
  const [browseEpisodeMode, setBrowseEpisodeMode] = useState<'current' | 'all' | string>(
    episodeNumber ? 'current' : 'all',
  )
  const [browseCategory, setBrowseCategory] = useState<string>('all')
  const [browseSearch, setBrowseSearch] = useState<string>('')
  const [browseLoading, setBrowseLoading] = useState<boolean>(false)
  const [browseProjects, setBrowseProjects] = useState<
    Array<{ id: string; name: string; style_name: string; video_ratio: string }>
  >([])
  const [browseEpisodes, setBrowseEpisodes] = useState<
    Array<{ id: string; episode_number: number; title: string }>
  >([])
  const [browseAssets, setBrowseAssets] = useState<CanvasBrowseAsset[]>([])

  // Interactions & overlays
  const stageRef = useRef<HTMLDivElement | null>(null)
  const uploadInputRef = useRef<HTMLInputElement | null>(null)
  const videoElsRef = useRef<Map<string, HTMLVideoElement>>(new Map())
  const [spacePressed, setSpacePressed] = useState(false)
  const [isPanning, setIsPanning] = useState(false)
  const [canvasDragOver, setCanvasDragOver] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [submittingNodeIds, setSubmittingNodeIds] = useState<string[]>([])
  const [extractingVideoId, setExtractingVideoId] = useState<string | null>(null)
  const [compressingVideoId, setCompressingVideoId] = useState<string | null>(null)

  // Live connection wire state
  const [wireDraft, setWireDraft] = useState<{
    sourceId: string
    x1: number
    y1: number
    x2: number
    y2: number
  } | null>(null)

  // Quick spawn popover on empty canvas double-click or wire-drop on empty space
  const [quickSpawn, setQuickSpawn] = useState<{
    screenX: number
    screenY: number
    worldX: number
    worldY: number
    fromSourceId?: string
  } | null>(null)

  // Lightbox & inline image editor
  const [lightbox, setLightbox] = useState<{ src: string; title: string } | null>(null)
  const [editingNode, setEditingNode] = useState<CanvasNode | null>(null)

  // Mutable refs for 60fps pointer drags & debounced auto-save
  const nodesRef = useRef<CanvasNode[]>(nodes)
  const edgesRef = useRef<CanvasEdge[]>(edges)
  const viewportRef = useRef<CanvasViewport>(viewport)
  nodesRef.current = nodes
  edgesRef.current = edges
  viewportRef.current = viewport

  const saveTimerRef = useRef<number | null>(null)
  const docIdRef = useRef<string | null>(null)
  docIdRef.current = doc?.id || null

  const panDragRef = useRef<{
    active: boolean
    startClientX: number
    startClientY: number
    origX: number
    origY: number
  }>({ active: false, startClientX: 0, startClientY: 0, origX: 0, origY: 0 })

  const nodeDragRef = useRef<{
    nodeId: string | null
    startClientX: number
    startClientY: number
    origX: number
    origY: number
    moved: boolean
  }>({ nodeId: null, startClientX: 0, startClientY: 0, origX: 0, origY: 0, moved: false })

  const syncHistoryMeta = useCallback(() => {
    setHistoryMeta({
      canUndo: historyIdxRef.current > 0,
      canRedo: historyIdxRef.current < historyRef.current.length - 1,
    })
  }, [])

  const scheduleSave = useCallback(
    (nextNodes?: CanvasNode[], nextEdges?: CanvasEdge[], nextVp?: CanvasViewport) => {
      const cid = docIdRef.current
      if (!cid) return
      const payloadNodes = nextNodes ?? nodesRef.current
      const payloadEdges = nextEdges ?? edgesRef.current
      const payloadVp = nextVp ?? viewportRef.current
      if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current)
      setSaveState('saving')
      saveTimerRef.current = window.setTimeout(() => {
        saveTimerRef.current = null
        api
          .updateCanvas(cid, {
            nodes: payloadNodes,
            edges: payloadEdges,
            viewport: payloadVp,
          })
          .then((saved) => {
            setDoc(saved)
            setSaveState('saved')
            onCanvasUpdated?.(saved)
          })
          .catch(() => setSaveState('idle'))
      }, 550)
    },
    [onCanvasUpdated],
  )

  const commitGraph = useCallback(
    (nextNodes: CanvasNode[], nextEdges: CanvasEdge[], pushHistory = true) => {
      setNodes(nextNodes)
      setEdges(nextEdges)
      nodesRef.current = nextNodes
      edgesRef.current = nextEdges
      if (pushHistory) {
        const sliced = historyRef.current.slice(0, historyIdxRef.current + 1)
        sliced.push({
          nodes: nextNodes.map((n) => ({ ...n })),
          edges: nextEdges.map((e) => ({ ...e })),
        })
        if (sliced.length > 60) sliced.shift()
        historyRef.current = sliced
        historyIdxRef.current = sliced.length - 1
        syncHistoryMeta()
      }
      scheduleSave(nextNodes, nextEdges, viewportRef.current)
    },
    [scheduleSave, syncHistoryMeta],
  )

  const handleUndo = useCallback(() => {
    if (historyIdxRef.current <= 0) return
    historyIdxRef.current -= 1
    const snap = historyRef.current[historyIdxRef.current]
    setNodes(snap.nodes)
    setEdges(snap.edges)
    nodesRef.current = snap.nodes
    edgesRef.current = snap.edges
    syncHistoryMeta()
    scheduleSave(snap.nodes, snap.edges, viewportRef.current)
  }, [scheduleSave, syncHistoryMeta])

  const handleRedo = useCallback(() => {
    if (historyIdxRef.current >= historyRef.current.length - 1) return
    historyIdxRef.current += 1
    const snap = historyRef.current[historyIdxRef.current]
    setNodes(snap.nodes)
    setEdges(snap.edges)
    nodesRef.current = snap.nodes
    edgesRef.current = snap.edges
    syncHistoryMeta()
    scheduleSave(snap.nodes, snap.edges, viewportRef.current)
  }, [scheduleSave, syncHistoryMeta])

  // Load model catalogs once
  useEffect(() => {
    let active = true
    Promise.all([api.listModelCatalog('image'), api.listModelCatalog('video')])
      .then(([imgCat, vidCat]) => {
        if (!active) return
        setImageCatalog(imgCat)
        setVideoCatalog(vidCat)
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [])

  // Load canvas document (by explicit canvasId OR scoped project/episode)
  useEffect(() => {
    let cancelled = false
    const load = async () => {
      setLoading(true)
      try {
        let loaded: CanvasDoc | null = null
        if (canvasId) {
          loaded = await api.getCanvas(canvasId)
        } else if (scope === 'episode' && projectId && episodeId) {
          loaded = await api.getOrCreateScopedCanvas('episode', projectId, episodeId)
        } else if (scope === 'project' && projectId) {
          loaded = await api.getOrCreateScopedCanvas('project', projectId)
        }
        if (cancelled || !loaded) return
        setDoc(loaded)
        const nList = Array.isArray(loaded.nodes) ? loaded.nodes : []
        const eList = Array.isArray(loaded.edges) ? loaded.edges : []
        const vp =
          loaded.viewport && typeof loaded.viewport.zoom === 'number'
            ? loaded.viewport
            : { x: 80, y: 60, zoom: 0.9 }
        setNodes(nList)
        setEdges(eList)
        setViewport(vp)
        nodesRef.current = nList
        edgesRef.current = eList
        viewportRef.current = vp
        historyRef.current = [{ nodes: nList, edges: eList }]
        historyIdxRef.current = 0
        syncHistoryMeta()
        setSelectedNodeId(null)
        setSaveState('idle')
      } catch (e: any) {
        if (!cancelled) notify(e?.message || '加载画布失败', 'error')
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    load()
    return () => {
      cancelled = true
    }
  }, [canvasId, scope, projectId, episodeId, notify, syncHistoryMeta])

  // Sync project/episode defaults when context changes in split mode
  useEffect(() => {
    if (projectId) setBrowseProjectId(projectId)
    if (episodeNumber) setBrowseEpisodeMode('current')
  }, [projectId, episodeNumber])

  // Fetch cross-project / episode assets for built-in Asset Browser drawer
  const loadBrowseAssets = useCallback(async () => {
    setBrowseLoading(true)
    try {
      const targetProj = browseProjectId === 'all' ? undefined : browseProjectId
      let targetEp: number | undefined
      if (targetProj) {
        if (browseEpisodeMode === 'current' && episodeNumber && browseProjectId === projectId) {
          targetEp = episodeNumber
        } else if (browseEpisodeMode !== 'all' && /^\d+$/.test(browseEpisodeMode)) {
          targetEp = Number(browseEpisodeMode)
        }
      }
      const res = await api.browseCanvasAssets({
        projectId: targetProj,
        episodeNumber: targetEp,
        category: browseCategory,
        q: browseSearch,
      })
      setBrowseProjects(res.projects || [])
      setBrowseEpisodes(res.episodes || [])
      setBrowseAssets(res.assets || [])
    } catch {
      // ignore transient browse errors
    } finally {
      setBrowseLoading(false)
    }
  }, [browseProjectId, browseEpisodeMode, browseCategory, browseSearch, episodeNumber, projectId])

  useEffect(() => {
    if (!showAssetDrawer) return
    const t = window.setTimeout(() => {
      loadBrowseAssets()
    }, 140)
    return () => window.clearTimeout(t)
  }, [showAssetDrawer, loadBrowseAssets, assetSyncVersion])

  // Live poll/sync generating canvas nodes whenever global taskVersion bumps
  useEffect(() => {
    const cid = docIdRef.current
    if (!cid) return
    const hasGenerating = nodesRef.current.some((n) => n.status === 'generating')
    if (!hasGenerating) return
    api
      .getCanvas(cid)
      .then((fresh) => {
        if (!fresh || !Array.isArray(fresh.nodes)) return
        const freshMap = new Map(fresh.nodes.map((n) => [n.id, n]))
        let changed = false
        const merged = nodesRef.current.map((cur) => {
          const srv = freshMap.get(cur.id)
          if (!srv) return cur
          if (cur.status === 'generating' && srv.status !== 'generating') {
            changed = true
            return {
              ...cur,
              status: srv.status,
              error: srv.error ?? null,
              mediaUrl: srv.mediaUrl ?? cur.mediaUrl,
              mediaPath: srv.mediaPath ?? cur.mediaPath,
              naturalWidth: srv.naturalWidth ?? cur.naturalWidth,
              naturalHeight: srv.naturalHeight ?? cur.naturalHeight,
              w: srv.w ?? cur.w,
              h: srv.h ?? cur.h,
              modelName: srv.modelName ?? cur.modelName,
            }
          }
          return cur
        })
        if (changed) {
          setNodes(merged)
          nodesRef.current = merged
        }
      })
      .catch(() => {})
  }, [taskVersion])

  // Coordinate helpers
  const screenToWorld = useCallback((clientX: number, clientY: number) => {
    const el = stageRef.current
    const vp = viewportRef.current
    if (!el) return { x: 160, y: 120 }
    const rect = el.getBoundingClientRect()
    return {
      x: (clientX - rect.left - vp.x) / vp.zoom,
      y: (clientY - rect.top - vp.y) / vp.zoom,
    }
  }, [])

  const getViewportCenterWorld = useCallback(() => {
    const el = stageRef.current
    const vp = viewportRef.current
    if (!el) return { x: 240, y: 180 }
    return {
      x: (el.clientWidth / 2 - vp.x) / vp.zoom,
      y: (el.clientHeight / 2 - vp.y) / vp.zoom,
    }
  }, [])

  // Fit all nodes neatly into view
  const handleFitView = useCallback(() => {
    const el = stageRef.current
    const list = nodesRef.current
    if (!el || list.length === 0) {
      const next = { x: 80, y: 60, zoom: 0.9 }
      setViewport(next)
      viewportRef.current = next
      scheduleSave(nodesRef.current, edgesRef.current, next)
      return
    }
    let minX = Infinity
    let minY = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    for (const n of list) {
      if (n.x < minX) minX = n.x
      if (n.y < minY) minY = n.y
      if (n.x + n.w > maxX) maxX = n.x + n.w
      if (n.y + n.h > maxY) maxY = n.y + n.h
    }
    const pad = 64
    const bw = Math.max(200, maxX - minX)
    const bh = Math.max(200, maxY - minY)
    const z = Math.max(
      0.25,
      Math.min(1.15, Math.min((el.clientWidth - pad * 2) / bw, (el.clientHeight - pad * 2) / bh)),
    )
    const cx = (minX + maxX) / 2
    const cy = (minY + maxY) / 2
    const next: CanvasViewport = {
      x: Math.round(el.clientWidth / 2 - cx * z),
      y: Math.round(el.clientHeight / 2 - cy * z),
      zoom: Number(z.toFixed(3)),
    }
    setViewport(next)
    viewportRef.current = next
    scheduleSave(nodesRef.current, edgesRef.current, next)
  }, [scheduleSave])

  // Find a clean non-overlapping world position near a preferred anchor (prevents stacked cards!)
  const findFreeWorldPos = useCallback(
    (cardW: number, cardH: number, preferX?: number, preferY?: number) => {
      const center = getViewportCenterWorld()
      const startX = Math.round(preferX ?? center.x - cardW / 2)
      const startY = Math.round(preferY ?? center.y - cardH / 2)
      const existing = nodesRef.current
      const overlaps = (x: number, y: number) =>
        existing.some(
          (n) =>
            x < n.x + n.w + 20 &&
            x + cardW + 20 > n.x &&
            y < n.y + n.h + 20 &&
            y + cardH + 20 > n.y,
        )
      if (!overlaps(startX, startY)) return { x: startX, y: startY }
      // Try tidy horizontal slots to the right first, then wrap into neat rows below
      for (let row = 0; row < 6; row++) {
        for (let col = 0; col < 5; col++) {
          const cx = startX + col * (cardW + 36)
          const cy = startY + row * (cardH + 36)
          if (!overlaps(cx, cy)) return { x: cx, y: cy }
        }
      }
      return { x: startX + existing.length * 40, y: startY + existing.length * 32 }
    },
    [getViewportCenterWorld],
  )

  // Node factory helpers
  const spawnImageGenNode = useCallback(
    (worldX?: number, worldY?: number, connectFromId?: string) => {
      const pos =
        worldX !== undefined && worldY !== undefined
          ? findFreeWorldPos(360, 375, worldX, worldY)
          : findFreeWorldPos(360, 375)
      const preferredModel = resolvePreferredCatalogKey(imageCatalog, getLastImageModelKey(), '')
      const mObj = imageCatalog.find((m) => m.key === preferredModel) || imageCatalog[0]
      const newNode: CanvasNode = {
        id: makeId('node'),
        type: 'image_gen',
        x: pos.x,
        y: pos.y,
        w: 360,
        h: 375,
        title: '生图框',
        status: 'idle',
        prompt: '',
        modelKey: preferredModel,
        ratio: 'auto',
        resolution: mObj?.resolutions?.[1] || mObj?.resolutions?.[0] || '2K',
        quality: '标准画质',
        count: 1,
      }
      const nextNodes = [...nodesRef.current, newNode]
      const nextEdges = connectFromId
        ? [...edgesRef.current, { id: makeId('edge'), source: connectFromId, target: newNode.id }]
        : edgesRef.current
      commitGraph(nextNodes, nextEdges)
      setSelectedNodeId(newNode.id)
      return newNode
    },
    [findFreeWorldPos, imageCatalog, commitGraph],
  )

  const spawnVideoGenNode = useCallback(
    (worldX?: number, worldY?: number, connectFromId?: string) => {
      const pos =
        worldX !== undefined && worldY !== undefined
          ? findFreeWorldPos(380, 410, worldX, worldY)
          : findFreeWorldPos(380, 410)
      const preferredModel = resolvePreferredCatalogKey(videoCatalog, getLastVideoModelKey(), '')
      const mObj = videoCatalog.find((m) => m.key === preferredModel) || videoCatalog[0]
      const newNode: CanvasNode = {
        id: makeId('node'),
        type: 'video_gen',
        x: pos.x,
        y: pos.y,
        w: 380,
        h: 410,
        title: '生视频框',
        status: 'idle',
        prompt: '',
        modelKey: preferredModel,
        ratio: '9:16',
        resolution: mObj?.resolutions?.[0] || '720P',
        duration: 5,
        excludedVoiceAssetIds: [],
      }
      const nextNodes = [...nodesRef.current, newNode]
      const nextEdges = connectFromId
        ? [...edgesRef.current, { id: makeId('edge'), source: connectFromId, target: newNode.id }]
        : edgesRef.current
      commitGraph(nextNodes, nextEdges)
      setSelectedNodeId(newNode.id)
      return newNode
    },
    [findFreeWorldPos, videoCatalog, commitGraph],
  )

  const addMediaNodeToCanvas = useCallback(
    (
      item: {
        kind: 'image' | 'video'
        title: string
        mediaUrl: string
        mediaPath?: string | null
        width?: number
        height?: number
        assetId?: string
        assetProjectId?: string
        assetCategory?: string
        hasVoice?: boolean
        voiceName?: string | null
        sampleAudioUrl?: string | null
      },
      worldPos?: { x: number; y: number },
      autoConnectTargetId?: string,
    ) => {
      const cardW = item.kind === 'video' ? 300 : 280
      const aspect =
        item.width && item.height && item.width > 0
          ? item.height / item.width
          : item.kind === 'video'
            ? 1.5
            : 0.78
      const cardH = Math.max(185, Math.min(440, Math.round(cardW * aspect) + 46))
      const pos = worldPos
        ? { x: Math.round(worldPos.x), y: Math.round(worldPos.y) }
        : findFreeWorldPos(cardW, cardH)
      const node: CanvasNode = {
        id: makeId('node'),
        type: item.kind,
        x: pos.x,
        y: pos.y,
        w: cardW,
        h: cardH,
        title: item.title || (item.kind === 'video' ? '视频素材' : '图片素材'),
        status: 'ready',
        mediaUrl: item.mediaUrl,
        mediaPath: item.mediaPath || undefined,
        naturalWidth: item.width,
        naturalHeight: item.height,
        assetId: item.assetId,
        assetProjectId: item.assetProjectId,
        assetCategory: item.assetCategory,
        hasVoice: Boolean(item.hasVoice),
        voiceName: item.voiceName || undefined,
        sampleAudioUrl: item.sampleAudioUrl || undefined,
      }
      const nextNodes = [...nodesRef.current, node]
      const nextEdges =
        autoConnectTargetId && item.kind === 'image'
          ? [...edgesRef.current, { id: makeId('edge'), source: node.id, target: autoConnectTargetId }]
          : edgesRef.current
      commitGraph(nextNodes, nextEdges)
      setSelectedNodeId(node.id)
      return node
    },
    [findFreeWorldPos, commitGraph],
  )

  const handleUploadLocalFiles = useCallback(
    async (files: FileList | File[] | null, worldPos?: { x: number; y: number }) => {
      const cid = docIdRef.current
      if (!cid || !files || files.length === 0) return
      setUploading(true)
      try {
        const list = Array.from(files).filter(
          (f) =>
            f.type.startsWith('image/') ||
            f.type.startsWith('video/') ||
            /\.(png|jpe?g|webp|gif|bmp|mp4|mov|webm|mkv)$/i.test(f.name),
        )
        if (list.length === 0) {
          notify('仅支持上传图片或视频文件', 'error')
          return
        }
        let idx = 0
        for (const f of list) {
          const uploaded = await api.uploadCanvasMedia(cid, f)
          const pos = worldPos
            ? { x: worldPos.x + idx * 36, y: worldPos.y + idx * 28 }
            : undefined
          addMediaNodeToCanvas(
            {
              kind: uploaded.kind,
              title: uploaded.filename.replace(/\.[^.]+$/, '') || '本地素材',
              mediaUrl: uploaded.media_url,
              mediaPath: uploaded.media_path,
              width: uploaded.width,
              height: uploaded.height,
            },
            pos,
          )
          idx += 1
        }
        notify(`已无损上传 ${list.length} 个文件到画布`, 'success')
      } catch (e: any) {
        notify(e?.message || '上传本地文件到画布失败', 'error')
      } finally {
        setUploading(false)
        if (uploadInputRef.current) uploadInputRef.current.value = ''
      }
    },
    [addMediaNodeToCanvas, notify],
  )

  // Node field updater (debounced save, no noisy history per keystroke)
  const updateNodeFields = useCallback(
    (nodeId: string, patch: Partial<CanvasNode>, recordUndo = false) => {
      const next = nodesRef.current.map((n) => (n.id === nodeId ? { ...n, ...patch } : n))
      commitGraph(next, edgesRef.current, recordUndo)
    },
    [commitGraph],
  )

  const deleteNode = useCallback(
    (nodeId: string) => {
      const nextNodes = nodesRef.current.filter((n) => n.id !== nodeId)
      const nextEdges = edgesRef.current.filter((e) => e.source !== nodeId && e.target !== nodeId)
      commitGraph(nextNodes, nextEdges, true)
      if (selectedNodeId === nodeId) setSelectedNodeId(null)
    },
    [commitGraph, selectedNodeId],
  )

  const deleteEdge = useCallback(
    (edgeId: string) => {
      const nextEdges = edgesRef.current.filter((e) => e.id !== edgeId)
      commitGraph(nodesRef.current, nextEdges, true)
    },
    [commitGraph],
  )

  // Keyboard shortcuts: Space to pan, Ctrl+Z / Ctrl+Y undo/redo, Delete removes selected node, Ctrl+V pastes image
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null
      const typing =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      if (e.code === 'Space' && !typing) {
        setSpacePressed(true)
      }
      if (typing || editingNode || lightbox) return
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault()
        if (e.shiftKey) handleRedo()
        else handleUndo()
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
        e.preventDefault()
        handleRedo()
      } else if ((e.key === 'Delete' || e.key === 'Backspace') && selectedNodeId) {
        e.preventDefault()
        deleteNode(selectedNodeId)
      } else if (e.key === 'Escape') {
        setQuickSpawn(null)
        setWireDraft(null)
      }
    }
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === 'Space') setSpacePressed(false)
    }
    const onPaste = (e: ClipboardEvent) => {
      if (editingNode || lightbox) return
      const target = e.target as HTMLElement | null
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.isContentEditable)
      ) {
        return
      }
      // Only handle paste when canvas stage is hovered or focused, or in standalone full page
      if (isSplit && stageRef.current && !stageRef.current.matches(':hover') && !stageRef.current.contains(document.activeElement)) {
        return
      }
      const files = extractClipboardImageFiles(e)
      if (files.length === 0) return
      e.preventDefault()
      handleUploadLocalFiles(files)
    }
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('keyup', onKeyUp)
    window.addEventListener('paste', onPaste)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('keyup', onKeyUp)
      window.removeEventListener('paste', onPaste)
    }
  }, [
    editingNode,
    lightbox,
    selectedNodeId,
    isSplit,
    handleUndo,
    handleRedo,
    deleteNode,
    handleUploadLocalFiles,
  ])

  // Incoming connected image nodes for any generator node (in exact connection order -> 图1, 图2, 图3...)
  const getIncomingRefs = useCallback(
    (targetId: string): Array<{ edge: CanvasEdge; node: CanvasNode }> => {
      const nodeMap = new Map(nodes.map((n) => [n.id, n]))
      const res: Array<{ edge: CanvasEdge; node: CanvasNode }> = []
      for (const e of edges) {
        if (e.target !== targetId) continue
        const src = nodeMap.get(e.source)
        if (src && src.type === 'image' && src.mediaUrl) {
          res.push({ edge: e, node: src })
        }
      }
      return res
    },
    [nodes, edges],
  )

  // Submit Image Generation from an `image_gen` node (Mode A: spawns connected result image nodes on the right!)
  const handleRunImageGen = async (genNode: CanvasNode) => {
    const cid = docIdRef.current
    if (!cid || submittingNodeIds.includes(genNode.id)) return
    const promptText = (genNode.prompt || '').trim()
    if (!promptText) {
      notify('请先在生图框里输入提示词', 'info')
      return
    }
    setSubmittingNodeIds((prev) => [...prev, genNode.id])
    try {
      // Flush latest canvas nodes/edges first so server sees accurate generator position
      await api.updateCanvas(cid, {
        nodes: nodesRef.current,
        edges: edgesRef.current,
        viewport: viewportRef.current,
      })
      const incoming = getIncomingRefs(genNode.id)
      const refItems = incoming.map(({ node }) => ({
        type: (node.assetId ? 'asset' : 'media') as 'asset' | 'media',
        asset_id: node.assetId,
        media_url: node.mediaUrl,
        media_path: node.mediaPath,
        name: node.title,
      }))
      const modelKey =
        genNode.modelKey || resolvePreferredCatalogKey(imageCatalog, getLastImageModelKey(), '')
      if (modelKey) setLastImageModelKey(modelKey)
      const res = await api.generateCanvasImage(cid, {
        source_node_id: genNode.id,
        prompt: promptText,
        provider_id: modelKey || undefined,
        ratio: genNode.ratio || 'auto',
        resolution: genNode.resolution || '2K',
        quality: genNode.quality || '标准画质',
        count: genNode.count || 1,
        reference_items: refItems,
      })
      const nextNodes = [...nodesRef.current, ...(res.result_nodes || [])]
      const nextEdges = [...edgesRef.current, ...(res.new_edges || [])]
      commitGraph(nextNodes, nextEdges, true)
      await refreshTasks()
      notify(
        `已提交 ${res.result_nodes.length} 张画布生图任务${
          refItems.length > 0 ? `（携带 ${refItems.length} 张无损参考图）` : ''
        }`,
        'success',
      )
    } catch (e: any) {
      notify(e?.message || '提交画布生图失败', 'error')
    } finally {
      setSubmittingNodeIds((prev) => prev.filter((id) => id !== genNode.id))
    }
  }

  // Submit Video Generation from a `video_gen` node (Mode A: spawns connected result video node on the right!)
  const handleRunVideoGen = async (genNode: CanvasNode) => {
    const cid = docIdRef.current
    if (!cid || submittingNodeIds.includes(genNode.id)) return
    const promptText = (genNode.prompt || '').trim()
    if (!promptText) {
      notify('请先在生视频框里输入提示词', 'info')
      return
    }
    setSubmittingNodeIds((prev) => [...prev, genNode.id])
    try {
      await api.updateCanvas(cid, {
        nodes: nodesRef.current,
        edges: edgesRef.current,
        viewport: viewportRef.current,
      })
      const incoming = getIncomingRefs(genNode.id)
      const refItems = incoming.map(({ node }) => ({
        type: (node.assetId ? 'asset' : 'media') as 'asset' | 'media',
        asset_id: node.assetId,
        media_url: node.mediaUrl,
        media_path: node.mediaPath,
        name: node.title,
      }))
      const modelKey =
        genNode.modelKey || resolvePreferredCatalogKey(videoCatalog, getLastVideoModelKey(), '')
      if (modelKey) setLastVideoModelKey(modelKey)
      const res = await api.generateCanvasVideo(cid, {
        source_node_id: genNode.id,
        prompt: promptText,
        provider_id: modelKey || undefined,
        ratio: genNode.ratio || '9:16',
        resolution: genNode.resolution || '720P',
        duration: genNode.duration || 5,
        reference_items: refItems,
        excluded_voice_asset_ids: genNode.excludedVoiceAssetIds || [],
      })
      const nextNodes = [...nodesRef.current, res.result_node]
      const nextEdges = [...edgesRef.current, res.new_edge]
      commitGraph(nextNodes, nextEdges, true)
      await refreshTasks()
      notify(
        `已提交画布生视频任务${refItems.length > 0 ? `（携带 ${refItems.length} 张无损参考图）` : ''}`,
        'success',
      )
    } catch (e: any) {
      notify(e?.message || '提交画布生视频失败', 'error')
    } finally {
      setSubmittingNodeIds((prev) => prev.filter((id) => id !== genNode.id))
    }
  }

  // Extract current lossless video frame directly onto the canvas!
  const handleExtractVideoFrame = async (videoNode: CanvasNode) => {
    const cid = docIdRef.current
    if (!cid || !videoNode.mediaUrl || extractingVideoId) return
    setExtractingVideoId(videoNode.id)
    try {
      const vel = videoElsRef.current.get(videoNode.id)
      const ts = vel ? Number(vel.currentTime || 0) : 0
      const res = await api.extractCanvasVideoFrame(cid, {
        media_url: videoNode.mediaUrl,
        media_path: videoNode.mediaPath,
        timestamp_sec: ts,
        label: `${videoNode.title}_截帧_${ts.toFixed(1)}s`,
      })
      const spawned = addMediaNodeToCanvas(
        {
          kind: 'image',
          title: res.label,
          mediaUrl: res.media_url,
          mediaPath: res.media_path,
          width: res.width,
          height: res.height,
        },
        { x: videoNode.x + videoNode.w + 56, y: videoNode.y },
      )
      // Connect video -> extracted frame visually
      commitGraph(
        nodesRef.current,
        [...edgesRef.current, { id: makeId('edge'), source: videoNode.id, target: spawned.id }],
        false,
      )
      notify(`已无损截取 ${ts.toFixed(1)}s 画面到画布`, 'success')
    } catch (e: any) {
      notify(e?.message || '视频抽帧失败', 'error')
    } finally {
      setExtractingVideoId(null)
    }
  }

  const handleCompressVideoNode = async (videoNode: CanvasNode) => {
    const cid = docIdRef.current
    if (!cid || !videoNode.mediaUrl || compressingVideoId) return
    setCompressingVideoId(videoNode.id)
    try {
      const res = await api.compressCanvasVideo(cid, {
        media_url: videoNode.mediaUrl,
        media_path: videoNode.mediaPath,
        short_side: 480,
      })
      const a = document.createElement('a')
      a.href = res.media_url
      a.download = res.filename
      a.click()
      const mbOrig = (res.original_bytes / 1024 / 1024).toFixed(1)
      const mbComp = (res.compressed_bytes / 1024 / 1024).toFixed(1)
      notify(`已压缩下载 480P 视频（${mbOrig}MB → ${mbComp}MB）`, 'success')
    } catch (e: any) {
      notify(e?.message || '压缩视频失败', 'error')
    } finally {
      setCompressingVideoId(null)
    }
  }

  const handleCopyImageNode = async (node: CanvasNode) => {
    if (!node.mediaUrl) return
    try {
      const resp = await fetch(node.mediaUrl)
      const blob = await resp.blob()
      // Convert to image/png for broad clipboard compatibility
      let pngBlob = blob
      if (blob.type !== 'image/png') {
        const bmp = await createImageBitmap(blob)
        const c = document.createElement('canvas')
        c.width = bmp.width
        c.height = bmp.height
        c.getContext('2d')?.drawImage(bmp, 0, 0)
        pngBlob = await new Promise<Blob>((resolve, reject) =>
          c.toBlob((b) => (b ? resolve(b) : reject(new Error('编码失败'))), 'image/png'),
        )
      }
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngBlob })])
      notify('已复制无损图片到剪贴板，可直接 Ctrl+V 粘贴', 'success')
    } catch (e: any) {
      notify(e?.message || '复制失败，请点击下载按钮保存', 'error')
    }
  }

  // Stage pointer & wheel handlers
  const handleStageWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    // Let scrollable children (prompt textarea / asset drawer) scroll normally
    const target = e.target as HTMLElement | null
    if (
      target &&
      (target.tagName === 'TEXTAREA' ||
        target.tagName === 'SELECT' ||
        target.closest?.('[data-canvas-scroll="1"]'))
    ) {
      return
    }
    e.preventDefault()
    const el = stageRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    const vp = viewportRef.current
    const factor = e.deltaY < 0 ? 1.1 : 0.91
    const nextZoom = Math.max(0.2, Math.min(2.4, Number((vp.zoom * factor).toFixed(3))))
    const mouseX = e.clientX - rect.left
    const mouseY = e.clientY - rect.top
    const wx = (mouseX - vp.x) / vp.zoom
    const wy = (mouseY - vp.y) / vp.zoom
    const nextVp: CanvasViewport = {
      x: Math.round(mouseX - wx * nextZoom),
      y: Math.round(mouseY - wy * nextZoom),
      zoom: nextZoom,
    }
    setViewport(nextVp)
    viewportRef.current = nextVp
    scheduleSave(nodesRef.current, edgesRef.current, nextVp)
  }

  const handleStagePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    setQuickSpawn(null)
    const target = e.target as HTMLElement | null
    const isBg = target === stageRef.current || Boolean(target?.dataset?.canvasBg === '1')
    if (e.button === 1 || spacePressed || (e.button === 0 && isBg)) {
      e.preventDefault()
      if (isBg) setSelectedNodeId(null)
      panDragRef.current = {
        active: true,
        startClientX: e.clientX,
        startClientY: e.clientY,
        origX: viewportRef.current.x,
        origY: viewportRef.current.y,
      }
      setIsPanning(true)
    }
  }

  const handleStagePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (panDragRef.current.active) {
      const dx = e.clientX - panDragRef.current.startClientX
      const dy = e.clientY - panDragRef.current.startClientY
      const nextVp = {
        ...viewportRef.current,
        x: Math.round(panDragRef.current.origX + dx),
        y: Math.round(panDragRef.current.origY + dy),
      }
      setViewport(nextVp)
      viewportRef.current = nextVp
      return
    }
    if (nodeDragRef.current.nodeId) {
      const z = viewportRef.current.zoom || 1
      const dx = (e.clientX - nodeDragRef.current.startClientX) / z
      const dy = (e.clientY - nodeDragRef.current.startClientY) / z
      if (Math.abs(dx) > 1.5 || Math.abs(dy) > 1.5) nodeDragRef.current.moved = true
      const nid = nodeDragRef.current.nodeId
      const nx = Math.round(nodeDragRef.current.origX + dx)
      const ny = Math.round(nodeDragRef.current.origY + dy)
      setNodes((prev) => {
        const next = prev.map((n) => (n.id === nid ? { ...n, x: nx, y: ny } : n))
        nodesRef.current = next
        return next
      })
      return
    }
    if (wireDraft) {
      const wPt = screenToWorld(e.clientX, e.clientY)
      setWireDraft((prev) => (prev ? { ...prev, x2: wPt.x, y2: wPt.y } : null))
    }
  }

  const handleStagePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (panDragRef.current.active) {
      panDragRef.current.active = false
      setIsPanning(false)
      scheduleSave(nodesRef.current, edgesRef.current, viewportRef.current)
    }
    if (nodeDragRef.current.nodeId) {
      const didMove = nodeDragRef.current.moved
      nodeDragRef.current.nodeId = null
      if (didMove) {
        commitGraph(nodesRef.current, edgesRef.current, true)
      }
    }
    if (wireDraft) {
      const wPt = screenToWorld(e.clientX, e.clientY)
      // Check if released on top of an image_gen or video_gen node
      const hitTarget = nodesRef.current.find(
        (n) =>
          (n.type === 'image_gen' || n.type === 'video_gen') &&
          n.id !== wireDraft.sourceId &&
          wPt.x >= n.x - 24 &&
          wPt.x <= n.x + n.w + 16 &&
          wPt.y >= n.y - 16 &&
          wPt.y <= n.y + n.h + 16,
      )
      if (hitTarget) {
        const dup = edgesRef.current.some(
          (ed) => ed.source === wireDraft.sourceId && ed.target === hitTarget.id,
        )
        if (!dup) {
          commitGraph(
            nodesRef.current,
            [...edgesRef.current, { id: makeId('edge'), source: wireDraft.sourceId, target: hitTarget.id }],
            true,
          )
          notify('已连接参考图到生成框', 'success')
        }
      } else {
        // Released on empty space -> offer instant connected generator spawn!
        const dist = Math.hypot(wPt.x - wireDraft.x1, wPt.y - wireDraft.y1)
        if (dist > 45 && stageRef.current) {
          const rect = stageRef.current.getBoundingClientRect()
          setQuickSpawn({
            screenX: Math.min(rect.width - 190, Math.max(12, e.clientX - rect.left)),
            screenY: Math.min(rect.height - 130, Math.max(12, e.clientY - rect.top)),
            worldX: wPt.x,
            worldY: wPt.y - 60,
            fromSourceId: wireDraft.sourceId,
          })
        }
      }
      setWireDraft(null)
    }
  }

  // Handle dropping assets from Left Panel OR Built-in Asset Drawer OR local OS files onto Canvas
  const handleStageDrop = async (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault()
    e.stopPropagation()
    setCanvasDragOver(false)
    const wPt = screenToWorld(e.clientX, e.clientY)

    // Check if dropped onto a generator node to auto-connect!
    const hitGen = nodesRef.current.find(
      (n) =>
        (n.type === 'image_gen' || n.type === 'video_gen') &&
        wPt.x >= n.x &&
        wPt.x <= n.x + n.w &&
        wPt.y >= n.y &&
        wPt.y <= n.y + n.h,
    )

    if (isAssetDragEvent(e)) {
      const payload = readAssetDragPayload(e)
      if (payload) {
        const placePos = hitGen
          ? { x: hitGen.x - 320, y: hitGen.y + getIncomingRefs(hitGen.id).length * 40 }
          : { x: wPt.x - 140, y: wPt.y - 120 }
        addMediaNodeToCanvas(
          {
            kind: payload.kind,
            title: payload.name,
            mediaUrl: payload.mediaUrl,
            mediaPath: payload.mediaPath,
            assetId: payload.assetId,
            assetProjectId: payload.projectId,
            assetCategory: payload.category,
            hasVoice: payload.hasVoice,
            voiceName: payload.voiceName,
            sampleAudioUrl: payload.sampleAudioUrl,
          },
          placePos,
          hitGen?.id,
        )
        notify(
          hitGen
            ? `已无损拖入「${payload.name}」并自动连入生成框`
            : `已无损添加「${payload.name}」到画布`,
          'success',
        )
        return
      }
    }

    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      await handleUploadLocalFiles(e.dataTransfer.files, { x: wPt.x - 140, y: wPt.y - 120 })
    }
  }

  // Build SVG edge path data + slot labels (图1 / 图2 / 图3)
  const renderedEdges = useMemo(() => {
    const nodeMap = new Map(nodes.map((n) => [n.id, n]))
    const targetCounters = new Map<string, number>()
    return edges
      .map((edge) => {
        const src = nodeMap.get(edge.source)
        const dst = nodeMap.get(edge.target)
        if (!src || !dst) return null
        const x1 = src.x + src.w
        const y1 = src.y + Math.min(src.h * 0.48, 120)
        const x2 = dst.x
        const y2 = dst.y + Math.min(dst.h * 0.42, 120)
        const dx = Math.max(60, Math.abs(x2 - x1) * 0.45)
        const d = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`
        let slotLabel = ''
        if (src.type === 'image' && (dst.type === 'image_gen' || dst.type === 'video_gen')) {
          const nextIdx = (targetCounters.get(dst.id) || 0) + 1
          targetCounters.set(dst.id, nextIdx)
          slotLabel = `图${nextIdx}`
        }
        return {
          edge,
          d,
          mx: (x1 + x2) / 2,
          my: (y1 + y2) / 2,
          slotLabel,
          isGenOutput: src.type === 'image_gen' || src.type === 'video_gen',
        }
      })
      .filter((x): x is NonNullable<typeof x> => Boolean(x))
  }, [nodes, edges])

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-[var(--bg-canvas)]">
      {/* Top Canvas Toolbar */}
      <div
        className="flex flex-nowrap items-center justify-between gap-2 border-b border-[var(--hairline)] px-3 py-2 shrink-0 overflow-x-auto"
        style={{ backgroundColor: 'var(--bg-surface)' }}
      >
        <div className="flex flex-nowrap items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={() => setShowAssetDrawer((v) => !v)}
            className={`inline-flex items-center gap-1 rounded-xl px-2.5 py-1.5 text-xs font-medium whitespace-nowrap transition cursor-pointer ${
              showAssetDrawer
                ? 'bg-[var(--accent-soft)] text-[var(--accent-text)] ring-1 ring-[var(--accent)]/35'
                : 'studio-btn'
            }`}
            title="展开/收起工坊资产库抽屉（支持跨项目、按集筛选与文件名搜索）"
          >
            <FolderOpen className="h-3.5 w-3.5 shrink-0" /> 资产库
          </button>

          <button
            type="button"
            onClick={() => spawnImageGenNode()}
            className="studio-btn px-2.5 py-1.5 text-xs font-medium whitespace-nowrap cursor-pointer"
            title="在画布上新建空的生图框（支持连线多图参考）"
          >
            <Sparkles className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" /> + 生图框
          </button>

          <button
            type="button"
            onClick={() => spawnVideoGenNode()}
            className="studio-btn px-2.5 py-1.5 text-xs font-medium whitespace-nowrap cursor-pointer"
            title="在画布上新建空的生视频框（支持连线参考图与人物音色）"
          >
            <Film className="h-3.5 w-3.5 shrink-0 text-emerald-600" /> + 生视频框
          </button>

          <button
            type="button"
            disabled={uploading}
            onClick={() => uploadInputRef.current?.click()}
            className="studio-btn px-2.5 py-1.5 text-xs font-medium whitespace-nowrap cursor-pointer disabled:opacity-50"
            title="无损上传本地图片或视频到画布（也支持直接拖文件或 Ctrl+V 粘贴）"
          >
            {uploading ? (
              <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
            ) : (
              <Upload className="h-3.5 w-3.5 shrink-0" />
            )}
            上传
          </button>
          <input
            ref={uploadInputRef}
            type="file"
            accept="image/*,video/*"
            multiple
            className="hidden"
            onChange={(e) => handleUploadLocalFiles(e.target.files)}
          />

          <div className="mx-0.5 h-4 w-px bg-[var(--hairline)]" />

          <button
            type="button"
            onClick={handleUndo}
            disabled={!historyMeta.canUndo}
            className="studio-icon-btn h-7 w-7 disabled:opacity-35"
            title="撤销 (Ctrl+Z)"
          >
            <Undo2 className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={handleRedo}
            disabled={!historyMeta.canRedo}
            className="studio-icon-btn h-7 w-7 disabled:opacity-35"
            title="重做 (Ctrl+Y)"
          >
            <Redo2 className="h-3.5 w-3.5" />
          </button>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <span className="hidden xl:inline text-[11px] text-[var(--text-muted)]">
            {doc?.name || '画布'} · {nodes.length} 节点
          </span>
          {saveState === 'saving' && (
            <span className="text-[10.5px] text-[var(--accent-text)]">保存中…</span>
          )}
          {saveState === 'saved' && (
            <span className="text-[10.5px] text-emerald-600 dark:text-emerald-400">已自动保存</span>
          )}
          {isSplit && onToggleMaximize && (
            <button
              type="button"
              onClick={onToggleMaximize}
              className="studio-icon-btn h-7 w-7"
              title={isMaximized ? '恢复分屏' : '最大化画布'}
            >
              {isMaximized ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
            </button>
          )}
          {isSplit && onClose && (
            <button
              type="button"
              onClick={onClose}
              className="studio-icon-btn h-7 w-7"
              title="关闭分屏画布"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* Main Workspace: Optional Collapsible Asset Browser + Infinite Canvas Stage */}
      <div className="flex flex-1 min-h-0 overflow-hidden">
        {showAssetDrawer && (
          <aside
            data-canvas-scroll="1"
            className="flex w-[256px] shrink-0 flex-col border-r border-[var(--hairline)] overflow-hidden"
            style={{ backgroundColor: 'var(--bg-surface)' }}
          >
            <div className="border-b border-[var(--hairline)] p-2.5 space-y-2">
              <div className="flex items-center justify-between">
                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                  <Layers className="h-3.5 w-3.5 text-[var(--accent)]" /> 资产素材库
                </span>
                <span className="text-[10px] text-[var(--text-muted)]">点击或拖入画布</span>
              </div>

              {/* Project Picker (supports reading ANY project in the studio!) */}
              <select
                className="studio-input py-1 text-[11px]"
                value={browseProjectId}
                onChange={(e) => {
                  setBrowseProjectId(e.target.value)
                  setBrowseEpisodeMode('all')
                }}
                title="切换工坊内任意项目的资产库"
              >
                <option value="all">全部项目资产</option>
                {browseProjects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>

              {/* Episode Quick Filter (defaults to 本集 in episode split mode) */}
              {browseProjectId !== 'all' && (
                <div className="flex items-center gap-1">
                  {episodeNumber && browseProjectId === projectId && (
                    <button
                      type="button"
                      onClick={() => setBrowseEpisodeMode('current')}
                      className={`rounded-lg px-2 py-1 text-[11px] font-medium transition cursor-pointer ${
                        browseEpisodeMode === 'current'
                          ? 'bg-[var(--accent)] text-white shadow-sm'
                          : 'bg-[var(--bg-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                      }`}
                    >
                      本集 (第{episodeNumber}集)
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setBrowseEpisodeMode('all')}
                    className={`rounded-lg px-2 py-1 text-[11px] font-medium transition cursor-pointer ${
                      browseEpisodeMode === 'all'
                        ? 'bg-[var(--accent)] text-white shadow-sm'
                        : 'bg-[var(--bg-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    全部集数
                  </button>
                  {browseEpisodes.length > 0 && (
                    <select
                      className="min-w-0 flex-1 rounded-lg bg-[var(--bg-subtle)] px-1.5 py-1 text-[11px] text-[var(--text-primary)] focus:outline-none"
                      value={
                        browseEpisodeMode === 'current' && episodeNumber
                          ? String(episodeNumber)
                          : browseEpisodeMode
                      }
                      onChange={(e) => setBrowseEpisodeMode(e.target.value)}
                    >
                      <option value="all">按集筛选</option>
                      {browseEpisodes.map((ep) => (
                        <option key={ep.id} value={String(ep.episode_number)}>
                          第{ep.episode_number}集
                        </option>
                      ))}
                    </select>
                  )}
                </div>
              )}

              {/* Category Tabs */}
              <div className="grid grid-cols-5 gap-0.5 rounded-xl bg-[var(--bg-subtle)] p-0.5 text-[10.5px]">
                {CAT_OPTIONS.map((c) => (
                  <button
                    key={c.key}
                    type="button"
                    onClick={() => setBrowseCategory(c.key)}
                    className={`rounded-lg py-1 font-medium transition cursor-pointer ${
                      browseCategory === c.key
                        ? 'bg-[var(--bg-surface)] text-[var(--accent-text)] shadow-sm'
                        : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    {c.label}
                  </button>
                ))}
              </div>

              {/* Filename Search */}
              <div className="relative">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
                <input
                  type="text"
                  value={browseSearch}
                  onChange={(e) => setBrowseSearch(e.target.value)}
                  placeholder="搜索资产文件名…"
                  className="studio-input py-1.5 pl-8 pr-7 text-xs"
                />
                {browseSearch && (
                  <button
                    type="button"
                    onClick={() => setBrowseSearch('')}
                    className="absolute right-2 top-1/2 -translate-y-1/2 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  >
                    <X className="h-3 w-3" />
                  </button>
                )}
              </div>
            </div>

            <div className="flex-1 overflow-y-auto p-2 space-y-1.5">
              {browseLoading && browseAssets.length === 0 ? (
                <div className="flex items-center justify-center gap-1.5 py-10 text-xs text-[var(--text-muted)]">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" /> 加载资产中…
                </div>
              ) : browseAssets.length === 0 ? (
                <div className="py-10 text-center text-xs text-[var(--text-muted)]">
                  未找到匹配的资产图
                </div>
              ) : (
                <div className="grid grid-cols-2 gap-1.5">
                  {browseAssets.map((a) => (
                    <div
                      key={a.id}
                      draggable
                      onDragStart={(e) => {
                        e.dataTransfer.setData(
                          'application/x-mk-asset',
                          JSON.stringify({
                            kind: 'image',
                            assetId: a.id,
                            projectId: a.project_id,
                            category: a.category,
                            name: a.name,
                            mediaUrl: a.image_url,
                            mediaPath: a.image_path,
                            hasVoice: a.has_voice,
                            voiceName: a.voice_name,
                            sampleAudioUrl: a.sample_audio_url,
                          }),
                        )
                      }}
                      onClick={() => {
                        addMediaNodeToCanvas({
                          kind: 'image',
                          title: a.name,
                          mediaUrl: a.image_url,
                          mediaPath: a.image_path,
                          assetId: a.id,
                          assetProjectId: a.project_id,
                          assetCategory: a.category,
                          hasVoice: a.has_voice,
                          voiceName: a.voice_name,
                          sampleAudioUrl: a.sample_audio_url,
                        })
                        notify(`已加入画布：${a.name}`, 'success')
                      }}
                      title={`${a.name}${a.project_name ? ` (${a.project_name})` : ''} · 点击或拖拽到画布`}
                      className="group cursor-pointer overflow-hidden rounded-xl border border-[var(--hairline)] bg-[var(--bg-subtle)] hover:border-[var(--accent)] transition"
                    >
                      <div className="relative h-20 w-full bg-[var(--bg-media)] overflow-hidden">
                        <img
                          src={a.image_url}
                          alt={a.name}
                          loading="lazy"
                          className="h-full w-full object-cover transition duration-200 group-hover:scale-105 pointer-events-none"
                        />
                        {a.has_voice && (
                          <span className="absolute right-1 top-1 rounded bg-emerald-600/85 px-1 py-0.2 text-[9px] font-medium text-white">
                            音色
                          </span>
                        )}
                      </div>
                      <div className="truncate px-1.5 py-1 text-[10.5px] font-medium text-[var(--text-primary)]">
                        {a.name}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </aside>
        )}

        {/* Infinite Canvas Stage */}
        <div
          ref={stageRef}
          tabIndex={0}
          data-canvas-bg="1"
          onWheel={handleStageWheel}
          onPointerDown={handleStagePointerDown}
          onPointerMove={handleStagePointerMove}
          onPointerUp={handleStagePointerUp}
          onDoubleClick={(e) => {
            if (e.target !== stageRef.current && (e.target as HTMLElement)?.dataset?.canvasBg !== '1') {
              return
            }
            const rect = stageRef.current?.getBoundingClientRect()
            if (!rect) return
            const wPt = screenToWorld(e.clientX, e.clientY)
            setQuickSpawn({
              screenX: Math.min(rect.width - 190, Math.max(12, e.clientX - rect.left)),
              screenY: Math.min(rect.height - 150, Math.max(12, e.clientY - rect.top)),
              worldX: wPt.x,
              worldY: wPt.y,
            })
          }}
          onDragOver={(e) => {
            e.preventDefault()
            e.dataTransfer.dropEffect = 'copy'
            if (!canvasDragOver) setCanvasDragOver(true)
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
              setCanvasDragOver(false)
            }
          }}
          onDrop={handleStageDrop}
          style={{
            backgroundImage:
              'radial-gradient(circle, rgba(148, 163, 184, 0.32) 1.25px, transparent 1.25px)',
            backgroundSize: `${Math.max(12, 24 * viewport.zoom)}px ${Math.max(12, 24 * viewport.zoom)}px`,
            backgroundPosition: `${viewport.x}px ${viewport.y}px`,
            cursor: isPanning || spacePressed ? 'grabbing' : 'grab',
          }}
          className={`relative flex-1 min-w-0 overflow-hidden select-none outline-none ${
            canvasDragOver ? 'ring-2 ring-inset ring-[var(--accent)] bg-[var(--accent)]/5' : ''
          }`}
        >
          {loading ? (
            <div className="flex h-full items-center justify-center gap-2 text-xs text-[var(--text-muted)]">
              <Loader2 className="h-5 w-5 animate-spin text-[var(--accent)]" /> 正在载入无限画布…
            </div>
          ) : (
            <>
              {/* Empty Canvas Onboarding Hint */}
              {nodes.length === 0 && (
                <div
                  data-canvas-bg="1"
                  className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-3 text-center px-6"
                >
                  <div className="rounded-3xl border border-dashed border-[var(--hairline)] bg-[var(--bg-surface)]/80 px-8 py-6 backdrop-blur-md space-y-2 max-w-md">
                    <Sparkles className="mx-auto h-7 w-7 text-[var(--accent)] opacity-80" />
                    <div className="text-sm font-semibold text-[var(--text-primary)]">
                      {isSplit ? '拖拽左侧任意资产图到这里，或新建生图/生视频框' : '欢迎使用 MK 无限画布'}
                    </div>
                    <div className="text-xs leading-relaxed text-[var(--text-muted)]">
                      · 支持从左侧资产库/分集页直接拖入无损原图，或粘贴/上传本地图片与视频<br />
                      · 从图片右侧蓝点拉线连到「生图框 / 生视频框」即可多图参考生成<br />
                      · 双击画布空白处可快速新建生成框；滚轮缩放、拖拽空白平移
                    </div>
                  </div>
                </div>
              )}

              {/* Drop Indicator Overlay */}
              {canvasDragOver && (
                <div className="pointer-events-none absolute inset-3 z-40 flex items-center justify-center rounded-2xl border-2 border-dashed border-[var(--accent)] bg-[var(--accent)]/10 backdrop-blur-[1px]">
                  <div className="rounded-2xl bg-[var(--bg-elevated)] px-5 py-2.5 text-xs font-semibold text-[var(--accent-text)] shadow-lg">
                    松手即可无损放入画布（拖到生图/生视频框上自动连线引用）
                  </div>
                </div>
              )}

              {/* World Layer (Transformed by Pan + Zoom) */}
              <div
                style={{
                  transform: `translate(${viewport.x}px, ${viewport.y}px) scale(${viewport.zoom})`,
                  transformOrigin: '0 0',
                }}
                className="absolute left-0 top-0"
              >
                {/* SVG Connection Edges Layer */}
                <svg
                  className="pointer-events-none overflow-visible"
                  style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1 }}
                >
                  {renderedEdges.map(({ edge, d, mx, my, slotLabel, isGenOutput }) => (
                    <g key={edge.id}>
                      <path
                        d={d}
                        fill="none"
                        stroke={isGenOutput ? '#10B981' : '#6366F1'}
                        strokeWidth={2.4}
                        strokeOpacity={0.75}
                      />
                      {slotLabel && (
                        <g transform={`translate(${mx}, ${my})`}>
                          <rect
                            x={-20}
                            y={-11}
                            width={40}
                            height={22}
                            rx={11}
                            fill="#4F46E5"
                            stroke="#FFFFFF"
                            strokeWidth={1.5}
                          />
                          <text
                            textAnchor="middle"
                            dominantBaseline="central"
                            fill="#FFFFFF"
                            fontSize={11}
                            fontWeight={700}
                          >
                            {slotLabel}
                          </text>
                        </g>
                      )}
                      {/* Clickable disconnect button on edge midpoint (when no slot label, or offset slightly) */}
                      <g
                        transform={`translate(${mx + (slotLabel ? 26 : 0)}, ${my})`}
                        className="pointer-events-auto cursor-pointer opacity-75 hover:opacity-100"
                        onClick={(ev) => {
                          ev.stopPropagation()
                          deleteEdge(edge.id)
                        }}
                      >
                        <circle r={9} fill="#1E293B" stroke="#FFFFFF" strokeWidth={1.2} />
                        <text
                          textAnchor="middle"
                          dominantBaseline="central"
                          fill="#FFFFFF"
                          fontSize={11}
                          fontWeight={700}
                        >
                          ×
                        </text>
                      </g>
                    </g>
                  ))}

                  {/* Live Dragging Wire */}
                  {wireDraft && (
                    <path
                      d={`M ${wireDraft.x1} ${wireDraft.y1} C ${wireDraft.x1 + 80} ${wireDraft.y1}, ${wireDraft.x2 - 80} ${wireDraft.y2}, ${wireDraft.x2} ${wireDraft.y2}`}
                      fill="none"
                      stroke="#4F46E5"
                      strokeWidth={2.6}
                      strokeDasharray="6 5"
                    />
                  )}
                </svg>

                {/* Canvas Nodes */}
                {nodes.map((node) => {
                  const selected = selectedNodeId === node.id
                  const incoming =
                    node.type === 'image_gen' || node.type === 'video_gen'
                      ? getIncomingRefs(node.id)
                      : []

                  const startDragNode = (e: React.PointerEvent) => {
                    if (e.button !== 0 || spacePressed) return
                    e.stopPropagation()
                    setSelectedNodeId(node.id)
                    nodeDragRef.current = {
                      nodeId: node.id,
                      startClientX: e.clientX,
                      startClientY: e.clientY,
                      origX: node.x,
                      origY: node.y,
                      moved: false,
                    }
                  }

                  const startWireFromRight = (e: React.PointerEvent) => {
                    e.stopPropagation()
                    e.preventDefault()
                    const x1 = node.x + node.w
                    const y1 = node.y + Math.min(node.h * 0.48, 120)
                    setWireDraft({ sourceId: node.id, x1, y1, x2: x1, y2: y1 })
                  }

                  // =================== IMAGE NODE ===================
                  if (node.type === 'image') {
                    const isGen = node.status === 'generating'
                    const isFailed = node.status === 'failed'
                    return (
                      <div
                        key={node.id}
                        style={{
                          left: node.x,
                          top: node.y,
                          width: node.w,
                          backgroundColor: 'var(--bg-surface)',
                          boxShadow: selected
                            ? '0 0 0 2px var(--accent), 0 12px 32px rgba(15,23,42,0.18)'
                            : '0 8px 24px rgba(15,23,42,0.12)',
                        }}
                        onClick={(e) => {
                          e.stopPropagation()
                          setSelectedNodeId(node.id)
                        }}
                        className="group absolute rounded-2xl border border-[var(--hairline)] overflow-visible transition-shadow"
                      >
                        {/* Header (Drag node on canvas) */}
                        <div
                          onPointerDown={startDragNode}
                          className="flex items-center justify-between gap-1.5 border-b border-[var(--hairline)] px-2.5 py-1.5 cursor-move"
                        >
                          <div className="flex items-center gap-1.5 min-w-0">
                            <ImageIcon className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
                            <span className="truncate text-[11.5px] font-semibold text-[var(--text-primary)]">
                              {node.title}
                            </span>
                          </div>
                          <div className="flex items-center gap-1 shrink-0">
                            {/* Dedicated Draggable Handle for Right -> Left Lossless Drop onto Left Panel */}
                            {node.mediaUrl && !isGen && (
                              <div
                                draggable
                                onPointerDown={(e) => e.stopPropagation()}
                                onDragStart={(e) => {
                                  e.stopPropagation()
                                  startCanvasNodeDrag(e, {
                                    canvasId: doc?.id || '',
                                    nodeId: node.id,
                                    kind: 'image',
                                    name: node.title,
                                    mediaUrl: node.mediaUrl!,
                                    mediaPath: node.mediaPath,
                                    prompt: node.prompt,
                                  })
                                }}
                                onDragEnd={() => endCanvasNodeDrag()}
                                title="按住拖到左侧资产卡片即可无损替换原图，或拖到左侧空白区新增资产"
                                className="inline-flex items-center gap-0.5 rounded-md bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--accent-text)] cursor-grab active:cursor-grabbing hover:brightness-95"
                              >
                                <ArrowLeftRight className="h-2.5 w-2.5" />
                                拖回左侧
                              </div>
                            )}
                            <button
                              type="button"
                              onPointerDown={(e) => e.stopPropagation()}
                              onClick={() => deleteNode(node.id)}
                              className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--danger-soft)] hover:text-[var(--danger)] cursor-pointer"
                              title="删除节点"
                            >
                              <X className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        </div>

                        {/* Image Content */}
                        <div
                          onPointerDown={startDragNode}
                          className="relative flex items-center justify-center bg-[var(--bg-media)] overflow-hidden"
                          style={{ height: Math.max(130, node.h - 76) }}
                        >
                          {isGen ? (
                            <div className="flex flex-col items-center justify-center gap-2 p-4 text-center">
                              <Loader2 className="h-7 w-7 animate-spin text-[var(--accent)]" />
                              <span className="text-xs font-medium text-[var(--text-secondary)]">
                                AI 生成中…
                              </span>
                            </div>
                          ) : isFailed ? (
                            <div className="p-3 text-center text-xs text-rose-500">
                              <div className="font-semibold">生成失败</div>
                              <div className="mt-1 line-clamp-3 text-[11px] opacity-85">
                                {node.error || '未知错误'}
                              </div>
                            </div>
                          ) : node.mediaUrl ? (
                            <>
                              <img
                                src={node.mediaUrl}
                                alt={node.title}
                                draggable={false}
                                className="h-full w-full object-contain pointer-events-none"
                              />
                              <button
                                type="button"
                                onPointerDown={(e) => e.stopPropagation()}
                                onClick={() => setLightbox({ src: node.mediaUrl!, title: node.title })}
                                className="absolute right-2 top-2 rounded-lg bg-black/55 p-1.5 text-white opacity-0 backdrop-blur-sm transition group-hover:opacity-100 hover:bg-black/75 cursor-pointer"
                                title="放大查看无损原图"
                              >
                                <ZoomIn className="h-3.5 w-3.5" />
                              </button>
                              {node.naturalWidth && node.naturalHeight && (
                                <span className="absolute left-2 bottom-2 rounded-md bg-black/55 px-1.5 py-0.5 font-mono text-[9.5px] text-white/90">
                                  {node.naturalWidth}×{node.naturalHeight}
                                </span>
                              )}
                            </>
                          ) : null}
                        </div>

                        {/* Bottom Action Strip */}
                        {node.mediaUrl && !isGen && (
                          <div
                            onPointerDown={(e) => e.stopPropagation()}
                            className="flex items-center justify-between gap-1 border-t border-[var(--hairline)] px-2 py-1.5 text-[10.5px]"
                          >
                            <div className="flex items-center gap-1">
                              <button
                                type="button"
                                onClick={() =>
                                  spawnImageGenNode(node.x + node.w + 80, node.y, node.id)
                                }
                                className="inline-flex items-center gap-0.5 rounded-lg bg-[var(--accent-soft)] px-1.5 py-1 font-medium text-[var(--accent-text)] hover:brightness-95 cursor-pointer"
                                title="以当前图为参考图连出新的生图框"
                              >
                                <Sparkles className="h-3 w-3" /> 改图
                              </button>
                              <button
                                type="button"
                                onClick={() =>
                                  spawnVideoGenNode(node.x + node.w + 80, node.y, node.id)
                                }
                                className="inline-flex items-center gap-0.5 rounded-lg bg-emerald-500/12 px-1.5 py-1 font-medium text-emerald-700 dark:text-emerald-300 hover:brightness-95 cursor-pointer"
                                title="以当前图为参考图连出新的生视频框"
                              >
                                <Film className="h-3 w-3" /> 生视频
                              </button>
                              <button
                                type="button"
                                onClick={() => setEditingNode(node)}
                                className="inline-flex items-center gap-0.5 rounded-lg bg-[var(--bg-subtle)] px-1.5 py-1 font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
                                title="涂鸦标注、Ctrl等比例裁切、一键去小头、识别标人"
                              >
                                <Pencil className="h-3 w-3" /> 编辑
                              </button>
                            </div>
                            <div className="flex items-center gap-0.5">
                              {isSplit && onRequestImportToLeft && (
                                <button
                                  type="button"
                                  onClick={() => onRequestImportToLeft(node)}
                                  className="rounded-lg p-1 text-[var(--accent-text)] hover:bg-[var(--accent-soft)] cursor-pointer"
                                  title="一键无损导入到左侧资产库"
                                >
                                  <ArrowLeftRight className="h-3.5 w-3.5" />
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={() => handleCopyImageNode(node)}
                                className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                                title="复制无损 PNG 到剪贴板"
                              >
                                <Copy className="h-3.5 w-3.5" />
                              </button>
                              <a
                                href={node.mediaUrl}
                                download={`${node.title.replace(/[\\/:*?"<>|]/g, '_')}${getFileExtFromUrl(node.mediaUrl)}`}
                                className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                                title="下载无损原图"
                              >
                                <Download className="h-3.5 w-3.5" />
                              </a>
                            </div>
                          </div>
                        )}

                        {/* Right Output Port (Drag wire to connect to any ImageGen / VideoGen node!) */}
                        {node.mediaUrl && !isGen && (
                          <button
                            type="button"
                            onPointerDown={startWireFromRight}
                            title="按住拖出连线到「生图框」或「生视频框」作为参考图"
                            style={{ top: Math.min(node.h * 0.48, 120) - 9 }}
                            className="absolute -right-2.5 z-20 flex h-5 w-5 items-center justify-center rounded-full border-2 border-white bg-[var(--accent)] text-white shadow-md transition hover:scale-125 cursor-crosshair"
                          >
                            <Plus className="h-3 w-3" />
                          </button>
                        )}
                      </div>
                    )
                  }

                  // =================== VIDEO NODE ===================
                  if (node.type === 'video') {
                    const isGen = node.status === 'generating'
                    const isFailed = node.status === 'failed'
                    return (
                      <div
                        key={node.id}
                        style={{
                          left: node.x,
                          top: node.y,
                          width: node.w,
                          backgroundColor: 'var(--bg-surface)',
                          boxShadow: selected
                            ? '0 0 0 2px var(--accent), 0 12px 32px rgba(15,23,42,0.18)'
                            : '0 8px 24px rgba(15,23,42,0.12)',
                        }}
                        onClick={(e) => {
                          e.stopPropagation()
                          setSelectedNodeId(node.id)
                        }}
                        className="absolute rounded-2xl border border-[var(--hairline)] overflow-hidden transition-shadow"
                      >
                        <div
                          onPointerDown={startDragNode}
                          className="flex items-center justify-between gap-1.5 border-b border-[var(--hairline)] px-2.5 py-1.5 cursor-move"
                        >
                          <div className="flex items-center gap-1.5 min-w-0">
                            <Video className="h-3.5 w-3.5 shrink-0 text-emerald-600" />
                            <span className="truncate text-[11.5px] font-semibold text-[var(--text-primary)]">
                              {node.title}
                            </span>
                          </div>
                          <button
                            type="button"
                            onPointerDown={(e) => e.stopPropagation()}
                            onClick={() => deleteNode(node.id)}
                            className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--danger-soft)] hover:text-[var(--danger)] cursor-pointer"
                          >
                            <X className="h-3.5 w-3.5" />
                          </button>
                        </div>

                        <div
                          className="relative flex items-center justify-center bg-black"
                          style={{ height: Math.max(180, node.h - 76) }}
                        >
                          {isGen ? (
                            <div className="flex flex-col items-center justify-center gap-2 p-4 text-center text-white/85">
                              <Loader2 className="h-7 w-7 animate-spin text-emerald-400" />
                              <span className="text-xs">AI 视频生成中…</span>
                            </div>
                          ) : isFailed ? (
                            <div className="p-3 text-center text-xs text-rose-400">
                              <div className="font-semibold">生成失败</div>
                              <div className="mt-1 line-clamp-4 text-[11px] opacity-90">
                                {node.error || '未知错误'}
                              </div>
                            </div>
                          ) : node.mediaUrl ? (
                            <video
                              ref={(el) => {
                                if (el) videoElsRef.current.set(node.id, el)
                                else videoElsRef.current.delete(node.id)
                              }}
                              src={node.mediaUrl}
                              controls
                              playsInline
                              className="h-full w-full object-contain"
                            />
                          ) : null}
                        </div>

                        {node.mediaUrl && !isGen && (
                          <div
                            onPointerDown={(e) => e.stopPropagation()}
                            className="flex items-center justify-between gap-1 border-t border-[var(--hairline)] px-2 py-1.5 text-[10.5px]"
                          >
                            <button
                              type="button"
                              disabled={extractingVideoId === node.id}
                              onClick={() => handleExtractVideoFrame(node)}
                              className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent-soft)] px-2 py-1 font-medium text-[var(--accent-text)] hover:brightness-95 cursor-pointer disabled:opacity-50"
                              title="无损截取当前播放帧为画布上的新图片节点"
                            >
                              {extractingVideoId === node.id ? (
                                <Loader2 className="h-3 w-3 animate-spin" />
                              ) : (
                                <Camera className="h-3 w-3" />
                              )}
                              截当前帧到画布
                            </button>
                            <div className="flex items-center gap-1">
                              <button
                                type="button"
                                disabled={compressingVideoId === node.id}
                                onClick={() => handleCompressVideoNode(node)}
                                className="rounded-lg bg-[var(--bg-subtle)] px-1.5 py-1 font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer disabled:opacity-50"
                                title="压缩为 480P 轻量视频下载（方便发给 Gemini）"
                              >
                                {compressingVideoId === node.id ? '压缩中…' : '480P'}
                              </button>
                              <a
                                href={node.mediaUrl}
                                download={`${node.title.replace(/[\\/:*?"<>|]/g, '_')}.mp4`}
                                className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                                title="下载原片"
                              >
                                <Download className="h-3.5 w-3.5" />
                              </a>
                            </div>
                          </div>
                        )}
                      </div>
                    )
                  }

                  // =================== IMAGE GENERATOR NODE (空生图框) ===================
                  if (node.type === 'image_gen') {
                    const mKey =
                      node.modelKey ||
                      resolvePreferredCatalogKey(imageCatalog, getLastImageModelKey(), '')
                    const activeM = imageCatalog.find((m) => m.key === mKey) || imageCatalog[0]
                    const resList = activeM?.resolutions?.length ? activeM.resolutions : ['2K', '4K']
                    const ratioList = (activeM?.allowed_ratios || []).filter((r) => r && r !== 'auto')
                    const ratios =
                      ratioList.length > 0
                        ? ratioList
                        : ['16:9', '9:16', '1:1', '3:4', '4:3', '21:9']
                    const showQ = [
                      'zhenzhen-image-g-v2.6-lowprice',
                      'tt-image-2.5',
                      'tt-image-2.6',
                    ].includes(activeM?.model_id || '')
                    const busy = submittingNodeIds.includes(node.id)
                    return (
                      <div
                        key={node.id}
                        style={{
                          left: node.x,
                          top: node.y,
                          width: node.w,
                          backgroundColor: 'var(--bg-surface)',
                          boxShadow: selected
                            ? '0 0 0 2px var(--accent), 0 14px 36px rgba(15,23,42,0.18)'
                            : '0 8px 26px rgba(15,23,42,0.12)',
                        }}
                        onClick={(e) => {
                          e.stopPropagation()
                          setSelectedNodeId(node.id)
                        }}
                        className="absolute rounded-2xl border border-[var(--hairline)] overflow-visible transition-shadow"
                      >
                        {/* Left Input Port Indicator */}
                        <div
                          style={{ top: 112 }}
                          className="absolute -left-2.5 z-20 flex h-5 w-5 items-center justify-center rounded-full border-2 border-white bg-[var(--accent)] text-[9px] font-bold text-white shadow"
                          title="参考图接入口：从图片节点右侧拉线到此，或直接将图片拖到本框"
                        >
                          {incoming.length}
                        </div>

                        <div
                          onPointerDown={startDragNode}
                          className="flex items-center justify-between gap-2 border-b border-[var(--hairline)] px-3 py-2 cursor-move"
                        >
                          <div className="flex items-center gap-1.5 min-w-0">
                            <Sparkles className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
                            <span className="truncate text-xs font-semibold text-[var(--text-primary)]">
                              {node.title || '生图框'}
                            </span>
                          </div>
                          <div className="flex items-center gap-1.5 shrink-0">
                            {activeM?.price_label && (
                              <span className="rounded-md bg-amber-500/12 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-amber-700 dark:text-amber-300">
                                {activeM.price_label}
                              </span>
                            )}
                            <button
                              type="button"
                              onPointerDown={(e) => e.stopPropagation()}
                              onClick={() => deleteNode(node.id)}
                              className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--danger-soft)] hover:text-[var(--danger)] cursor-pointer"
                            >
                              <X className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        </div>

                        <div
                          onPointerDown={(e) => e.stopPropagation()}
                          className="p-3 space-y-2.5"
                        >
                          {/* Connected Reference Images Bar */}
                          <div className="rounded-xl bg-[var(--bg-subtle)] p-2">
                            {incoming.length === 0 ? (
                              <div className="text-[10.5px] text-[var(--text-muted)]">
                                未连入参考图（从画布图片右侧 <strong className="text-[var(--accent-text)]">+</strong> 拉线至此，或把左侧资产直接拖进本框）
                              </div>
                            ) : (
                              <div className="flex flex-wrap items-center gap-1.5">
                                {incoming.map(({ edge, node: refNode }, idx) => (
                                  <div
                                    key={edge.id}
                                    className="inline-flex items-center gap-1 rounded-lg bg-[var(--bg-surface)] px-1.5 py-1 text-[10.5px] ring-1 ring-[var(--hairline)]"
                                  >
                                    <span className="rounded bg-[var(--accent)] px-1 text-[9.5px] font-bold text-white">
                                      图{idx + 1}
                                    </span>
                                    {refNode.mediaUrl && (
                                      <img
                                        src={refNode.mediaUrl}
                                        alt={refNode.title}
                                        className="h-5 w-5 rounded object-cover"
                                      />
                                    )}
                                    <span className="max-w-[72px] truncate text-[var(--text-primary)]">
                                      {refNode.title}
                                    </span>
                                    <button
                                      type="button"
                                      onClick={() => deleteEdge(edge.id)}
                                      className="text-[var(--text-muted)] hover:text-rose-500 cursor-pointer"
                                      title="断开此参考图"
                                    >
                                      <X className="h-3 w-3" />
                                    </button>
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>

                          {/* Model & Params */}
                          <select
                            className="studio-input py-1 text-[11px]"
                            value={mKey}
                            onChange={(e) => {
                              const nextKey = e.target.value
                              setLastImageModelKey(nextKey)
                              const m = imageCatalog.find((x) => x.key === nextKey)
                              updateNodeFields(node.id, {
                                modelKey: nextKey,
                                resolution:
                                  m && m.resolutions.length > 0 && !m.resolutions.includes(node.resolution || '')
                                    ? m.resolutions[0]
                                    : node.resolution,
                              })
                            }}
                          >
                            {imageCatalog.map((m) => (
                              <option key={m.key} value={m.key}>
                                {m.name} · {m.price_label}
                              </option>
                            ))}
                          </select>

                          <div className={`grid gap-1.5 ${showQ ? 'grid-cols-4' : 'grid-cols-3'}`}>
                            <select
                              className="studio-input py-1 text-[11px]"
                              value={node.ratio || 'auto'}
                              onChange={(e) => updateNodeFields(node.id, { ratio: e.target.value })}
                              title="画幅比例"
                            >
                              <option value="auto">比例:自动</option>
                              {ratios.map((r) => (
                                <option key={r} value={r}>
                                  {r}
                                </option>
                              ))}
                            </select>
                            <select
                              className="studio-input py-1 text-[11px]"
                              value={node.resolution || resList[0]}
                              onChange={(e) =>
                                updateNodeFields(node.id, { resolution: e.target.value })
                              }
                              title="分辨率"
                            >
                              {resList.map((r) => (
                                <option key={r} value={r}>
                                  {r}
                                </option>
                              ))}
                            </select>
                            {showQ && (
                              <select
                                className="studio-input py-1 text-[11px]"
                                value={node.quality || '标准画质'}
                                onChange={(e) =>
                                  updateNodeFields(node.id, { quality: e.target.value })
                                }
                              >
                                {['低画质', '标准画质', '高清画质'].map((q) => (
                                  <option key={q} value={q}>
                                    {q}
                                  </option>
                                ))}
                              </select>
                            )}
                            <select
                              className="studio-input py-1 text-[11px]"
                              value={String(node.count || 1)}
                              onChange={(e) =>
                                updateNodeFields(node.id, { count: Number(e.target.value) })
                              }
                              title="同时生成张数（横向并排长出成品节点对比）"
                            >
                              <option value="1">1 张</option>
                              <option value="2">2 张</option>
                              <option value="4">4 张</option>
                            </select>
                          </div>

                          <textarea
                            rows={4}
                            value={node.prompt || ''}
                            onChange={(e) => updateNodeFields(node.id, { prompt: e.target.value })}
                            placeholder="输入生图/改图提示词，例如：参考图1的场景与光照，把图2的人物放进画面中央…"
                            className="studio-input text-xs leading-relaxed resize-y"
                          />

                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => handleRunImageGen(node)}
                            className="studio-btn-primary w-full py-2 text-xs font-semibold disabled:opacity-50"
                          >
                            {busy ? (
                              <>
                                <Loader2 className="h-3.5 w-3.5 animate-spin" /> 提交中…
                              </>
                            ) : (
                              <>
                                <Sparkles className="h-3.5 w-3.5" /> 生成图片
                                {incoming.length > 0 ? ` (${incoming.length}图参考)` : ''}
                              </>
                            )}
                          </button>
                        </div>
                      </div>
                    )
                  }

                  // =================== VIDEO GENERATOR NODE (空生视频框) ===================
                  const vmKey =
                    node.modelKey ||
                    resolvePreferredCatalogKey(videoCatalog, getLastVideoModelKey(), '')
                  const activeVM = videoCatalog.find((m) => m.key === vmKey) || videoCatalog[0]
                  const vResList = activeVM?.resolutions?.length ? activeVM.resolutions : ['720P']
                  const vRatios = activeVM?.allowed_ratios?.length
                    ? activeVM.allowed_ratios
                    : ['9:16', '16:9', '1:1']
                  const vDurs = activeVM?.allowed_durations?.length
                    ? activeVM.allowed_durations
                    : [4, 5, 8, 10, 15]
                  const excludedSet = new Set(node.excludedVoiceAssetIds || [])
                  const voiceNodes = incoming
                    .map((x) => x.node)
                    .filter((rn) => rn.assetId && rn.hasVoice)
                  const activeVoiceCount = voiceNodes.filter(
                    (rn) => !excludedSet.has(rn.assetId!),
                  ).length
                  const maxAudios =
                    typeof activeVM?.max_audios === 'number' ? activeVM.max_audios : null
                  const audioOver = maxAudios !== null && activeVoiceCount > maxAudios
                  const vBusy = submittingNodeIds.includes(node.id)

                  return (
                    <div
                      key={node.id}
                      style={{
                        left: node.x,
                        top: node.y,
                        width: node.w,
                        backgroundColor: 'var(--bg-surface)',
                        boxShadow: selected
                          ? '0 0 0 2px #10B981, 0 14px 36px rgba(15,23,42,0.18)'
                          : '0 8px 26px rgba(15,23,42,0.12)',
                      }}
                      onClick={(e) => {
                        e.stopPropagation()
                        setSelectedNodeId(node.id)
                      }}
                      className="absolute rounded-2xl border border-[var(--hairline)] overflow-visible transition-shadow"
                    >
                      <div
                        style={{ top: 112 }}
                        className="absolute -left-2.5 z-20 flex h-5 w-5 items-center justify-center rounded-full border-2 border-white bg-emerald-600 text-[9px] font-bold text-white shadow"
                        title="参考图接入口"
                      >
                        {incoming.length}
                      </div>

                      <div
                        onPointerDown={startDragNode}
                        className="flex items-center justify-between gap-2 border-b border-[var(--hairline)] px-3 py-2 cursor-move"
                      >
                        <div className="flex items-center gap-1.5 min-w-0">
                          <Film className="h-3.5 w-3.5 shrink-0 text-emerald-600" />
                          <span className="truncate text-xs font-semibold text-[var(--text-primary)]">
                            {node.title || '生视频框'}
                          </span>
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0">
                          {activeVM?.price_label && (
                            <span className="rounded-md bg-amber-500/12 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-amber-700 dark:text-amber-300">
                              {activeVM.price_label}
                            </span>
                          )}
                          <button
                            type="button"
                            onPointerDown={(e) => e.stopPropagation()}
                            onClick={() => deleteNode(node.id)}
                            className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--danger-soft)] hover:text-[var(--danger)] cursor-pointer"
                          >
                            <X className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>

                      <div
                        onPointerDown={(e) => e.stopPropagation()}
                        className="p-3 space-y-2.5"
                      >
                        {/* Connected Ref Images + Auto Character Voice Toggle */}
                        <div className="rounded-xl bg-[var(--bg-subtle)] p-2 space-y-1.5">
                          {incoming.length === 0 ? (
                            <div className="text-[10.5px] text-[var(--text-muted)]">
                              未连入参考图（从画布图片右侧 <strong className="text-emerald-600">+</strong> 拉线至此，或把左侧资产直接拖进本框）
                            </div>
                          ) : (
                            <div className="flex flex-wrap items-center gap-1.5">
                              {incoming.map(({ edge, node: refNode }, idx) => (
                                <div
                                  key={edge.id}
                                  className="inline-flex items-center gap-1 rounded-lg bg-[var(--bg-surface)] px-1.5 py-1 text-[10.5px] ring-1 ring-[var(--hairline)]"
                                >
                                  <span className="rounded bg-emerald-600 px-1 text-[9.5px] font-bold text-white">
                                    图{idx + 1}
                                  </span>
                                  {refNode.mediaUrl && (
                                    <img
                                      src={refNode.mediaUrl}
                                      alt={refNode.title}
                                      className="h-5 w-5 rounded object-cover"
                                    />
                                  )}
                                  <span className="max-w-[70px] truncate text-[var(--text-primary)]">
                                    {refNode.title}
                                  </span>
                                  <button
                                    type="button"
                                    onClick={() => deleteEdge(edge.id)}
                                    className="text-[var(--text-muted)] hover:text-rose-500 cursor-pointer"
                                  >
                                    <X className="h-3 w-3" />
                                  </button>
                                </div>
                              ))}
                            </div>
                          )}

                          {voiceNodes.length > 0 && (
                            <div className="flex flex-wrap items-center gap-1 pt-1 border-t border-[var(--hairline)]">
                              <span
                                className={`inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px] font-medium ${
                                  audioOver
                                    ? 'bg-rose-500/15 text-rose-600'
                                    : 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                                }`}
                              >
                                <Volume2 className="h-2.5 w-2.5" /> {activeVoiceCount} 个音色
                              </span>
                              {voiceNodes.map((vn) => {
                                const muted = excludedSet.has(vn.assetId!)
                                return (
                                  <button
                                    key={vn.id}
                                    type="button"
                                    onClick={() => {
                                      const cur = node.excludedVoiceAssetIds || []
                                      const next = muted
                                        ? cur.filter((id) => id !== vn.assetId)
                                        : [...cur, vn.assetId!]
                                      updateNodeFields(node.id, { excludedVoiceAssetIds: next })
                                    }}
                                    className={`inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[10px] transition cursor-pointer ${
                                      muted
                                        ? 'bg-[var(--bg-surface)] text-[var(--text-muted)] line-through opacity-60'
                                        : 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                                    }`}
                                    title={muted ? '点击恢复携带此人物音色' : '点击关闭此人物音色'}
                                  >
                                    {muted ? (
                                      <VolumeX className="h-2.5 w-2.5" />
                                    ) : (
                                      <Volume2 className="h-2.5 w-2.5" />
                                    )}
                                    <span className="max-w-[68px] truncate">
                                      {vn.voiceName || vn.title}
                                    </span>
                                  </button>
                                )
                              })}
                            </div>
                          )}
                        </div>

                        <select
                          className="studio-input py-1 text-[11px]"
                          value={vmKey}
                          onChange={(e) => {
                            const nextKey = e.target.value
                            setLastVideoModelKey(nextKey)
                            const m = videoCatalog.find((x) => x.key === nextKey)
                            updateNodeFields(node.id, {
                              modelKey: nextKey,
                              resolution:
                                m && m.resolutions.length > 0 && !m.resolutions.includes(node.resolution || '')
                                  ? m.resolutions[0]
                                  : node.resolution,
                            })
                          }}
                        >
                          {videoCatalog.map((m) => (
                            <option key={m.key} value={m.key}>
                              {m.name} · {m.price_label}
                            </option>
                          ))}
                        </select>

                        <div className="grid grid-cols-3 gap-1.5">
                          <select
                            className="studio-input py-1 text-[11px]"
                            value={node.ratio || '9:16'}
                            onChange={(e) => updateNodeFields(node.id, { ratio: e.target.value })}
                          >
                            {vRatios.map((r) => (
                              <option key={r} value={r}>
                                {r}
                              </option>
                            ))}
                          </select>
                          <select
                            className="studio-input py-1 text-[11px]"
                            value={node.resolution || vResList[0]}
                            onChange={(e) =>
                              updateNodeFields(node.id, { resolution: e.target.value })
                            }
                          >
                            {vResList.map((r) => (
                              <option key={r} value={r}>
                                {r}
                              </option>
                            ))}
                          </select>
                          <select
                            className="studio-input py-1 text-[11px]"
                            value={String(node.duration || 5)}
                            onChange={(e) =>
                              updateNodeFields(node.id, { duration: Number(e.target.value) })
                            }
                          >
                            {vDurs.map((d) => (
                              <option key={d} value={String(d)}>
                                {d}s
                              </option>
                            ))}
                          </select>
                        </div>

                        <textarea
                          rows={4}
                          value={node.prompt || ''}
                          onChange={(e) => updateNodeFields(node.id, { prompt: e.target.value })}
                          placeholder="输入视频提示词，例如：@图片1 中的人物缓慢转身看向镜头，自然微风吹动衣角…"
                          className="studio-input text-xs leading-relaxed resize-y"
                        />

                        <button
                          type="button"
                          disabled={vBusy}
                          onClick={() => handleRunVideoGen(node)}
                          className="inline-flex w-full items-center justify-center gap-1.5 rounded-xl bg-emerald-600 py-2 text-xs font-semibold text-white transition hover:bg-emerald-700 disabled:opacity-50 cursor-pointer"
                        >
                          {vBusy ? (
                            <>
                              <Loader2 className="h-3.5 w-3.5 animate-spin" /> 提交中…
                            </>
                          ) : (
                            <>
                              <Film className="h-3.5 w-3.5" /> 生成视频
                              {incoming.length > 0 ? ` (${incoming.length}图参考)` : ''}
                            </>
                          )}
                        </button>
                      </div>
                    </div>
                  )
                })}
              </div>

              {/* Quick Spawn Floating Menu (Double-Click or Wire Drop on Empty Space) */}
              {quickSpawn && (
                <div
                  style={{
                    left: quickSpawn.screenX,
                    top: quickSpawn.screenY,
                    backgroundColor: 'var(--bg-elevated)',
                    boxShadow: 'var(--shadow-modal)',
                  }}
                  onPointerDown={(e) => e.stopPropagation()}
                  className="absolute z-40 w-44 rounded-2xl border border-[var(--hairline)] p-1.5 space-y-1 backdrop-blur-xl"
                >
                  <div className="px-2 py-1 text-[10.5px] font-medium text-[var(--text-muted)]">
                    {quickSpawn.fromSourceId ? '连出新节点' : '在此新建'}
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      spawnImageGenNode(quickSpawn.worldX, quickSpawn.worldY, quickSpawn.fromSourceId)
                      setQuickSpawn(null)
                    }}
                    className="flex w-full items-center gap-2 rounded-xl px-2.5 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--accent-soft)] hover:text-[var(--accent-text)] cursor-pointer"
                  >
                    <Sparkles className="h-3.5 w-3.5 text-[var(--accent)]" /> 新建生图框
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      spawnVideoGenNode(quickSpawn.worldX, quickSpawn.worldY, quickSpawn.fromSourceId)
                      setQuickSpawn(null)
                    }}
                    className="flex w-full items-center gap-2 rounded-xl px-2.5 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-emerald-500/12 hover:text-emerald-700 cursor-pointer"
                  >
                    <Film className="h-3.5 w-3.5 text-emerald-600" /> 新建生视频框
                  </button>
                  {!quickSpawn.fromSourceId && (
                    <button
                      type="button"
                      onClick={() => {
                        setQuickSpawn(null)
                        uploadInputRef.current?.click()
                      }}
                      className="flex w-full items-center gap-2 rounded-xl px-2.5 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
                    >
                      <Upload className="h-3.5 w-3.5" /> 上传本地图/视频
                    </button>
                  )}
                </div>
              )}

              {/* Bottom-Right Zoom & Viewport HUD */}
              <div
                onPointerDown={(e) => e.stopPropagation()}
                style={{ backgroundColor: 'var(--bg-elevated)', boxShadow: 'var(--shadow-card)' }}
                className="absolute bottom-3 right-3 z-30 flex items-center gap-1 rounded-2xl border border-[var(--hairline)] px-2 py-1 text-xs backdrop-blur-md"
              >
                <button
                  type="button"
                  onClick={() => {
                    const nextZ = Math.max(0.2, Number((viewport.zoom * 0.85).toFixed(2)))
                    const next = { ...viewport, zoom: nextZ }
                    setViewport(next)
                    viewportRef.current = next
                    scheduleSave(nodesRef.current, edgesRef.current, next)
                  }}
                  className="rounded-lg p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] cursor-pointer"
                  title="缩小"
                >
                  <ZoomOut className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const next = { ...viewport, zoom: 1 }
                    setViewport(next)
                    viewportRef.current = next
                    scheduleSave(nodesRef.current, edgesRef.current, next)
                  }}
                  className="min-w-[44px] rounded-lg px-1.5 py-0.5 text-center font-mono text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
                  title="重置为 100%"
                >
                  {Math.round(viewport.zoom * 100)}%
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const nextZ = Math.min(2.4, Number((viewport.zoom * 1.18).toFixed(2)))
                    const next = { ...viewport, zoom: nextZ }
                    setViewport(next)
                    viewportRef.current = next
                    scheduleSave(nodesRef.current, edgesRef.current, next)
                  }}
                  className="rounded-lg p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] cursor-pointer"
                  title="放大"
                >
                  <ZoomIn className="h-3.5 w-3.5" />
                </button>
                <div className="mx-0.5 h-3.5 w-px bg-[var(--hairline)]" />
                <button
                  type="button"
                  onClick={handleFitView}
                  className="rounded-lg px-2 py-0.5 text-[11px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                  title="自动居中并适应全部节点"
                >
                  <RotateCcw className="inline h-3 w-3 mr-0.5" />
                  适应全图
                </button>
                {nodes.length > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      commitGraph([], [], true)
                      setSelectedNodeId(null)
                      notify('已清空画布（可 Ctrl+Z 撤销）', 'info')
                    }}
                    className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--danger-soft)] hover:text-[var(--danger)] cursor-pointer"
                    title="清空当前画布"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
            </>
          )}
        </div>
      </div>

      {/* Lossless Image Lightbox */}
      <ImageLightboxModal
        open={Boolean(lightbox)}
        src={lightbox?.src || ''}
        title={lightbox?.title || ''}
        onClose={() => setLightbox(null)}
      />

      {/* Full Asset Image Editor (Paint / Crop with Ctrl / 一键去小头 / 识别标人) directly on any Canvas Image Node! */}
      {editingNode && editingNode.mediaUrl && (
        <AssetImageEditorModal
          open={true}
          onClose={() => setEditingNode(null)}
          imageUrl={editingNode.mediaUrl}
          assetName={editingNode.title}
          isCharacter={editingNode.assetCategory === 'character'}
          assets={projectAssets}
          imageCatalog={imageCatalog}
          onSave={async (file, versionLabel) => {
            const cid = docIdRef.current
            if (!cid) return
            const uploaded = await api.uploadCanvasMedia(cid, file)
            const spawned = addMediaNodeToCanvas(
              {
                kind: 'image',
                title: `${editingNode.title}_${versionLabel}`,
                mediaUrl: uploaded.media_url,
                mediaPath: uploaded.media_path,
                width: uploaded.width,
                height: uploaded.height,
                assetId: editingNode.assetId,
                assetProjectId: editingNode.assetProjectId,
                assetCategory: editingNode.assetCategory,
              },
              { x: editingNode.x + editingNode.w + 56, y: editingNode.y },
            )
            commitGraph(
              nodesRef.current,
              [...edgesRef.current, { id: makeId('edge'), source: editingNode.id, target: spawned.id }],
              false,
            )
            notify(`已保存「${versionLabel}」为画布新节点`, 'success')
          }}
          onNotify={notify}
        />
      )}
    </div>
  )
}
