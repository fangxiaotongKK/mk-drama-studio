import type { CSSProperties, ReactNode } from 'react'
import type { Asset } from '../types'

export function getCharacterDisplayName(name: string): string {
  const raw = (name || '').trim()
  if (!raw) return ''
  const stripped = raw.replace(/^(?:人物|角色|群像)[_\-\s·]+/, '')
  const base = stripped.split(/[_\-·（(\s]/)[0]?.trim() || stripped
  return base
}

export function getCharacterBaseName(name: string): string {
  return getCharacterDisplayName(name).toLowerCase()
}

export function getSameCharacterPeers(
  target: Pick<Asset, 'id' | 'category' | 'parent_id' | 'name'>,
  allAssets: Asset[],
): Asset[] {
  if (target.category !== 'character') return []
  const rootId = target.parent_id || target.id
  const baseKey = getCharacterBaseName(target.name)
  return allAssets.filter((a) => {
    if (a.id === target.id || a.category !== 'character') return false
    const sameFamily = (a.parent_id || a.id) === rootId
    const sameName = Boolean(baseKey) && getCharacterBaseName(a.name) === baseKey
    return sameFamily || sameName
  })
}

function extractAgeFromText(text: string): number | null {
  const m = (text || '').match(/(\d{1,2})\s*岁/)
  if (!m) return null
  const age = Number(m[1])
  return Number.isFinite(age) && age > 0 && age < 120 ? age : null
}

/**
 * Computes a natural default voice name:
 * - Regular adult outfit: "{人物名}音色" (e.g. "伊森音色")
 * - Young / distinct age-stage outfit: "{年龄}岁{人物名}音色" (e.g. "19岁伊森音色", "18岁克洛伊音色")
 */
export function buildDefaultVoiceName(
  asset: Pick<Asset, 'id' | 'category' | 'parent_id' | 'name' | 'description'>,
  allAssets: Asset[],
): string {
  const displayName = getCharacterDisplayName(asset.name) || asset.name.trim() || '角色'
  // If the character name token itself already starts with an age or stage (e.g. "19岁伊森" or "少年伊森")
  if (/^(?:\d{1,2}岁|童年|幼年|少年|青年|老年|晚年)/.test(displayName)) {
    return `${displayName}音色`
  }

  const combined = `${asset.name || ''} ${asset.description || ''}`
  const ownAge = extractAgeFromText(asset.name || '') ?? extractAgeFromText(asset.description || '')
  const stageMatch = combined.match(/(童年|幼年|孩童|儿时|少年|学生时代|高中|初中|小学|老年|晚年)/)

  // Compare age against same-character peers to spot distinct younger/older versions
  const peers = getSameCharacterPeers(asset, allAssets)
  const peerAges = peers
    .map((p) => extractAgeFromText(p.name || '') ?? extractAgeFromText(p.description || ''))
    .filter((n): n is number => n !== null)
    .sort((a, b) => a - b)

  const peerMedian =
    peerAges.length > 0 ? peerAges[Math.floor(peerAges.length / 2)] : null
  const maxPeerAge = peerAges.length > 0 ? peerAges[peerAges.length - 1] : null

  if (ownAge !== null) {
    const isDistinctAge =
      Boolean(stageMatch) ||
      (ownAge <= 20 && maxPeerAge !== null && maxPeerAge >= ownAge + 5) ||
      (peerMedian !== null && Math.abs(ownAge - peerMedian) >= 8)
    if (isDistinctAge) {
      return `${ownAge}岁${displayName}音色`
    }
  } else if (stageMatch) {
    const stageLabel =
      stageMatch[1] === '学生时代' || stageMatch[1] === '高中' || stageMatch[1] === '初中'
        ? '少年'
        : stageMatch[1] === '小学' || stageMatch[1] === '孩童' || stageMatch[1] === '儿时'
          ? '童年'
          : stageMatch[1]
    return `${stageLabel}${displayName}音色`
  }

  return `${displayName}音色`
}

/**
 * Soft Morandi pastel hues mixed at very low weight (8%) into --bg-surface
 * so same-character outfits share a subtle, cohesive tint without looking flashy.
 */
const CHARACTER_MORANDI_HUES = [
  '#5B7CFA', // 淡雾蓝
  '#E86A8C', // 淡樱粉
  '#2FB380', // 淡薄荷绿
  '#E5983B', // 淡奶油杏
  '#8B6CE8', // 淡薰衣草
  '#28A3C4', // 淡天青
  '#76A843', // 淡鼠尾草
  '#C96AC2', // 淡藕荷
]

export function buildCharacterCardStyleMap(
  assets: Array<{ category: string; name: string }>,
): Map<string, CSSProperties> {
  const map = new Map<string, CSSProperties>()
  let idx = 0
  for (const a of assets) {
    if (a.category !== 'character') continue
    const key = getCharacterBaseName(a.name)
    if (!key || map.has(key)) continue
    const hue = CHARACTER_MORANDI_HUES[idx % CHARACTER_MORANDI_HUES.length]
    idx += 1
    map.set(key, {
      backgroundColor: `color-mix(in srgb, var(--bg-surface) 92%, ${hue} 8%)`,
      border: `1px solid color-mix(in srgb, var(--hairline) 68%, ${hue} 32%)`,
    })
  }
  return map
}

/**
 * Highlights the person's name inside character asset titles so users can distinguish
 * who each card belongs to at a glance (e.g. "人物_伊森_深灰总裁西装_第1集" -> "伊森" in theme accent color).
 */
export function renderAssetDisplayName(name: string, category?: string): ReactNode {
  if (category !== 'character' || !name) return name
  const m = name.match(/^((?:人物|角色|群像)[_\-\s·]+)?([^_\-·（(\s]+)(.*)$/)
  if (!m || !m[2]) return name
  return (
    <>
      {m[1] || ''}
      <span className="font-bold text-[var(--accent)]">{m[2]}</span>
      {m[3] || ''}
    </>
  )
}
