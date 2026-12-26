import type { CatalogModelItem } from '../types'

const KEY_LAST_IMAGE_MODEL = 'mk_pref_last_image_model'
const KEY_LAST_VIDEO_MODEL = 'mk_pref_last_video_model'

export function getLastImageModelKey(): string {
  try {
    return localStorage.getItem(KEY_LAST_IMAGE_MODEL) || ''
  } catch {
    return ''
  }
}

export function setLastImageModelKey(key: string | null | undefined): void {
  const val = (key || '').trim()
  if (!val) return
  try {
    localStorage.setItem(KEY_LAST_IMAGE_MODEL, val)
  } catch {
    // ignore storage quota / privacy mode errors
  }
}

export function getLastVideoModelKey(): string {
  try {
    return localStorage.getItem(KEY_LAST_VIDEO_MODEL) || ''
  } catch {
    return ''
  }
}

export function setLastVideoModelKey(key: string | null | undefined): void {
  const val = (key || '').trim()
  if (!val) return
  try {
    localStorage.setItem(KEY_LAST_VIDEO_MODEL, val)
  } catch {
    // ignore storage quota / privacy mode errors
  }
}

/**
 * Pick the first valid model key from preferred candidates that exists in `catalog`.
 */
export function resolvePreferredCatalogKey(
  catalog: CatalogModelItem[],
  ...candidates: Array<string | null | undefined>
): string {
  if (!catalog.length) return ''
  for (const cand of candidates) {
    const raw = (cand || '').trim()
    if (!raw) continue
    const exact = catalog.find((m) => m.key === raw)
    if (exact) return exact.key
    const stripped = raw.includes('::') ? raw.split('::')[1] : raw
    const byId = catalog.find((m) => m.model_id === stripped)
    if (byId) return byId.key
  }
  return catalog[0]?.key || ''
}
