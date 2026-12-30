export type SyncScope = 'assets' | 'shots' | 'episodes' | 'projects' | 'providers' | 'canvas' | 'all'

export interface CrossTabSyncEvent {
  sender: string
  projectId?: string
  canvasId?: string
  scope: SyncScope
  ts: number
}

export interface CanvasGraphSyncEvent {
  sender: string
  canvasId: string
  nodes: unknown[]
  edges: unknown[]
  updatedAt?: string
  ts: number
}

const CHANNEL_NAME = 'mk_drama_studio_sync_v1'
const STORAGE_KEY = 'mk_drama_studio_sync_evt'
const CANVAS_CHANNEL_NAME = 'mk_drama_studio_canvas_sync_v1'
const CANVAS_STORAGE_KEY = 'mk_drama_studio_canvas_sync_ping'
const TAB_ID = `tab_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`

const READ_ONLY_POST_PATTERNS = [
  /\/bridge\/export-slate-prep(?:\?|$)/,
  /\/bridge\/open-episode-assets-folder(?:\?|$)/,
  /\/download-zip(?:\?|$)/,
  /\/download-episode-zip(?:\?|$)/,
  /\/export-excel(?:\?|$)/,
  /\/export\/package(?:\?|$)/,
  /\/export\/concat-preview(?:\?|$)/,
  /\/compress-video(?:\?|$)/,
  /\/extract-frame(?:\?|$)/,
  /\/dialogue-check(?:\?|$)/,
  /\/rewrite-prompt(?:\?|$)/,
  /\/system\//,
  /\/providers\/[^/]+\/test(?:\?|$)/,
]

let sharedChannel: BroadcastChannel | null = null
let sharedCanvasChannel: BroadcastChannel | null = null

function getChannel(): BroadcastChannel | null {
  if (typeof window === 'undefined' || typeof BroadcastChannel === 'undefined') return null
  if (!sharedChannel) {
    try {
      sharedChannel = new BroadcastChannel(CHANNEL_NAME)
    } catch {
      return null
    }
  }
  return sharedChannel
}

function getCanvasChannel(): BroadcastChannel | null {
  if (typeof window === 'undefined' || typeof BroadcastChannel === 'undefined') return null
  if (!sharedCanvasChannel) {
    try {
      sharedCanvasChannel = new BroadcastChannel(CANVAS_CHANNEL_NAME)
    } catch {
      return null
    }
  }
  return sharedCanvasChannel
}

export function inferSyncFromRequest(
  url: string,
  method?: string,
): { projectId?: string; canvasId?: string; scope: SyncScope } | null {
  const m = (method || 'GET').toUpperCase()
  if (m === 'GET' || m === 'HEAD' || m === 'OPTIONS') return null
  const cleanUrl = url.split('?')[0]
  if (READ_ONLY_POST_PATTERNS.some((re) => re.test(cleanUrl))) return null

  const projMatch = cleanUrl.match(/^\/api\/projects\/([^/]+)(?:\/(.*))?$/)
  if (projMatch) {
    const projectId = projMatch[1]
    const sub = projMatch[2] || ''
    if (
      sub.startsWith('assets') ||
      sub.includes('/voice') ||
      sub.includes('capture-frame') ||
      sub.includes('save-labeled-frame') ||
      sub.includes('staging-canvas') ||
      sub.includes('extract-voice')
    ) {
      return { projectId, scope: 'assets' }
    }
    if (sub.startsWith('shots') || sub.includes('import-slate-text') || sub.includes('schedules')) {
      return { projectId, scope: 'shots' }
    }
    if (sub.startsWith('episodes') || sub.includes('bridge/import')) {
      return { projectId, scope: 'episodes' }
    }
    return { projectId, scope: 'all' }
  }

  if (cleanUrl === '/api/canvases/import-to-asset') {
    return { scope: 'assets' }
  }
  const canvasMatch = cleanUrl.match(/^\/api\/canvases\/([^/]+)(?:\/(.*))?$/)
  if (canvasMatch) {
    const cid = canvasMatch[1]
    const sub = canvasMatch[2] || ''
    if (cid !== 'scoped' && cid !== 'assets' && cid !== 'upload') {
      if (
        m === 'PATCH' ||
        m === 'DELETE' ||
        sub === 'generate-image' ||
        sub === 'generate-video' ||
        sub === 'hd-enhance' ||
        sub === 'extract-frame' ||
        sub === 'compress-video'
      ) {
        return { scope: 'canvas', canvasId: cid }
      }
    }
  }
  if (cleanUrl.startsWith('/api/projects')) {
    return { scope: 'projects' }
  }
  if (cleanUrl.startsWith('/api/providers')) {
    return { scope: 'providers' }
  }
  return null
}

export function broadcastStudioMutation(url: string, method?: string): void {
  const info = inferSyncFromRequest(url, method)
  if (!info) return
  const payload: CrossTabSyncEvent = {
    sender: TAB_ID,
    projectId: info.projectId,
    canvasId: info.canvasId,
    scope: info.scope,
    ts: Date.now(),
  }
  const ch = getChannel()
  if (ch) {
    try {
      ch.postMessage(payload)
    } catch {
      // ignore
    }
  }
  // Fallback for environments where BroadcastChannel isn't shared across windows
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(payload))
  } catch {
    // ignore quota / privacy errors
  }
}

export function subscribeStudioSync(handler: (evt: CrossTabSyncEvent) => void): () => void {
  let lastSeenKey = ''
  const dispatch = (evt: CrossTabSyncEvent | null | undefined) => {
    if (!evt || evt.sender === TAB_ID || !evt.scope) return
    const dedupKey = `${evt.sender}:${evt.ts}:${evt.scope}:${evt.projectId || ''}:${evt.canvasId || ''}`
    if (dedupKey === lastSeenKey) return
    lastSeenKey = dedupKey
    handler(evt)
  }

  const ch = getChannel()
  const onMsg = (e: MessageEvent) => {
    dispatch(e.data as CrossTabSyncEvent)
  }
  if (ch) {
    ch.addEventListener('message', onMsg)
  }

  const onStorage = (e: StorageEvent) => {
    if (e.key !== STORAGE_KEY || !e.newValue) return
    try {
      dispatch(JSON.parse(e.newValue) as CrossTabSyncEvent)
    } catch {
      // ignore
    }
  }
  window.addEventListener('storage', onStorage)

  return () => {
    if (ch) ch.removeEventListener('message', onMsg)
    window.removeEventListener('storage', onStorage)
  }
}

export function broadcastCanvasGraph(
  canvasId: string,
  nodes: unknown[],
  edges: unknown[],
  updatedAt?: string,
): void {
  if (!canvasId) return
  const ts = Date.now()
  const payload: CanvasGraphSyncEvent = {
    sender: TAB_ID,
    canvasId,
    nodes,
    edges,
    updatedAt,
    ts,
  }
  const ch = getCanvasChannel()
  if (ch) {
    try {
      ch.postMessage(payload)
    } catch {
      // ignore
    }
  }
  // Compact ping via localStorage for cross-window fallback without exceeding quota
  try {
    localStorage.setItem(
      CANVAS_STORAGE_KEY,
      JSON.stringify({ sender: TAB_ID, canvasId, updatedAt, ts }),
    )
  } catch {
    // ignore
  }
}

export function subscribeCanvasGraph(
  onGraph: (evt: CanvasGraphSyncEvent) => void,
  onPing?: (canvasId: string) => void,
): () => void {
  let lastTs = 0
  const ch = getCanvasChannel()
  const onMsg = (e: MessageEvent) => {
    const evt = e.data as CanvasGraphSyncEvent | null
    if (!evt || evt.sender === TAB_ID || !evt.canvasId) return
    if (evt.ts <= lastTs) return
    lastTs = evt.ts
    onGraph(evt)
  }
  if (ch) {
    ch.addEventListener('message', onMsg)
  }
  const onStorage = (e: StorageEvent) => {
    if (e.key !== CANVAS_STORAGE_KEY || !e.newValue) return
    try {
      const ping = JSON.parse(e.newValue) as { sender?: string; canvasId?: string; ts?: number }
      if (!ping || ping.sender === TAB_ID || !ping.canvasId) return
      if (ping.ts && ping.ts <= lastTs) return
      if (ping.ts) lastTs = ping.ts
      onPing?.(ping.canvasId)
    } catch {
      // ignore
    }
  }
  window.addEventListener('storage', onStorage)
  return () => {
    if (ch) ch.removeEventListener('message', onMsg)
    window.removeEventListener('storage', onStorage)
  }
}
