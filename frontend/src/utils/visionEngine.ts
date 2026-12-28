export interface DetectedBox {
  x: number
  y: number
  w: number
  h: number
  score: number
}

export interface CharacterReferenceInput {
  name: string
  imageUrl: string
}

export interface CharacterMatchResult {
  personIndex: number
  name: string | null
  score?: number
  confidence?: string
}

export interface SmallHeadMaskBox {
  x: number
  y: number
  w: number
  h: number
  kind: 'face_detected' | 'side_profile' | 'full_image_face'
  score: number
  label: string
}

declare global {
  interface Window {
    ort?: any
    MKVisionEngine?: {
      detectPersonsLocal: (
        imageDataUrl: string,
        scoreThreshold?: number,
        opts?: { multiScale?: boolean },
      ) => Promise<{
        ok: boolean
        detections: DetectedBox[]
        imgWidth: number
        imgHeight: number
        elapsedMs: number
      }>
      matchCharactersLocal: (params: {
        imageDataUrl: string
        detections: DetectedBox[]
        references: Array<{
          name: string
          imageUrl?: string
          url?: string
          isGroup?: boolean
          inShotPrompt?: boolean
        }>
        spatialPriors?: number[][] | null
        promptText?: string
      }) => Promise<{
        ok: boolean
        detections?: DetectedBox[]
        matches: Array<{
          personIndex?: number
          name?: string | null
          matchedName?: string | null
          score?: number
          method?: string
          faceBox?: {
            x: number
            y: number
            w: number
            h: number
            hairCenterX?: number
            hairTopY?: number
          } | null
        }>
        elapsedMs?: number
      }>
      detectSmallHeadsLocal: (imageDataUrl: string) => Promise<{
        ok: boolean
        masks: SmallHeadMaskBox[]
        protectedCount: number
        personCount: number
        imgWidth: number
        imgHeight: number
        elapsedMs: number
      }>
    }
  }
}

let loadPromise: Promise<NonNullable<Window['MKVisionEngine']>> | null = null

function loadScript(src: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const existing = document.querySelector(`script[src="${src}"]`)
    if (existing) {
      resolve()
      return
    }
    const s = document.createElement('script')
    s.src = src
    s.async = true
    s.onload = () => resolve()
    s.onerror = () => reject(new Error(`无法加载本地视觉脚本：${src}`))
    document.head.appendChild(s)
  })
}

export async function ensureVisionEngine(): Promise<NonNullable<Window['MKVisionEngine']>> {
  if (window.MKVisionEngine) return window.MKVisionEngine
  if (!loadPromise) {
    loadPromise = (async () => {
      await loadScript('/vision/lib/ort/ort.wasm.min.js')
      await loadScript('/vision/vision-engine.js?v=20261227a')
      if (!window.MKVisionEngine) {
        throw new Error('本地人物识别引擎初始化失败')
      }
      return window.MKVisionEngine
    })()
  }
  try {
    return await loadPromise
  } catch (err) {
    loadPromise = null
    throw err
  }
}
