import {
  ArrowLeftRight,
  Camera,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  Crop,
  Download,
  FileText,
  Film,
  FolderOpen,
  Hand,
  HardDrive,
  History,
  Image as ImageIcon,
  Layers,
  LayoutGrid,
  List,
  Loader2,
  Maximize2,
  Minimize2,
  MousePointer2,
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
  Wand2,
  X,
  Zap,
  ZoomIn,
  ZoomOut,
} from 'lucide-react'
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api } from '../api/client'
import { useStudio } from '../context/StudioContext'
import { ModelSelect } from './ModelSelect'
import {
  broadcastCanvasGraph,
  subscribeCanvasGraph,
  subscribeStudioSync,
} from '../utils/crossTabSync'
import type {
  Asset,
  CanvasBrowseAsset,
  CanvasDoc,
  CanvasEdge,
  CanvasNode,
  CanvasNodeVersion,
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
  getDefaultImageModelParams,
  getLastImageModelKey,
  getLastVideoModelKey,
  isDapengyouImageModel,
  resolvePreferredCatalogKey,
  setLastImageModelKey,
  setLastVideoModelKey,
} from '../utils/modelPreferences'
import {
  CanvasInlineAnnotateOverlay,
  CanvasInlineCropOverlay,
} from './CanvasInlineEditorOverlay'
import {
  CanvasPromptEditor,
  type CanvasPromptEditorHandle,
} from './CanvasPromptEditor'
import { ImageLightboxModal } from './ImageLightboxModal'
import { Modal } from './OverlayPrimitives'
import { WASH_PRESETS } from '../utils/washPresets'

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

interface MediaDockState {
  mode: 'image' | 'video'
  prompt: string
  modelKey?: string
  ratio?: string
  resolution?: string
  quality?: string
  outputFormat?: string
  count?: number
  duration?: number
  extraRefIds: string[]
  excludedVoiceAssetIds: string[]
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

function getGenNodeSizeForRatio(ratio?: string): { w: number; h: number } {
  // 'auto' or unset defaults to crisp 16:9
  const raw = (ratio || '').trim().toLowerCase()
  let rw = 16
  let rh = 9
  if (raw && raw !== 'auto') {
    const m = raw.match(/^(\d+(?:\.\d+)?)\s*[:/x×]\s*(\d+(?:\.\d+)?)$/)
    if (m) {
      const a = Number(m[1])
      const b = Number(m[2])
      if (a > 0 && b > 0) {
        rw = a
        rh = b
      }
    }
  }
  const aspect = rw / rh
  // Balanced visual area: 16:9 -> 384x216, 9:16 -> 216x384, 1:1 -> 288x288
  const baseArea = 82944
  let w = Math.sqrt(baseArea * aspect)
  let h = w / aspect
  if (w > 420) {
    w = 420
    h = w / aspect
  }
  if (h > 400) {
    h = 400
    w = h * aspect
  }
  if (w < 190) {
    w = 190
    h = w / aspect
  }
  if (h < 150) {
    h = 150
    w = h * aspect
  }
  return { w: Math.round(w), h: Math.round(h) }
}

/**
 * Fit an image/video card to a balanced canvas size while strictly preserving
 * its exact natural aspect ratio (nw / nh) so there are never white/black bars.
 */
function computeMediaBox(
  nw?: number | null,
  nh?: number | null,
  kind: 'image' | 'video' = 'image',
): { w: number; h: number } {
  if (!nw || !nh || nw <= 0 || nh <= 0) {
    return kind === 'video' ? { w: 216, h: 384 } : { w: 280, h: 200 }
  }
  const aspect = nw / nh
  // Balanced visual area: 16:9 -> 360x203, 9:16 -> 203x360, 1:1 -> 270x270, 21:9 -> 413x177
  const baseArea = 73000
  let w = Math.sqrt(baseArea * aspect)
  let h = w / aspect
  const maxDim = 420
  if (w > maxDim) {
    w = maxDim
    h = w / aspect
  }
  if (h > maxDim) {
    h = maxDim
    w = h * aspect
  }
  return {
    w: Math.max(80, Math.round(w)),
    h: Math.max(80, Math.round(h)),
  }
}

function matchClosestStandardRatio(
  w?: number | null,
  h?: number | null,
  candidates?: string[],
): string | null {
  if (!w || !h || w <= 0 || h <= 0) return null
  const target = w / h
  const pool =
    candidates && candidates.length > 0
      ? candidates
      : ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3', '21:9']
  let bestLabel: string | null = null
  let bestDiff = Infinity
  for (const label of pool) {
    const m = label.match(/^(\d+(?:\.\d+)?)\s*:\s*(\d+(?:\.\d+)?)$/)
    if (!m) continue
    const val = Number(m[1]) / Number(m[2])
    const diff = Math.abs(Math.log(target / val))
    if (diff < bestDiff) {
      bestDiff = diff
      bestLabel = label
    }
  }
  return bestLabel
}

function analyzeRefImageRatios(
  refNodes: CanvasNode[],
  allowedRatios: string[],
): {
  resolvedRatio: string | null
  hasConflict: boolean
  distinctRatios: string[]
} {
  const labels: string[] = []
  for (const rn of refNodes) {
    const w = rn.naturalWidth || rn.w
    const h = rn.naturalHeight || rn.h
    const matched = matchClosestStandardRatio(w, h, allowedRatios)
    if (matched && !labels.includes(matched)) {
      labels.push(matched)
    }
  }
  if (labels.length === 0) {
    return { resolvedRatio: null, hasConflict: false, distinctRatios: [] }
  }
  if (labels.length === 1) {
    return { resolvedRatio: labels[0], hasConflict: false, distinctRatios: labels }
  }
  return { resolvedRatio: null, hasConflict: true, distinctRatios: labels }
}

// Floating title bar height above media & generator cards (h-6 = 24px + mb-1.5 = 6px)
const NODE_TITLE_ROW_OFFSET = 30

function getNodeHeaderOffset(node: Pick<CanvasNode, 'type'>): number {
  return node.type === 'text' ? 0 : NODE_TITLE_ROW_OFFSET
}

function getNodeWireAnchorY(node: Pick<CanvasNode, 'type' | 'y' | 'h'>): number {
  return node.y + getNodeHeaderOffset(node) + node.h / 2
}

/**
 * Distinguish AI-generated / generator nodes (which own a prompt dock for in-place iteration & versioning)
 * from pure static media nodes (uploaded / asset-library / extracted-frame / annotated / cropped),
 * which never pop a prompt dock on click and are referenced solely by wiring out to a new node.
 */
function isAiGeneratedNode(node: CanvasNode): boolean {
  if (node.type === 'image_gen' || node.type === 'video_gen') return true
  if (node.type !== 'image' && node.type !== 'video') return false
  // HD-enhanced output nodes are pure upscaled images — never pop an empty prompt dock below them
  if (
    node.type === 'image' &&
    (node.title === '高清' || node.title.startsWith('高清')) &&
    !(node.prompt || '').trim()
  ) {
    return false
  }
  if (Boolean((node.prompt || '').trim())) return true
  if (Array.isArray(node.versions) && node.versions.some((v) => Boolean((v.prompt || '').trim()))) {
    return true
  }
  return false
}

function dedupeCanvasNodesClient(rawNodes: CanvasNode[]): { nodes: CanvasNode[]; deduped: boolean } {
  const byId = new Map<string, number>()
  const out: CanvasNode[] = []
  let deduped = false

  const mergeVersions = (
    a?: CanvasNodeVersion[],
    b?: CanvasNodeVersion[],
  ): CanvasNodeVersion[] => {
    const res: CanvasNodeVersion[] = []
    const seen = new Map<string, number>()
    for (const list of [a || [], b || []]) {
      for (const v of list) {
        const url = (v?.mediaUrl || '').trim()
        if (!url) continue
        if (seen.has(url)) {
          const idx = seen.get(url)!
          res[idx] = { ...v, ...res[idx] }
        } else {
          seen.set(url, res.length)
          res.push({ ...v, id: v.id || makeId('ver') })
        }
      }
    }
    return res.slice(-50)
  }

  const snapOf = (n: CanvasNode): CanvasNodeVersion | null => {
    const url = (n.mediaUrl || '').trim()
    if (!url) return null
    return {
      id: makeId('ver'),
      mediaUrl: url,
      mediaPath: n.mediaPath,
      naturalWidth: n.naturalWidth,
      naturalHeight: n.naturalHeight,
      w: n.w,
      h: n.h,
      prompt: n.prompt,
      modelKey: n.modelKey,
      modelName: n.modelName,
      ratio: n.ratio,
      resolution: n.resolution,
      duration: n.duration,
      taskId: n.taskId,
      createdAt: new Date().toISOString(),
    }
  }

  for (const n of rawNodes) {
    if (!n?.id) continue
    if (!byId.has(n.id)) {
      byId.set(n.id, out.length)
      out.push(n)
      continue
    }
    deduped = true
    const idx = byId.get(n.id)!
    const prev = out[idx]
    let vers = mergeVersions(prev.versions, n.versions)
    const pSnap = snapOf(prev)
    if (pSnap) vers = mergeVersions(vers, [pSnap])
    const cSnap = snapOf(n)
    if (cSnap) vers = mergeVersions(vers, [cSnap])

    const prevStub = (prev.type === 'image_gen' || prev.type === 'video_gen') && !prev.mediaUrl
    const curStub = (n.type === 'image_gen' || n.type === 'video_gen') && !n.mediaUrl
    const merged: CanvasNode = curStub && !prevStub ? { ...n, ...prev } : { ...prev, ...n }
    if (vers.length > 0) {
      merged.versions = vers
      const act = vers.find((v) => v.mediaUrl === merged.mediaUrl) || vers[vers.length - 1]
      merged.activeVersionId = act?.id
    }
    out[idx] = merged
  }
  return { nodes: out, deduped }
}

function getNodeVersionsList(node: CanvasNode): CanvasNodeVersion[] {
  const list = Array.isArray(node.versions) ? [...node.versions] : []
  const curUrl = (node.mediaUrl || '').trim()
  if (curUrl && !list.some((v) => v.mediaUrl === curUrl)) {
    list.push({
      id: node.activeVersionId || `ver_cur_${node.id}`,
      mediaUrl: curUrl,
      mediaPath: node.mediaPath,
      naturalWidth: node.naturalWidth,
      naturalHeight: node.naturalHeight,
      w: node.w,
      h: node.h,
      prompt: node.prompt,
      modelKey: node.modelKey,
      modelName: node.modelName,
      ratio: node.ratio,
      resolution: node.resolution,
      duration: node.duration,
      taskId: node.taskId,
    })
  }
  return list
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
  const { notify, confirmDelete, refreshTasks, taskVersion, assetSyncVersion } = useStudio()

  const [doc, setDoc] = useState<CanvasDoc | null>(null)
  const [loading, setLoading] = useState(true)
  const [nodes, setNodes] = useState<CanvasNode[]>([])
  const [edges, setEdges] = useState<CanvasEdge[]>([])
  const [viewport, setViewport] = useState<CanvasViewport>({ x: 100, y: 70, zoom: 0.92 })
  const [selectedNodeIds, setSelectedNodeIds] = useState<string[]>([])
  const [interactionMode, setInteractionMode] = useState<'select' | 'pan'>('select')
  const [marqueeBox, setMarqueeBox] = useState<{
    startX: number
    startY: number
    curX: number
    curY: number
  } | null>(null)
  const [mediaDockMap, setMediaDockMap] = useState<Record<string, MediaDockState>>({})
  const [dockPromptHeight, setDockPromptHeight] = useState<number>(() => {
    try {
      const saved = Number(localStorage.getItem('mk_canvas_prompt_h'))
      if (Number.isFinite(saved) && saved >= 64 && saved <= 540) return Math.round(saved)
    } catch {
      // ignore
    }
    return 84
  })
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved'>('idle')

  const selectedIdSet = useMemo(() => new Set(selectedNodeIds), [selectedNodeIds])
  const singleSelectedNodeId = selectedNodeIds.length === 1 ? selectedNodeIds[0] : null
  const selectSingleNode = useCallback((id: string | null) => {
    setSelectedNodeIds(id ? [id] : [])
  }, [])

  // History for Undo/Redo
  const historyRef = useRef<Snapshot[]>([{ nodes: [], edges: [] }])
  const historyIdxRef = useRef<number>(0)
  const [historyMeta, setHistoryMeta] = useState({ canUndo: false, canRedo: false })

  // Model catalogs
  const [imageCatalog, setImageCatalog] = useState<CatalogModelItem[]>([])
  const [videoCatalog, setVideoCatalog] = useState<CatalogModelItem[]>([])

  // Floating Left Slide-out Panels (LibTV-style: overlays canvas edge without squeezing workspace!)
  const [leftOverlay, setLeftOverlay] = useState<'none' | 'assets' | 'nodes'>('none')
  const [browseProjectId, setBrowseProjectId] = useState<string>(projectId || '')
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

  // Stage & interactions
  const stageRef = useRef<HTMLDivElement | null>(null)
  const uploadInputRef = useRef<HTMLInputElement | null>(null)
  const textFileInputRef = useRef<HTMLInputElement | null>(null)
  const textImportTargetNodeIdRef = useRef<string | null>(null)
  const refUploadTargetGenIdRef = useRef<string | null>(null)
  const pendingUploadWorldPosRef = useRef<{ x: number; y: number } | null>(null)
  const videoElsRef = useRef<Map<string, HTMLVideoElement>>(new Map())
  const promptRefs = useRef<Map<string, CanvasPromptEditorHandle>>(new Map())
  const ratioSelectRefs = useRef<Map<string, HTMLSelectElement>>(new Map())

  const [spacePressed, setSpacePressed] = useState(false)
  const [isPanning, setIsPanning] = useState(false)
  const [canvasDragOver, setCanvasDragOver] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [submittingNodeIds, setSubmittingNodeIds] = useState<string[]>([])
  const [extractingVideoId, setExtractingVideoId] = useState<string | null>(null)
  const [compressingVideoId, setCompressingVideoId] = useState<string | null>(null)
  const [cacheStats, setCacheStats] = useState<{
    orphan_files: number
    orphan_bytes: number
    orphan_mb: number
  } | null>(null)
  const [cleaningCache, setCleaningCache] = useState(false)

  // Live @ mention picker inside generator prompt box
  const [atMenu, setAtMenu] = useState<{
    nodeId: string
    startIdx: number
    endIdx: number
    query: string
    activeIndex: number
  } | null>(null)

  // Quick "画布参考" popover inside a generator dock to pick existing canvas images
  const [canvasRefPickerNodeId, setCanvasRefPickerNodeId] = useState<string | null>(null)

  // Live connection wire state (supports single node OR multi-selected nodes!)
  const [wireDraft, setWireDraft] = useState<{
    sourceIds: string[]
    startX: number
    startY: number
    x2: number
    y2: number
  } | null>(null)

  // Quick spawn popover on empty canvas double-click or single/multi wire release
  const [quickSpawn, setQuickSpawn] = useState<{
    screenX: number
    screenY: number
    worldX: number
    worldY: number
    fromSourceIds?: string[]
    anchorWorldX?: number
    anchorWorldY?: number
  } | null>(null)

  // Lightbox & inline on-canvas editor (zero old modal popup!)
  const [lightbox, setLightbox] = useState<{ src: string; title: string } | null>(null)
  const [inlineEdit, setInlineEdit] = useState<{
    nodeId: string
    mode: 'annotate' | 'crop'
  } | null>(null)
  const [nodeMoreMenuId, setNodeMoreMenuId] = useState<string | null>(null)
  const [editingTextTitleId, setEditingTextTitleId] = useState<string | null>(null)
  const [versionModalNodeId, setVersionModalNodeId] = useState<string | null>(null)
  const [hoveredEdgeId, setHoveredEdgeId] = useState<string | null>(null)
  const [hdEnhancingNodeIds, setHdEnhancingNodeIds] = useState<string[]>([])
  // Canvas one-click wash modal state
  const [washTargetNode, setWashTargetNode] = useState<CanvasNode | null>(null)
  const [washModelId, setWashModelId] = useState('')
  const [washRatio, setWashRatio] = useState('auto')
  const [washRes, setWashRes] = useState('2K')
  const [washQuality, setWashQuality] = useState('标准画质')
  const [washFormat, setWashFormat] = useState('png')
  const [washPresetId, setWashPresetId] = useState(WASH_PRESETS[0].id)
  const [washPrompt, setWashPrompt] = useState(WASH_PRESETS[0].prompt)
  const [washSubmitting, setWashSubmitting] = useState(false)

  // Mutable refs for 60fps pointer drags & debounced auto-save
  const nodesRef = useRef<CanvasNode[]>(nodes)
  const edgesRef = useRef<CanvasEdge[]>(edges)
  const viewportRef = useRef<CanvasViewport>(viewport)
  const selectedNodeIdsRef = useRef<string[]>(selectedNodeIds)
  nodesRef.current = nodes
  edgesRef.current = edges
  viewportRef.current = viewport
  selectedNodeIdsRef.current = selectedNodeIds

  const saveTimerRef = useRef<number | null>(null)
  const pendingSaveRef = useRef<{
    cid: string
    nodes: CanvasNode[]
    edges: CanvasEdge[]
    viewport: CanvasViewport
  } | null>(null)
  const docIdRef = useRef<string | null>(null)
  const canvasRootRef = useRef<HTMLDivElement | null>(null)
  const canvasFocusedRef = useRef<boolean>(!isSplit)
  docIdRef.current = doc?.id || null
  const lastServerUpdatedAtRef = useRef<string>('')
  const wireDraftRef = useRef(wireDraft)
  wireDraftRef.current = wireDraft
  const inlineEditRef = useRef(inlineEdit)
  inlineEditRef.current = inlineEdit

  const panDragRef = useRef<{
    active: boolean
    startClientX: number
    startClientY: number
    origX: number
    origY: number
  }>({ active: false, startClientX: 0, startClientY: 0, origX: 0, origY: 0 })

  const marqueeRef = useRef<{
    active: boolean
    startX: number
    startY: number
    curX: number
    curY: number
    additive: boolean
    baseIds: string[]
  } | null>(null)

  const nodeDragRef = useRef<{
    active: boolean
    clickedNodeId: string | null
    shiftKey: boolean
    startClientX: number
    startClientY: number
    items: Array<{ id: string; origX: number; origY: number }>
    moved: boolean
  }>({
    active: false,
    clickedNodeId: null,
    shiftKey: false,
    startClientX: 0,
    startClientY: 0,
    items: [],
    moved: false,
  })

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
      pendingSaveRef.current = {
        cid,
        nodes: payloadNodes,
        edges: payloadEdges,
        viewport: payloadVp,
      }
      setSaveState('saving')
      saveTimerRef.current = window.setTimeout(() => {
        saveTimerRef.current = null
        pendingSaveRef.current = null
        api
          .updateCanvas(cid, {
            nodes: payloadNodes,
            edges: payloadEdges,
            viewport: payloadVp,
          })
          .then((saved) => {
            setDoc(saved)
            if (saved?.updated_at) lastServerUpdatedAtRef.current = saved.updated_at
            setSaveState('saved')
            onCanvasUpdated?.(saved)
          })
          .catch(() => setSaveState('idle'))
      }, 420)
    },
    [onCanvasUpdated],
  )

  // Flush any pending debounced save on unmount or pagehide so switching tabs/closing never drops the latest edit
  useEffect(() => {
    const flushPending = () => {
      const pending = pendingSaveRef.current
      if (!pending) return
      if (saveTimerRef.current) {
        window.clearTimeout(saveTimerRef.current)
        saveTimerRef.current = null
      }
      pendingSaveRef.current = null
      try {
        fetch(`/api/canvases/${encodeURIComponent(pending.cid)}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            nodes: pending.nodes,
            edges: pending.edges,
            viewport: pending.viewport,
          }),
          keepalive: true,
        }).catch(() => {})
      } catch {
        // ignore
      }
    }
    window.addEventListener('pagehide', flushPending)
    return () => {
      window.removeEventListener('pagehide', flushPending)
      flushPending()
    }
  }, [])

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
      if (docIdRef.current) {
        broadcastCanvasGraph(docIdRef.current, nextNodes, nextEdges)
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
    if (docIdRef.current) {
      broadcastCanvasGraph(docIdRef.current, snap.nodes, snap.edges)
    }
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
    if (docIdRef.current) {
      broadcastCanvasGraph(docIdRef.current, snap.nodes, snap.edges)
    }
    scheduleSave(snap.nodes, snap.edges, viewportRef.current)
  }, [scheduleSave, syncHistoryMeta])

  // Refresh canvas orphan cache stats gently so user can see reclaimable disk space
  const refreshCacheStats = useCallback(async () => {
    try {
      const st = await api.getCanvasCacheStats()
      setCacheStats({
        orphan_files: st.orphan_files,
        orphan_bytes: st.orphan_bytes,
        orphan_mb: st.orphan_mb,
      })
    } catch {
      // ignore
    }
  }, [])

  useEffect(() => {
    const t = window.setTimeout(() => {
      refreshCacheStats()
    }, 900)
    return () => window.clearTimeout(t)
  }, [nodes.length, taskVersion, refreshCacheStats])

  const formatSizeLabel = (mb: number) =>
    mb >= 1024 ? `${(mb / 1024).toFixed(2)} GB` : `${mb.toFixed(mb >= 10 ? 0 : 1)} MB`

  const handleCleanupCanvasCache = async () => {
    if (cleaningCache) return
    let st = cacheStats
    try {
      const fresh = await api.getCanvasCacheStats()
      st = {
        orphan_files: fresh.orphan_files,
        orphan_bytes: fresh.orphan_bytes,
        orphan_mb: fresh.orphan_mb,
      }
      setCacheStats(st)
    } catch {
      // use cached
    }
    if (!st || st.orphan_files === 0) {
      notify('当前没有可清理的画布废弃缓存文件', 'info')
      return
    }
    const sizeText = formatSizeLabel(st.orphan_mb)
    const ok = await confirmDelete({
      title: '清理画布废弃缓存',
      message: `将永久清理 ${st.orphan_files} 个已从画布删除的废弃上传/生成文件（共可释放 ${sizeText}）。\n\n当前画布上的所有节点、节点的「历史版本」以及项目资产库原图均不受任何影响。`,
      confirmLabel: `确认清理 (${sizeText})`,
    })
    if (!ok) return
    setCleaningCache(true)
    try {
      const res = await api.cleanupCanvasCache()
      await refreshCacheStats()
      notify(
        `已清理 ${res.deleted_files} 个画布废弃文件，释放 ${formatSizeLabel(res.freed_mb)} 硬盘空间`,
        'success',
      )
    } catch (e: any) {
      notify(e?.message || '清理画布缓存失败', 'error')
    } finally {
      setCleaningCache(false)
    }
  }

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

  // Only re-load canvas document when its identity changes (switching episodes under scope='project' shares the exact same canvas without reloading!)
  const loadEpisodeId = scope === 'episode' ? episodeId : undefined

  // Load canvas document
  useEffect(() => {
    let cancelled = false
    const load = async () => {
      setLoading(true)
      try {
        let loaded: CanvasDoc | null = null
        if (canvasId) {
          loaded = await api.getCanvas(canvasId)
        } else if (scope === 'episode' && projectId && loadEpisodeId) {
          loaded = await api.getOrCreateScopedCanvas('episode', projectId, loadEpisodeId)
        } else if (scope === 'project' && projectId) {
          loaded = await api.getOrCreateScopedCanvas('project', projectId)
        }
        if (cancelled || !loaded) return
        setDoc(loaded)
        if (loaded.updated_at) lastServerUpdatedAtRef.current = loaded.updated_at
        const rawNodes = Array.isArray(loaded.nodes) ? loaded.nodes : []
        const { nodes: dedupedRaw, deduped: wasDeduped } = dedupeCanvasNodesClient(rawNodes)
        const nList = dedupedRaw.map((n) => {
          if (n.type === 'image_gen' || n.type === 'video_gen') {
            const targetRatio = n.ratio || (n.type === 'video_gen' ? '9:16' : 'auto')
            const sz = getGenNodeSizeForRatio(targetRatio)
            if (n.w !== sz.w || n.h !== sz.h) {
              return { ...n, w: sz.w, h: sz.h }
            }
          }
          // Orphaned generating node without backend taskId (e.g. interrupted before reload)
          if (n.status === 'generating' && !n.taskId) {
            return {
              ...n,
              status: 'failed' as const,
              error: '上次请求在页面刷新时中断，请删除此节点后重新发起',
            }
          }
          return n
        })
        const eList = Array.isArray(loaded.edges) ? loaded.edges : []
        const vp =
          loaded.viewport && typeof loaded.viewport.zoom === 'number'
            ? loaded.viewport
            : { x: 100, y: 70, zoom: 0.92 }
        setNodes(nList)
        setEdges(eList)
        setViewport(vp)
        nodesRef.current = nList
        edgesRef.current = eList
        viewportRef.current = vp
        historyRef.current = [{ nodes: nList, edges: eList }]
        historyIdxRef.current = 0
        syncHistoryMeta()
        setSelectedNodeIds([])
        setSaveState('idle')
        if (wasDeduped && loaded.id) {
          // Persist cleaned deduplicated version history once
          api.updateCanvas(loaded.id, { nodes: nList, edges: eList, viewport: vp }).catch(() => {})
        }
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
  }, [canvasId, scope, projectId, loadEpisodeId, notify, syncHistoryMeta])

  useEffect(() => {
    if (projectId) setBrowseProjectId(projectId)
    setBrowseEpisodeMode(episodeNumber ? 'current' : 'all')
  }, [projectId, episodeNumber])

  // Fetch project list first (when no project chosen yet) OR selected project's assets
  const loadBrowseAssets = useCallback(async () => {
    setBrowseLoading(true)
    try {
      if (!browseProjectId) {
        const projs = await api.listProjects()
        setBrowseProjects(
          (projs || []).map((p) => ({
            id: p.id,
            name: p.name,
            style_name: p.style_name || '',
            video_ratio: p.video_ratio || '',
          })),
        )
        setBrowseEpisodes([])
        setBrowseAssets([])
        return
      }
      let targetEp: number | undefined
      if (browseEpisodeMode === 'current' && episodeNumber && browseProjectId === projectId) {
        targetEp = episodeNumber
      } else if (browseEpisodeMode !== 'all' && /^\d+$/.test(browseEpisodeMode)) {
        targetEp = Number(browseEpisodeMode)
      }
      const res = await api.browseCanvasAssets({
        projectId: browseProjectId,
        episodeNumber: targetEp,
        category: browseCategory,
        q: browseSearch,
      })
      setBrowseProjects(res.projects || [])
      setBrowseEpisodes(res.episodes || [])
      setBrowseAssets(res.assets || [])
    } catch {
      // ignore transient errors
    } finally {
      setBrowseLoading(false)
    }
  }, [browseProjectId, browseEpisodeMode, browseCategory, browseSearch, episodeNumber, projectId])

  useEffect(() => {
    if (leftOverlay !== 'assets') return
    const t = window.setTimeout(() => {
      loadBrowseAssets()
    }, 120)
    return () => window.clearTimeout(t)
  }, [leftOverlay, loadBrowseAssets, assetSyncVersion])

  // Apply a remote canvas update (from another open tab/episode/window or backend task completion)
  // Never calls scheduleSave (prevents echo loops) and never overwrites local viewport or active drag/edit!
  const applyRemoteCanvasGraph = useCallback(
    (remoteNodes: CanvasNode[], remoteEdges: CanvasEdge[], remoteUpdatedAt?: string) => {
      if (remoteUpdatedAt) {
        lastServerUpdatedAtRef.current = remoteUpdatedAt
      }
      if (
        nodeDragRef.current.active ||
        wireDraftRef.current ||
        inlineEditRef.current ||
        saveTimerRef.current !== null
      ) {
        return
      }
      const curSig = JSON.stringify({ n: nodesRef.current, e: edgesRef.current })
      const cleanRemote = dedupeCanvasNodesClient(remoteNodes).nodes
      const nextSig = JSON.stringify({ n: cleanRemote, e: remoteEdges })
      if (curSig === nextSig) return

      setNodes(cleanRemote)
      setEdges(remoteEdges)
      nodesRef.current = cleanRemote
      edgesRef.current = remoteEdges

      const idSet = new Set(cleanRemote.map((n) => n.id))
      setSelectedNodeIds((prev) => {
        const filtered = prev.filter((id) => idSet.has(id))
        return filtered.length === prev.length ? prev : filtered
      })

      // Also upgrade completed nodes inside Undo/Redo snapshots so Ctrl+Z never reverts a finished image/video back to "AI 生成中"
      const mergedMap = new Map(cleanRemote.map((m) => [m.id, m]))
      historyRef.current = historyRef.current.map((snap) => ({
        ...snap,
        nodes: snap.nodes.map((sn) => {
          const latest = mergedMap.get(sn.id)
          if (latest && sn.status === 'generating' && latest.status !== 'generating') {
            return {
              ...sn,
              status: latest.status,
              error: latest.error ?? null,
              mediaUrl: latest.mediaUrl ?? sn.mediaUrl,
              mediaPath: latest.mediaPath ?? sn.mediaPath,
              naturalWidth: latest.naturalWidth ?? sn.naturalWidth,
              naturalHeight: latest.naturalHeight ?? sn.naturalHeight,
              w: latest.w ?? sn.w,
              h: latest.h ?? sn.h,
              modelName: latest.modelName ?? sn.modelName,
              versions: latest.versions ?? sn.versions,
              activeVersionId: latest.activeVersionId ?? sn.activeVersionId,
            }
          }
          return sn
        }),
      }))
    },
    [],
  )

  const syncCanvasFromServer = useCallback(
    async (force = false) => {
      const cid = docIdRef.current
      if (!cid) return
      if (
        !force &&
        (nodeDragRef.current.active ||
          wireDraftRef.current ||
          inlineEditRef.current ||
          saveTimerRef.current !== null)
      ) {
        return
      }
      try {
        const fresh = await api.getCanvas(cid)
        if (!fresh || fresh.id !== docIdRef.current || !Array.isArray(fresh.nodes)) return
        if (
          !force &&
          fresh.updated_at &&
          fresh.updated_at === lastServerUpdatedAtRef.current
        ) {
          return
        }
        applyRemoteCanvasGraph(
          fresh.nodes,
          Array.isArray(fresh.edges) ? fresh.edges : [],
          fresh.updated_at,
        )
      } catch {
        // ignore transient network error
      }
    },
    [applyRemoteCanvasGraph],
  )

  // 1) Live sync whenever ANY backend AI task finishes (even if started from another tab/episode/browser!)
  useEffect(() => {
    if (!docIdRef.current) return
    syncCanvasFromServer(true)
  }, [taskVersion, syncCanvasFromServer])

  // 2) Instant cross-tab & cross-window real-time sync (BroadcastChannel + API mutation + focus + idle cross-browser sync)
  useEffect(() => {
    let fetchTimer: number | null = null
    const debouncedFetch = () => {
      if (fetchTimer) window.clearTimeout(fetchTimer)
      fetchTimer = window.setTimeout(() => {
        fetchTimer = null
        syncCanvasFromServer(true)
      }, 120)
    }

    const unsubGraph = subscribeCanvasGraph(
      (evt) => {
        if (!docIdRef.current || evt.canvasId !== docIdRef.current) return
        if (Array.isArray(evt.nodes) && Array.isArray(evt.edges)) {
          applyRemoteCanvasGraph(
            evt.nodes as CanvasNode[],
            evt.edges as CanvasEdge[],
            evt.updatedAt,
          )
        }
      },
      (pingCanvasId) => {
        if (docIdRef.current && pingCanvasId === docIdRef.current) {
          debouncedFetch()
        }
      },
    )

    const unsubApi = subscribeStudioSync((evt) => {
      if (
        evt.scope === 'canvas' &&
        docIdRef.current &&
        (!evt.canvasId || evt.canvasId === docIdRef.current)
      ) {
        debouncedFetch()
      }
    })

    const onFocusOrVisible = () => {
      if (document.visibilityState === 'hidden') return
      syncCanvasFromServer(false)
    }
    window.addEventListener('focus', onFocusOrVisible)
    document.addEventListener('visibilitychange', onFocusOrVisible)

    // Gentle cross-browser fallback (e.g. Chrome + Edge side-by-side): only applies if updated_at changed
    const pollId = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        syncCanvasFromServer(false)
      }
    }, 3500)

    return () => {
      unsubGraph()
      unsubApi()
      if (fetchTimer) window.clearTimeout(fetchTimer)
      window.removeEventListener('focus', onFocusOrVisible)
      document.removeEventListener('visibilitychange', onFocusOrVisible)
      window.clearInterval(pollId)
    }
  }, [applyRemoteCanvasGraph, syncCanvasFromServer])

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
    if (!el) return { x: 260, y: 180 }
    return {
      x: (el.clientWidth / 2 - vp.x) / vp.zoom,
      y: (el.clientHeight / 2 - vp.y) / vp.zoom,
    }
  }, [])

  const focusNodeInView = useCallback(
    (node: CanvasNode) => {
      const el = stageRef.current
      if (!el) return
      const z = viewportRef.current.zoom || 1
      const cx = node.x + node.w / 2
      const cy = node.y + node.h / 2
      const next: CanvasViewport = {
        x: Math.round(el.clientWidth / 2 - cx * z),
        y: Math.round(el.clientHeight / 2 - cy * z),
        zoom: z,
      }
      setViewport(next)
      viewportRef.current = next
      selectSingleNode(node.id)
      scheduleSave(nodesRef.current, edgesRef.current, next)
    },
    [scheduleSave, selectSingleNode],
  )

  const handleFitView = useCallback(() => {
    const el = stageRef.current
    const list = nodesRef.current
    if (!el || list.length === 0) {
      const next = { x: 100, y: 70, zoom: 0.92 }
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
      // Account for floating dock below generator nodes
      const extraH = n.type === 'image_gen' || n.type === 'video_gen' ? 230 : 0
      if (n.y + n.h + extraH > maxY) maxY = n.y + n.h + extraH
    }
    const pad = 72
    const bw = Math.max(240, maxX - minX)
    const bh = Math.max(240, maxY - minY)
    const z = Math.max(
      0.22,
      Math.min(1.1, Math.min((el.clientWidth - pad * 2) / bw, (el.clientHeight - pad * 2) / bh)),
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

  // Non-overlapping placement helper
  const findFreeWorldPos = useCallback(
    (cardW: number, cardH: number, preferX?: number, preferY?: number) => {
      const center = getViewportCenterWorld()
      const startX = Math.round(preferX ?? center.x - cardW / 2)
      const startY = Math.round(preferY ?? center.y - cardH / 2 - 40)
      const existing = nodesRef.current
      const overlaps = (x: number, y: number) =>
        existing.some((n) => {
          const nh = n.h + (n.type === 'image_gen' || n.type === 'video_gen' ? 210 : 0)
          return (
            x < n.x + n.w + 28 &&
            x + cardW + 28 > n.x &&
            y < n.y + nh + 28 &&
            y + cardH + 28 > n.y
          )
        })
      if (!overlaps(startX, startY)) return { x: startX, y: startY }
      for (let row = 0; row < 6; row++) {
        for (let col = 0; col < 5; col++) {
          const cx = startX + col * (cardW + 52)
          const cy = startY + row * (cardH + 56)
          if (!overlaps(cx, cy)) return { x: cx, y: cy }
        }
      }
      return { x: startX + existing.length * 44, y: startY + existing.length * 36 }
    },
    [getViewportCenterWorld],
  )

  const collectTextPromptsFromSources = useCallback((sourceIds: string[]): string => {
    if (!sourceIds.length) return ''
    const nodeMap = new Map(nodesRef.current.map((n) => [n.id, n]))
    const texts: string[] = []
    for (const sid of sourceIds) {
      const src = nodeMap.get(sid)
      if (src && src.type === 'text' && (src.prompt || '').trim()) {
        texts.push((src.prompt || '').trim())
      }
    }
    return texts.join('\n\n')
  }, [])

  const mergePromptText = useCallback((existing: string, incoming: string): string => {
    const inc = (incoming || '').trim()
    if (!inc) return existing || ''
    const cur = (existing || '').trim()
    if (!cur) return inc
    if (cur.includes(inc)) return existing
    return `${cur}\n${inc}`
  }, [])

  const spawnTextNode = useCallback(
    (
      worldX?: number,
      worldY?: number,
      initialTitle?: string,
      initialPrompt?: string,
      centerAtPoint = false,
    ) => {
      const w = 310
      const h = 230
      const pos =
        worldX !== undefined && worldY !== undefined
          ? {
              x: Math.round(centerAtPoint ? worldX - w / 2 : worldX),
              y: Math.round(centerAtPoint ? worldY - h / 2 : worldY),
            }
          : findFreeWorldPos(w, h)
      const seq = nodesRef.current.filter((n) => n.type === 'text').length + 1
      const newNode: CanvasNode = {
        id: makeId('node'),
        type: 'text',
        x: pos.x,
        y: pos.y,
        w,
        h,
        title: (initialTitle || '').trim() || `文本提示词 ${seq}`,
        status: 'ready',
        prompt: initialPrompt || '',
      }
      commitGraph([...nodesRef.current, newNode], edgesRef.current, true)
      selectSingleNode(newNode.id)
      return newNode
    },
    [findFreeWorldPos, commitGraph, selectSingleNode],
  )

  const handleImportTextFileToNode = useCallback(
    async (files: FileList | null) => {
      if (!files || files.length === 0) return
      const f = files[0]
      const targetId = textImportTargetNodeIdRef.current
      textImportTargetNodeIdRef.current = null
      if (textFileInputRef.current) textFileInputRef.current.value = ''
      try {
        const text = (await f.text()).replace(/^\uFEFF/, '')
        const cleanTitle = f.name.replace(/\.[^.]+$/, '') || '文本提示词'
        if (targetId) {
          const exists = nodesRef.current.find((n) => n.id === targetId && n.type === 'text')
          if (exists) {
            const nextNodes = nodesRef.current.map((n) =>
              n.id === targetId
                ? {
                    ...n,
                    title: n.title.startsWith('文本提示词') ? cleanTitle : n.title,
                    prompt: text,
                  }
                : n,
            )
            commitGraph(nextNodes, edgesRef.current, true)
            notify(`已导入文本文件「${f.name}」（${text.length} 字）`, 'success')
            return
          }
        }
        spawnTextNode(undefined, undefined, cleanTitle, text)
        notify(`已上传文本节点「${cleanTitle}」（${text.length} 字）`, 'success')
      } catch (err: any) {
        notify(err?.message || '读取文本文件失败', 'error')
      }
    },
    [commitGraph, notify, spawnTextNode],
  )

  // Node factories (LibTV-style sleek frame dimensions; supports 1 or multiple wired source IDs!)
  const spawnImageGenNode = useCallback(
    (
      worldX?: number,
      worldY?: number,
      connectFrom?: string | string[],
      centerAtPoint = false,
      initialPrompt?: string,
    ) => {
      const sz = getGenNodeSizeForRatio('auto')
      const pos =
        worldX !== undefined && worldY !== undefined
          ? {
              x: Math.round(centerAtPoint ? worldX - sz.w / 2 : worldX),
              y: Math.round(centerAtPoint ? worldY - sz.h / 2 : worldY),
            }
          : findFreeWorldPos(sz.w, sz.h)
      const preferredModel = resolvePreferredCatalogKey(imageCatalog, getLastImageModelKey(), '')
      const mObj = imageCatalog.find((m) => m.key === preferredModel) || imageCatalog[0]
      const dpDefs = getDefaultImageModelParams(mObj)
      const seq = nodesRef.current.filter((n) => n.type === 'image_gen').length + 1
      const fromIds = Array.isArray(connectFrom)
        ? connectFrom
        : connectFrom
          ? [connectFrom]
          : []
      const autoPrompt = initialPrompt ?? collectTextPromptsFromSources(fromIds)
      const newNode: CanvasNode = {
        id: makeId('node'),
        type: 'image_gen',
        x: pos.x,
        y: pos.y,
        w: sz.w,
        h: sz.h,
        title: `图片节点 ${seq}`,
        status: 'idle',
        prompt: autoPrompt,
        modelKey: preferredModel,
        ratio: 'auto',
        resolution: dpDefs.resolution,
        quality: dpDefs.quality,
        outputFormat: dpDefs.outputFormat,
        count: 1,
      }
      const newEdges: CanvasEdge[] = fromIds.map((sid) => ({
        id: makeId('edge'),
        source: sid,
        target: newNode.id,
      }))
      const nextNodes = [...nodesRef.current, newNode]
      const nextEdges = [...edgesRef.current, ...newEdges]
      commitGraph(nextNodes, nextEdges)
      selectSingleNode(newNode.id)
      if (autoPrompt) {
        notify('已自动填入连接的文本提示词', 'success')
      }
      return newNode
    },
    [findFreeWorldPos, imageCatalog, commitGraph, selectSingleNode, collectTextPromptsFromSources, notify],
  )

  const spawnVideoGenNode = useCallback(
    (
      worldX?: number,
      worldY?: number,
      connectFrom?: string | string[],
      centerAtPoint = false,
    ) => {
      const sz = getGenNodeSizeForRatio('9:16')
      const pos =
        worldX !== undefined && worldY !== undefined
          ? {
              x: Math.round(centerAtPoint ? worldX - sz.w / 2 : worldX),
              y: Math.round(centerAtPoint ? worldY - sz.h / 2 : worldY),
            }
          : findFreeWorldPos(sz.w, sz.h)
      const preferredModel = resolvePreferredCatalogKey(videoCatalog, getLastVideoModelKey(), '')
      const mObj = videoCatalog.find((m) => m.key === preferredModel) || videoCatalog[0]
      const seq = nodesRef.current.filter((n) => n.type === 'video_gen').length + 1
      const fromIds = Array.isArray(connectFrom)
        ? connectFrom
        : connectFrom
          ? [connectFrom]
          : []
      const autoPrompt = collectTextPromptsFromSources(fromIds)
      const newNode: CanvasNode = {
        id: makeId('node'),
        type: 'video_gen',
        x: pos.x,
        y: pos.y,
        w: sz.w,
        h: sz.h,
        title: `视频节点 ${seq}`,
        status: 'idle',
        prompt: autoPrompt,
        modelKey: preferredModel,
        ratio: '9:16',
        resolution: mObj?.resolutions?.[0] || '720P',
        duration: 5,
        excludedVoiceAssetIds: [],
      }
      const newEdges: CanvasEdge[] = fromIds.map((sid) => ({
        id: makeId('edge'),
        source: sid,
        target: newNode.id,
      }))
      const nextNodes = [...nodesRef.current, newNode]
      const nextEdges = [...edgesRef.current, ...newEdges]
      commitGraph(nextNodes, nextEdges)
      selectSingleNode(newNode.id)
      if (autoPrompt) {
        notify('已自动填入连接的文本提示词', 'success')
      }
      return newNode
    },
    [findFreeWorldPos, videoCatalog, commitGraph, selectSingleNode, collectTextPromptsFromSources, notify],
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
      const { w: cardW, h: cardH } = computeMediaBox(item.width, item.height, item.kind)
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
      if (!autoConnectTargetId) selectSingleNode(node.id)
      return node
    },
    [findFreeWorldPos, commitGraph, selectSingleNode],
  )

  // Convert an empty generator node in-place into a loaded image/video node while preserving its dock settings
  const replaceEmptyNodeWithMedia = useCallback(
    (
      emptyNode: CanvasNode,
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
    ) => {
      const { w: cardW, h: cardH } = computeMediaBox(item.width, item.height, item.kind)
      const nextX = Math.round(emptyNode.x + (emptyNode.w - cardW) / 2)
      const replaced: CanvasNode = {
        ...emptyNode,
        type: item.kind,
        x: nextX,
        w: cardW,
        h: cardH,
        title: item.title || emptyNode.title,
        status: 'ready',
        error: null,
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
        // Uploading a static media file into an empty slot turns it into a pure static media node
        prompt: undefined,
        modelKey: undefined,
        modelName: undefined,
        taskId: undefined,
        versions: undefined,
        activeVersionId: undefined,
      }
      const nextNodes = nodesRef.current.map((n) => (n.id === emptyNode.id ? replaced : n))
      commitGraph(nextNodes, edgesRef.current, true)
      selectSingleNode(emptyNode.id)
      return replaced
    },
    [commitGraph, selectSingleNode],
  )

  const handleUploadLocalFiles = useCallback(
    async (
      files: FileList | File[] | null,
      worldPos?: { x: number; y: number },
      connectToGenId?: string | null,
    ) => {
      const cid = docIdRef.current
      if (!cid || !files || files.length === 0) return
      setUploading(true)
      try {
        const rawFiles = Array.from(files)
        const textFiles = rawFiles.filter(
          (f) => f.type === 'text/plain' || /\.(txt|md)$/i.test(f.name),
        )
        const list = rawFiles.filter(
          (f) =>
            f.type.startsWith('image/') ||
            f.type.startsWith('video/') ||
            /\.(png|jpe?g|webp|gif|bmp|mp4|mov|webm|mkv)$/i.test(f.name),
        )
        if (textFiles.length > 0) {
          let tidx = 0
          for (const tf of textFiles) {
            const txt = (await tf.text()).replace(/^\uFEFF/, '')
            const cleanTitle = tf.name.replace(/\.[^.]+$/, '') || '文本提示词'
            spawnTextNode(
              worldPos ? worldPos.x + tidx * 36 : undefined,
              worldPos ? worldPos.y + tidx * 28 : undefined,
              cleanTitle,
              txt,
            )
            tidx += 1
          }
          if (list.length === 0) {
            notify(`已上传 ${textFiles.length} 个文本提示词节点`, 'success')
            return
          }
        }
        if (list.length === 0) {
          notify('仅支持上传图片、视频或文本 (.txt / .md) 文件', 'error')
          return
        }
        const targetNode = connectToGenId
          ? nodesRef.current.find((n) => n.id === connectToGenId)
          : null
        const targetIsGen =
          targetNode && (targetNode.type === 'image_gen' || targetNode.type === 'video_gen')
        const targetHasIncomingRefs = targetIsGen
          ? edgesRef.current.some((ed) => ed.target === targetNode.id)
          : false
        // Empty generator node (no wired references yet) -> replace the empty node IN-PLACE!
        const shouldReplaceEmpty = Boolean(targetIsGen && !targetHasIncomingRefs)

        let idx = 0
        const uploadedIds: string[] = []
        let replacedInPlace = false
        for (const f of list) {
          const uploaded = await api.uploadCanvasMedia(cid, f)
          const title = uploaded.filename.replace(/\.[^.]+$/, '') || '本地素材'
          if (shouldReplaceEmpty && targetNode && idx === 0) {
            replaceEmptyNodeWithMedia(targetNode, {
              kind: uploaded.kind,
              title,
              mediaUrl: uploaded.media_url,
              mediaPath: uploaded.media_path,
              width: uploaded.width,
              height: uploaded.height,
            })
            replacedInPlace = true
          } else {
            const pos = targetNode
              ? { x: targetNode.x - 340, y: targetNode.y + (idx - (replacedInPlace ? 1 : 0)) * 230 }
              : worldPos
                ? { x: worldPos.x + idx * 36, y: worldPos.y + idx * 28 }
                : undefined
            const created = addMediaNodeToCanvas(
              {
                kind: uploaded.kind,
                title,
                mediaUrl: uploaded.media_url,
                mediaPath: uploaded.media_path,
                width: uploaded.width,
                height: uploaded.height,
              },
              pos,
              targetNode && !replacedInPlace ? targetNode.id : undefined,
            )
            if (uploaded.kind === 'image') uploadedIds.push(created.id)
          }
          idx += 1
        }
        if (targetNode && !replacedInPlace && uploadedIds.length > 0) {
          selectSingleNode(targetNode.id)
        }
        notify(
          replacedInPlace
            ? uploadedIds.length > 0
              ? `已替换空节点并追加 ${uploadedIds.length} 张参考图`
              : '已直接将上传素材填入当前节点'
            : targetNode
              ? `已上传 ${list.length} 张参考图并自动加入引用`
              : `已无损上传 ${list.length} 个文件到画布`,
          'success',
        )
      } catch (e: any) {
        notify(e?.message || '上传本地文件到画布失败', 'error')
      } finally {
        setUploading(false)
        refUploadTargetGenIdRef.current = null
        if (uploadInputRef.current) uploadInputRef.current.value = ''
      }
    },
    [addMediaNodeToCanvas, replaceEmptyNodeWithMedia, selectSingleNode, notify],
  )

  const updateNodeFields = useCallback(
    (nodeId: string, patch: Partial<CanvasNode>, recordUndo = false) => {
      const next = nodesRef.current.map((n) => (n.id === nodeId ? { ...n, ...patch } : n))
      commitGraph(next, edgesRef.current, recordUndo)
    },
    [commitGraph],
  )

  const deleteNodes = useCallback(
    (nodeIds: string[]) => {
      if (nodeIds.length === 0) return
      const delSet = new Set(nodeIds)
      const beforeCount = nodesRef.current.length
      const nextNodes = nodesRef.current.filter((n) => !delSet.has(n.id))
      const removedCount = beforeCount - nextNodes.length
      if (removedCount <= 0) return
      const nextEdges = edgesRef.current.filter((e) => !delSet.has(e.source) && !delSet.has(e.target))
      commitGraph(nextNodes, nextEdges, true)
      setSelectedNodeIds((prev) => prev.filter((id) => !delSet.has(id)))
      notify(`已删除 ${removedCount} 个画布节点（在画布内按 Ctrl+Z 可撤销）`, 'info')
    },
    [commitGraph, notify],
  )

  const deleteNode = useCallback(
    (nodeId: string) => {
      deleteNodes([nodeId])
    },
    [deleteNodes],
  )

  const duplicateSelectedNodes = useCallback(() => {
    const selIds = selectedNodeIdsRef.current
    if (selIds.length === 0) return
    const selSet = new Set(selIds)
    const idMap = new Map<string, string>()
    const clones: CanvasNode[] = []
    for (const n of nodesRef.current) {
      if (!selSet.has(n.id)) continue
      const nid = makeId('node')
      idMap.set(n.id, nid)
      clones.push({
        ...n,
        id: nid,
        x: Math.round(n.x + 48),
        y: Math.round(n.y + 48),
        title: `${n.title} 副本`,
      })
    }
    const edgeClones: CanvasEdge[] = []
    for (const e of edgesRef.current) {
      const ns = idMap.get(e.source)
      const nt = idMap.get(e.target)
      if (ns && nt) {
        edgeClones.push({ id: makeId('edge'), source: ns, target: nt })
      }
    }
    commitGraph([...nodesRef.current, ...clones], [...edgesRef.current, ...edgeClones], true)
    setSelectedNodeIds(clones.map((c) => c.id))
    notify(`已创建 ${clones.length} 个节点副本`, 'success')
  }, [commitGraph, notify])

  const tidySelectedNodes = useCallback(() => {
    const selIds = selectedNodeIdsRef.current
    if (selIds.length < 2) return
    const selSet = new Set(selIds)
    const rawPicked = nodesRef.current.filter((n) => selSet.has(n.id))
    if (rawPicked.length < 2) return

    // Preserve natural reading order (top-to-bottom bands, left-to-right within band)
    const sortedHeights = [...rawPicked].map((n) => Math.max(80, n.h || 200)).sort((a, b) => a - b)
    const medianH = sortedHeights[Math.floor(sortedHeights.length / 2)] || 220
    const rowBand = Math.max(80, medianH * 0.55)
    const picked = [...rawPicked].sort((a, b) => {
      const bandDiff = Math.round(a.y / rowBand) - Math.round(b.y / rowBand)
      if (bandDiff !== 0) return bandDiff
      return a.x - b.x || a.y - b.y
    })

    const gapX = 48
    const gapY = 40
    const baseX = Math.min(...picked.map((n) => n.x))
    const baseY = Math.min(...picked.map((n) => n.y))

    // Evaluate candidate column counts to form a compact near-square bounding grid
    const evaluateGrid = (cols: number) => {
      const rows = Math.ceil(picked.length / cols)
      const colWidths = new Array<number>(cols).fill(0)
      const rowHeights = new Array<number>(rows).fill(0)
      for (let i = 0; i < picked.length; i++) {
        const r = Math.floor(i / cols)
        const c = i % cols
        const n = picked[i]
        colWidths[c] = Math.max(colWidths[c], Math.max(120, n.w || 320))
        rowHeights[r] = Math.max(rowHeights[r], Math.max(80, n.h || 200) + getNodeHeaderOffset(n))
      }
      const totalW = colWidths.reduce((s, w) => s + w, 0) + gapX * Math.max(0, cols - 1)
      const totalH = rowHeights.reduce((s, h) => s + h, 0) + gapY * Math.max(0, rows - 1)
      const emptySlots = rows * cols - picked.length
      const fillWaste = emptySlots / (rows * cols)
      // Target near-1:1 square bounding box (slight 1.1x preference for landscape monitors)
      const aspectDiff = Math.abs(Math.log(Math.max(0.05, totalW / Math.max(1, totalH)) / 1.1))
      const score = aspectDiff + fillWaste * 1.4
      return { cols, rows, colWidths, rowHeights, totalW, totalH, score }
    }

    let best = evaluateGrid(picked.length === 2 ? 2 : Math.max(1, Math.round(Math.sqrt(picked.length))))
    if (picked.length > 2) {
      for (let cols = 1; cols <= picked.length; cols++) {
        const cand = evaluateGrid(cols)
        if (cand.score < best.score) best = cand
      }
    }

    const colOffsets: number[] = []
    let accX = baseX
    for (let c = 0; c < best.cols; c++) {
      colOffsets.push(accX)
      accX += best.colWidths[c] + gapX
    }
    const rowOffsets: number[] = []
    let accY = baseY
    for (let r = 0; r < best.rows; r++) {
      rowOffsets.push(accY)
      accY += best.rowHeights[r] + gapY
    }

    const posMap = new Map<string, { x: number; y: number }>()
    for (let i = 0; i < picked.length; i++) {
      const r = Math.floor(i / best.cols)
      const c = i % best.cols
      posMap.set(picked[i].id, {
        x: Math.round(colOffsets[c]),
        y: Math.round(rowOffsets[r]),
      })
    }

    const nextNodes = nodesRef.current.map((n) => {
      const p = posMap.get(n.id)
      return p ? { ...n, x: p.x, y: p.y } : n
    })
    commitGraph(nextNodes, edgesRef.current, true)
    notify(`已按 ${best.cols}×${best.rows} 网格整齐排列 ${picked.length} 个节点`, 'success')
  }, [commitGraph, notify])

  const deleteEdge = useCallback(
    (edgeId: string) => {
      const nextEdges = edgesRef.current.filter((e) => e.id !== edgeId)
      commitGraph(nodesRef.current, nextEdges, true)
    },
    [commitGraph],
  )

  const getMediaDock = useCallback(
    (node: CanvasNode): MediaDockState => {
      const existing = mediaDockMap[node.id]
      if (existing) return existing
      return {
        mode: node.type === 'video' ? 'video' : 'image',
        prompt: node.prompt || '',
        modelKey: node.modelKey,
        ratio: node.ratio,
        resolution: node.resolution,
        quality: node.quality,
        count: node.count,
        duration: node.duration,
        extraRefIds: [],
        excludedVoiceAssetIds: node.excludedVoiceAssetIds || [],
      }
    },
    [mediaDockMap],
  )

  const patchMediaDock = useCallback((nodeId: string, patch: Partial<MediaDockState>, defaultMode: 'image' | 'video' = 'image') => {
    setMediaDockMap((prev) => {
      const target = nodesRef.current.find((n) => n.id === nodeId)
      const cur = prev[nodeId] || {
        mode: defaultMode,
        prompt: target?.prompt || '',
        modelKey: target?.modelKey,
        ratio: target?.ratio,
        resolution: target?.resolution,
        quality: target?.quality,
        count: target?.count,
        duration: target?.duration,
        extraRefIds: [],
        excludedVoiceAssetIds: target?.excludedVoiceAssetIds || [],
      }
      return { ...prev, [nodeId]: { ...cur, ...patch } }
    })
  }, [])

  const syncTextNodeToDownstream = useCallback(
    (textNode: CanvasNode) => {
      const content = (textNode.prompt || '').trim()
      if (!content) {
        notify('当前文本节点内容为空', 'info')
        return
      }
      const targetIds = new Set(
        edgesRef.current.filter((e) => e.source === textNode.id).map((e) => e.target),
      )
      if (targetIds.size === 0) {
        notify('尚未连接任何下游节点', 'info')
        return
      }
      let updatedCount = 0
      const nextNodes = nodesRef.current.map((n) => {
        if (!targetIds.has(n.id)) return n
        if (n.type === 'image_gen' || n.type === 'video_gen') {
          updatedCount += 1
          return { ...n, prompt: content }
        }
        if (n.type === 'image' || n.type === 'video') {
          updatedCount += 1
          patchMediaDock(n.id, { prompt: content }, n.type === 'video' ? 'video' : 'image')
          return { ...n, prompt: content }
        }
        return n
      })
      if (updatedCount > 0) {
        commitGraph(nextNodes, edgesRef.current, true)
        notify(`已将文本同步到 ${updatedCount} 个下游节点`, 'success')
      }
    },
    [commitGraph, notify, patchMediaDock],
  )

  const connectSourceToTarget = useCallback(
    (sourceId: string, targetId: string): number => {
      if (!sourceId || !targetId || sourceId === targetId) return 1
      const nodeMap = new Map(nodesRef.current.map((n) => [n.id, n]))
      const curEdges = edgesRef.current
      const existingIncomingImgIds: string[] = []
      for (const e of curEdges) {
        if (e.target !== targetId) continue
        const src = nodeMap.get(e.source)
        if (src && src.type === 'image' && src.mediaUrl && !existingIncomingImgIds.includes(src.id)) {
          existingIncomingImgIds.push(src.id)
        }
      }
      const alreadyIdx = existingIncomingImgIds.indexOf(sourceId)
      if (alreadyIdx >= 0) return alreadyIdx + 1
      const nextEdges = [...curEdges, { id: makeId('edge'), source: sourceId, target: targetId }]
      commitGraph(nodesRef.current, nextEdges, true)
      return existingIncomingImgIds.length + 1
    },
    [commitGraph],
  )

  // Insert inline thumbnail chip `@图片N` directly into any node's floating dock prompt at caret
  const insertRefTokenIntoPrompt = useCallback(
    (
      nodeId: string,
      slotNumber: number,
      replaceRange?: { startIdx: number; endIdx: number },
    ) => {
      const editor = promptRefs.current.get(nodeId)
      if (editor) {
        editor.insertRefSlot(slotNumber, Boolean(replaceRange))
        setAtMenu(null)
        return
      }
      const targetNode = nodesRef.current.find((n) => n.id === nodeId)
      if (!targetNode) return
      const isGenNode = targetNode.type === 'image_gen' || targetNode.type === 'video_gen'
      const curText = isGenNode
        ? targetNode.prompt || ''
        : (mediaDockMap[nodeId]?.prompt ?? targetNode.prompt ?? '')
      const nextText = `${curText}@图片${slotNumber} `
      if (isGenNode) {
        updateNodeFields(nodeId, { prompt: nextText })
      } else {
        patchMediaDock(nodeId, { prompt: nextText }, targetNode.type === 'video' ? 'video' : 'image')
      }
      setAtMenu(null)
    },
    [updateNodeFields, mediaDockMap, patchMediaDock],
  )

  // Incoming connected image nodes for any generator node (exact slot order 图1, 图2, 图3...)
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

  // Unified reference list for any generator / AI-generated node's floating dock:
  // STRICTLY upstream wired reference images (+ any explicit extraRefIds) — NEVER puts the node's own old output in its reference box!
  const getNodeDockRefs = useCallback(
    (node: CanvasNode): Array<{ key: string; node: CanvasNode; removable: boolean; edgeId?: string }> => {
      const incoming = getIncomingRefs(node.id)
      const list: Array<{ key: string; node: CanvasNode; removable: boolean; edgeId?: string }> = []
      const seenIds = new Set<string>([node.id])
      for (const { edge, node: rn } of incoming) {
        if (seenIds.has(rn.id)) continue
        seenIds.add(rn.id)
        list.push({ key: edge.id, node: rn, removable: true, edgeId: edge.id })
      }
      if (node.type === 'image_gen' || node.type === 'video_gen') {
        return list
      }
      const dock = mediaDockMap[node.id]
      if (dock && dock.extraRefIds.length > 0) {
        const nodeMap = new Map(nodes.map((n) => [n.id, n]))
        for (const rid of dock.extraRefIds) {
          if (seenIds.has(rid)) continue
          const rn = nodeMap.get(rid)
          if (rn && rn.type === 'image' && rn.mediaUrl) {
            seenIds.add(rn.id)
            list.push({ key: `extra_${rid}`, node: rn, removable: true })
          }
        }
      }
      return list
    },
    [getIncomingRefs, mediaDockMap, nodes],
  )

  // Compute candidates for the @ mention popover on ANY node's floating dock:
  // 1) Already-referenced images FIRST (图1, 图2, 图3...)
  // 2) Other canvas images (picking one auto-wires/adds & inserts @图片N!)
  const getAtCandidates = useCallback(
    (targetNodeId: string, query: string) => {
      const q = (query || '').trim().toLowerCase()
      const targetNode = nodesRef.current.find((n) => n.id === targetNodeId)
      if (!targetNode) return []
      const refs = getNodeDockRefs(targetNode)
      const connectedIds = new Set(refs.map((x) => x.node.id))
      const items: Array<{
        node: CanvasNode
        slot: number | null
        connected: boolean
      }> = []

      refs.forEach(({ node: rn }, idx) => {
        const slot = idx + 1
        const label = `图${slot} 图片${slot} ${rn.title}`.toLowerCase()
        if (!q || label.includes(q)) {
          items.push({ node: rn, slot, connected: true })
        }
      })

      for (const n of nodesRef.current) {
        if (n.type !== 'image' || !n.mediaUrl || connectedIds.has(n.id)) continue
        if (!q || n.title.toLowerCase().includes(q)) {
          items.push({ node: n, slot: null, connected: false })
        }
      }
      return items
    },
    [getNodeDockRefs],
  )

  const handleSelectAtCandidate = useCallback(
    (targetNodeId: string, cand: { node: CanvasNode; slot: number | null; connected: boolean }) => {
      let slot = cand.slot
      if (!cand.connected || slot === null) {
        slot = connectSourceToTarget(cand.node.id, targetNodeId)
      }
      const range =
        atMenu && atMenu.nodeId === targetNodeId
          ? { startIdx: atMenu.startIdx, endIdx: atMenu.endIdx }
          : undefined
      insertRefTokenIntoPrompt(targetNodeId, slot, range)
    },
    [atMenu, connectSourceToTarget, insertRefTokenIntoPrompt],
  )

  // Track whether the user last interacted inside the canvas pane (prevents split-screen left-workbench keys from deleting/undoing canvas nodes!)
  useEffect(() => {
    canvasFocusedRef.current = !isSplit
    const onWindowPointerDown = (ev: PointerEvent) => {
      const inside = Boolean(canvasRootRef.current?.contains(ev.target as Node | null))
      canvasFocusedRef.current = inside
      if (!inside) setSpacePressed(false)
    }
    window.addEventListener('pointerdown', onWindowPointerDown, true)
    return () => {
      window.removeEventListener('pointerdown', onWindowPointerDown, true)
    }
  }, [isSplit])

  // Keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null
      const typing =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      // In split-screen mode, ignore ALL canvas shortcuts unless focus/interaction is inside the canvas pane!
      if (isSplit && !canvasFocusedRef.current) return
      // Also ignore canvas shortcuts while any modal/dialog overlay is open
      if (washTargetNode || versionModalNodeId) return
      const openModalEl = document.querySelector('.modal-spring, [role="dialog"]')
      if (openModalEl && (!canvasRootRef.current || !canvasRootRef.current.contains(openModalEl))) {
        return
      }
      if (e.code === 'Space' && !typing) setSpacePressed(true)
      if (typing || inlineEdit || lightbox) return
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault()
        if (e.shiftKey) handleRedo()
        else handleUndo()
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
        e.preventDefault()
        handleRedo()
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
        e.preventDefault()
        setSelectedNodeIds(nodesRef.current.map((n) => n.id))
      } else if ((e.key === 'Delete' || e.key === 'Backspace') && selectedNodeIdsRef.current.length > 0) {
        e.preventDefault()
        deleteNodes(selectedNodeIdsRef.current)
      } else if (e.key === 'v' || e.key === 'V') {
        setInteractionMode('select')
      } else if (e.key === 'h' || e.key === 'H') {
        setInteractionMode('pan')
      } else if (e.key === 'Escape') {
        setQuickSpawn(null)
        setWireDraft(null)
        setAtMenu(null)
        setCanvasRefPickerNodeId(null)
        setSelectedNodeIds([])
      }
    }
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === 'Space') setSpacePressed(false)
    }
    const onPaste = (e: ClipboardEvent) => {
      if (inlineEdit || lightbox) return
      const target = e.target as HTMLElement | null
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.isContentEditable)
      ) {
        return
      }
      if (
        isSplit &&
        stageRef.current &&
        !stageRef.current.matches(':hover') &&
        !stageRef.current.contains(document.activeElement)
      ) {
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
    inlineEdit,
    lightbox,
    washTargetNode,
    versionModalNodeId,
    isSplit,
    handleUndo,
    handleRedo,
    deleteNodes,
    handleUploadLocalFiles,
  ])

  // Submit Image Generation (Mode A: spawns connected result image node(s) on the right)
  const handleRunImageGen = async (genNode: CanvasNode) => {
    const cid = docIdRef.current
    if (!cid || submittingNodeIds.includes(genNode.id)) return
    const promptText = (genNode.prompt || '').trim()
    if (!promptText) {
      notify('请先输入想要生成的画面描述', 'info')
      promptRefs.current.get(genNode.id)?.focus()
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
        genNode.modelKey || resolvePreferredCatalogKey(imageCatalog, getLastImageModelKey(), '')
      const activeImgModel = imageCatalog.find((m) => m.key === modelKey)
      const allowedRatiosRaw = (activeImgModel?.allowed_ratios || []).filter(
        (r) => r && r !== 'auto',
      )
      const allowedRatios =
        allowedRatiosRaw.length > 0
          ? allowedRatiosRaw
          : ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3', '21:9']
      let effectiveRatio = genNode.ratio || 'auto'
      if (!effectiveRatio || effectiveRatio === 'auto') {
        const refRatioInfo = analyzeRefImageRatios(
          incoming.map((x) => x.node),
          allowedRatios,
        )
        if (refRatioInfo.hasConflict) {
          notify(
            `多张参考图比例不一致（${refRatioInfo.distinctRatios.join(' / ')}），请先选择出图比例后再生成`,
            'error',
          )
          ratioSelectRefs.current.get(genNode.id)?.focus()
          return
        }
        if (refRatioInfo.resolvedRatio) {
          effectiveRatio = refRatioInfo.resolvedRatio
        }
      }
      if (modelKey) setLastImageModelKey(modelKey)
      const runModelObj = imageCatalog.find((m) => m.key === modelKey) || imageCatalog[0]
      const runDefs = getDefaultImageModelParams(runModelObj)
      const res = await api.generateCanvasImage(cid, {
        source_node_id: genNode.id,
        prompt: promptText,
        provider_id: modelKey || undefined,
        ratio: effectiveRatio,
        resolution: genNode.resolution || runDefs.resolution,
        quality: genNode.quality || runDefs.quality,
        output_format: genNode.outputFormat || runDefs.outputFormat,
        count: genNode.count || 1,
        reference_items: refItems,
        reference_node_ids: incoming.map(({ node: rn }) => rn.id),
      })
      const returned = res.result_nodes || []
      const returnedMap = new Map(returned.map((n) => [n.id, n]))
      const replacedNodes = nodesRef.current.map((n) => returnedMap.get(n.id) || n)
      const existingIds = new Set(nodesRef.current.map((n) => n.id))
      const appendedNodes = returned.filter((n) => !existingIds.has(n.id))
      const nextNodes = [...replacedNodes, ...appendedNodes]
      const nextEdges = [...edgesRef.current, ...(res.new_edges || [])]
      commitGraph(nextNodes, nextEdges, true)
      await refreshTasks()
      notify(
        `已提交 ${returned.length} 张画布生图任务${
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

  // Submit Video Generation (Mode A: spawns connected result video node on the right)
  const handleRunVideoGen = async (genNode: CanvasNode) => {
    const cid = docIdRef.current
    if (!cid || submittingNodeIds.includes(genNode.id)) return
    const promptText = (genNode.prompt || '').trim()
    if (!promptText) {
      notify('请先输入视频画面与动作描述', 'info')
      promptRefs.current.get(genNode.id)?.focus()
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
        reference_node_ids: incoming.map(({ node: rn }) => rn.id),
        excluded_voice_asset_ids: genNode.excludedVoiceAssetIds || [],
      })
      const rNode = res.result_node
      const existsInPlace = rNode && nodesRef.current.some((n) => n.id === rNode.id)
      const nextNodes = rNode
        ? existsInPlace
          ? nodesRef.current.map((n) => (n.id === rNode.id ? rNode : n))
          : [...nodesRef.current, rNode]
        : nodesRef.current
      const addedVidEdges = res.new_edges?.length
        ? res.new_edges
        : res.new_edge
          ? [res.new_edge]
          : []
      const nextEdges =
        addedVidEdges.length > 0 ? [...edgesRef.current, ...addedVidEdges] : edgesRef.current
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

  // Submit Image or Video Generation directly from a clicked plain image/video node's floating dock (图6)
  const handleRunMediaQuickGen = async (mediaNode: CanvasNode) => {
    const cid = docIdRef.current
    if (!cid || submittingNodeIds.includes(mediaNode.id)) return
    const dock = getMediaDock(mediaNode)
    const promptText = (dock.prompt || '').trim()
    if (!promptText) {
      notify(
        dock.mode === 'video' ? '请先输入视频画面与动作描述' : '请先输入想要生成的画面描述',
        'info',
      )
      promptRefs.current.get(mediaNode.id)?.focus()
      return
    }
    setSubmittingNodeIds((prev) => [...prev, mediaNode.id])
    try {
      await api.updateCanvas(cid, {
        nodes: nodesRef.current,
        edges: edgesRef.current,
        viewport: viewportRef.current,
      })
      const dockRefs = getNodeDockRefs(mediaNode)
      const refItems = dockRefs.map(({ node: rn }) => ({
        type: (rn.assetId ? 'asset' : 'media') as 'asset' | 'media',
        asset_id: rn.assetId,
        media_url: rn.mediaUrl,
        media_path: rn.mediaPath,
        name: rn.title,
      }))

      // AI-generated image/video nodes ALWAYS regenerate IN-PLACE (archiving old output into 历史版本);
      // referencing this node's cover to produce a new downstream node is done by dragging a wire out from (+).
      const regenMode: 'image' | 'video' = mediaNode.type === 'video' ? 'video' : 'image'
      const regenInPlace = true
      const refNodeIds = dockRefs.map(({ node: rn }) => rn.id)

      if (regenMode === 'video') {
        const modelKey =
          dock.modelKey || resolvePreferredCatalogKey(videoCatalog, getLastVideoModelKey(), '')
        if (modelKey) setLastVideoModelKey(modelKey)
        const res = await api.generateCanvasVideo(cid, {
          source_node_id: mediaNode.id,
          prompt: promptText,
          provider_id: modelKey || undefined,
          ratio: dock.ratio || '9:16',
          resolution: dock.resolution || '720P',
          duration: dock.duration || 5,
          in_place: regenInPlace,
          reference_items: refItems,
          reference_node_ids: refNodeIds,
          excluded_voice_asset_ids: dock.excludedVoiceAssetIds || [],
        })
        const rNode = res.result_node
        const exists = Boolean(rNode && nodesRef.current.some((n) => n.id === rNode.id))
        const nextNodes = rNode
          ? exists
            ? nodesRef.current.map((n) => (n.id === rNode.id ? rNode : n))
            : [...nodesRef.current, rNode]
          : nodesRef.current
        const addedVidEdges = res.new_edges?.length
          ? res.new_edges
          : res.new_edge
            ? [res.new_edge]
            : []
        const nextEdges =
          addedVidEdges.length > 0 ? [...edgesRef.current, ...addedVidEdges] : edgesRef.current
        commitGraph(nextNodes, nextEdges, true)
        if (regenInPlace && dock.extraRefIds.length > 0) {
          patchMediaDock(mediaNode.id, { extraRefIds: [] }, 'video')
        }
        await refreshTasks()
        notify(
          `${regenInPlace ? '已重新生成该视频节点（旧版本已保留在历史版本）' : '已提交画布生视频任务'}${
            refItems.length > 0 ? `（携带 ${refItems.length} 张无损参考图）` : ''
          }`,
          'success',
        )
      } else {
        const modelKey =
          dock.modelKey || resolvePreferredCatalogKey(imageCatalog, getLastImageModelKey(), '')
        const activeImgModel = imageCatalog.find((m) => m.key === modelKey)
        const allowedRatiosRaw = (activeImgModel?.allowed_ratios || []).filter(
          (r) => r && r !== 'auto',
        )
        const allowedRatios =
          allowedRatiosRaw.length > 0
            ? allowedRatiosRaw
            : ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3', '21:9']
        let effectiveRatio = dock.ratio || 'auto'
        if (!effectiveRatio || effectiveRatio === 'auto') {
          const refRatioInfo = analyzeRefImageRatios(
            dockRefs.map((x) => x.node),
            allowedRatios,
          )
          if (refRatioInfo.hasConflict) {
            notify(
              `多张参考图比例不一致（${refRatioInfo.distinctRatios.join(' / ')}），请先选择出图比例后再生成`,
              'error',
            )
            ratioSelectRefs.current.get(mediaNode.id)?.focus()
            return
          }
          if (refRatioInfo.resolvedRatio) {
            effectiveRatio = refRatioInfo.resolvedRatio
          }
        }
        if (modelKey) setLastImageModelKey(modelKey)
        const runModelObj = imageCatalog.find((m) => m.key === modelKey) || imageCatalog[0]
        const runDefs = getDefaultImageModelParams(runModelObj)
        const res = await api.generateCanvasImage(cid, {
          source_node_id: mediaNode.id,
          prompt: promptText,
          provider_id: modelKey || undefined,
          ratio: effectiveRatio,
          resolution: dock.resolution || runDefs.resolution,
          quality: dock.quality || runDefs.quality,
          output_format: dock.outputFormat || runDefs.outputFormat,
          count: dock.count || 1,
          in_place: regenInPlace,
          reference_items: refItems,
          reference_node_ids: refNodeIds,
        })
        const returned = res.result_nodes || []
        const returnedMap = new Map(returned.map((n) => [n.id, n]))
        const existingIds = new Set(nodesRef.current.map((n) => n.id))
        const replacedNodes = nodesRef.current.map((n) => returnedMap.get(n.id) || n)
        const appendedNodes = returned.filter((n) => !existingIds.has(n.id))
        const nextNodes = [...replacedNodes, ...appendedNodes]
        const nextEdges = [...edgesRef.current, ...(res.new_edges || [])]
        commitGraph(nextNodes, nextEdges, true)
        if (regenInPlace && dock.extraRefIds.length > 0) {
          patchMediaDock(mediaNode.id, { extraRefIds: [] }, 'image')
        }
        await refreshTasks()
        notify(
          `${
            regenInPlace
              ? '已重新生成该节点（旧版本已保留在历史版本）'
              : `已提交 ${returned.length} 张画布生图任务`
          }${refItems.length > 0 ? `（携带 ${refItems.length} 张无损参考图）` : ''}`,
          'success',
        )
      }
    } catch (e: any) {
      notify(e?.message || '提交生成失败', 'error')
    } finally {
      setSubmittingNodeIds((prev) => prev.filter((id) => id !== mediaNode.id))
    }
  }

  // Canvas HD Enhance: enqueues a real backend task_manager job (shows in 任务队列, survives refresh!)
  const handleRunCanvasNodeHdEnhance = async (srcNode: CanvasNode) => {
    const cid = docIdRef.current
    if (!cid || !srcNode.mediaUrl || hdEnhancingNodeIds.includes(srcNode.id)) return
    setHdEnhancingNodeIds((prev) => [...prev, srcNode.id])
    try {
      await api.updateCanvas(cid, {
        nodes: nodesRef.current,
        edges: edgesRef.current,
        viewport: viewportRef.current,
      })
      const res = await api.hdEnhanceCanvasNode(cid, {
        source_node_id: srcNode.id,
        media_url: srcNode.mediaUrl,
        media_path: srcNode.mediaPath,
        title: srcNode.title,
      })
      const nextNodes = res.result_node
        ? [...nodesRef.current, res.result_node]
        : nodesRef.current
      const nextEdges = res.new_edge
        ? [...edgesRef.current, res.new_edge]
        : edgesRef.current
      commitGraph(nextNodes, nextEdges, true)
      if (res.result_node) selectSingleNode(res.result_node.id)
      await refreshTasks()
      notify('已提交高清增强任务到后台队列（支持刷新页面不中断，失败自动切换备选）', 'success')
    } catch (e: any) {
      notify(e?.message || '提交高清增强失败', 'error')
    } finally {
      setHdEnhancingNodeIds((prev) => prev.filter((id) => id !== srcNode.id))
    }
  }

  const openCanvasWashModal = (srcNode: CanvasNode) => {
    setNodeMoreMenuId(null)
    const isSceneLike =
      srcNode.assetCategory === 'scene' || (srcNode.title || '').includes('场景')
    const defPreset = isSceneLike
      ? WASH_PRESETS.find((p) => p.id === 'sd55_scene') || WASH_PRESETS[0]
      : WASH_PRESETS[0]
    const defModelKey = resolvePreferredCatalogKey(
      imageCatalog,
      getLastImageModelKey(),
      '',
    )
    const mObj = imageCatalog.find((m) => m.key === defModelKey) || imageCatalog[0]
    const wDefs = getDefaultImageModelParams(mObj)
    setWashTargetNode(srcNode)
    setWashModelId(mObj?.key || defModelKey)
    setWashRatio('auto')
    setWashRes(wDefs.resolution)
    setWashQuality(wDefs.quality)
    setWashFormat(wDefs.outputFormat || 'png')
    setWashPresetId(defPreset.id)
    setWashPrompt(defPreset.prompt)
  }

  const handleSubmitCanvasWash = async () => {
    const cid = docIdRef.current
    const srcNode = washTargetNode
    if (!cid || !srcNode || !srcNode.mediaUrl || !washPrompt.trim() || washSubmitting) return
    setWashSubmitting(true)
    try {
      await api.updateCanvas(cid, {
        nodes: nodesRef.current,
        edges: edgesRef.current,
        viewport: viewportRef.current,
      })
      const modelObj = imageCatalog.find((m) => m.key === washModelId) || imageCatalog[0]
      const qOpts = modelObj?.quality_options || []
      const fOpts = modelObj?.format_options || []
      const effQ =
        qOpts.length > 0
          ? qOpts.find((o) => o.value === washQuality)?.value || qOpts[0].value
          : '标准画质'
      const effFmt =
        fOpts.length > 0
          ? fOpts.find((o) => o.value === washFormat)?.value || fOpts[0].value
          : ''
      const effectiveRatio =
        washRatio === 'auto'
          ? matchClosestStandardRatio(srcNode.naturalWidth || srcNode.w, srcNode.naturalHeight || srcNode.h) || '16:9'
          : washRatio
      if (washModelId) setLastImageModelKey(washModelId)
      const res = await api.generateCanvasImage(cid, {
        source_node_id: srcNode.id,
        prompt: washPrompt.trim(),
        provider_id: washModelId || undefined,
        ratio: effectiveRatio,
        resolution: washRes || '2K',
        quality: effQ,
        output_format: effFmt,
        count: 1,
        in_place: false,
        reference_items: [
          {
            type: 'media',
            media_url: srcNode.mediaUrl,
            media_path: srcNode.mediaPath,
            name: srcNode.title || '原图',
          },
        ],
        reference_node_ids: [srcNode.id],
      })
      const returned = res.result_nodes || []
      const nextNodes = [...nodesRef.current, ...returned]
      const nextEdges = [...edgesRef.current, ...(res.new_edges || [])]
      commitGraph(nextNodes, nextEdges, true)
      if (returned[0]) selectSingleNode(returned[0].id)
      setWashTargetNode(null)
      await refreshTasks()
      notify(`已提交画布洗图任务 · ${srcNode.title || '图片节点'}`, 'success')
    } catch (e: any) {
      notify(e?.message || '提交洗图失败', 'error')
    } finally {
      setWashSubmitting(false)
    }
  }

  // Spawn connected result image node after inline on-canvas 标注 or 裁剪 (图 7!)
  const handleSaveInlineEditedFile = async (
    srcNode: CanvasNode,
    file: File,
    label: string,
  ) => {
    const cid = docIdRef.current
    if (!cid) return
    const uploaded = await api.uploadCanvasMedia(cid, file)
    const spawned = addMediaNodeToCanvas(
      {
        kind: 'image',
        title: label,
        mediaUrl: uploaded.media_url,
        mediaPath: uploaded.media_path,
        width: uploaded.width,
        height: uploaded.height,
        assetId: srcNode.assetId,
        assetProjectId: srcNode.assetProjectId,
        assetCategory: srcNode.assetCategory,
      },
      { x: srcNode.x + srcNode.w + 84, y: srcNode.y },
    )
    commitGraph(
      nodesRef.current,
      [...edgesRef.current, { id: makeId('edge'), source: srcNode.id, target: spawned.id }],
      false,
    )
    setInlineEdit(null)
    selectSingleNode(spawned.id)
    notify(`已生成「${label}」节点（${uploaded.width}×${uploaded.height}）`, 'success')
  }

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
        { x: videoNode.x + videoNode.w + 64, y: videoNode.y },
      )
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

  // Native non-passive wheel listener: BOTH direct wheel AND Ctrl+wheel zoom the canvas
  // cleanly around cursor (and block Chrome/Edge from zooming the whole browser page!)
  useEffect(() => {
    const el = stageRef.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      const target = e.target as HTMLElement | null
      const isCtrlZoom = e.ctrlKey || e.metaKey
      if (
        !isCtrlZoom &&
        target &&
        (target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.closest?.('[data-canvas-scroll="1"]'))
      ) {
        return
      }
      e.preventDefault()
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
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => {
      el.removeEventListener('wheel', onWheel)
    }
  }, [scheduleSave])

  const handleStagePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    setQuickSpawn(null)
    setAtMenu(null)
    setCanvasRefPickerNodeId(null)
    setNodeMoreMenuId(null)
    if (inlineEdit) setInlineEdit(null)
    const target = e.target as HTMLElement | null
    const isBg = target === stageRef.current || Boolean(target?.dataset?.canvasBg === '1')

    // Right-click drag, Middle-click drag, Space+drag, or Hand mode Left-drag => Pan canvas
    if (
      e.button === 1 ||
      e.button === 2 ||
      spacePressed ||
      (e.button === 0 && isBg && interactionMode === 'pan')
    ) {
      e.preventDefault()
      if (isBg && e.button === 0) setSelectedNodeIds([])
      panDragRef.current = {
        active: true,
        startClientX: e.clientX,
        startClientY: e.clientY,
        origX: viewportRef.current.x,
        origY: viewportRef.current.y,
      }
      setIsPanning(true)
      return
    }

    // Left-click drag on empty canvas in Select mode => Marquee dashed box multi-selection (图1 & 图2)
    if (e.button === 0 && isBg) {
      e.preventDefault()
      const wPt = screenToWorld(e.clientX, e.clientY)
      const additive = e.shiftKey
      const baseIds = additive ? selectedNodeIdsRef.current : []
      marqueeRef.current = {
        active: true,
        startX: wPt.x,
        startY: wPt.y,
        curX: wPt.x,
        curY: wPt.y,
        additive,
        baseIds,
      }
      setMarqueeBox({ startX: wPt.x, startY: wPt.y, curX: wPt.x, curY: wPt.y })
      if (!additive) setSelectedNodeIds([])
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
    if (marqueeRef.current?.active) {
      const wPt = screenToWorld(e.clientX, e.clientY)
      marqueeRef.current.curX = wPt.x
      marqueeRef.current.curY = wPt.y
      const { startX, startY, curX, curY, baseIds } = marqueeRef.current
      setMarqueeBox({ startX, startY, curX, curY })
      const minX = Math.min(startX, curX)
      const maxX = Math.max(startX, curX)
      const minY = Math.min(startY, curY)
      const maxY = Math.max(startY, curY)
      const hitSet = new Set<string>(baseIds)
      for (const n of nodesRef.current) {
        if (n.x < maxX && n.x + n.w > minX && n.y < maxY && n.y + n.h > minY) {
          hitSet.add(n.id)
        }
      }
      setSelectedNodeIds(Array.from(hitSet))
      return
    }
    if (nodeDragRef.current.active) {
      const z = viewportRef.current.zoom || 1
      const dx = (e.clientX - nodeDragRef.current.startClientX) / z
      const dy = (e.clientY - nodeDragRef.current.startClientY) / z
      if (Math.abs(dx) > 1.5 || Math.abs(dy) > 1.5) nodeDragRef.current.moved = true
      const deltaMap = new Map(
        nodeDragRef.current.items.map((it) => [
          it.id,
          { x: Math.round(it.origX + dx), y: Math.round(it.origY + dy) },
        ]),
      )
      setNodes((prev) => {
        const next = prev.map((n) => {
          const p = deltaMap.get(n.id)
          return p ? { ...n, x: p.x, y: p.y } : n
        })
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
    if (marqueeRef.current?.active) {
      const m = marqueeRef.current
      const dist = Math.hypot(m.curX - m.startX, m.curY - m.startY)
      marqueeRef.current = null
      setMarqueeBox(null)
      if (dist < 4 && !m.additive) {
        setSelectedNodeIds([])
      }
    }
    if (nodeDragRef.current.active) {
      const { moved, clickedNodeId, shiftKey } = nodeDragRef.current
      nodeDragRef.current.active = false
      nodeDragRef.current.items = []
      if (moved) {
        commitGraph(nodesRef.current, edgesRef.current, true)
      } else if (clickedNodeId && !shiftKey && selectedNodeIdsRef.current.length > 1) {
        // Simple tap on a node inside a multi-selection focuses that single node
        selectSingleNode(clickedNodeId)
      }
    }
    if (wireDraft) {
      const wPt = screenToWorld(e.clientX, e.clientY)
      const srcSet = new Set(wireDraft.sourceIds)
      const hasTextSource = wireDraft.sourceIds.some(
        (sid) => nodesRef.current.find((n) => n.id === sid)?.type === 'text',
      )
      const hitTarget = nodesRef.current.find(
        (n) =>
          (n.type === 'image_gen' ||
            n.type === 'video_gen' ||
            (hasTextSource && isAiGeneratedNode(n))) &&
          !srcSet.has(n.id) &&
          wPt.x >= n.x - 32 &&
          wPt.x <= n.x + n.w + 24 &&
          wPt.y >= n.y - 24 &&
          wPt.y <= n.y + n.h + 230,
      )
      if (hitTarget) {
        const addedEdges: CanvasEdge[] = []
        for (const sid of wireDraft.sourceIds) {
          const dup = edgesRef.current.some(
            (ed) => ed.source === sid && ed.target === hitTarget.id,
          )
          if (!dup) {
            addedEdges.push({ id: makeId('edge'), source: sid, target: hitTarget.id })
          }
        }
        const incomingText = collectTextPromptsFromSources(wireDraft.sourceIds)
        if (addedEdges.length > 0 || incomingText) {
          let nextNodes = nodesRef.current
          if (incomingText) {
            if (hitTarget.type === 'image_gen' || hitTarget.type === 'video_gen') {
              const merged = mergePromptText(hitTarget.prompt || '', incomingText)
              nextNodes = nodesRef.current.map((n) =>
                n.id === hitTarget.id ? { ...n, prompt: merged } : n,
              )
            } else if (hitTarget.type === 'image' || hitTarget.type === 'video') {
              const curPrompt = mediaDockMap[hitTarget.id]?.prompt ?? hitTarget.prompt ?? ''
              const merged = mergePromptText(curPrompt, incomingText)
              patchMediaDock(
                hitTarget.id,
                { prompt: merged },
                hitTarget.type === 'video' ? 'video' : 'image',
              )
              nextNodes = nodesRef.current.map((n) =>
                n.id === hitTarget.id ? { ...n, prompt: merged } : n,
              )
            }
          }
          commitGraph(nextNodes, [...edgesRef.current, ...addedEdges], true)
          selectSingleNode(hitTarget.id)
          notify(
            incomingText
              ? `已连接并将文本提示词自动填入「${hitTarget.title}」`
              : `已连接 ${addedEdges.length} 个参考节点到「${hitTarget.title}」`,
            'success',
          )
        }
      } else if (stageRef.current) {
        const rect = stageRef.current.getBoundingClientRect()
        const dist = Math.hypot(wPt.x - wireDraft.startX, wPt.y - wireDraft.startY)
        const anchorX = dist > 20 ? wPt.x : wireDraft.startX + 90
        const anchorY = dist > 20 ? wPt.y : wireDraft.startY
        const screenAnchorX = anchorX * viewportRef.current.zoom + viewportRef.current.x
        const screenAnchorY = anchorY * viewportRef.current.zoom + viewportRef.current.y
        setQuickSpawn({
          screenX: Math.min(rect.width - 220, Math.max(12, screenAnchorX + 18)),
          screenY: Math.min(rect.height - 170, Math.max(12, screenAnchorY - 40)),
          worldX: anchorX + 24,
          worldY: anchorY - 110,
          fromSourceIds: wireDraft.sourceIds,
          anchorWorldX: anchorX,
          anchorWorldY: anchorY,
        })
      }
      setWireDraft(null)
    }
  }

  const handleStageDrop = async (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault()
    e.stopPropagation()
    setCanvasDragOver(false)
    const wPt = screenToWorld(e.clientX, e.clientY)
    const dropPos = { x: wPt.x - 140, y: wPt.y - 100 }

    if (isAssetDragEvent(e)) {
      const payload = readAssetDragPayload(e)
      if (payload) {
        // Inline data/blob URLs (e.g. captured frames dragged from FrameLabelerModal) must be
        // uploaded as real lossless files so AI generation & persistence use a clean /media/ path.
        if (
          payload.mediaUrl.startsWith('data:') ||
          payload.mediaUrl.startsWith('blob:')
        ) {
          try {
            const resp = await fetch(payload.mediaUrl)
            const blob = await resp.blob()
            const mime = blob.type || (payload.kind === 'video' ? 'video/mp4' : 'image/png')
            const ext = mime.includes('jpeg')
              ? 'jpg'
              : mime.includes('webp')
                ? 'webp'
                : mime.includes('mp4')
                  ? 'mp4'
                  : 'png'
            const safeBase = (payload.name || '截帧').replace(/[\\/:*?"<>|]/g, '_').trim() || '截帧'
            const file = new File([blob], `${safeBase}.${ext}`, { type: mime })
            await handleUploadLocalFiles([file], dropPos, null)
          } catch (err: any) {
            notify(err?.message || '拖入截帧失败', 'error')
          }
          return
        }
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
          dropPos,
        )
        notify(`已无损放置「${payload.name}」到画布`, 'success')
        return
      }
    }

    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      await handleUploadLocalFiles(e.dataTransfer.files, dropPos, null)
    }
  }

  // Smooth LibTV-style bezier edges connecting node vertical midpoints
  const renderedEdges = useMemo(() => {
    const nodeMap = new Map(nodes.map((n) => [n.id, n]))
    return edges
      .map((edge) => {
        const src = nodeMap.get(edge.source)
        const dst = nodeMap.get(edge.target)
        if (!src || !dst) return null
        const x1 = src.x + src.w
        const y1 = getNodeWireAnchorY(src)
        const x2 = dst.x
        const y2 = getNodeWireAnchorY(dst)
        const dx = Math.max(64, Math.abs(x2 - x1) * 0.45)
        const d = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`
        return {
          edge,
          d,
          mx: (x1 + x2) / 2,
          my: (y1 + y2) / 2,
          isGenOutput: src.type === 'image_gen' || src.type === 'video_gen',
          isTextWire: src.type === 'text',
        }
      })
      .filter((x): x is NonNullable<typeof x> => Boolean(x))
  }, [nodes, edges])

  const allCanvasImageNodes = useMemo(
    () => nodes.filter((n) => n.type === 'image' && Boolean(n.mediaUrl)),
    [nodes],
  )

  // Bounding box around multi-selected nodes (图2 & 图3)
  const selectionBounds = useMemo(() => {
    if (selectedNodeIds.length < 2 || marqueeBox) return null
    const selSet = new Set(selectedNodeIds)
    const selNodes = nodes.filter((n) => selSet.has(n.id))
    if (selNodes.length < 2) return null
    const minX = Math.min(...selNodes.map((n) => n.x)) - 22
    const minY = Math.min(...selNodes.map((n) => n.y)) - 20
    const maxX = Math.max(...selNodes.map((n) => n.x + n.w)) + 22
    const maxY = Math.max(...selNodes.map((n) => n.y + getNodeHeaderOffset(n) + n.h)) + 22
    return { minX, minY, maxX, maxY, w: maxX - minX, h: maxY - minY, count: selNodes.length }
  }, [nodes, selectedNodeIds, marqueeBox])

  // Active converging preview wires when dragging single/multi wire OR while choice menu is open (图4 & 图5)
  const activePreviewWires = useMemo(() => {
    const sourceIds = wireDraft
      ? wireDraft.sourceIds
      : quickSpawn?.fromSourceIds && quickSpawn.fromSourceIds.length > 0
        ? quickSpawn.fromSourceIds
        : null
    if (!sourceIds || sourceIds.length === 0) return null
    const tx = wireDraft ? wireDraft.x2 : quickSpawn?.anchorWorldX ?? 0
    const ty = wireDraft ? wireDraft.y2 : quickSpawn?.anchorWorldY ?? 0
    const nodeMap = new Map(nodes.map((n) => [n.id, n]))
    const paths: Array<{ id: string; d: string }> = []
    for (const sid of sourceIds) {
      const src = nodeMap.get(sid)
      if (!src) continue
      const x1 = src.x + src.w
      const y1 = getNodeWireAnchorY(src)
      const dx = Math.max(70, Math.abs(tx - x1) * 0.45)
      paths.push({
        id: sid,
        d: `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${tx - dx} ${ty}, ${tx} ${ty}`,
      })
    }
    if (paths.length === 0) return null
    return { tx, ty, paths }
  }, [wireDraft, quickSpawn, nodes])

  // Unified LibTV Floating Generation Dock rendered directly below ANY single-selected node (图6!)
  const renderFloatingDock = (node: CanvasNode) => {
    const isGenNode = node.type === 'image_gen' || node.type === 'video_gen'
    const mediaDock = isGenNode ? null : getMediaDock(node)
    const isVideoGen = isGenNode ? node.type === 'video_gen' : node.type === 'video'
    const busy = submittingNodeIds.includes(node.id)
    const dockRefs = getNodeDockRefs(node)
    const atCands =
      atMenu && atMenu.nodeId === node.id ? getAtCandidates(node.id, atMenu.query) : []

    const promptVal = isGenNode ? node.prompt || '' : mediaDock!.prompt || ''
    const modelKeyVal = isGenNode ? node.modelKey : mediaDock!.modelKey
    const ratioVal = isGenNode ? node.ratio : mediaDock!.ratio
    const resVal = isGenNode ? node.resolution : mediaDock!.resolution
    const qualityVal = isGenNode ? node.quality : mediaDock!.quality
    const outputFormatVal = isGenNode ? node.outputFormat : mediaDock!.outputFormat
    const countVal = isGenNode ? node.count : mediaDock!.count
    const durationVal = isGenNode ? node.duration : mediaDock!.duration
    const excludedIds = isGenNode
      ? node.excludedVoiceAssetIds || []
      : mediaDock!.excludedVoiceAssetIds || []

    const patchDock = (patch: Partial<MediaDockState> & Partial<CanvasNode>) => {
      if (isGenNode) {
        if (patch.ratio !== undefined) {
          const sz = getGenNodeSizeForRatio(patch.ratio)
          updateNodeFields(node.id, {
            ...patch,
            w: sz.w,
            h: sz.h,
            x: Math.round(node.x + (node.w - sz.w) / 2),
          })
        } else {
          updateNodeFields(node.id, patch)
        }
      } else {
        patchMediaDock(node.id, patch, node.type === 'video' ? 'video' : 'image')
      }
    }

    const activeImgM = !isVideoGen
      ? imageCatalog.find(
          (m) =>
            m.key ===
            (modelKeyVal ||
              resolvePreferredCatalogKey(imageCatalog, getLastImageModelKey(), '')),
        ) || imageCatalog[0]
      : null
    const activeVidM = isVideoGen
      ? videoCatalog.find(
          (m) =>
            m.key ===
            (modelKeyVal ||
              resolvePreferredCatalogKey(videoCatalog, getLastVideoModelKey(), '')),
        ) || videoCatalog[0]
      : null

    const imgResList = activeImgM?.resolutions?.length ? activeImgM.resolutions : ['2K', '4K']
    const imgRatiosRaw = (activeImgM?.allowed_ratios || []).filter((r) => r && r !== 'auto')
    const imgRatios =
      imgRatiosRaw.length > 0 ? imgRatiosRaw : ['16:9', '9:16', '1:1', '3:4', '4:3', '21:9']
    const imgQualityOpts = activeImgM?.quality_options?.length ? activeImgM.quality_options : []
    const imgFormatOpts = activeImgM?.format_options?.length ? activeImgM.format_options : []
    const activeImgDefs = getDefaultImageModelParams(activeImgM)
    const activeResVal =
      (resVal && imgResList.includes(resVal) ? resVal : activeImgDefs.resolution) || imgResList[0]
    const activeQualityVal =
      imgQualityOpts.find((o) => o.value === qualityVal)?.value ||
      imgQualityOpts.find((o) => o.value === activeImgDefs.quality)?.value ||
      imgQualityOpts[0]?.value ||
      ''
    const activeFormatVal =
      imgFormatOpts.find((o) => o.value === outputFormatVal)?.value ||
      imgFormatOpts.find((o) => o.value === activeImgDefs.outputFormat)?.value ||
      imgFormatOpts[0]?.value ||
      ''

    const vidResList = activeVidM?.resolutions?.length ? activeVidM.resolutions : ['720P']
    const vidRatios = activeVidM?.allowed_ratios?.length
      ? activeVidM.allowed_ratios
      : ['9:16', '16:9', '1:1']
    const vidDurs = activeVidM?.allowed_durations?.length
      ? activeVidM.allowed_durations
      : [4, 5, 8, 10, 15]

    const excludedSet = new Set(excludedIds)
    const voiceNodes = isVideoGen
      ? dockRefs.map((x) => x.node).filter((rn) => rn.assetId && rn.hasVoice)
      : []
    const activeVoiceCount = voiceNodes.filter((rn) => !excludedSet.has(rn.assetId!)).length
    const maxAudios =
      isVideoGen && typeof activeVidM?.max_audios === 'number' ? activeVidM.max_audios : null
    const audioOver = maxAudios !== null && activeVoiceCount > maxAudios
    const activePriceLabel = isVideoGen ? activeVidM?.price_label : activeImgM?.price_label
    const dockWidth = 520

    const submitDock = () => {
      if (isGenNode) {
        if (isVideoGen) handleRunVideoGen(node)
        else handleRunImageGen(node)
      } else {
        handleRunMediaQuickGen(node)
      }
    }

    const switchDockMode = (nextMode: 'image' | 'video') => {
      if (isGenNode) {
        if ((nextMode === 'video') === isVideoGen) return
        if (nextMode === 'video') {
          const pref = resolvePreferredCatalogKey(videoCatalog, getLastVideoModelKey(), '')
          const m = videoCatalog.find((x) => x.key === pref) || videoCatalog[0]
          const sz = getGenNodeSizeForRatio('9:16')
          updateNodeFields(node.id, {
            type: 'video_gen',
            modelKey: pref,
            ratio: '9:16',
            resolution: m?.resolutions?.[0] || '720P',
            duration: 5,
            w: sz.w,
            h: sz.h,
            x: Math.round(node.x + (node.w - sz.w) / 2),
          })
        } else {
          const pref = resolvePreferredCatalogKey(imageCatalog, getLastImageModelKey(), '')
          const m = imageCatalog.find((x) => x.key === pref) || imageCatalog[0]
          const sz = getGenNodeSizeForRatio('auto')
          updateNodeFields(node.id, {
            type: 'image_gen',
            modelKey: pref,
            ratio: 'auto',
            resolution: m?.resolutions?.[1] || m?.resolutions?.[0] || '2K',
            count: 1,
            w: sz.w,
            h: sz.h,
            x: Math.round(node.x + (node.w - sz.w) / 2),
          })
        }
      } else {
        patchMediaDock(
          node.id,
          {
            mode: nextMode,
            modelKey: undefined,
            ratio: nextMode === 'video' ? '9:16' : 'auto',
            resolution: undefined,
          },
          nextMode,
        )
      }
    }

    return (
      <div
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => e.stopPropagation()}
        style={{
          width: dockWidth,
          marginLeft: (node.w - dockWidth) / 2,
          backgroundColor: 'var(--bg-elevated)',
          boxShadow: 'var(--shadow-modal)',
        }}
        className="relative z-40 mt-3 rounded-2xl border border-[var(--hairline)] p-3 space-y-2.5 backdrop-blur-xl"
      >
        {/* Dock Row 1: Mode Switcher (on empty gen nodes) OR Locked In-Place Regen Badge + Quick Reference Pills */}
        <div className="flex flex-wrap items-center justify-between gap-1.5">
          <div className="flex flex-wrap items-center gap-1.5">
            {isGenNode ? (
              /* Segmented Mode Toggle: 生图 / 生视频 (only before generation) */
              <div className="inline-flex items-center rounded-lg bg-[var(--bg-subtle)] p-0.5 text-[11px]">
                <button
                  type="button"
                  onClick={() => switchDockMode('image')}
                  className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 font-medium transition cursor-pointer ${
                    !isVideoGen
                      ? 'bg-[var(--bg-surface)] text-[var(--accent-text)] shadow-sm'
                      : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <Sparkles className="h-3 w-3" /> 生图
                </button>
                <button
                  type="button"
                  onClick={() => switchDockMode('video')}
                  className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 font-medium transition cursor-pointer ${
                    isVideoGen
                      ? 'bg-[var(--bg-surface)] text-emerald-600 dark:text-emerald-400 shadow-sm'
                      : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <Film className="h-3 w-3" /> 生视频
                </button>
              </div>
            ) : (
              <span
                className={`inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium ${
                  isVideoGen
                    ? 'bg-emerald-500/12 text-emerald-600 dark:text-emerald-400'
                    : 'bg-[var(--accent-soft)] text-[var(--accent-text)]'
                }`}
                title="改词点击生成将原地覆盖并保存为新版本；如需参考此图生成新内容，请从节点右侧 + 拉出连线"
              >
                {isVideoGen ? (
                  <>
                    <Film className="h-3 w-3" /> 改词重抽视频
                  </>
                ) : (
                  <>
                    <Sparkles className="h-3 w-3" /> 改词重抽图片
                  </>
                )}
              </span>
            )}

            <button
              type="button"
              onClick={() => {
                refUploadTargetGenIdRef.current = node.id
                uploadInputRef.current?.click()
              }}
              className="inline-flex items-center gap-1 rounded-lg bg-[var(--bg-subtle)] px-2 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] transition cursor-pointer"
              title="上传本地无损图片并加入参考"
            >
              <Plus className="h-3 w-3" /> 上传
            </button>

            <div className="relative">
              <button
                type="button"
                onClick={() =>
                  setCanvasRefPickerNodeId((cur) => (cur === node.id ? null : node.id))
                }
                className="inline-flex items-center gap-1 rounded-lg bg-[var(--bg-subtle)] px-2 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] transition cursor-pointer"
                title="从当前画布已有图片中选择参考图"
              >
                <ImageIcon className="h-3 w-3" /> 画布参考
              </button>

              {canvasRefPickerNodeId === node.id && (
                <div
                  style={{
                    backgroundColor: 'var(--bg-elevated)',
                    boxShadow: 'var(--shadow-modal)',
                  }}
                  className="absolute left-0 top-8 z-50 w-64 rounded-xl border border-[var(--hairline)] p-2 space-y-1"
                >
                  <div className="px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--text-muted)]">
                    选择画布上的图片连入并引用
                  </div>
                  {allCanvasImageNodes.length === 0 ? (
                    <div className="py-4 text-center text-[11px] text-[var(--text-muted)]">
                      画布中暂无图片，可先上传或从资产库拖入
                    </div>
                  ) : (
                    <div className="max-h-44 overflow-y-auto space-y-1">
                      {allCanvasImageNodes.map((cn) => (
                        <button
                          key={cn.id}
                          type="button"
                          onClick={() => {
                            const slot = connectSourceToTarget(cn.id, node.id)
                            insertRefTokenIntoPrompt(node.id, slot)
                            setCanvasRefPickerNodeId(null)
                          }}
                          className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs hover:bg-[var(--accent-soft)] cursor-pointer"
                        >
                          <img
                            src={cn.mediaUrl}
                            alt={cn.title}
                            className="h-7 w-7 shrink-0 rounded object-cover"
                          />
                          <span className="truncate flex-1 text-[var(--text-primary)]">
                            {cn.title}
                          </span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>

            <button
              type="button"
              onClick={() => setLeftOverlay('assets')}
              className="inline-flex items-center gap-1 rounded-lg bg-[var(--bg-subtle)] px-2 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] transition cursor-pointer"
            >
              <FolderOpen className="h-3 w-3" /> 资产库
            </button>
          </div>

          {dockRefs.length > 0 && (
            <span className="text-[10px] text-[var(--text-muted)]">点缩略图或按 @ 引用</span>
          )}
        </div>

        {/* Dock Row 2: Reference Thumbnails [1][2][3] — CLICK to Insert `@图片N` Directly! */}
        {dockRefs.length > 0 && (
          <div className="flex flex-wrap items-center gap-2">
            {dockRefs.map((refItem, idx) => {
              const slot = idx + 1
              return (
                <div
                  key={refItem.key}
                  onClick={() => insertRefTokenIntoPrompt(node.id, slot)}
                  title={`点击直接插入「@图片${slot}」（${refItem.node.title}）到提示词`}
                  className="group/ref relative h-11 w-11 shrink-0 overflow-hidden rounded-xl border border-[var(--hairline)] bg-[var(--bg-media)] cursor-pointer ring-0 hover:ring-2 hover:ring-[var(--accent)] transition"
                >
                  {refItem.node.mediaUrl && (
                    <img
                      src={refItem.node.mediaUrl}
                      alt={refItem.node.title}
                      className="h-full w-full object-cover"
                    />
                  )}
                  <span className="absolute left-0.5 top-0.5 flex h-4 min-w-[16px] items-center justify-center rounded-md bg-black/75 px-1 font-mono text-[9.5px] font-bold text-white">
                    {slot}
                  </span>
                  {refItem.removable && (
                    <button
                      type="button"
                      onClick={(ev) => {
                        ev.stopPropagation()
                        if (refItem.edgeId) {
                          deleteEdge(refItem.edgeId)
                        } else {
                          const cur = mediaDock?.extraRefIds || []
                          patchMediaDock(
                            node.id,
                            { extraRefIds: cur.filter((id) => id !== refItem.node.id) },
                            node.type === 'video' ? 'video' : 'image',
                          )
                        }
                      }}
                      title="移除此参考图"
                      className="absolute right-0.5 top-0.5 flex h-4 w-4 items-center justify-center rounded-md bg-black/70 text-white opacity-0 transition group-hover/ref:opacity-100 hover:bg-rose-600 cursor-pointer"
                    >
                      <X className="h-2.5 w-2.5" />
                    </button>
                  )}
                </div>
              )
            })}

            {/* Auto Character Voices Strip for Video Gen */}
            {isVideoGen && voiceNodes.length > 0 && (
              <div className="ml-1 flex flex-wrap items-center gap-1 border-l border-[var(--hairline)] pl-2">
                <span
                  className={`inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[10px] font-medium ${
                    audioOver
                      ? 'bg-rose-500/15 text-rose-500'
                      : 'bg-emerald-500/12 text-emerald-600 dark:text-emerald-400'
                  }`}
                >
                  <Volume2 className="h-3 w-3" /> {activeVoiceCount} 音色
                </span>
                {voiceNodes.map((vn) => {
                  const muted = excludedSet.has(vn.assetId!)
                  return (
                    <button
                      key={vn.id}
                      type="button"
                      onClick={() => {
                        const next = muted
                          ? excludedIds.filter((id) => id !== vn.assetId)
                          : [...excludedIds, vn.assetId!]
                        patchDock({ excludedVoiceAssetIds: next })
                      }}
                      className={`inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[10px] transition cursor-pointer ${
                        muted
                          ? 'bg-[var(--bg-subtle)] text-[var(--text-muted)] line-through opacity-60'
                          : 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                      }`}
                      title={muted ? '点击恢复携带此人物音色' : '点击关闭此人物音色'}
                    >
                      {muted ? (
                        <VolumeX className="h-2.5 w-2.5" />
                      ) : (
                        <Volume2 className="h-2.5 w-2.5" />
                      )}
                      <span className="max-w-[60px] truncate">{vn.voiceName || vn.title}</span>
                    </button>
                  )
                })}
              </div>
            )}
          </div>
        )}

        {/* Dock Row 3: Rich Inline Thumbnail Chip Prompt Area + Live `@` Reference Picker */}
        <div className="relative">
          <CanvasPromptEditor
            ref={(el) => {
              if (el) promptRefs.current.set(node.id, el)
              else promptRefs.current.delete(node.id)
            }}
            value={promptVal}
            onChange={(val) => patchDock({ prompt: val })}
            refsList={dockRefs.map((r, i) => ({
              slot: i + 1,
              title: r.node.title,
              mediaUrl: r.node.mediaUrl,
            }))}
            height={dockPromptHeight}
            placeholder={
              isVideoGen
                ? '描述你想要生成的视频画面与动作，按 @ 引用参考图或画布素材…'
                : '描述你想要生成的画面内容，按 @ 引用参考图或画布素材…'
            }
            onAtTrigger={(info) => {
              if (info) {
                setAtMenu({
                  nodeId: node.id,
                  startIdx: 0,
                  endIdx: 0,
                  query: info.query,
                  activeIndex: 0,
                })
              } else if (atMenu?.nodeId === node.id) {
                setAtMenu(null)
              }
            }}
            onAtKeyDown={(e) => {
              if (atMenu && atMenu.nodeId === node.id && atCands.length > 0) {
                if (e.key === 'ArrowDown') {
                  e.preventDefault()
                  setAtMenu((prev) =>
                    prev ? { ...prev, activeIndex: (prev.activeIndex + 1) % atCands.length } : null,
                  )
                  return true
                }
                if (e.key === 'ArrowUp') {
                  e.preventDefault()
                  setAtMenu((prev) =>
                    prev
                      ? {
                          ...prev,
                          activeIndex: (prev.activeIndex - 1 + atCands.length) % atCands.length,
                        }
                      : null,
                  )
                  return true
                }
                if (e.key === 'Enter' || e.key === 'Tab') {
                  e.preventDefault()
                  const picked = atCands[atMenu.activeIndex] || atCands[0]
                  if (picked) handleSelectAtCandidate(node.id, picked)
                  return true
                }
                if (e.key === 'Escape') {
                  e.preventDefault()
                  setAtMenu(null)
                  return true
                }
              }
              return false
            }}
            onSubmitShortcut={submitDock}
          />

          {/* Zoom-Aware Vertical Drag Handle to Stretch Prompt Height Freely */}
          <div
            onPointerDown={(e) => {
              e.stopPropagation()
              e.preventDefault()
              const startY = e.clientY
              const startH = dockPromptHeight
              const z = Math.max(0.2, viewportRef.current.zoom || 1)
              const onMove = (ev: PointerEvent) => {
                const nextH = Math.max(64, Math.min(540, Math.round(startH + (ev.clientY - startY) / z)))
                setDockPromptHeight(nextH)
              }
              const onUp = (ev: PointerEvent) => {
                window.removeEventListener('pointermove', onMove)
                window.removeEventListener('pointerup', onUp)
                const finalH = Math.max(64, Math.min(540, Math.round(startH + (ev.clientY - startY) / z)))
                try {
                  localStorage.setItem('mk_canvas_prompt_h', String(finalH))
                } catch {
                  // ignore
                }
              }
              window.addEventListener('pointermove', onMove)
              window.addEventListener('pointerup', onUp)
            }}
            onDoubleClick={(e) => {
              e.stopPropagation()
              const nextH = dockPromptHeight > 180 ? 84 : 260
              setDockPromptHeight(nextH)
              try {
                localStorage.setItem('mk_canvas_prompt_h', String(nextH))
              } catch {
                // ignore
              }
            }}
            title="按住上下拖动调整提示词框高度（双击快速展开/收起）"
            className="group/drag -mb-1 flex h-3 w-full cursor-ns-resize items-center justify-center"
          >
            <div className="h-1 w-12 rounded-full bg-[var(--hairline)] transition group-hover/drag:w-20 group-hover/drag:bg-[var(--accent)]" />
          </div>

          {/* Live `@` Dropdown Showing Referenced Images (图1/图2) + Other Canvas Images */}
          {atMenu && atMenu.nodeId === node.id && (
            <div
              data-canvas-scroll="1"
              style={{
                backgroundColor: 'var(--bg-elevated)',
                boxShadow: 'var(--shadow-modal)',
              }}
              className="absolute left-0 top-full z-50 mt-1 w-72 overflow-hidden rounded-xl border border-[var(--hairline)] p-1.5 backdrop-blur-xl"
            >
              <div className="flex items-center justify-between px-2 py-1 text-[10.5px] text-[var(--text-muted)]">
                <span>选择要引用的参考图</span>
                <span>Enter 确认</span>
              </div>
              {atCands.length === 0 ? (
                <div className="px-2 py-4 text-center text-[11px] text-[var(--text-muted)]">
                  暂无可引用的画布图片，请先拖入或上传图片
                </div>
              ) : (
                <div className="max-h-48 overflow-y-auto space-y-0.5">
                  {atCands.map((cand, idx) => {
                    const active = idx === atMenu.activeIndex
                    return (
                      <button
                        key={cand.node.id}
                        type="button"
                        onMouseDown={(ev) => {
                          ev.preventDefault()
                          handleSelectAtCandidate(node.id, cand)
                        }}
                        className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition cursor-pointer ${
                          active
                            ? 'bg-[var(--accent-soft)] text-[var(--accent-text)]'
                            : 'text-[var(--text-primary)] hover:bg-[var(--bg-hover)]'
                        }`}
                      >
                        <img
                          src={cand.node.mediaUrl}
                          alt={cand.node.title}
                          className="h-7 w-7 shrink-0 rounded-md object-cover"
                        />
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            {cand.connected && cand.slot !== null ? (
                              <span className="shrink-0 rounded bg-[var(--accent)] px-1 py-0.2 font-mono text-[9.5px] font-bold text-white">
                                图{cand.slot}
                              </span>
                            ) : (
                              <span className="shrink-0 rounded bg-[var(--bg-subtle)] px-1 py-0.2 text-[9.5px] text-[var(--text-muted)]">
                                +加入参考
                              </span>
                            )}
                            <span className="truncate font-medium">{cand.node.title}</span>
                          </div>
                        </div>
                      </button>
                    )
                  })}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Dock Row 4: Single Sleek LibTV Bottom Control Strip */}
        {(() => {
          const refRatioInfo = !isVideoGen
            ? analyzeRefImageRatios(
                dockRefs.map((r) => r.node),
                imgRatios,
              )
            : { resolvedRatio: null, hasConflict: false, distinctRatios: [] as string[] }
          const isAutoRatio = !ratioVal || ratioVal === 'auto'
          const needsRatioPick = !isVideoGen && isAutoRatio && refRatioInfo.hasConflict
          return (
            <div className="space-y-1.5 border-t border-[var(--hairline)] pt-2">
              {needsRatioPick && (
                <div className="flex items-center justify-between gap-2 rounded-lg border border-rose-500/30 bg-rose-500/10 px-2.5 py-1 text-[11px] font-medium text-rose-600 dark:text-rose-400">
                  <span>
                    多张参考图比例不一致（{refRatioInfo.distinctRatios.join(' / ')}），请先手动选择比例后再生成
                  </span>
                </div>
              )}
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1 text-[11px]">
                  {!isVideoGen ? (
                    <>
                      <ModelSelect
                        capability="image"
                        models={imageCatalog}
                        compact
                        className="max-w-[205px]"
                        value={
                          modelKeyVal ||
                          resolvePreferredCatalogKey(imageCatalog, getLastImageModelKey(), '')
                        }
                        onChange={(nextKey) => {
                          setLastImageModelKey(nextKey)
                          const m = imageCatalog.find((x) => x.key === nextKey)
                          const defs = getDefaultImageModelParams(m)
                          const forceDp = isDapengyouImageModel(m)
                          const qOpts = m?.quality_options || []
                          const fOpts = m?.format_options || []
                          const nextRes = forceDp
                            ? defs.resolution
                            : m && m.resolutions.length > 0 && !m.resolutions.includes(resVal || '')
                              ? defs.resolution
                              : resVal || defs.resolution
                          const nextQ = forceDp
                            ? defs.quality
                            : qOpts.length
                              ? qOpts.find((o) => o.value === qualityVal)?.value || defs.quality
                              : undefined
                          const nextF = forceDp
                            ? defs.outputFormat
                            : fOpts.length
                              ? fOpts.find((o) => o.value === outputFormatVal)?.value ||
                                defs.outputFormat
                              : ''
                          patchDock({
                            modelKey: nextKey,
                            resolution: nextRes,
                            ...(nextQ !== undefined ? { quality: nextQ } : {}),
                            outputFormat: nextF,
                            ...(forceDp ? { count: 1 } : {}),
                          })
                        }}
                        title="切换生图模型"
                      />
                      <select
                        ref={(el) => {
                          if (el) ratioSelectRefs.current.set(node.id, el)
                          else ratioSelectRefs.current.delete(node.id)
                        }}
                        className={`rounded-lg px-1.5 py-1 text-[11px] focus:outline-none cursor-pointer transition ${
                          needsRatioPick
                            ? 'border border-rose-500 bg-rose-500/10 font-semibold text-rose-600 dark:text-rose-400 ring-1 ring-rose-500/35'
                            : 'bg-[var(--bg-subtle)] text-[var(--text-secondary)]'
                        }`}
                        value={ratioVal || 'auto'}
                        onChange={(e) => patchDock({ ratio: e.target.value })}
                        title={
                          needsRatioPick
                            ? `多张参考图比例不一致（${refRatioInfo.distinctRatios.join(' / ')}），请先选择比例`
                            : refRatioInfo.resolvedRatio
                              ? `自动按参考图比例生成（${refRatioInfo.resolvedRatio}）`
                              : '画幅比例'
                        }
                      >
                        <option value="auto">
                          {needsRatioPick
                            ? '请选择比例'
                            : refRatioInfo.resolvedRatio
                              ? `自动 (${refRatioInfo.resolvedRatio})`
                              : '自动'}
                        </option>
                        {imgRatios.map((r) => (
                          <option key={r} value={r}>
                            {r}
                          </option>
                        ))}
                      </select>
                      <select
                        className="rounded-lg bg-[var(--bg-subtle)] px-1.5 py-1 text-[11px] text-[var(--text-secondary)] focus:outline-none cursor-pointer"
                        value={activeResVal}
                        onChange={(e) => patchDock({ resolution: e.target.value })}
                        title="分辨率"
                      >
                        {imgResList.map((r) => (
                          <option key={r} value={r}>
                            {r}
                          </option>
                        ))}
                      </select>
                      {imgQualityOpts.length > 0 && (
                        <select
                          className="rounded-lg bg-[var(--bg-subtle)] px-1.5 py-1 text-[11px] text-[var(--text-secondary)] focus:outline-none cursor-pointer"
                          value={activeQualityVal}
                          onChange={(e) => patchDock({ quality: e.target.value })}
                          title="生成质量"
                        >
                          {imgQualityOpts.map((q) => (
                            <option key={q.value} value={q.value}>
                              {q.label}
                            </option>
                          ))}
                        </select>
                      )}
                      {imgFormatOpts.length > 0 && (
                        <select
                          className="rounded-lg bg-[var(--bg-subtle)] px-1.5 py-1 text-[11px] text-[var(--text-secondary)] focus:outline-none cursor-pointer"
                          value={activeFormatVal}
                          onChange={(e) => patchDock({ outputFormat: e.target.value })}
                          title="输出格式"
                        >
                          {imgFormatOpts.map((f) => (
                            <option key={f.value} value={f.value}>
                              {f.label}
                            </option>
                          ))}
                        </select>
                      )}
                      <select
                        className="rounded-lg bg-[var(--bg-subtle)] px-1.5 py-1 text-[11px] text-[var(--text-secondary)] focus:outline-none cursor-pointer"
                        value={String(countVal || 1)}
                        onChange={(e) => patchDock({ count: Number(e.target.value) })}
                        title="出图数量"
                      >
                        <option value="1">1张</option>
                        <option value="2">2张</option>
                        <option value="4">4张</option>
                      </select>
                    </>
                  ) : (
                    <>
                      <ModelSelect
                        capability="video"
                        models={videoCatalog}
                        compact
                        className="max-w-[205px]"
                        value={
                          modelKeyVal ||
                          resolvePreferredCatalogKey(videoCatalog, getLastVideoModelKey(), '')
                        }
                        onChange={(nextKey) => {
                          setLastVideoModelKey(nextKey)
                          const m = videoCatalog.find((x) => x.key === nextKey)
                          patchDock({
                            modelKey: nextKey,
                            resolution:
                              m &&
                              m.resolutions.length > 0 &&
                              !m.resolutions.includes(resVal || '')
                                ? m.resolutions[0]
                                : resVal,
                          })
                        }}
                        title="切换视频模型"
                      />
                      <select
                        className="rounded-lg bg-[var(--bg-subtle)] px-1.5 py-1 text-[11px] text-[var(--text-secondary)] focus:outline-none cursor-pointer"
                        value={ratioVal || '9:16'}
                        onChange={(e) => patchDock({ ratio: e.target.value })}
                      >
                        {vidRatios.map((r) => (
                          <option key={r} value={r}>
                            {r}
                          </option>
                        ))}
                      </select>
                      <select
                        className="rounded-lg bg-[var(--bg-subtle)] px-1.5 py-1 text-[11px] text-[var(--text-secondary)] focus:outline-none cursor-pointer"
                        value={resVal || vidResList[0]}
                        onChange={(e) => patchDock({ resolution: e.target.value })}
                      >
                        {vidResList.map((r) => (
                          <option key={r} value={r}>
                            {r}
                          </option>
                        ))}
                      </select>
                      <select
                        className="rounded-lg bg-[var(--bg-subtle)] px-1.5 py-1 text-[11px] text-[var(--text-secondary)] focus:outline-none cursor-pointer"
                        value={String(durationVal || 5)}
                        onChange={(e) => patchDock({ duration: Number(e.target.value) })}
                      >
                        {vidDurs.map((d) => (
                          <option key={d} value={String(d)}>
                            {d}s
                          </option>
                        ))}
                      </select>
                    </>
                  )}
                </div>

                <button
                  type="button"
                  disabled={busy}
                  onClick={submitDock}
                  title={
                    needsRatioPick
                      ? '请先选择出图比例后再生成'
                      : activePriceLabel || '开始生成 (Ctrl+Enter)'
                  }
                  className={`inline-flex shrink-0 items-center gap-1 rounded-xl px-3.5 py-1.5 text-xs font-semibold text-white shadow-sm transition cursor-pointer disabled:opacity-50 ${
                    needsRatioPick
                      ? 'bg-rose-500/80 hover:bg-rose-500'
                      : isVideoGen
                        ? 'bg-emerald-600 hover:bg-emerald-500'
                        : 'bg-[var(--accent)] hover:brightness-110'
                  }`}
                >
                  {busy ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Zap className="h-3.5 w-3.5" />
                  )}
                  <span>{busy ? '提交中' : '生成'}</span>
                </button>
              </div>
            </div>
          )
        })()}
      </div>
    )
  }

  return (
    <div
      ref={canvasRootRef}
      className="relative flex h-full w-full overflow-hidden bg-[var(--bg-canvas)]"
    >
      {/* Hidden unified file input (images, videos, and .txt/.md prompt files) */}
      <input
        ref={uploadInputRef}
        type="file"
        accept="image/*,video/*,.txt,.md,text/plain"
        multiple
        className="hidden"
        onChange={(e) => {
          const dropPos = pendingUploadWorldPosRef.current || undefined
          pendingUploadWorldPosRef.current = null
          handleUploadLocalFiles(e.target.files, dropPos, refUploadTargetGenIdRef.current)
        }}
      />
      {/* Hidden text-file input for per-node TXT import */}
      <input
        ref={textFileInputRef}
        type="file"
        accept=".txt,.md,text/plain"
        className="hidden"
        onChange={(e) => handleImportTextFileToNode(e.target.files)}
      />

      {/* LibTV-Style Slim Left Vertical Icon Rail */}
      <aside
        className={`z-30 flex ${
          isSplit ? 'w-12' : 'w-14'
        } shrink-0 flex-col items-center justify-between border-r border-[var(--hairline)] py-2.5 select-none`}
        style={{ backgroundColor: 'var(--bg-surface)' }}
      >
        <div className="flex flex-col items-center gap-1.5 w-full px-1">
          <button
            type="button"
            onClick={() => setLeftOverlay((cur) => (cur === 'assets' ? 'none' : 'assets'))}
            className={`flex w-full flex-col items-center justify-center gap-0.5 rounded-xl py-2 text-[10px] font-medium transition cursor-pointer ${
              leftOverlay === 'assets'
                ? 'bg-[var(--accent-soft)] text-[var(--accent-text)]'
                : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
            }`}
            title="打开/收起工坊资产素材库（支持跨项目、按集筛选、文件名搜索）"
          >
            <FolderOpen className="h-4 w-4" />
            <span>资产库</span>
          </button>

          <button
            type="button"
            onClick={() => spawnImageGenNode()}
            className="flex w-full flex-col items-center justify-center gap-0.5 rounded-xl py-2 text-[10px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--accent-text)] transition cursor-pointer"
            title="新建图片生成节点（支持连线多图参考与 @ 引用）"
          >
            <Sparkles className="h-4 w-4 text-[var(--accent)]" />
            <span>生图</span>
          </button>

          <button
            type="button"
            onClick={() => spawnVideoGenNode()}
            className="flex w-full flex-col items-center justify-center gap-0.5 rounded-xl py-2 text-[10px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-emerald-600 transition cursor-pointer"
            title="新建视频生成节点（支持连线参考图与人物音色）"
          >
            <Film className="h-4 w-4 text-emerald-500" />
            <span>生视频</span>
          </button>

          <button
            type="button"
            onClick={() => spawnTextNode()}
            className="flex w-full flex-col items-center justify-center gap-0.5 rounded-xl py-2 text-[10px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-amber-600 transition cursor-pointer"
            title="新建文本提示词节点（支持直接输入或导入 TXT 文件，连线新节点自动填入提示词）"
          >
            <FileText className="h-4 w-4 text-amber-500" />
            <span>文本</span>
          </button>

          <button
            type="button"
            disabled={uploading}
            onClick={() => {
              refUploadTargetGenIdRef.current = null
              uploadInputRef.current?.click()
            }}
            className="flex w-full flex-col items-center justify-center gap-0.5 rounded-xl py-2 text-[10px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] transition cursor-pointer disabled:opacity-45"
            title="无损上传本地图片或视频到画布（也支持拖入或 Ctrl+V 粘贴）"
          >
            {uploading ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <Upload className="h-4 w-4" />
            )}
            <span>上传</span>
          </button>

          <button
            type="button"
            onClick={() => setLeftOverlay((cur) => (cur === 'nodes' ? 'none' : 'nodes'))}
            className={`relative flex w-full flex-col items-center justify-center gap-0.5 rounded-xl py-2 text-[10px] font-medium transition cursor-pointer ${
              leftOverlay === 'nodes'
                ? 'bg-[var(--accent-soft)] text-[var(--accent-text)]'
                : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
            }`}
            title="查看当前画布节点列表并快速定位"
          >
            <List className="h-4 w-4" />
            <span>节点</span>
            {nodes.length > 0 && (
              <span className="absolute right-1.5 top-1 rounded-full bg-[var(--bg-subtle)] px-1 text-[9px] font-mono text-[var(--text-muted)]">
                {nodes.length}
              </span>
            )}
          </button>
        </div>

        <div className="flex flex-col items-center gap-1 w-full px-1">
          <button
            type="button"
            onClick={handleUndo}
            disabled={!historyMeta.canUndo}
            className="flex h-8 w-8 items-center justify-center rounded-xl text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-30 cursor-pointer"
            title="撤销 (Ctrl+Z)"
          >
            <Undo2 className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={handleRedo}
            disabled={!historyMeta.canRedo}
            className="flex h-8 w-8 items-center justify-center rounded-xl text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-30 cursor-pointer"
            title="重做 (Ctrl+Y)"
          >
            <Redo2 className="h-3.5 w-3.5" />
          </button>
        </div>
      </aside>

      {/* Main Infinite Canvas Stage */}
      <div
        ref={stageRef}
        tabIndex={0}
        data-canvas-bg="1"
        onContextMenu={(e) => e.preventDefault()}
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
            'radial-gradient(circle, rgba(148, 163, 184, 0.22) 1.15px, transparent 1.15px)',
          backgroundSize: `${Math.max(14, 24 * viewport.zoom)}px ${Math.max(14, 24 * viewport.zoom)}px`,
          backgroundPosition: `${viewport.x}px ${viewport.y}px`,
          cursor: isPanning
            ? 'grabbing'
            : spacePressed || interactionMode === 'pan'
              ? 'grab'
              : 'default',
        }}
        className={`relative flex-1 min-w-0 overflow-hidden select-none outline-none ${
          canvasDragOver ? 'ring-2 ring-inset ring-[var(--accent)] bg-[var(--accent)]/5' : ''
        }`}
      >
        {/* Top-Right Floating Pill (Canvas Name + Save Status + Split Controls) */}
        <div
          onPointerDown={(e) => e.stopPropagation()}
          style={{ backgroundColor: 'var(--bg-elevated)', boxShadow: 'var(--shadow-card)' }}
          className="absolute right-3 top-3 z-30 flex items-center gap-2 rounded-2xl border border-[var(--hairline)] px-3 py-1.5 text-[11px] backdrop-blur-md"
        >
          <span className="max-w-[160px] truncate font-medium text-[var(--text-primary)]">
            {doc?.name || '画布'}
          </span>
          {saveState === 'saving' && (
            <span className="text-[10.5px] text-[var(--accent-text)]">保存中…</span>
          )}
          {saveState === 'saved' && (
            <span className="text-[10.5px] text-emerald-500">已保存</span>
          )}
          {isSplit && onToggleMaximize && (
            <button
              type="button"
              onClick={onToggleMaximize}
              className="rounded-lg p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
              title={isMaximized ? '恢复分屏' : '最大化画布'}
            >
              {isMaximized ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
            </button>
          )}
          {isSplit && onClose && (
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
              title="关闭分屏画布"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>

        {/* Floating Slide-Out Left Overlay: Asset Browser (Step 1: Pick Project -> Step 2: Project Assets) OR Node List */}
        {leftOverlay === 'assets' && (
          <div
            data-canvas-scroll="1"
            onPointerDown={(e) => e.stopPropagation()}
            style={{ backgroundColor: 'var(--bg-elevated)', boxShadow: 'var(--shadow-modal)' }}
            className="absolute left-3 top-3 bottom-3 z-40 flex w-[284px] flex-col overflow-hidden rounded-2xl border border-[var(--hairline)] backdrop-blur-xl"
          >
            {!browseProjectId && !isSplit ? (
              <>
                <div className="border-b border-[var(--hairline)] px-3 py-2.5">
                  <div className="flex items-center justify-between">
                    <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                      <Layers className="h-3.5 w-3.5 text-[var(--accent)]" /> 选择项目资产库
                    </span>
                    <button
                      type="button"
                      onClick={() => setLeftOverlay('none')}
                      className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                  <p className="mt-1 text-[11px] text-[var(--text-muted)]">
                    请先选择要浏览的短剧项目，再查看或拖入该项目资产
                  </p>
                </div>

                <div className="flex-1 overflow-y-auto p-2.5 space-y-1.5">
                  {browseLoading && browseProjects.length === 0 ? (
                    <div className="flex items-center justify-center gap-1.5 py-10 text-xs text-[var(--text-muted)]">
                      <Loader2 className="h-3.5 w-3.5 animate-spin" /> 加载项目列表…
                    </div>
                  ) : browseProjects.length === 0 ? (
                    <div className="py-10 text-center text-xs text-[var(--text-muted)]">
                      工坊暂无项目，请先创建短剧项目
                    </div>
                  ) : (
                    browseProjects.map((p) => (
                      <button
                        key={p.id}
                        type="button"
                        onClick={() => {
                          setBrowseProjectId(p.id)
                          setBrowseCategory('all')
                          setBrowseSearch('')
                          setBrowseEpisodeMode(
                            p.id === projectId && episodeNumber ? 'current' : 'all',
                          )
                        }}
                        className="group flex w-full items-center gap-2.5 rounded-xl border border-[var(--hairline)] bg-[var(--bg-subtle)] px-3 py-2.5 text-left hover:border-[var(--accent)] hover:bg-[var(--accent-soft)]/50 transition cursor-pointer"
                      >
                        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[var(--accent-soft)] text-[var(--accent-text)]">
                          <FolderOpen className="h-4 w-4" />
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-xs font-semibold text-[var(--text-primary)] group-hover:text-[var(--accent-text)]">
                            {p.name}
                          </div>
                          <div className="mt-0.5 flex items-center gap-1.5 text-[10.5px] text-[var(--text-muted)]">
                            {p.style_name && <span className="truncate">{p.style_name}</span>}
                            {p.video_ratio && (
                              <span className="shrink-0 rounded bg-[var(--bg-surface)] px-1 py-0.2 font-mono text-[9.5px]">
                                {p.video_ratio}
                              </span>
                            )}
                          </div>
                        </div>
                        <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)] group-hover:translate-x-0.5 group-hover:text-[var(--accent-text)] transition" />
                      </button>
                    ))
                  )}
                </div>
              </>
            ) : (
              <>
                <div className="border-b border-[var(--hairline)] p-3 space-y-2">
                  <div className="flex items-center justify-between gap-1.5">
                    {!isSplit ? (
                      <button
                        type="button"
                        onClick={() => {
                          setBrowseProjectId('')
                          setBrowseSearch('')
                          setBrowseCategory('all')
                          setBrowseEpisodeMode('all')
                        }}
                        className="inline-flex items-center gap-0.5 rounded-lg bg-[var(--bg-subtle)] px-2 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] transition cursor-pointer shrink-0"
                        title="返回项目列表切换其他项目"
                      >
                        <ChevronLeft className="h-3.5 w-3.5" /> 切换项目
                      </button>
                    ) : (
                      <Layers className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
                    )}
                    <span
                      className="min-w-0 flex-1 truncate text-xs font-semibold text-[var(--text-primary)]"
                      title={browseProjects.find((p) => p.id === browseProjectId)?.name || ''}
                    >
                      {browseProjects.find((p) => p.id === browseProjectId)?.name || '本项目资产'}
                    </span>
                    {isSplit && (
                      <span className="shrink-0 rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
                        仅本项目
                      </span>
                    )}
                    <button
                      type="button"
                      onClick={() => setLeftOverlay('none')}
                      className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer shrink-0"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>

                  <div className="flex items-center gap-1">
                    {episodeNumber && browseProjectId === projectId && (
                      <button
                        type="button"
                        onClick={() => setBrowseEpisodeMode('current')}
                        className={`rounded-lg px-2 py-1 text-[11px] font-medium transition cursor-pointer ${
                          browseEpisodeMode === 'current'
                            ? 'bg-[var(--accent)] text-white'
                            : 'bg-[var(--bg-subtle)] text-[var(--text-secondary)]'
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
                          ? 'bg-[var(--accent)] text-white'
                          : 'bg-[var(--bg-subtle)] text-[var(--text-secondary)]'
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

                  <div className="relative">
                    <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
                    <input
                      type="text"
                      value={browseSearch}
                      onChange={(e) => setBrowseSearch(e.target.value)}
                      placeholder="按文件名搜索资产…"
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

                <div className="flex-1 overflow-y-auto p-2.5">
                  {browseLoading && browseAssets.length === 0 ? (
                    <div className="flex items-center justify-center gap-1.5 py-10 text-xs text-[var(--text-muted)]">
                      <Loader2 className="h-3.5 w-3.5 animate-spin" /> 加载资产中…
                    </div>
                  ) : browseAssets.length === 0 ? (
                    <div className="py-10 text-center text-xs text-[var(--text-muted)]">
                      该项目下未找到匹配的资产图
                    </div>
                  ) : (
                    <div className="grid grid-cols-2 gap-2">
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
                          title={`${a.name}（点击或拖入画布）`}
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
              </>
            )}
          </div>
        )}

        {leftOverlay === 'nodes' && (
          <div
            data-canvas-scroll="1"
            onPointerDown={(e) => e.stopPropagation()}
            style={{ backgroundColor: 'var(--bg-elevated)', boxShadow: 'var(--shadow-modal)' }}
            className="absolute left-3 top-3 bottom-3 z-40 flex w-60 flex-col overflow-hidden rounded-2xl border border-[var(--hairline)] backdrop-blur-xl"
          >
            <div className="flex items-center justify-between border-b border-[var(--hairline)] px-3 py-2.5">
              <span className="text-xs font-semibold text-[var(--text-primary)]">
                节点列表 · {nodes.length}
              </span>
              <button
                type="button"
                onClick={() => setLeftOverlay('none')}
                className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] cursor-pointer"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto p-2 space-y-1">
              {nodes.length === 0 ? (
                <div className="py-10 text-center text-xs text-[var(--text-muted)]">画布暂无节点</div>
              ) : (
                nodes.map((n) => (
                  <button
                    key={n.id}
                    type="button"
                    onClick={() => focusNodeInView(n)}
                    className={`flex w-full items-center gap-2 rounded-xl px-2.5 py-2 text-left text-xs transition cursor-pointer ${
                      selectedIdSet.has(n.id)
                        ? 'bg-[var(--accent-soft)] text-[var(--accent-text)] font-medium'
                        : 'text-[var(--text-primary)] hover:bg-[var(--bg-hover)]'
                    }`}
                  >
                    {n.type === 'image' ? (
                      <ImageIcon className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
                    ) : n.type === 'video' ? (
                      <Video className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
                    ) : n.type === 'text' ? (
                      <FileText className="h-3.5 w-3.5 shrink-0 text-amber-500" />
                    ) : n.type === 'image_gen' ? (
                      <Sparkles className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
                    ) : (
                      <Film className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
                    )}
                    <span className="truncate flex-1">{n.title}</span>
                  </button>
                ))
              )}
            </div>
          </div>
        )}

        {loading ? (
          <div className="flex h-full items-center justify-center gap-2 text-xs text-[var(--text-muted)]">
            <Loader2 className="h-5 w-5 animate-spin text-[var(--accent)]" /> 正在载入画布…
          </div>
        ) : (
          <>
            {/* Minimalist Empty Canvas Onboarding */}
            {nodes.length === 0 && (
              <div
                data-canvas-bg="1"
                className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center px-6"
              >
                <div className="pointer-events-auto rounded-3xl border border-[var(--hairline)] bg-[var(--bg-surface)]/85 px-7 py-6 backdrop-blur-md space-y-4 max-w-md text-center shadow-lg">
                  <div className="text-sm font-semibold text-[var(--text-primary)]">
                    {isSplit ? '拖入左侧资产，或立刻新建生成节点' : '开始你的无限画布创作'}
                  </div>
                  <div className="flex flex-wrap items-center justify-center gap-2">
                    <button
                      type="button"
                      onClick={() => spawnImageGenNode()}
                      className="studio-btn-primary px-3.5 py-2 text-xs"
                    >
                      <Sparkles className="h-3.5 w-3.5" /> 新建生图节点
                    </button>
                    <button
                      type="button"
                      onClick={() => spawnVideoGenNode()}
                      className="studio-btn px-3.5 py-2 text-xs"
                    >
                      <Film className="h-3.5 w-3.5 text-emerald-500" /> 新建生视频节点
                    </button>
                    <button
                      type="button"
                      onClick={() => setLeftOverlay('assets')}
                      className="studio-btn px-3.5 py-2 text-xs"
                    >
                      <FolderOpen className="h-3.5 w-3.5 text-[var(--accent)]" /> 打开资产库
                    </button>
                  </div>
                  <div className="text-[11px] leading-relaxed text-[var(--text-muted)]">
                    左键拖拉虚线框多选 · 右键/空格拖动画布 · 滚轮缩放 · 双击空白快速新建 · 支持拖入本地图或 Ctrl+V 粘贴
                  </div>
                </div>
              </div>
            )}

            {/* Drop Indicator Overlay */}
            {canvasDragOver && (
              <div className="pointer-events-none absolute inset-3 z-40 flex items-center justify-center rounded-2xl border-2 border-dashed border-[var(--accent)] bg-[var(--accent)]/10 backdrop-blur-[1px]">
                <div className="rounded-2xl bg-[var(--bg-elevated)] px-5 py-2.5 text-xs font-semibold text-[var(--accent-text)] shadow-lg">
                  松手即可无损放置到当前位置
                </div>
              </div>
            )}

            {/* World Layer (Pan + Zoom Transform) */}
            <div
              style={{
                transform: `translate(${viewport.x}px, ${viewport.y}px) scale(${viewport.zoom})`,
                transformOrigin: '0 0',
              }}
              className="absolute left-0 top-0"
            >
              {/* Sleek LibTV-Style SVG Connection Wires */}
              <svg
                className="pointer-events-none overflow-visible"
                style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1 }}
              >
                {renderedEdges.map(({ edge, d, mx, my, isGenOutput, isTextWire }) => {
                  const isHovered = hoveredEdgeId === edge.id
                  return (
                    <g
                      key={edge.id}
                      onMouseEnter={() => setHoveredEdgeId(edge.id)}
                      onMouseLeave={() =>
                        setHoveredEdgeId((cur) => (cur === edge.id ? null : cur))
                      }
                    >
                      {/* Wide invisible hit path so hovering anywhere on the wire feels effortless */}
                      <path
                        d={d}
                        fill="none"
                        stroke="transparent"
                        strokeWidth={18}
                        className="pointer-events-auto cursor-pointer"
                      />
                      <path
                        d={d}
                        fill="none"
                        stroke={
                          isHovered
                            ? '#EF4444'
                            : isTextWire
                              ? '#F59E0B'
                              : isGenOutput
                                ? '#10B981'
                                : 'rgba(148, 163, 184, 0.85)'
                        }
                        strokeWidth={isHovered ? 2.4 : 1.8}
                        className="pointer-events-none"
                      />
                      {isHovered && (
                        <g
                          transform={`translate(${mx}, ${my})`}
                          className="pointer-events-auto cursor-pointer"
                          onPointerDown={(ev) => ev.stopPropagation()}
                          onClick={(ev) => {
                            ev.stopPropagation()
                            setHoveredEdgeId(null)
                            deleteEdge(edge.id)
                          }}
                        >
                          <title>点击断开连接</title>
                          <circle
                            r={13}
                            fill="#FFFFFF"
                            stroke="#EF4444"
                            strokeWidth={1.5}
                            style={{ filter: 'drop-shadow(0 2px 6px rgba(15,23,42,0.18))' }}
                          />
                          <g
                            transform="translate(-7, -7) scale(0.583)"
                            fill="none"
                            stroke="#EF4444"
                            strokeWidth={2.2}
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          >
                            <circle cx="6" cy="6" r="3" />
                            <path d="M8.12 8.12 12 12" />
                            <path d="M20 4 8.12 15.88" />
                            <circle cx="6" cy="18" r="3" />
                            <path d="M14.8 14.8 20 20" />
                          </g>
                        </g>
                      )}
                    </g>
                  )
                })}

                {/* Converging Live Preview Wires for Single / Multi-Node Wire Drag & Choice Menu (图4 & 图5) */}
                {activePreviewWires && (
                  <g>
                    {activePreviewWires.paths.map((p) => (
                      <g key={p.id}>
                        <path
                          d={p.d}
                          fill="none"
                          stroke="rgba(148, 163, 184, 0.78)"
                          strokeWidth={1.6}
                        />
                        <path
                          d={p.d}
                          fill="none"
                          stroke="#3B82F6"
                          strokeWidth={2}
                          strokeDasharray="18 28"
                        />
                      </g>
                    ))}
                    <g transform={`translate(${activePreviewWires.tx}, ${activePreviewWires.ty})`}>
                      <circle
                        r={11}
                        fill="#18181B"
                        stroke="rgba(255,255,255,0.85)"
                        strokeWidth={1.25}
                      />
                      <text
                        textAnchor="middle"
                        dominantBaseline="central"
                        fill="#FFFFFF"
                        fontSize={14}
                        fontWeight={600}
                      >
                        +
                      </text>
                    </g>
                  </g>
                )}
              </svg>

              {/* Marquee Dashed Selection Box While Dragging on Empty Canvas (图1) */}
              {marqueeBox && (
                <div
                  style={{
                    left: Math.min(marqueeBox.startX, marqueeBox.curX),
                    top: Math.min(marqueeBox.startY, marqueeBox.curY),
                    width: Math.abs(marqueeBox.curX - marqueeBox.startX),
                    height: Math.abs(marqueeBox.curY - marqueeBox.startY),
                    borderWidth: Math.max(2, Math.round(2 / Math.max(0.3, viewport.zoom))),
                    borderStyle: 'dashed',
                    borderColor: 'var(--accent)',
                    backgroundColor: 'rgba(99, 102, 241, 0.14)',
                    boxShadow: '0 0 0 1px rgba(99, 102, 241, 0.28)',
                  }}
                  className="pointer-events-none absolute z-30 rounded-lg"
                />
              )}

              {/* Multi-Selection Dashed Bounding Box + Top Action Pill + Right (+) Multi-Wire Handle (图2 & 图3) */}
              {selectionBounds && (
                <>
                  {/* Dashed Frame Around Multi-Selected Nodes */}
                  <div
                    style={{
                      left: selectionBounds.minX,
                      top: selectionBounds.minY,
                      width: selectionBounds.w,
                      height: selectionBounds.h,
                      borderWidth: Math.max(2, Math.round(2 / Math.max(0.3, viewport.zoom))),
                      borderStyle: 'dashed',
                      borderColor: 'var(--accent)',
                      backgroundColor: 'rgba(99, 102, 241, 0.08)',
                      boxShadow: '0 0 0 1px rgba(99, 102, 241, 0.2)',
                    }}
                    className="pointer-events-none absolute z-10 rounded-2xl"
                  />

                  {/* Floating Multi-Select Action Bar Above the Dashed Frame (图2) */}
                  <div
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={(e) => e.stopPropagation()}
                    style={{
                      left: selectionBounds.minX,
                      top: selectionBounds.minY - 48,
                      backgroundColor: 'var(--bg-elevated)',
                      boxShadow: 'var(--shadow-modal)',
                    }}
                    className="absolute z-40 flex items-center gap-1 rounded-2xl border border-[var(--hairline)] px-2.5 py-1.5 text-xs backdrop-blur-xl whitespace-nowrap"
                  >
                    <span className="px-1.5 text-[11px] font-semibold text-[var(--text-secondary)]">
                      已选 {selectionBounds.count} 项
                    </span>
                    <div className="mx-0.5 h-3.5 w-px bg-[var(--hairline)]" />
                    <button
                      type="button"
                      onClick={duplicateSelectedNodes}
                      className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
                      title="复制选中的节点"
                    >
                      <Copy className="h-3.5 w-3.5" /> 创建副本
                    </button>
                    <button
                      type="button"
                      onClick={tidySelectedNodes}
                      className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
                      title="按近似正方形网格整齐排列选中节点"
                    >
                      <LayoutGrid className="h-3.5 w-3.5" /> 整齐排列
                    </button>
                    <div className="mx-0.5 h-3.5 w-px bg-[var(--hairline)]" />
                    <button
                      type="button"
                      onClick={() =>
                        spawnImageGenNode(
                          selectionBounds.maxX + 90,
                          selectionBounds.minY + 20,
                          selectedNodeIds,
                        )
                      }
                      className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent-soft)] px-2 py-1 text-[11px] font-medium text-[var(--accent-text)] hover:brightness-95 cursor-pointer"
                      title="将选中的多个节点一次性连入新建的图片生成节点"
                    >
                      <Sparkles className="h-3.5 w-3.5" /> 图片生成
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        spawnVideoGenNode(
                          selectionBounds.maxX + 90,
                          selectionBounds.minY + 20,
                          selectedNodeIds,
                        )
                      }
                      className="inline-flex items-center gap-1 rounded-lg bg-emerald-500/12 px-2 py-1 text-[11px] font-medium text-emerald-600 dark:text-emerald-400 hover:bg-emerald-500/20 cursor-pointer"
                      title="将选中的多个节点一次性连入新建的视频生成节点"
                    >
                      <Film className="h-3.5 w-3.5" /> 视频生成
                    </button>
                    <button
                      type="button"
                      onClick={() => deleteNodes(selectedNodeIds)}
                      className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--danger-soft)] hover:text-[var(--danger)] cursor-pointer"
                      title="删除全部选中节点 (Delete)"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>

                  {/* Prominent Right-Edge Circular (+) Multi-Wire Handle (Red-Circled in 图3!) */}
                  <button
                    type="button"
                    data-multi-wire-handle="1"
                    onPointerDown={(e) => {
                      e.stopPropagation()
                      e.preventDefault()
                      const sx = selectionBounds.maxX + 28
                      const sy = selectionBounds.minY + selectionBounds.h / 2
                      setQuickSpawn(null)
                      setWireDraft({
                        sourceIds: [...selectedNodeIds],
                        startX: sx,
                        startY: sy,
                        x2: sx,
                        y2: sy,
                      })
                    }}
                    style={{
                      left: selectionBounds.maxX + 14,
                      top: selectionBounds.minY + selectionBounds.h / 2 - 14,
                    }}
                    title="按住拖出虚线一次性连接所有已选参考节点，松手选择图片生成或视频生成"
                    className="absolute z-40 flex h-7 w-7 items-center justify-center rounded-full border border-[var(--text-primary)]/75 bg-[var(--bg-elevated)] text-[var(--text-primary)] shadow-md transition hover:scale-115 hover:border-[var(--accent)] hover:bg-[var(--accent)] hover:text-white cursor-crosshair"
                  >
                    <Plus className="h-4 w-4" />
                  </button>
                </>
              )}

              {/* Canvas Nodes */}
              {nodes.map((node) => {
                const isSelected = selectedIdSet.has(node.id)
                const isSingleSelected = singleSelectedNodeId === node.id
                const incoming =
                  node.type === 'image_gen' || node.type === 'video_gen'
                    ? getIncomingRefs(node.id)
                    : []

                const startDragNode = (e: React.PointerEvent) => {
                  if (e.button !== 0 || spacePressed) return
                  e.stopPropagation()
                  setQuickSpawn(null)
                  const curSel = selectedNodeIdsRef.current
                  let dragIds: string[]
                  if (e.shiftKey) {
                    if (curSel.includes(node.id)) {
                      const next = curSel.filter((id) => id !== node.id)
                      setSelectedNodeIds(next)
                      return
                    }
                    dragIds = [...curSel, node.id]
                    setSelectedNodeIds(dragIds)
                  } else if (curSel.includes(node.id) && curSel.length > 1) {
                    // Drag entire multi-selection in lockstep
                    dragIds = curSel
                  } else {
                    dragIds = [node.id]
                    setSelectedNodeIds(dragIds)
                  }
                  const dragSet = new Set(dragIds)
                  nodeDragRef.current = {
                    active: true,
                    clickedNodeId: node.id,
                    shiftKey: e.shiftKey,
                    startClientX: e.clientX,
                    startClientY: e.clientY,
                    items: nodesRef.current
                      .filter((n) => dragSet.has(n.id))
                      .map((n) => ({ id: n.id, origX: n.x, origY: n.y })),
                    moved: false,
                  }
                }

                const startWireFromRight = (e: React.PointerEvent) => {
                  e.stopPropagation()
                  e.preventDefault()
                  const x1 = node.x + node.w
                  const y1 = getNodeWireAnchorY(node)
                  setQuickSpawn(null)
                  setWireDraft({ sourceIds: [node.id], startX: x1, startY: y1, x2: x1, y2: y1 })
                }

                // =================== REUSABLE TEXT PROMPT NODE ===================
                if (node.type === 'text') {
                  const downstreamCount = edges.filter((e) => e.source === node.id).length
                  const isRenamingTitle = editingTextTitleId === node.id
                  return (
                    <div
                      key={node.id}
                      style={{ left: node.x, top: node.y, width: node.w }}
                      onClick={(e) => e.stopPropagation()}
                      className={`group absolute overflow-visible ${isSingleSelected ? 'z-30' : 'z-20'}`}
                    >
                      {/* Card Shell */}
                      <div
                        style={{
                          height: node.h,
                          backgroundColor: 'var(--bg-elevated)',
                          boxShadow: isSelected ? 'var(--shadow-modal)' : 'var(--shadow-card)',
                        }}
                        className={`flex flex-col overflow-hidden rounded-2xl border transition ${
                          isSelected
                            ? 'border-amber-500 ring-2 ring-amber-500/25'
                            : 'border-[var(--hairline)] hover:border-amber-500/60'
                        }`}
                      >
                        {/* Draggable Header (entire bar including title & blank area is draggable; double-click title to rename) */}
                        <div
                          onPointerDown={startDragNode}
                          className="flex items-center justify-between gap-1.5 border-b border-[var(--hairline)] bg-amber-500/8 px-3 py-2 cursor-grab active:cursor-grabbing select-none"
                        >
                          <div className="flex min-w-0 flex-1 items-center gap-1.5">
                            <FileText className="h-3.5 w-3.5 shrink-0 text-amber-500" />
                            {isRenamingTitle ? (
                              <input
                                type="text"
                                autoFocus
                                value={node.title}
                                onPointerDown={(e) => e.stopPropagation()}
                                onClick={(e) => e.stopPropagation()}
                                onBlur={() => setEditingTextTitleId(null)}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter' || e.key === 'Escape') {
                                    e.preventDefault()
                                    setEditingTextTitleId(null)
                                  }
                                }}
                                onChange={(e) =>
                                  updateNodeFields(node.id, { title: e.target.value })
                                }
                                className="min-w-0 flex-1 truncate rounded bg-[var(--bg-surface)] px-1.5 py-0.5 text-xs font-semibold text-[var(--text-primary)] ring-1 ring-amber-500/60 focus:outline-none"
                              />
                            ) : (
                              <span
                                onDoubleClick={(e) => {
                                  e.stopPropagation()
                                  setEditingTextTitleId(node.id)
                                }}
                                className="max-w-full truncate text-xs font-semibold text-[var(--text-primary)]"
                                title="按住拖动节点位置，双击标题可重命名"
                              >
                                {node.title}
                              </span>
                            )}
                          </div>
                          <div
                            className="flex shrink-0 items-center gap-0.5"
                            onPointerDown={(e) => e.stopPropagation()}
                          >
                            <button
                              type="button"
                              onClick={() => {
                                textImportTargetNodeIdRef.current = node.id
                                textFileInputRef.current?.click()
                              }}
                              className="inline-flex items-center gap-0.5 rounded-md bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-secondary)] hover:bg-amber-500/15 hover:text-amber-600 dark:hover:text-amber-400 transition cursor-pointer"
                              title="从本地上传 .txt / .md 文本文件填入此节点"
                            >
                              <Upload className="h-3 w-3" /> 导入TXT
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                navigator.clipboard?.writeText(node.prompt || '')
                                notify('已复制文本内容', 'success')
                              }}
                              className="rounded-md p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                              title="复制全部文本"
                            >
                              <Copy className="h-3 w-3" />
                            </button>
                            <button
                              type="button"
                              onClick={() => deleteNode(node.id)}
                              className="rounded-md p-1 text-[var(--text-muted)] hover:bg-[var(--danger-soft)] hover:text-[var(--danger)] cursor-pointer"
                              title="删除文本节点"
                            >
                              <X className="h-3 w-3" />
                            </button>
                          </div>
                        </div>

                        {/* Editable Prompt Body */}
                        <textarea
                          value={node.prompt || ''}
                          onPointerDown={(e) => e.stopPropagation()}
                          onClick={(e) => e.stopPropagation()}
                          onWheel={(e) => e.stopPropagation()}
                          onChange={(e) =>
                            updateNodeFields(node.id, { prompt: e.target.value })
                          }
                          placeholder={
                            '输入、粘贴或点右上角「导入TXT」上传通用提示词…\n\n拖出右侧 (+) 连线到新节点或已有节点，会自动把这里的提示词填进去'
                          }
                          className="flex-1 w-full resize-none bg-transparent px-3 py-2.5 text-xs leading-relaxed text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
                        />

                        {/* Draggable Footer: Char Count + Optional Push-Sync to Downstream */}
                        <div
                          onPointerDown={startDragNode}
                          className="flex items-center justify-between gap-2 border-t border-[var(--hairline)] bg-[var(--bg-surface)]/70 px-3 py-2 text-[10px] text-[var(--text-muted)] cursor-grab active:cursor-grabbing select-none"
                          title="按住底部栏也可直接拖动节点位置"
                        >
                          <span className="font-mono">{(node.prompt || '').length} 字</span>
                          {downstreamCount > 0 ? (
                            <button
                              type="button"
                              onPointerDown={(e) => e.stopPropagation()}
                              onClick={() => syncTextNodeToDownstream(node)}
                              className="inline-flex items-center gap-1 rounded-md bg-amber-500/12 px-1.5 py-0.5 font-medium text-amber-700 dark:text-amber-300 hover:bg-amber-500/20 transition cursor-pointer"
                              title="将当前修改后的文本一键同步覆盖到所有已连接的下游节点"
                            >
                              同步到 {downstreamCount} 个下游节点
                            </button>
                          ) : (
                            <span>拖右侧 + 连线自动填词</span>
                          )}
                        </div>
                      </div>

                      {/* Right-Edge Circular (+) Connector Port */}
                      <button
                        type="button"
                        onPointerDown={startWireFromRight}
                        title="按住拖出连线到新节点或已有节点，自动填入此文本提示词"
                        style={{ top: node.h / 2 - 10 }}
                        className={`absolute -right-7 z-20 flex h-5 w-5 items-center justify-center rounded-full border border-amber-500/80 bg-[var(--bg-surface)] text-amber-600 dark:text-amber-400 shadow-sm transition hover:scale-125 hover:border-amber-500 hover:bg-amber-500 hover:text-white cursor-crosshair ${
                          isSelected ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'
                        }`}
                      >
                        <Plus className="h-3 w-3" />
                      </button>
                    </div>
                  )
                }

                // =================== CLEAN MINIMALIST LIBTV IMAGE NODE ===================
                if (node.type === 'image') {
                  const isGen = node.status === 'generating'
                  const isFailed = node.status === 'failed'
                  const isInlineAnnotate =
                    inlineEdit?.nodeId === node.id && inlineEdit.mode === 'annotate'
                  const isInlineCrop =
                    inlineEdit?.nodeId === node.id && inlineEdit.mode === 'crop'
                  const isInlineEditing = isInlineAnnotate || isInlineCrop
                  const isHdBusy = hdEnhancingNodeIds.includes(node.id)
                  const showNormalTopBar =
                    isSingleSelected && Boolean(node.mediaUrl) && !isGen && !isInlineEditing

                  return (
                    <div
                      key={node.id}
                      style={{ left: node.x, top: node.y, width: node.w }}
                      onClick={(e) => {
                        e.stopPropagation()
                      }}
                      className={`group absolute overflow-visible ${isSingleSelected ? 'z-30' : 'z-20'}`}
                    >
                      {/* LibTV Floating Top Pill Toolbar ABOVE Single-Selected Image Node (图 2 & 图 3!) */}
                      {showNormalTopBar && (
                        <div
                          onPointerDown={(e) => e.stopPropagation()}
                          onClick={(e) => e.stopPropagation()}
                          style={{
                            backgroundColor: 'var(--bg-elevated)',
                            boxShadow: 'var(--shadow-modal)',
                          }}
                          className="absolute -top-11 left-1/2 z-50 flex -translate-x-1/2 items-center gap-0.5 rounded-2xl border border-[var(--hairline)] px-2 py-1 text-[11px] backdrop-blur-xl whitespace-nowrap"
                        >
                          <button
                            type="button"
                            disabled={isHdBusy}
                            onClick={() => handleRunCanvasNodeHdEnhance(node)}
                            className="inline-flex items-center gap-1 rounded-xl px-2 py-1 font-medium text-[var(--text-primary)] hover:bg-[var(--accent-soft)] hover:text-[var(--accent-text)] transition cursor-pointer disabled:opacity-50"
                            title="使用「配置 → 高清增强」模型生成 2K 高清图节点（失败自动切备选）"
                          >
                            {isHdBusy ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent)]" />
                            ) : (
                              <Sparkles className="h-3.5 w-3.5 text-[var(--accent)]" />
                            )}
                            高清
                          </button>

                          <button
                            type="button"
                            onClick={() => openCanvasWashModal(node)}
                            className="inline-flex items-center gap-1 rounded-xl px-2 py-1 font-medium text-emerald-600 dark:text-emerald-400 hover:bg-emerald-500/12 transition cursor-pointer"
                            title="使用人物/场景专业洗图提示词重绘质感（生成新洗图节点）"
                          >
                            <Wand2 className="h-3.5 w-3.5" /> 洗图
                          </button>

                          <button
                            type="button"
                            onClick={() => {
                              setNodeMoreMenuId(null)
                              setInlineEdit({ nodeId: node.id, mode: 'annotate' })
                            }}
                            className="inline-flex items-center gap-1 rounded-xl px-2 py-1 font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition cursor-pointer"
                            title="直接在画布原图上涂鸦、箭头、矩形、色块、文字标注"
                          >
                            <Pencil className="h-3.5 w-3.5" /> 标注
                          </button>

                          <button
                            type="button"
                            onClick={() => {
                              setNodeMoreMenuId(null)
                              setInlineEdit({ nodeId: node.id, mode: 'crop' })
                            }}
                            className="inline-flex items-center gap-1 rounded-xl px-2 py-1 font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition cursor-pointer"
                            title="直接在画布原图上自由或按比例无损裁剪（生成新裁剪节点）"
                          >
                            <Crop className="h-3.5 w-3.5" /> 裁剪
                          </button>

                          {getNodeVersionsList(node).length > 1 && (
                            <button
                              type="button"
                              onClick={() => {
                                setNodeMoreMenuId(null)
                                setVersionModalNodeId(node.id)
                              }}
                              className="inline-flex items-center gap-1 rounded-xl px-2 py-1 font-medium text-[var(--accent-text)] bg-[var(--accent-soft)]/60 hover:bg-[var(--accent-soft)] transition cursor-pointer"
                              title="查看并切换该节点的历史生成版本"
                            >
                              <History className="h-3.5 w-3.5" />
                              <span>历史版本</span>
                              <span className="rounded-full bg-[var(--accent)] px-1.5 py-0.2 text-[10px] font-bold text-white leading-tight">
                                {getNodeVersionsList(node).length}
                              </span>
                            </button>
                          )}

                          {/* "更多 ▾" Dropdown Menu (图 3 & 图 5) */}
                          <div className="relative">
                            <button
                              type="button"
                              onClick={() =>
                                setNodeMoreMenuId((cur) => (cur === node.id ? null : node.id))
                              }
                              className="inline-flex items-center gap-0.5 rounded-xl px-2 py-1 font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] transition cursor-pointer"
                            >
                              更多 <ChevronDown className="h-3 w-3" />
                            </button>

                            {nodeMoreMenuId === node.id && (
                              <div
                                style={{
                                  backgroundColor: 'var(--bg-elevated)',
                                  boxShadow: 'var(--shadow-modal)',
                                }}
                                className="absolute left-0 top-9 z-50 w-44 rounded-xl border border-[var(--hairline)] p-1.5 space-y-0.5 text-xs"
                              >
                                <button
                                  type="button"
                                  onClick={() => {
                                    setNodeMoreMenuId(null)
                                    spawnImageGenNode(
                                      node.x + node.w + 90,
                                      node.y,
                                      node.id,
                                      false,
                                      '参考 @图片1，去除画面左侧的独立人物特写小头像，仅保留完整全身三视图主体，保持白色纯净背景与人物长相服装完全不变。',
                                    )
                                  }}
                                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
                                >
                                  <Sparkles className="h-3.5 w-3.5 text-[var(--accent)]" /> 一键去小头
                                </button>
                                <button
                                  type="button"
                                  onClick={() => {
                                    setNodeMoreMenuId(null)
                                    spawnImageGenNode(
                                      node.x + node.w + 90,
                                      node.y,
                                      node.id,
                                      false,
                                      '参考 @图片1 重新生成同一画面，构图、机位、透视、空间布局与原图一致；修复建筑、物体或人物结构及细节错误，保持光影与色调不变。',
                                    )
                                  }}
                                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
                                >
                                  <RotateCcw className="h-3.5 w-3.5 text-[var(--accent)]" /> 重绘修复
                                </button>
                                <button
                                  type="button"
                                  onClick={() => {
                                    setNodeMoreMenuId(null)
                                    handleCopyImageNode(node)
                                  }}
                                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
                                >
                                  <Copy className="h-3.5 w-3.5" /> 复制无损 PNG
                                </button>
                                {isSplit && onRequestImportToLeft && (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setNodeMoreMenuId(null)
                                      onRequestImportToLeft(node)
                                    }}
                                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[var(--accent-text)] hover:bg-[var(--accent-soft)] cursor-pointer"
                                  >
                                    <Upload className="h-3.5 w-3.5" /> 导入左侧资产库
                                  </button>
                                )}
                                <div className="my-1 h-px bg-[var(--hairline)]" />
                                <button
                                  type="button"
                                  onClick={() => {
                                    setNodeMoreMenuId(null)
                                    deleteNode(node.id)
                                  }}
                                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-rose-500 hover:bg-[var(--danger-soft)] cursor-pointer"
                                >
                                  <Trash2 className="h-3.5 w-3.5" /> 删除节点
                                </button>
                              </div>
                            )}
                          </div>

                          <div className="mx-0.5 h-3.5 w-px bg-[var(--hairline)]" />

                          {/* Draggable Return-to-Left Pill */}
                          <div
                            draggable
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
                            title="按住拖到左侧资产卡片无损替换原图，或拖到左侧空白区新建资产"
                            className="inline-flex items-center gap-0.5 rounded-xl bg-[var(--accent-soft)] px-2 py-1 text-[10.5px] font-semibold text-[var(--accent-text)] cursor-grab active:cursor-grabbing"
                          >
                            <ArrowLeftRight className="h-3 w-3" /> 拖回
                          </div>

                          <a
                            href={node.mediaUrl}
                            download={`${node.title.replace(/[\\/:*?"<>|]/g, '_')}${getFileExtFromUrl(node.mediaUrl)}`}
                            className="rounded-xl p-1.5 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                            title="下载无损原图"
                          >
                            <Download className="h-3.5 w-3.5" />
                          </a>

                          <button
                            type="button"
                            onClick={() => setLightbox({ src: node.mediaUrl!, title: node.title })}
                            className="rounded-xl p-1.5 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                            title="全屏放大查看原图"
                          >
                            <Maximize2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      )}

                      {/* Ultra-Clean Floating Title Line ABOVE Frame (图 2: Title Left, Dims Right!) */}
                      <div
                        onPointerDown={isInlineEditing ? (e) => e.stopPropagation() : startDragNode}
                        className="mb-1.5 flex h-6 items-center justify-between gap-2 px-0.5 cursor-move"
                      >
                        <div className="flex items-center gap-1.5 min-w-0 text-[11px] text-[var(--text-secondary)]">
                          <ImageIcon className="h-3.5 w-3.5 shrink-0 opacity-70" />
                          <span className="truncate font-medium">{node.title}</span>
                        </div>
                        <div className="flex shrink-0 items-center gap-1.5">
                          {getNodeVersionsList(node).length > 1 && (
                            <button
                              type="button"
                              onPointerDown={(e) => e.stopPropagation()}
                              onClick={(e) => {
                                e.stopPropagation()
                                setVersionModalNodeId(node.id)
                              }}
                              className="inline-flex items-center gap-0.5 rounded-full bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--accent-text)] hover:brightness-95 transition cursor-pointer"
                              title="点击弹出历史版本，选择任意版本显示当前节点"
                            >
                              <History className="h-2.5 w-2.5" />
                              {getNodeVersionsList(node).length}版本
                            </button>
                          )}
                          {node.naturalWidth && node.naturalHeight && (
                            <span className="font-mono text-[10px] text-[var(--text-muted)]">
                              {node.naturalWidth} × {node.naturalHeight}
                            </span>
                          )}
                          {(!node.mediaUrl || isGen) && (
                            <button
                              type="button"
                              onPointerDown={(e) => e.stopPropagation()}
                              onClick={() => deleteNode(node.id)}
                              className="rounded p-0.5 text-[var(--text-muted)] opacity-0 group-hover:opacity-100 hover:text-rose-500 cursor-pointer"
                              title="删除节点"
                            >
                              <X className="h-3.5 w-3.5" />
                            </button>
                          )}
                        </div>
                      </div>

                      {/* Image Frame Wrapper (overflow-visible so inline edit top bar floats crisply above!) */}
                      <div className="relative" style={{ height: node.h }}>
                        {/* Clean Rounded Image Frame */}
                        <div
                          onPointerDown={
                            isInlineEditing ? (e) => e.stopPropagation() : startDragNode
                          }
                          style={{
                            height: node.h,
                            backgroundColor: 'var(--bg-surface)',
                            boxShadow: isSelected
                              ? '0 0 0 1.5px var(--accent), 0 12px 32px rgba(0,0,0,0.22)'
                              : '0 6px 20px rgba(0,0,0,0.14)',
                          }}
                          className="relative flex h-full w-full items-center justify-center overflow-hidden rounded-2xl border border-[var(--hairline)] cursor-move transition-shadow"
                        >
                          {isGen ? (
                            <div className="flex flex-col items-center justify-center gap-2 p-4 text-center">
                              <Loader2 className="h-7 w-7 animate-spin text-[var(--accent)]" />
                              <span className="text-xs text-[var(--text-secondary)]">AI 生成中…</span>
                            </div>
                          ) : isFailed ? (
                            <div className="p-4 text-center text-xs text-rose-500">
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
                                onLoad={(ev) => {
                                  const imgEl = ev.currentTarget
                                  const nw = imgEl.naturalWidth
                                  const nh = imgEl.naturalHeight
                                  if (!nw || !nh) return
                                  const natRatio = nw / nh
                                  const curRatio = node.w / Math.max(1, node.h)
                                  const ratioMismatch =
                                    Math.abs(curRatio - natRatio) / natRatio > 0.015
                                  const missingDims = !node.naturalWidth || !node.naturalHeight
                                  if (ratioMismatch || missingDims) {
                                    const fitted = computeMediaBox(nw, nh, 'image')
                                    updateNodeFields(node.id, {
                                      w: fitted.w,
                                      h: fitted.h,
                                      naturalWidth: nw,
                                      naturalHeight: nh,
                                    })
                                  } else if (node.naturalWidth !== nw || node.naturalHeight !== nh) {
                                    updateNodeFields(node.id, {
                                      naturalWidth: nw,
                                      naturalHeight: nh,
                                    })
                                  }
                                }}
                                className={`block h-full w-full pointer-events-none ${
                                  node.naturalWidth && node.naturalHeight
                                    ? 'object-cover'
                                    : 'object-contain'
                                }`}
                              />
                              {!isInlineEditing && (
                                <button
                                  type="button"
                                  onPointerDown={(e) => e.stopPropagation()}
                                  onClick={() =>
                                    setLightbox({ src: node.mediaUrl!, title: node.title })
                                  }
                                  className="absolute right-2 top-2 rounded-lg bg-black/55 p-1.5 text-white opacity-0 backdrop-blur-sm transition group-hover:opacity-100 hover:bg-black/75 cursor-pointer"
                                  title="放大查看无损原图"
                                >
                                  <ZoomIn className="h-3.5 w-3.5" />
                                </button>
                              )}
                            </>
                          ) : null}
                        </div>

                        {/* Inline On-Canvas Annotate Overlay (图 4!) */}
                        {isInlineAnnotate && node.mediaUrl && (
                          <CanvasInlineAnnotateOverlay
                            imageUrl={node.mediaUrl}
                            nodeWidth={node.w}
                            nodeHeight={node.h}
                            onCancel={() => setInlineEdit(null)}
                            onSaveFile={(file) =>
                              handleSaveInlineEditedFile(node, file, `${node.title}_标注`)
                            }
                          />
                        )}

                        {/* Inline On-Canvas Crop Overlay (图 6 & 图 7!) */}
                        {isInlineCrop && node.mediaUrl && (
                          <CanvasInlineCropOverlay
                            imageUrl={node.mediaUrl}
                            naturalWidth={node.naturalWidth || node.w}
                            naturalHeight={node.naturalHeight || node.h}
                            onCancel={() => setInlineEdit(null)}
                            onConfirmFile={(file) =>
                              handleSaveInlineEditedFile(node, file, '裁剪')
                            }
                          />
                        )}
                      </div>

                      {/* LibTV Circular (+) Connector Port on Right Edge (Hidden during inline edit) */}
                      {node.mediaUrl && !isGen && !isInlineEditing && (
                        <button
                          type="button"
                          onPointerDown={startWireFromRight}
                          title="按住拖出连线到生图/生视频节点，松手选择生图或生视频"
                          style={{ top: NODE_TITLE_ROW_OFFSET + node.h / 2 - 10 }}
                          className={`absolute -right-7 z-20 flex h-5 w-5 items-center justify-center rounded-full border border-[var(--text-muted)]/60 bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-sm transition hover:scale-125 hover:border-[var(--accent)] hover:bg-[var(--accent)] hover:text-white cursor-crosshair ${
                            isSelected ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'
                          }`}
                        >
                          <Plus className="h-3 w-3" />
                        </button>
                      )}

                      {/* Click-to-Reveal Floating Prompt Dock ONLY on AI-Generated Nodes (Pure static/asset images stay clean; wire out from + to reference!) */}
                      {isSingleSelected &&
                        !isInlineEditing &&
                        isAiGeneratedNode(node) &&
                        renderFloatingDock(node)}
                    </div>
                  )
                }

                // =================== CLEAN MINIMALIST LIBTV VIDEO NODE ===================
                if (node.type === 'video') {
                  const isGen = node.status === 'generating'
                  const isFailed = node.status === 'failed'
                  return (
                    <div
                      key={node.id}
                      style={{ left: node.x, top: node.y, width: node.w }}
                      onClick={(e) => {
                        e.stopPropagation()
                      }}
                      className={`group absolute overflow-visible ${isSingleSelected ? 'z-30' : 'z-20'}`}
                    >
                      <div
                        onPointerDown={startDragNode}
                        className="mb-1.5 flex h-6 items-center justify-between gap-1.5 px-0.5 cursor-move"
                      >
                        <div className="flex items-center gap-1.5 min-w-0 text-[11px] text-[var(--text-secondary)]">
                          <Video className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
                          <span className="truncate font-medium">{node.title}</span>
                          {getNodeVersionsList(node).length > 1 && (
                            <button
                              type="button"
                              onPointerDown={(e) => e.stopPropagation()}
                              onClick={(e) => {
                                e.stopPropagation()
                                setVersionModalNodeId(node.id)
                              }}
                              className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-600 dark:text-emerald-400 hover:bg-emerald-500/25 transition cursor-pointer"
                              title="点击弹出历史版本，选择任意版本显示当前节点"
                            >
                              <History className="h-2.5 w-2.5" />
                              {getNodeVersionsList(node).length}版本
                            </button>
                          )}
                        </div>
                        {isSingleSelected && node.mediaUrl && !isGen ? (
                          <div
                            onPointerDown={(e) => e.stopPropagation()}
                            className="flex shrink-0 items-center gap-0.5 rounded-lg border border-[var(--hairline)] bg-[var(--bg-elevated)] px-1 py-0.5 shadow-sm"
                          >
                            <button
                              type="button"
                              disabled={extractingVideoId === node.id}
                              onClick={() => handleExtractVideoFrame(node)}
                              className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px] font-medium text-[var(--accent-text)] hover:bg-[var(--accent-soft)] cursor-pointer disabled:opacity-50"
                              title="无损截取当前播放帧到画布"
                            >
                              {extractingVideoId === node.id ? (
                                <Loader2 className="h-2.5 w-2.5 animate-spin" />
                              ) : (
                                <Camera className="h-2.5 w-2.5" />
                              )}
                              截帧
                            </button>
                            <button
                              type="button"
                              disabled={compressingVideoId === node.id}
                              onClick={() => handleCompressVideoNode(node)}
                              className="rounded px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                            >
                              {compressingVideoId === node.id ? '压缩中…' : '480P'}
                            </button>
                            <a
                              href={node.mediaUrl}
                              download={`${node.title.replace(/[\\/:*?"<>|]/g, '_')}.mp4`}
                              className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                              title="下载原片"
                            >
                              <Download className="h-3 w-3" />
                            </a>
                            <button
                              type="button"
                              onClick={() => deleteNode(node.id)}
                              className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--danger-soft)] hover:text-[var(--danger)] cursor-pointer"
                              title="删除节点"
                            >
                              <Trash2 className="h-3 w-3" />
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            onPointerDown={(e) => e.stopPropagation()}
                            onClick={() => deleteNode(node.id)}
                            className="rounded p-0.5 text-[var(--text-muted)] opacity-0 group-hover:opacity-100 hover:text-rose-500 cursor-pointer"
                          >
                            <X className="h-3.5 w-3.5" />
                          </button>
                        )}
                      </div>

                      <div
                        onPointerDown={startDragNode}
                        style={{
                          height: node.h,
                          boxShadow: isSelected
                            ? '0 0 0 1.5px #10B981, 0 12px 32px rgba(0,0,0,0.22)'
                            : '0 6px 20px rgba(0,0,0,0.16)',
                        }}
                        className="relative flex items-center justify-center overflow-hidden rounded-2xl border border-[var(--hairline)] bg-black cursor-move"
                      >
                        {isGen ? (
                          <div className="flex flex-col items-center justify-center gap-2 p-4 text-center text-white/85">
                            <Loader2 className="h-7 w-7 animate-spin text-emerald-400" />
                            <span className="text-xs">AI 视频生成中…</span>
                          </div>
                        ) : isFailed ? (
                          <div className="p-4 text-center text-xs text-rose-400">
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
                            onLoadedMetadata={(ev) => {
                              const v = ev.currentTarget
                              const vw = v.videoWidth
                              const vh = v.videoHeight
                              if (!vw || !vh) return
                              const natRatio = vw / vh
                              const curRatio = node.w / Math.max(1, node.h)
                              const ratioMismatch =
                                Math.abs(curRatio - natRatio) / natRatio > 0.015
                              const missingDims = !node.naturalWidth || !node.naturalHeight
                              if (ratioMismatch || missingDims) {
                                const fitted = computeMediaBox(vw, vh, 'video')
                                updateNodeFields(node.id, {
                                  w: fitted.w,
                                  h: fitted.h,
                                  naturalWidth: vw,
                                  naturalHeight: vh,
                                })
                              }
                            }}
                            className="h-full w-full object-contain"
                          />
                        ) : null}
                      </div>

                      {/* Click-to-Reveal Floating Prompt Dock ONLY on AI-Generated Video Nodes */}
                      {isSingleSelected && isAiGeneratedNode(node) && renderFloatingDock(node)}
                    </div>
                  )
                }

                // =================== CLEAN MINIMALIST LIBTV GENERATOR NODE (image_gen / video_gen) ===================
                const isVideoGen = node.type === 'video_gen'

                return (
                  <div
                    key={node.id}
                    style={{ left: node.x, top: node.y, width: node.w }}
                    onClick={(e) => {
                      e.stopPropagation()
                    }}
                    className={`group absolute overflow-visible ${isSingleSelected ? 'z-30' : 'z-20'}`}
                  >
                    {/* Floating Minimal Label ABOVE Frame (exact LibTV style!) */}
                    <div
                      onPointerDown={startDragNode}
                      className="mb-1.5 flex h-6 items-center justify-between gap-2 px-0.5 cursor-move"
                    >
                      <div className="flex items-center gap-1.5 text-[11px] font-medium text-[var(--text-secondary)]">
                        {isVideoGen ? (
                          <Film className="h-3.5 w-3.5 text-emerald-500" />
                        ) : (
                          <ImageIcon className="h-3.5 w-3.5 text-[var(--accent)]" />
                        )}
                        <span>{node.title}</span>
                      </div>
                      <button
                        type="button"
                        onPointerDown={(e) => e.stopPropagation()}
                        onClick={() => deleteNode(node.id)}
                        className="rounded p-0.5 text-[var(--text-muted)] opacity-0 group-hover:opacity-100 hover:bg-[var(--danger-soft)] hover:text-[var(--danger)] cursor-pointer transition"
                        title="删除节点"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </div>

                    {/* Clean Minimalist Frame Box (Spotless at Rest; Click Reveals Dock Below — 图6!) */}
                    <div
                      onPointerDown={startDragNode}
                      style={{
                        height: node.h,
                        backgroundColor: 'var(--bg-surface)',
                        boxShadow: isSelected
                          ? isVideoGen
                            ? '0 0 0 1.5px #10B981, 0 12px 32px rgba(0,0,0,0.22)'
                            : '0 0 0 1.5px var(--accent), 0 12px 32px rgba(0,0,0,0.22)'
                          : '0 6px 18px rgba(0,0,0,0.12)',
                      }}
                      className="relative flex flex-col items-center justify-center rounded-2xl border border-[var(--hairline)] px-6 text-center cursor-move transition-shadow"
                    >
                      {isVideoGen ? (
                        <Film className="h-9 w-9 text-[var(--text-muted)] opacity-35" />
                      ) : (
                        <ImageIcon className="h-9 w-9 text-[var(--text-muted)] opacity-35" />
                      )}

                      {incoming.length > 0 ? (
                        <div className="mt-2.5 flex items-center gap-1.5 text-[11px] text-[var(--text-secondary)]">
                          <span>已连入 {incoming.length} 张无损参考图</span>
                        </div>
                      ) : isSingleSelected ? (
                        <div className="mt-3 space-y-1 text-left text-[11px] text-[var(--text-muted)]">
                          <div className="opacity-70">尝试：</div>
                          <button
                            type="button"
                            onPointerDown={(e) => e.stopPropagation()}
                            onClick={() => {
                              refUploadTargetGenIdRef.current = node.id
                              uploadInputRef.current?.click()
                            }}
                            className="flex items-center gap-1.5 text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
                          >
                            <Upload className="h-3 w-3" /> 上传参考图 · {isVideoGen ? '图生视频' : '图生图'}
                          </button>
                          <button
                            type="button"
                            onPointerDown={(e) => e.stopPropagation()}
                            onClick={() => setLeftOverlay('assets')}
                            className="flex items-center gap-1.5 text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
                          >
                            <FolderOpen className="h-3 w-3" /> 从资产库拖入参考图
                          </button>
                        </div>
                      ) : null}

                      {/* Left (+) Input Port Circle (Visible on Hover or Selection) */}
                      <div
                        style={{ top: node.h / 2 - 10 }}
                        className={`absolute -left-7 z-20 flex h-5 w-5 items-center justify-center rounded-full border border-[var(--text-muted)]/60 bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-sm transition ${
                          isSelected ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'
                        }`}
                        title="参考图连线接入口"
                      >
                        <Plus className="h-3 w-3" />
                      </div>

                      {/* Right (+) Output Port Circle (Draggable Wire Out!) */}
                      <button
                        type="button"
                        onPointerDown={startWireFromRight}
                        style={{ top: node.h / 2 - 10 }}
                        className={`absolute -right-7 z-20 flex h-5 w-5 items-center justify-center rounded-full border border-[var(--text-muted)]/60 bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-sm transition hover:scale-125 hover:border-[var(--accent)] hover:bg-[var(--accent)] hover:text-white cursor-crosshair ${
                          isSelected ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'
                        }`}
                        title="按住拖出连线到下一个节点"
                      >
                        <Plus className="h-3 w-3" />
                      </button>
                    </div>

                    {/* Click-to-Reveal LibTV Floating Prompt Dock ONLY When Single-Selected (图6!) */}
                    {isSingleSelected && renderFloatingDock(node)}
                  </div>
                )
              })}
            </div>

            {/* Quick Spawn / Multi-Wire Drop Choice Popup (图5!) */}
            {quickSpawn && (
              <div
                style={{
                  left: quickSpawn.screenX,
                  top: quickSpawn.screenY,
                  backgroundColor: 'var(--bg-elevated)',
                  boxShadow: 'var(--shadow-modal)',
                }}
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => e.stopPropagation()}
                className="absolute z-50 w-52 rounded-2xl border border-[var(--hairline)] p-2 space-y-1 backdrop-blur-xl"
              >
                <div className="px-2 py-1 text-[11px] font-medium text-[var(--text-muted)]">
                  {quickSpawn.fromSourceIds && quickSpawn.fromSourceIds.length > 0
                    ? `引用选中的 ${quickSpawn.fromSourceIds.length} 个节点`
                    : '在此新建'}
                </div>
                <button
                  type="button"
                  onClick={() => {
                    const isDblClick = !quickSpawn.fromSourceIds?.length
                    spawnImageGenNode(
                      quickSpawn.worldX,
                      quickSpawn.worldY,
                      quickSpawn.fromSourceIds,
                      isDblClick,
                    )
                    setQuickSpawn(null)
                  }}
                  className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--accent-soft)] hover:text-[var(--accent-text)] transition cursor-pointer"
                >
                  <Sparkles className="h-4 w-4 text-[var(--accent)]" /> 图片生成
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const isDblClick = !quickSpawn.fromSourceIds?.length
                    spawnVideoGenNode(
                      quickSpawn.worldX,
                      quickSpawn.worldY,
                      quickSpawn.fromSourceIds,
                      isDblClick,
                    )
                    setQuickSpawn(null)
                  }}
                  className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-xs font-medium text-[var(--text-primary)] hover:bg-emerald-500/12 hover:text-emerald-600 transition cursor-pointer"
                >
                  <Film className="h-4 w-4 text-emerald-500" /> 视频生成
                </button>
                {(!quickSpawn.fromSourceIds || quickSpawn.fromSourceIds.length === 0) && (
                  <>
                    <button
                      type="button"
                      onClick={() => {
                        spawnTextNode(quickSpawn.worldX, quickSpawn.worldY, undefined, undefined, true)
                        setQuickSpawn(null)
                      }}
                      className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-xs font-medium text-[var(--text-primary)] hover:bg-amber-500/12 hover:text-amber-600 transition cursor-pointer"
                    >
                      <FileText className="h-4 w-4 text-amber-500" /> 文本提示词节点
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        pendingUploadWorldPosRef.current = {
                          x: Math.round(quickSpawn.worldX - 150),
                          y: Math.round(quickSpawn.worldY - 110),
                        }
                        setQuickSpawn(null)
                        refUploadTargetGenIdRef.current = null
                        uploadInputRef.current?.click()
                      }}
                      className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] transition cursor-pointer"
                    >
                      <Upload className="h-4 w-4" /> 上传本地图/视频/TXT
                    </button>
                  </>
                )}
              </div>
            )}

            {/* Bottom-Right Floating Mode + Zoom HUD */}
            <div
              onPointerDown={(e) => e.stopPropagation()}
              style={{ backgroundColor: 'var(--bg-elevated)', boxShadow: 'var(--shadow-card)' }}
              className="absolute bottom-3 right-3 z-30 flex items-center gap-1 rounded-2xl border border-[var(--hairline)] px-2 py-1 text-xs backdrop-blur-md"
            >
              {/* Select (Box Marquee) vs Pan (Hand) Mode Switch */}
              <div className="flex items-center rounded-xl bg-[var(--bg-subtle)] p-0.5">
                <button
                  type="button"
                  onClick={() => setInteractionMode('select')}
                  className={`rounded-lg p-1 transition cursor-pointer ${
                    interactionMode === 'select'
                      ? 'bg-[var(--bg-surface)] text-[var(--accent-text)] shadow-sm'
                      : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                  }`}
                  title="框选模式 (V)：左键拖动画虚线框多选，右键/空格平移画布"
                >
                  <MousePointer2 className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => setInteractionMode('pan')}
                  className={`rounded-lg p-1 transition cursor-pointer ${
                    interactionMode === 'pan'
                      ? 'bg-[var(--bg-surface)] text-[var(--accent-text)] shadow-sm'
                      : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                  }`}
                  title="抓手平移模式 (H)：左键直接拖动画布"
                >
                  <Hand className="h-3.5 w-3.5" />
                </button>
              </div>
              <div className="mx-0.5 h-3.5 w-px bg-[var(--hairline)]" />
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
                className="min-w-[42px] rounded-lg px-1.5 py-0.5 text-center font-mono text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-hover)] cursor-pointer"
                title="重置 100%"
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
                title="适应全图"
              >
                <RotateCcw className="inline h-3 w-3 mr-0.5" />
                适应
              </button>
              <button
                type="button"
                disabled={cleaningCache}
                onClick={handleCleanupCanvasCache}
                className={`inline-flex items-center gap-1 rounded-lg px-2 py-0.5 text-[11px] font-medium transition cursor-pointer disabled:opacity-50 ${
                  cacheStats && cacheStats.orphan_files > 0
                    ? 'bg-amber-500/12 text-amber-600 dark:text-amber-400 hover:bg-amber-500/20'
                    : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                }`}
                title={
                  cacheStats && cacheStats.orphan_files > 0
                    ? `可清理 ${cacheStats.orphan_files} 个已从画布删除的废弃缓存文件（释放 ${formatSizeLabel(cacheStats.orphan_mb)}），不影响当前画布与历史版本`
                    : '清理画布已删除节点的废弃缓存文件（启动工坊时也会自动清理超过 3 天的废文件）'
                }
              >
                {cleaningCache ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <HardDrive className="h-3 w-3" />
                )}
                <span>
                  清理缓存
                  {cacheStats && cacheStats.orphan_files > 0
                    ? ` ${formatSizeLabel(cacheStats.orphan_mb)}`
                    : ''}
                </span>
              </button>
              {nodes.length > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    commitGraph([], [], true)
                    setSelectedNodeIds([])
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

      {/* Node Version History Switcher Modal */}
      {(() => {
        if (!versionModalNodeId) return null
        const targetNode = nodes.find((n) => n.id === versionModalNodeId)
        if (!targetNode) return null
        const versions = getNodeVersionsList(targetNode)
        const reversed = [...versions].reverse()
        const isVideoNode = targetNode.type === 'video'

        const handlePickVersion = (ver: CanvasNodeVersion, verNum: number) => {
          const fitted =
            ver.naturalWidth && ver.naturalHeight
              ? computeMediaBox(ver.naturalWidth, ver.naturalHeight, isVideoNode ? 'video' : 'image')
              : { w: ver.w || targetNode.w, h: ver.h || targetNode.h }
          const nextNodes = nodesRef.current.map((n) =>
            n.id === targetNode.id
              ? {
                  ...n,
                  status: 'ready' as const,
                  error: null,
                  mediaUrl: ver.mediaUrl,
                  mediaPath: ver.mediaPath ?? n.mediaPath,
                  naturalWidth: ver.naturalWidth ?? n.naturalWidth,
                  naturalHeight: ver.naturalHeight ?? n.naturalHeight,
                  w: fitted.w,
                  h: fitted.h,
                  prompt: ver.prompt ?? n.prompt,
                  modelKey: ver.modelKey ?? n.modelKey,
                  modelName: ver.modelName ?? n.modelName,
                  ratio: ver.ratio ?? n.ratio,
                  resolution: ver.resolution ?? n.resolution,
                  duration: ver.duration ?? n.duration,
                  taskId: ver.taskId ?? n.taskId,
                  versions,
                  activeVersionId: ver.id,
                }
              : n,
          )
          commitGraph(nextNodes, edgesRef.current, true)
          // Sync bottom dock prompt/model to the selected historical version
          setMediaDockMap((prev) => {
            const existing = prev[targetNode.id]
            return {
              ...prev,
              [targetNode.id]: {
                mode: existing?.mode || (isVideoNode ? 'video' : 'image'),
                prompt: ver.prompt ?? existing?.prompt ?? targetNode.prompt ?? '',
                modelKey: ver.modelKey ?? existing?.modelKey ?? targetNode.modelKey,
                ratio: ver.ratio ?? existing?.ratio ?? targetNode.ratio,
                resolution: ver.resolution ?? existing?.resolution ?? targetNode.resolution,
                quality: existing?.quality ?? targetNode.quality,
                count: existing?.count ?? targetNode.count ?? 1,
                duration: ver.duration ?? existing?.duration ?? targetNode.duration,
                extraRefIds: existing?.extraRefIds || [],
                excludedVoiceAssetIds: existing?.excludedVoiceAssetIds || [],
              },
            }
          })
          setVersionModalNodeId(null)
          notify(`已切换当前节点为历史版本 v${verNum}`, 'success')
        }

        const handleRemoveVersion = (ver: CanvasNodeVersion) => {
          const remaining = versions.filter((v) => v.id !== ver.id)
          if (remaining.length === 0) return
          const nextNodes = nodesRef.current.map((n) =>
            n.id === targetNode.id ? { ...n, versions: remaining } : n,
          )
          commitGraph(nextNodes, edgesRef.current, true)
          notify('已删除该历史版本记录', 'info')
        }

        return (
          <div
            onPointerDown={(e) => e.stopPropagation()}
            onClick={() => setVersionModalNodeId(null)}
            className="fixed inset-0 z-[120] flex items-center justify-center bg-black/55 p-4 backdrop-blur-sm"
          >
            <div
              onClick={(e) => e.stopPropagation()}
              style={{
                backgroundColor: 'var(--bg-elevated)',
                boxShadow: 'var(--shadow-modal)',
              }}
              className="flex max-h-[84vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl border border-[var(--hairline)]"
            >
              <div className="flex items-center justify-between border-b border-[var(--hairline)] px-5 py-3.5">
                <div className="flex items-center gap-2 min-w-0">
                  <History className="h-4 w-4 shrink-0 text-[var(--accent)]" />
                  <h3 className="truncate text-sm font-semibold text-[var(--text-primary)]">
                    历史版本 · {targetNode.title}
                  </h3>
                  <span className="rounded-full bg-[var(--accent-soft)] px-2 py-0.5 text-[11px] font-semibold text-[var(--accent-text)]">
                    共 {versions.length} 个版本
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => setVersionModalNodeId(null)}
                  className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>

              <div className="flex-1 overflow-y-auto p-4">
                <p className="mb-3 text-xs text-[var(--text-muted)]">
                  点击任意版本卡片即可将该版本切换显示为当前节点（切换后可随时再切回其他版本）
                </p>
                <div className="grid grid-cols-2 gap-3.5 sm:grid-cols-3">
                  {reversed.map((ver, revIdx) => {
                    const verNum = versions.length - revIdx
                    const isActive =
                      ver.mediaUrl === targetNode.mediaUrl ||
                      (Boolean(targetNode.activeVersionId) &&
                        ver.id === targetNode.activeVersionId)
                    const timeStr = ver.createdAt
                      ? new Date(ver.createdAt).toLocaleTimeString('zh-CN', {
                          hour: '2-digit',
                          minute: '2-digit',
                          second: '2-digit',
                        })
                      : ''
                    return (
                      <div
                        key={ver.id || ver.mediaUrl}
                        onClick={() => {
                          if (!isActive) handlePickVersion(ver, verNum)
                        }}
                        className={`group/ver relative flex flex-col overflow-hidden rounded-xl border transition ${
                          isActive
                            ? 'border-[var(--accent)] ring-2 ring-[var(--accent)]/30 bg-[var(--accent-soft)]/25'
                            : 'border-[var(--hairline)] bg-[var(--bg-surface)] hover:border-[var(--accent)]/70 cursor-pointer'
                        }`}
                      >
                        <div className="relative flex h-52 w-full items-center justify-center overflow-hidden bg-black/85">
                          {isVideoNode ? (
                            <video
                              src={ver.mediaUrl}
                              muted
                              playsInline
                              className="h-full w-full object-contain"
                            />
                          ) : (
                            <img
                              src={ver.mediaUrl}
                              alt={`v${verNum}`}
                              className="h-full w-full object-contain"
                            />
                          )}
                          <div className="absolute left-2 top-2 flex items-center gap-1">
                            <span
                              className={`rounded-md px-1.5 py-0.5 text-[10.5px] font-bold shadow-sm ${
                                isActive
                                  ? 'bg-[var(--accent)] text-white'
                                  : 'bg-black/70 text-white'
                              }`}
                            >
                              v{verNum}
                              {revIdx === 0 ? ' · 最新' : ''}
                            </span>
                            {isActive && (
                              <span className="inline-flex items-center gap-0.5 rounded-md bg-emerald-600 px-1.5 py-0.5 text-[10px] font-semibold text-white shadow-sm">
                                <Check className="h-2.5 w-2.5" /> 当前显示
                              </span>
                            )}
                          </div>
                          {!isVideoNode && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation()
                                setLightbox({
                                  src: ver.mediaUrl,
                                  title: `${targetNode.title} · v${verNum}`,
                                })
                              }}
                              className="absolute right-2 top-2 rounded-lg bg-black/60 p-1.5 text-white opacity-0 backdrop-blur-sm transition group-hover/ver:opacity-100 hover:bg-black/80 cursor-pointer"
                              title="放大查看原图"
                            >
                              <ZoomIn className="h-3.5 w-3.5" />
                            </button>
                          )}
                        </div>

                        <div className="flex flex-1 flex-col justify-between gap-2 p-2.5">
                          <div className="space-y-1">
                            <div className="flex items-center justify-between gap-1 text-[10.5px] text-[var(--text-muted)]">
                              <span className="truncate">
                                {ver.modelName || (ver.naturalWidth && ver.naturalHeight ? `${ver.naturalWidth}×${ver.naturalHeight}` : '生成版本')}
                              </span>
                              {timeStr && <span className="shrink-0 font-mono">{timeStr}</span>}
                            </div>
                            {ver.prompt && (
                              <p
                                title={ver.prompt}
                                className="line-clamp-2 text-[11px] leading-snug text-[var(--text-secondary)]"
                              >
                                {ver.prompt}
                              </p>
                            )}
                          </div>

                          <div className="flex items-center justify-between gap-1.5 pt-1">
                            <button
                              type="button"
                              disabled={isActive}
                              onClick={(e) => {
                                e.stopPropagation()
                                handlePickVersion(ver, verNum)
                              }}
                              className={`flex-1 rounded-lg px-2.5 py-1.5 text-[11px] font-semibold transition ${
                                isActive
                                  ? 'bg-[var(--bg-subtle)] text-[var(--text-muted)] cursor-default'
                                  : 'bg-[var(--accent)] text-white hover:brightness-110 cursor-pointer'
                              }`}
                            >
                              {isActive ? '当前使用中' : '切换为此版本'}
                            </button>
                            {!isActive && versions.length > 1 && (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation()
                                  handleRemoveVersion(ver)
                                }}
                                className="rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-[var(--danger-soft)] hover:text-[var(--danger)] cursor-pointer"
                                title="从历史版本列表中移除"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            )}
                          </div>
                        </div>
                      </div>
                    )
                  })}
                </div>
              </div>
            </div>
          </div>
        )
      })()}

      {/* Canvas One-Click Wash Modal */}
      <Modal
        open={Boolean(washTargetNode)}
        onClose={() => {
          if (!washSubmitting) setWashTargetNode(null)
        }}
        allowOverSplitCanvas
        title={`画布洗图 · ${washTargetNode?.title || '图片节点'}`}
        subtitle="自动引用当前画布无损原图作为参考，生成连线的新洗图节点"
        maxWidthClass="max-w-2xl"
        footer={
          <div className="flex w-full items-center justify-end gap-2">
            <button
              type="button"
              disabled={washSubmitting}
              onClick={() => setWashTargetNode(null)}
              className="studio-btn text-xs"
            >
              取消
            </button>
            <button
              type="button"
              disabled={washSubmitting || !washPrompt.trim()}
              onClick={handleSubmitCanvasWash}
              className="studio-btn-primary text-xs px-5"
            >
              {washSubmitting ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" /> 提交中...
                </>
              ) : (
                <>
                  <Wand2 className="h-3.5 w-3.5" /> 开始洗图（生成新节点）
                </>
              )}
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
          const detectedAutoRatio = washTargetNode
            ? matchClosestStandardRatio(
                washTargetNode.naturalWidth || washTargetNode.w,
                washTargetNode.naturalHeight || washTargetNode.h,
              )
            : null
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
                    <option value="auto">
                      {detectedAutoRatio ? `自动（按原图 ${detectedAutoRatio}）` : '自动（按原图）'}
                    </option>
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
                        className={`rounded-xl px-3 py-2 text-left text-xs font-medium transition border cursor-pointer ${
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
                  rows={6}
                  className="studio-input text-xs leading-relaxed"
                  value={washPrompt}
                  onChange={(e) => setWashPrompt(e.target.value)}
                  placeholder="输入或修改洗图提示词..."
                />
              </div>
            </div>
          )
        })()}
      </Modal>

      {/* Lightbox */}
      <ImageLightboxModal
        open={Boolean(lightbox)}
        src={lightbox?.src || ''}
        title={lightbox?.title || ''}
        onClose={() => setLightbox(null)}
      />
    </div>
  )
}
