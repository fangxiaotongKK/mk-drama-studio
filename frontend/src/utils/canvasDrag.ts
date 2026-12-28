import type React from 'react'

export const MK_ASSET_DND_MIME = 'application/x-mk-asset'
export const MK_CANVAS_NODE_DND_MIME = 'application/x-mk-canvas-node'

export interface AssetDragPayload {
  kind: 'image' | 'video'
  assetId?: string
  projectId?: string
  category?: string
  name: string
  mediaUrl: string
  mediaPath?: string | null
  hasVoice?: boolean
  voiceName?: string | null
  sampleAudioUrl?: string | null
}

export interface CanvasNodeDragPayload {
  canvasId: string
  nodeId: string
  kind: 'image' | 'video'
  name: string
  mediaUrl: string
  mediaPath?: string | null
  prompt?: string | null
}

// In-memory active drag cache so `dragover` targets can highlight immediately (browsers hide getData during dragover)
let activeAssetDrag: AssetDragPayload | null = null
let activeCanvasNodeDrag: CanvasNodeDragPayload | null = null

export function startAssetDrag(e: React.DragEvent, payload: AssetDragPayload): void {
  activeAssetDrag = payload
  activeCanvasNodeDrag = null
  try {
    e.dataTransfer.setData(MK_ASSET_DND_MIME, JSON.stringify(payload))
    e.dataTransfer.setData('text/plain', payload.name)
    e.dataTransfer.effectAllowed = 'copy'
  } catch {
    // ignore
  }
}

export function endAssetDrag(): void {
  activeAssetDrag = null
}

export function isAssetDragEvent(e: React.DragEvent): boolean {
  if (activeAssetDrag) return true
  const types = Array.from(e.dataTransfer?.types || [])
  return types.includes(MK_ASSET_DND_MIME)
}

export function readAssetDragPayload(e: React.DragEvent): AssetDragPayload | null {
  try {
    const raw = e.dataTransfer.getData(MK_ASSET_DND_MIME)
    if (raw) {
      const parsed = JSON.parse(raw)
      if (parsed && parsed.mediaUrl) return parsed as AssetDragPayload
    }
  } catch {
    // fallback
  }
  return activeAssetDrag
}

export function startCanvasNodeDrag(e: React.DragEvent, payload: CanvasNodeDragPayload): void {
  activeCanvasNodeDrag = payload
  activeAssetDrag = null
  try {
    e.dataTransfer.setData(MK_CANVAS_NODE_DND_MIME, JSON.stringify(payload))
    e.dataTransfer.setData('text/plain', payload.name)
    e.dataTransfer.effectAllowed = 'copy'
  } catch {
    // ignore
  }
}

export function endCanvasNodeDrag(): void {
  activeCanvasNodeDrag = null
}

export function isCanvasNodeDragEvent(e: React.DragEvent): boolean {
  if (activeCanvasNodeDrag) return true
  const types = Array.from(e.dataTransfer?.types || [])
  return types.includes(MK_CANVAS_NODE_DND_MIME)
}

export function readCanvasNodeDragPayload(e: React.DragEvent): CanvasNodeDragPayload | null {
  try {
    const raw = e.dataTransfer.getData(MK_CANVAS_NODE_DND_MIME)
    if (raw) {
      const parsed = JSON.parse(raw)
      if (parsed && parsed.mediaUrl) return parsed as CanvasNodeDragPayload
    }
  } catch {
    // fallback
  }
  return activeCanvasNodeDrag
}
