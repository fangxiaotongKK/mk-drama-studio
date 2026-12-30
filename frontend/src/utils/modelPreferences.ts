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

export function isDapengyouImageModel(model?: CatalogModelItem | null): boolean {
  if (!model) return false
  return (
    model.provider_id.startsWith('prov_img_dp_') ||
    (model.name || '').includes('大朋友AI') ||
    (model.provider_name || '').includes('大朋友')
  )
}

export function getDefaultImageModelParams(model?: CatalogModelItem | null): {
  resolution: string
  quality: string
  outputFormat: string
} {
  const resolutions = model?.resolutions?.length ? model.resolutions : ['1K', '2K', '4K']
  const qOpts = model?.quality_options || []
  const fOpts = model?.format_options || []

  if (isDapengyouImageModel(model)) {
    const resolution = resolutions.includes('4K')
      ? '4K'
      : resolutions[resolutions.length - 1] || '4K'
    const quality =
      qOpts.find((o) => o.value === 'high')?.value || qOpts[0]?.value || 'high'
    const outputFormat =
      fOpts.find((o) => o.value === 'jpeg')?.value || fOpts[0]?.value || 'jpeg'
    return { resolution, quality, outputFormat }
  }

  const resolution = resolutions.includes('2K') ? '2K' : resolutions[0] || '2K'
  const quality =
    qOpts.find((o) => o.value === 'medium' || o.value === '标准画质')?.value ||
    qOpts[0]?.value ||
    '标准画质'
  const outputFormat = fOpts[0]?.value || ''
  return { resolution, quality, outputFormat }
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
