import {
  ArrowRight,
  ChevronLeft,
  ImageIcon,
  Redo2,
  RefreshCw,
  RotateCcw,
  Search,
  Trash2,
  Undo2,
  Volume2,
  X,
} from 'lucide-react'
import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { createPortal } from 'react-dom'
import type { Asset } from '../types'
import { getCharacterBaseName } from '../utils/assetDisplay'

export interface RichPromptEditorHandle {
  insertAsset: (asset: Asset) => void
  copyAll: () => Promise<boolean>
  focus: () => void
}

interface RichPromptEditorProps {
  value: string
  onChange: (nextValue: string, referencedAssetIds: string[]) => void
  assets: Asset[]
  mentionAssets?: Asset[]
  episodeAssets?: Asset[]
  showSyncedVoices?: boolean
  excludedVoiceAssetIds?: string[]
  onExcludedVoiceAssetIdsChange?: (ids: string[]) => void
  placeholder?: string
  className?: string
  editorClassName?: string
}

const TOKEN_RE = /\[\[asset:([^|\]]+)\|([^\]]+)\]\]/g
const CLIPBOARD_MIME = 'application/x-mk-drama-prompt'

const CAT_LABEL: Record<string, string> = {
  character: '人物',
  scene: '场景',
  prop: '道具',
  material: '截帧',
  audio: '音频',
  undefined: '未定义',
}

const REPLACE_PARTITIONS: Array<{ key: string; label: string }> = [
  { key: 'character', label: '人物' },
  { key: 'scene', label: '场景' },
  { key: 'prop', label: '道具' },
  { key: 'material', label: '截帧' },
  { key: 'audio', label: '音频' },
  { key: 'undefined', label: '未定义' },
]

export function extractAssetIdsFromPrompt(text: string): string[] {
  const ids: string[] = []
  const re = new RegExp(TOKEN_RE.source, 'g')
  let m
  while ((m = re.exec(text || ''))) {
    const id = m[1]
    if (id && !ids.includes(id)) ids.push(id)
  }
  return ids
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function populateChipInner(
  span: HTMLSpanElement,
  assetId: string,
  name: string,
  asset: Asset | undefined,
  showVoiceFeature: boolean,
  isVoiceExcluded: boolean,
) {
  const displayName = asset?.name || name
  span.dataset.assetId = assetId
  span.dataset.assetName = displayName
  span.innerHTML = ''

  const isAudioAsset = asset?.category === 'audio'
  span.title = `点击更改${CAT_LABEL[asset?.category || ''] || '资产'}：${displayName}`
  span.className = isAudioAsset
    ? 'asset-chip inline-flex items-center gap-1 align-middle mx-0.5 my-0.5 rounded-lg bg-emerald-500/15 pl-1 pr-1 py-0.5 text-[12px] font-medium text-emerald-700 dark:text-emerald-300 hover:ring-1 hover:ring-emerald-500/40 select-none cursor-pointer transition'
    : 'asset-chip inline-flex items-center gap-1 align-middle mx-0.5 my-0.5 rounded-lg bg-[var(--accent-soft)] pl-1 pr-1 py-0.5 text-[12px] font-medium text-[var(--accent-text)] hover:ring-1 hover:ring-[var(--accent)]/40 select-none cursor-pointer transition'

  if (isAudioAsset && asset?.voice_config?.sample_audio_url) {
    const audioBtn = document.createElement('button')
    audioBtn.type = 'button'
    audioBtn.dataset.voiceChip = assetId
    audioBtn.className =
      'inline-flex h-4 items-center justify-center rounded px-0.5 text-[11px] leading-none hover:bg-black/10 transition'
    audioBtn.textContent = '🔊'
    audioBtn.title = `独立音频参考（点击试听）：${displayName}`
    span.appendChild(audioBtn)
  }

  // Clickable [Thumbnail + Name] zone: hovering reveals a compact white-pill "更改" tag at the right edge (zero layout shift)
  const mainZone = document.createElement('span')
  mainZone.className = 'group/chipname inline-flex items-center gap-1.5 min-w-0'

  if (!isAudioAsset && asset?.image_url) {
    const img = document.createElement('img')
    img.src = asset.image_url
    img.alt = displayName
    img.draggable = false
    img.className = 'h-5 w-5 rounded object-cover shrink-0 pointer-events-none'
    mainZone.appendChild(img)
  }

  const labelWrap = document.createElement('span')
  labelWrap.className = 'relative inline-flex items-center max-w-[140px] min-w-[36px]'

  const label = document.createElement('span')
  label.className = 'truncate pointer-events-none'
  label.textContent = `@${displayName}`
  labelWrap.appendChild(label)

  const changeOverlay = document.createElement('span')
  changeOverlay.className = isAudioAsset
    ? 'pointer-events-none absolute right-0 top-1/2 -translate-y-1/2 inline-flex items-center rounded-md bg-[var(--bg-surface)] px-1.5 py-[1px] text-[10.5px] font-semibold leading-tight text-emerald-700 dark:text-emerald-300 shadow-sm ring-1 ring-emerald-500/40 opacity-0 transition-opacity duration-100 group-hover/chipname:opacity-100'
    : 'pointer-events-none absolute right-0 top-1/2 -translate-y-1/2 inline-flex items-center rounded-md bg-[var(--bg-surface)] px-1.5 py-[1px] text-[10.5px] font-semibold leading-tight text-[var(--accent-text)] shadow-sm ring-1 ring-[var(--accent)]/40 opacity-0 transition-opacity duration-100 group-hover/chipname:opacity-100'
  changeOverlay.textContent = '更改'
  labelWrap.appendChild(changeOverlay)

  mainZone.appendChild(labelWrap)
  span.appendChild(mainZone)

  if (showVoiceFeature && asset?.category === 'character' && asset.voice_config?.sample_audio_url) {
    const voiceBtn = document.createElement('button')
    voiceBtn.type = 'button'
    voiceBtn.dataset.voiceChip = assetId
    voiceBtn.className = isVoiceExcluded
      ? 'inline-flex h-4 items-center justify-center rounded px-0.5 text-[11px] leading-none opacity-45 hover:opacity-90 hover:bg-black/10 transition'
      : 'inline-flex h-4 items-center justify-center rounded px-0.5 text-[11px] leading-none hover:bg-black/10 transition'
    voiceBtn.textContent = isVoiceExcluded ? '🔇' : '🔊'
    voiceBtn.title = isVoiceExcluded
      ? `已移除该人物音色引用（点击试听或恢复）：${asset.voice_config.name || displayName}`
      : `已同步人物音色（点击试听或删除）：${asset.voice_config.name || displayName}`
    span.appendChild(voiceBtn)
  }

  const rm = document.createElement('button')
  rm.type = 'button'
  rm.dataset.removeChip = '1'
  rm.textContent = '×'
  rm.title = '移除该资产引用'
  rm.className =
    'ml-0.5 inline-flex h-4 w-4 items-center justify-center rounded text-[14px] font-semibold leading-none text-[var(--text-muted)] hover:bg-[var(--danger-soft)] hover:text-[var(--danger)] transition'
  span.appendChild(rm)
}

function createChipElement(
  assetId: string,
  name: string,
  asset: Asset | undefined,
  showVoiceFeature: boolean,
  isVoiceExcluded: boolean,
): HTMLSpanElement {
  const span = document.createElement('span')
  span.contentEditable = 'false'
  span.className =
    'asset-chip inline-flex items-center gap-1.5 align-middle mx-0.5 my-0.5 rounded-lg bg-[var(--accent-soft)] pl-1 pr-1 py-0.5 text-[12px] font-medium text-[var(--accent-text)] select-none cursor-pointer transition'
  populateChipInner(span, assetId, name, asset, showVoiceFeature, isVoiceExcluded)
  return span
}

function serializeNodes(root: Node): string {
  let out = ''
  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      out += (node.textContent || '').replace(/\u200B/g, '')
      return
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return
    const el = node as HTMLElement
    if (el.dataset.assetId) {
      out += `[[asset:${el.dataset.assetId}|${el.dataset.assetName || ''}]]`
      return
    }
    if (el.tagName === 'BR') {
      out += '\n'
      return
    }
    const isBlock = el.tagName === 'DIV' || el.tagName === 'P'
    if (isBlock && out.length > 0 && !out.endsWith('\n')) {
      out += '\n'
    }
    el.childNodes.forEach(walk)
  }
  root.childNodes.forEach(walk)
  return out
}

function buildFragmentFromText(
  text: string,
  assetMap: Map<string, Asset>,
  showVoiceFeature: boolean,
  excludedVoiceSet: Set<string>,
): DocumentFragment {
  const frag = document.createDocumentFragment()
  const raw = text || ''
  let lastIdx = 0
  const re = new RegExp(TOKEN_RE.source, 'g')
  let m
  while ((m = re.exec(raw))) {
    if (m.index > lastIdx) {
      frag.appendChild(document.createTextNode(raw.slice(lastIdx, m.index)))
    }
    const aid = m[1]
    const aname = m[2]
    frag.appendChild(
      createChipElement(aid, aname, assetMap.get(aid), showVoiceFeature, excludedVoiceSet.has(aid)),
    )
    lastIdx = re.lastIndex
  }
  if (lastIdx < raw.length) {
    frag.appendChild(document.createTextNode(raw.slice(lastIdx)))
  }
  return frag
}

function renderValueIntoEditor(
  root: HTMLElement,
  value: string,
  assetMap: Map<string, Asset>,
  showSyncedVoices: boolean,
  excludedVoiceSet: Set<string>,
) {
  root.innerHTML = ''
  root.appendChild(buildFragmentFromText(value, assetMap, showSyncedVoices, excludedVoiceSet))
}

export const RichPromptEditor = forwardRef<RichPromptEditorHandle, RichPromptEditorProps>(
  function RichPromptEditor(
    {
      value,
      onChange,
      assets,
      mentionAssets,
      episodeAssets,
      showSyncedVoices = true,
      excludedVoiceAssetIds,
      onExcludedVoiceAssetIdsChange,
      placeholder,
      className = '',
      editorClassName = '',
    },
    ref,
  ) {
    const editorRef = useRef<HTMLDivElement | null>(null)
    const containerRef = useRef<HTMLDivElement | null>(null)
    const voicePopoverRef = useRef<HTMLDivElement | null>(null)
    const lastValueRef = useRef<string>('')
    const savedRangeRef = useRef<Range | null>(null)

    // Full Undo / Redo stack (works reliably across typing, paste, chip insert/delete, and single/batch chip replacement)
    const historyRef = useRef<string[]>([value])
    const historyIndexRef = useRef<number>(0)
    const lastHistoryPushRef = useRef<{ time: number; source: 'typing' | 'action' }>({
      time: 0,
      source: 'action',
    })
    const [historyMeta, setHistoryMeta] = useState<{ canUndo: boolean; canRedo: boolean }>({
      canUndo: false,
      canRedo: false,
    })

    const syncHistoryMeta = useCallback(() => {
      setHistoryMeta({
        canUndo: historyIndexRef.current > 0,
        canRedo: historyIndexRef.current < historyRef.current.length - 1,
      })
    }, [])

    const recordHistory = useCallback(
      (nextVal: string, source: 'typing' | 'action') => {
        const stack = historyRef.current
        const idx = historyIndexRef.current
        const currentVal = stack[idx]
        if (nextVal === currentVal) return

        const now = Date.now()
        const isCoalesceableTyping =
          source === 'typing' &&
          lastHistoryPushRef.current.source === 'typing' &&
          idx === stack.length - 1 &&
          idx > 0 &&
          now - lastHistoryPushRef.current.time < 650 &&
          Math.abs(nextVal.length - (currentVal?.length || 0)) <= 20

        if (isCoalesceableTyping) {
          stack[idx] = nextVal
        } else {
          const truncated = stack.slice(0, idx + 1)
          truncated.push(nextVal)
          if (truncated.length > 100) {
            truncated.shift()
          }
          historyRef.current = truncated
          historyIndexRef.current = truncated.length - 1
        }
        lastHistoryPushRef.current = { time: now, source }
        syncHistoryMeta()
      },
      [syncHistoryMeta],
    )

    const [internalExcludedVoices, setInternalExcludedVoices] = useState<string[]>([])
    const effectiveExcludedVoices = excludedVoiceAssetIds ?? internalExcludedVoices
    const setExcludedVoices = useCallback(
      (next: string[]) => {
        if (onExcludedVoiceAssetIdsChange) onExcludedVoiceAssetIdsChange(next)
        else setInternalExcludedVoices(next)
      },
      [onExcludedVoiceAssetIdsChange],
    )
    const excludedVoiceSet = useMemo(
      () => new Set(effectiveExcludedVoices),
      [effectiveExcludedVoices],
    )

    // Active voice audio preview popover anchored near clicked chip
    const [voicePopover, setVoicePopover] = useState<{
      assetId: string
      top: number
      left: number
    } | null>(null)

    // @ mention dropdown state (fixed viewport coordinates so it never clips inside modals)
    const [mentionOpen, setMentionOpen] = useState(false)
    const [mentionQuery, setMentionQuery] = useState('')
    const [mentionSearch, setMentionSearch] = useState('')
    const [mentionPos, setMentionPos] = useState<{ top: number; left: number }>({
      top: 120,
      left: 40,
    })
    const [mentionIndex, setMentionIndex] = useState(0)
    const mentionPopoverRef = useRef<HTMLDivElement | null>(null)
    const mentionSearchInputRef = useRef<HTMLInputElement | null>(null)

    // Hover lossless preview state (portal-mounted, auto-sized to image's exact aspect ratio)
    const [hoverPreview, setHoverPreview] = useState<{
      asset: Asset
      anchorTop: number
      anchorBottom: number
      anchorLeft: number
      anchorRight: number
    } | null>(null)

    // Inline chip replacement popover (click any @chip -> pick same-category asset -> choose single vs all)
    const [replacePopover, setReplacePopover] = useState<{
      chipEl: HTMLSpanElement
      assetId: string
      assetName: string
      category: string
      occurrenceCount: number
      top: number
      left: number
    } | null>(null)
    const [replaceScope, setReplaceScope] = useState<'episode' | 'all'>('episode')
    const [replaceCategory, setReplaceCategory] = useState<string>('character')
    const [replaceSearch, setReplaceSearch] = useState('')
    const [pendingReplaceTarget, setPendingReplaceTarget] = useState<Asset | null>(null)
    const replacePopoverRef = useRef<HTMLDivElement | null>(null)
    const replaceSearchInputRef = useRef<HTMLInputElement | null>(null)

    const assetMap = useMemo(() => {
      const m = new Map<string, Asset>()
      for (const a of assets) m.set(a.id, a)
      return m
    }, [assets])

    // Sync external value changes into contentEditable DOM without clobbering user caret
    useEffect(() => {
      const el = editorRef.current
      if (!el) return
      if (value !== lastValueRef.current || el.childNodes.length === 0) {
        renderValueIntoEditor(el, value, assetMap, showSyncedVoices, excludedVoiceSet)
        if (value !== lastValueRef.current) {
          // External prop switch (e.g. switched shot/asset): reset undo history to the new baseline
          historyRef.current = [value]
          historyIndexRef.current = 0
          lastHistoryPushRef.current = { time: Date.now(), source: 'action' }
          syncHistoryMeta()
        }
        lastValueRef.current = value
      }
    }, [value, assetMap, showSyncedVoices, excludedVoiceSet, syncHistoryMeta])

    // Live-sync existing chip thumbnails, names & voice badges whenever assets/exclusions update
    useEffect(() => {
      const el = editorRef.current
      if (!el) return
      const chips = el.querySelectorAll<HTMLSpanElement>('[data-asset-id]')
      chips.forEach((chip) => {
        const aid = chip.dataset.assetId
        if (!aid) return
        const aname = chip.dataset.assetName || ''
        populateChipInner(
          chip,
          aid,
          aname,
          assetMap.get(aid),
          showSyncedVoices,
          excludedVoiceSet.has(aid),
        )
      })
    }, [assetMap, showSyncedVoices, excludedVoiceSet])

    // Close voice audio popover on outside click
    useEffect(() => {
      if (!voicePopover) return
      const onDown = (e: MouseEvent) => {
        const target = e.target as HTMLElement | null
        if (voicePopoverRef.current?.contains(target) || target?.dataset?.voiceChip) {
          return
        }
        setVoicePopover(null)
      }
      window.addEventListener('mousedown', onDown)
      return () => window.removeEventListener('mousedown', onDown)
    }, [voicePopover])

    // Close @ mention dropdown on outside click (while allowing clicks inside search input & list)
    useEffect(() => {
      if (!mentionOpen) return
      const onDown = (e: MouseEvent) => {
        const target = e.target as Node | null
        if (
          mentionPopoverRef.current?.contains(target) ||
          editorRef.current?.contains(target)
        ) {
          return
        }
        setMentionOpen(false)
        setMentionSearch('')
      }
      window.addEventListener('mousedown', onDown)
      return () => window.removeEventListener('mousedown', onDown)
    }, [mentionOpen])

    // Close chip replacement popover on outside click or Esc
    useEffect(() => {
      if (!replacePopover) return
      const onDown = (e: MouseEvent) => {
        const target = e.target as Node | null
        if (replacePopoverRef.current?.contains(target)) return
        setReplacePopover(null)
        setPendingReplaceTarget(null)
        setReplaceSearch('')
      }
      const onKey = (e: KeyboardEvent) => {
        if (e.key === 'Escape') {
          e.preventDefault()
          if (pendingReplaceTarget) {
            setPendingReplaceTarget(null)
          } else {
            setReplacePopover(null)
            setReplaceSearch('')
          }
        }
      }
      window.addEventListener('mousedown', onDown)
      window.addEventListener('keydown', onKey)
      return () => {
        window.removeEventListener('mousedown', onDown)
        window.removeEventListener('keydown', onKey)
      }
    }, [replacePopover, pendingReplaceTarget])

    const emitChange = useCallback(
      (source: 'typing' | 'action' = 'action') => {
        const el = editorRef.current
        if (!el) return
        const next = serializeNodes(el)
        recordHistory(next, source)
        lastValueRef.current = next
        onChange(next, extractAssetIdsFromPrompt(next))
      },
      [onChange, recordHistory],
    )

    const applyHistoryAt = useCallback(
      (targetIdx: number) => {
        const el = editorRef.current
        const stack = historyRef.current
        if (!el || targetIdx < 0 || targetIdx >= stack.length) return
        const prevScrollTop = el.scrollTop
        const targetVal = stack[targetIdx]
        historyIndexRef.current = targetIdx
        lastHistoryPushRef.current = { time: Date.now(), source: 'action' }
        renderValueIntoEditor(el, targetVal, assetMap, showSyncedVoices, excludedVoiceSet)
        el.scrollTop = prevScrollTop
        el.focus({ preventScroll: true })
        lastValueRef.current = targetVal
        setReplacePopover(null)
        setPendingReplaceTarget(null)
        setMentionOpen(false)
        setVoicePopover(null)
        syncHistoryMeta()
        onChange(targetVal, extractAssetIdsFromPrompt(targetVal))
      },
      [assetMap, showSyncedVoices, excludedVoiceSet, onChange, syncHistoryMeta],
    )

    const handleUndo = useCallback(() => {
      if (historyIndexRef.current > 0) {
        applyHistoryAt(historyIndexRef.current - 1)
      }
    }, [applyHistoryAt])

    const handleRedo = useCallback(() => {
      if (historyIndexRef.current < historyRef.current.length - 1) {
        applyHistoryAt(historyIndexRef.current + 1)
      }
    }, [applyHistoryAt])

    const saveSelection = () => {
      const sel = window.getSelection()
      const el = editorRef.current
      if (!sel || !el || sel.rangeCount === 0) return
      const range = sel.getRangeAt(0)
      if (el.contains(range.commonAncestorContainer)) {
        savedRangeRef.current = range.cloneRange()
      }
    }

    const filteredAssets = useMemo(() => {
      const q = (mentionSearch.trim() || mentionQuery.trim()).toLowerCase()
      const baseList = mentionAssets ?? assets
      const pool = showSyncedVoices ? baseList : baseList.filter((a) => a.category !== 'audio')
      const sorted = [...pool].sort((a, b) => {
        const hasA = a.image_url || a.category === 'audio' ? 1 : 0
        const hasB = b.image_url || b.category === 'audio' ? 1 : 0
        return hasB - hasA
      })
      if (!q) return sorted
      return sorted.filter(
        (a) =>
          a.name.toLowerCase().includes(q) ||
          (CAT_LABEL[a.category] || '').includes(q),
      )
    }, [assets, mentionAssets, mentionQuery, mentionSearch, showSyncedVoices])

    const checkMentionTrigger = () => {
      const sel = window.getSelection()
      const el = editorRef.current
      if (!sel || !el || sel.rangeCount === 0) {
        setMentionOpen(false)
        setMentionSearch('')
        return
      }
      const range = sel.getRangeAt(0)
      if (!range.collapsed || !el.contains(range.startContainer)) {
        setMentionOpen(false)
        setMentionSearch('')
        return
      }
      if (range.startContainer.nodeType !== Node.TEXT_NODE) {
        setMentionOpen(false)
        setMentionSearch('')
        return
      }
      const textBefore = (range.startContainer.textContent || '').slice(0, range.startOffset)
      const match = textBefore.match(/@([^\s@\n]{0,20})$/)
      if (!match) {
        setMentionOpen(false)
        setMentionSearch('')
        return
      }
      const rect = range.getBoundingClientRect()
      const dropdownW = 320
      const dropdownH = 320
      const vw = window.innerWidth
      const vh = window.innerHeight
      const left = Math.max(12, Math.min(vw - dropdownW - 12, rect.left))
      const spaceBelow = vh - rect.bottom - 12
      const top =
        spaceBelow >= dropdownH
          ? rect.bottom + 6
          : Math.max(12, Math.min(vh - dropdownH - 12, rect.top - dropdownH - 6))
      setMentionQuery(match[1] || '')
      if (!mentionOpen) setMentionSearch('')
      setMentionPos({ top, left })
      setMentionIndex(0)
      setMentionOpen(true)
    }

    const insertAssetAtCaret = useCallback(
      (asset: Asset, replaceAtTrigger = false) => {
        const el = editorRef.current
        if (!el) return
        const wasFocused = document.activeElement === el
        el.focus()

        const sel = window.getSelection()
        let range: Range | null = null
        if (wasFocused && sel && sel.rangeCount > 0 && el.contains(sel.getRangeAt(0).commonAncestorContainer)) {
          range = sel.getRangeAt(0)
        } else if (savedRangeRef.current && el.contains(savedRangeRef.current.commonAncestorContainer)) {
          range = savedRangeRef.current.cloneRange()
          sel?.removeAllRanges()
          sel?.addRange(range)
        }

        if (!range) {
          range = document.createRange()
          range.selectNodeContents(el)
          range.collapse(false)
          sel?.removeAllRanges()
          sel?.addRange(range)
        }

        if (replaceAtTrigger && range.startContainer.nodeType === Node.TEXT_NODE) {
          const textNode = range.startContainer as Text
          const before = (textNode.textContent || '').slice(0, range.startOffset)
          const m = before.match(/@([^\s@\n]{0,20})$/)
          if (m) {
            const startDel = range.startOffset - m[0].length
            range.setStart(textNode, startDel)
            range.deleteContents()
          }
        } else {
          range.deleteContents()
        }

        const chip = createChipElement(
          asset.id,
          asset.name,
          asset,
          showSyncedVoices,
          excludedVoiceSet.has(asset.id),
        )
        const spacer = document.createTextNode(' ')
        range.insertNode(spacer)
        range.insertNode(chip)

        const afterRange = document.createRange()
        afterRange.setStartAfter(spacer)
        afterRange.collapse(true)
        sel?.removeAllRanges()
        sel?.addRange(afterRange)
        savedRangeRef.current = afterRange.cloneRange()

        setMentionOpen(false)
        setMentionQuery('')
        setMentionSearch('')
        emitChange()
      },
      [emitChange, showSyncedVoices, excludedVoiceSet],
    )

    // Copy full canonical prompt (with [[asset:id|name]] tokens intact) to system clipboard
    const copyAll = useCallback(async () => {
      const el = editorRef.current
      const canonical = el ? serializeNodes(el) : value
      try {
        await navigator.clipboard.writeText(canonical)
        return true
      } catch {
        return false
      }
    }, [value])

    useImperativeHandle(
      ref,
      () => ({
        insertAsset: (asset: Asset) => insertAssetAtCaret(asset, false),
        copyAll,
        focus: () => editorRef.current?.focus(),
      }),
      [insertAssetAtCaret, copyAll],
    )

    // Preserve lossless [[asset:id|name]] tokens + voice exclusions across Copy / Cut / Paste!
    const handleCopyOrCut = (e: React.ClipboardEvent<HTMLDivElement>, isCut: boolean) => {
      const sel = window.getSelection()
      const el = editorRef.current
      if (!sel || !el || sel.rangeCount === 0 || sel.isCollapsed) return
      const range = sel.getRangeAt(0)
      if (!el.contains(range.commonAncestorContainer)) return

      const frag = range.cloneContents()
      const serialized = serializeNodes(frag)
      if (!serialized) return

      e.preventDefault()
      const copiedIds = extractAssetIdsFromPrompt(serialized)
      const copiedExcluded = effectiveExcludedVoices.filter((id) => copiedIds.includes(id))
      e.clipboardData.setData('text/plain', serialized)
      e.clipboardData.setData(
        CLIPBOARD_MIME,
        JSON.stringify({ text: serialized, excludedVoices: copiedExcluded }),
      )

      if (isCut) {
        range.deleteContents()
        range.collapse(true)
        emitChange()
      }
    }

    const handlePaste = (e: React.ClipboardEvent<HTMLDivElement>) => {
      const el = editorRef.current
      if (!el) return
      e.preventDefault()

      let pastedText = ''
      let pastedExcluded: string[] = []
      const customRaw = e.clipboardData.getData(CLIPBOARD_MIME)
      if (customRaw) {
        try {
          const parsed = JSON.parse(customRaw)
          pastedText = String(parsed.text || '')
          if (Array.isArray(parsed.excludedVoices)) {
            pastedExcluded = parsed.excludedVoices.map(String)
          }
        } catch {
          pastedText = e.clipboardData.getData('text/plain') || ''
        }
      } else {
        pastedText = e.clipboardData.getData('text/plain') || ''
      }

      if (!pastedText) return

      // Merge any copied voice exclusions for the pasted assets
      const pastedAssetIds = extractAssetIdsFromPrompt(pastedText)
      let nextExcludedSet = new Set(effectiveExcludedVoices)
      if (showSyncedVoices && pastedAssetIds.length > 0 && customRaw) {
        for (const aid of pastedAssetIds) {
          if (pastedExcluded.includes(aid)) nextExcludedSet.add(aid)
          else nextExcludedSet.delete(aid)
        }
        setExcludedVoices(Array.from(nextExcludedSet))
      }

      const sel = window.getSelection()
      let range: Range
      if (sel && sel.rangeCount > 0 && el.contains(sel.getRangeAt(0).commonAncestorContainer)) {
        range = sel.getRangeAt(0)
      } else {
        range = document.createRange()
        range.selectNodeContents(el)
        range.collapse(false)
        sel?.removeAllRanges()
        sel?.addRange(range)
      }

      range.deleteContents()
      const frag = buildFragmentFromText(pastedText, assetMap, showSyncedVoices, nextExcludedSet)
      const lastInserted = frag.lastChild
      range.insertNode(frag)
      if (lastInserted) {
        const after = document.createRange()
        after.setStartAfter(lastInserted)
        after.collapse(true)
        sel?.removeAllRanges()
        sel?.addRange(after)
        savedRangeRef.current = after.cloneRange()
      }
      emitChange()
    }

    const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey) {
        const keyLow = e.key.toLowerCase()
        if (keyLow === 'z' && !e.shiftKey) {
          e.preventDefault()
          handleUndo()
          return
        }
        if ((keyLow === 'z' && e.shiftKey) || keyLow === 'y') {
          e.preventDefault()
          handleRedo()
          return
        }
      }
      if (mentionOpen && filteredAssets.length > 0) {
        if (e.key === 'ArrowDown') {
          e.preventDefault()
          setMentionIndex((i) => (i + 1) % filteredAssets.length)
          return
        }
        if (e.key === 'ArrowUp') {
          e.preventDefault()
          setMentionIndex((i) => (i - 1 + filteredAssets.length) % filteredAssets.length)
          return
        }
        if (e.key === 'Enter' || e.key === 'Tab') {
          e.preventDefault()
          insertAssetAtCaret(filteredAssets[mentionIndex], true)
          return
        }
        if (e.key === 'Escape') {
          e.preventDefault()
          setMentionOpen(false)
          return
        }
      }
      if (e.key === 'Enter') {
        e.preventDefault()
        document.execCommand('insertLineBreak')
        emitChange()
      }
    }

    const handleClick = (e: React.MouseEvent<HTMLDivElement>) => {
      const target = e.target as HTMLElement
      if (target?.dataset?.removeChip === '1') {
        e.preventDefault()
        e.stopPropagation()
        const chip = target.closest('[data-asset-id]')
        if (chip) {
          chip.remove()
          setHoverPreview(null)
          setVoicePopover(null)
          emitChange('action')
          editorRef.current?.focus({ preventScroll: true })
        }
        return
      }
      if (showSyncedVoices && target?.dataset?.voiceChip && containerRef.current) {
        e.preventDefault()
        e.stopPropagation()
        setHoverPreview(null)
        setReplacePopover(null)
        setPendingReplaceTarget(null)
        const aid = target.dataset.voiceChip
        if (voicePopover?.assetId === aid) {
          setVoicePopover(null)
          return
        }
        const chipRect = target.getBoundingClientRect()
        const cRect = containerRef.current.getBoundingClientRect()
        const popW = 320
        const popH = 165
        const spaceBelow = cRect.bottom - chipRect.bottom
        const top =
          spaceBelow >= popH + 10
            ? chipRect.bottom - cRect.top + 8
            : Math.max(8, chipRect.top - cRect.top - popH - 8)
        const left = Math.max(8, Math.min(cRect.width - popW - 8, chipRect.left - cRect.left - 40))
        setVoicePopover({ assetId: aid, top, left })
        return
      }
      const clickedChip = target.closest('[data-asset-id]') as HTMLSpanElement | null
      if (clickedChip && editorRef.current?.contains(clickedChip)) {
        e.preventDefault()
        e.stopPropagation()
        setHoverPreview(null)
        setVoicePopover(null)
        setMentionOpen(false)
        const aid = clickedChip.dataset.assetId || ''
        const aname = clickedChip.dataset.assetName || ''
        const matched = assetMap.get(aid)
        let cat = matched?.category || ''
        if (!cat) {
          if (/^(?:人物|角色|群像)[_\-\s·]/.test(aname)) cat = 'character'
          else if (/^场景[_\-\s·]/.test(aname)) cat = 'scene'
          else if (/^道具[_\-\s·]/.test(aname)) cat = 'prop'
          else if (/^音频[_\-\s·]/.test(aname)) cat = 'audio'
          else cat = 'character'
        }
        const allMatchingChips = editorRef.current.querySelectorAll<HTMLSpanElement>(
          '[data-asset-id]',
        )
        let count = 0
        allMatchingChips.forEach((c) => {
          if (c.dataset.assetId === aid) count += 1
        })
        const rect = clickedChip.getBoundingClientRect()
        const popW = 352
        const popH = 415
        const vw = window.innerWidth
        const vh = window.innerHeight
        const left = Math.max(12, Math.min(vw - popW - 12, rect.left))
        const spaceBelow = vh - rect.bottom - 12
        const top =
          spaceBelow >= popH
            ? rect.bottom + 6
            : Math.max(12, Math.min(vh - popH - 12, rect.top - popH - 6))
        setReplaceScope(episodeAssets ? 'episode' : 'all')
        setReplaceCategory(cat)
        setReplaceSearch('')
        setPendingReplaceTarget(null)
        setReplacePopover({
          chipEl: clickedChip,
          assetId: aid,
          assetName: matched?.name || aname,
          category: cat,
          occurrenceCount: Math.max(1, count),
          top,
          left,
        })
        return
      }
      saveSelection()
      checkMentionTrigger()
    }

    const handleMouseOver = (e: React.MouseEvent<HTMLDivElement>) => {
      if (replacePopover) {
        setHoverPreview(null)
        return
      }
      const target = e.target as HTMLElement
      if (target?.dataset?.removeChip === '1' || target?.dataset?.voiceChip) {
        setHoverPreview(null)
        return
      }
      const chip = target.closest('[data-asset-id]') as HTMLElement | null
      if (!chip || !containerRef.current) return
      const aid = chip.dataset.assetId
      if (!aid) return
      const asset = assetMap.get(aid)
      if (!asset?.image_url) return

      const chipRect = chip.getBoundingClientRect()
      setHoverPreview((prev) => {
        if (
          prev &&
          prev.asset.id === asset.id &&
          Math.abs(prev.anchorTop - chipRect.top) < 1 &&
          Math.abs(prev.anchorLeft - chipRect.left) < 1
        ) {
          return prev
        }
        return {
          asset,
          anchorTop: chipRect.top,
          anchorBottom: chipRect.bottom,
          anchorLeft: chipRect.left,
          anchorRight: chipRect.right,
        }
      })
    }

    const activePopoverAsset = voicePopover ? assetMap.get(voicePopover.assetId) || null : null
    const isPopoverVoiceExcluded = voicePopover ? excludedVoiceSet.has(voicePopover.assetId) : false

    const replacePool = useMemo(() => {
      if (!replacePopover) return []
      return episodeAssets && replaceScope === 'episode' ? episodeAssets : assets
    }, [replacePopover, episodeAssets, replaceScope, assets])

    const replaceCategoryCounts = useMemo(() => {
      const counts: Record<string, number> = {
        character: 0,
        scene: 0,
        prop: 0,
        material: 0,
        audio: 0,
        undefined: 0,
      }
      for (const a of replacePool) {
        if (a.category in counts) counts[a.category] += 1
      }
      return counts
    }, [replacePool])

    const replaceCandidates = useMemo(() => {
      if (!replacePopover) return []
      const sameCat = replacePool.filter((a) => a.category === replaceCategory)
      const q = replaceSearch.trim().toLowerCase()
      const filtered = q ? sameCat.filter((a) => a.name.toLowerCase().includes(q)) : sameCat
      const curAsset = assetMap.get(replacePopover.assetId)
      const curBaseKey =
        replaceCategory === 'character'
          ? getCharacterBaseName(curAsset?.name || replacePopover.assetName)
          : ''
      const curRootId = curAsset ? curAsset.parent_id || curAsset.id : ''
      return [...filtered].sort((a, b) => {
        // Prioritize same-character outfits / parent-child variants first for characters
        if (replaceCategory === 'character' && curBaseKey) {
          const sameCharA =
            (curRootId && (a.parent_id || a.id) === curRootId) ||
            getCharacterBaseName(a.name) === curBaseKey
              ? 0
              : 1
          const sameCharB =
            (curRootId && (b.parent_id || b.id) === curRootId) ||
            getCharacterBaseName(b.name) === curBaseKey
              ? 0
              : 1
          if (sameCharA !== sameCharB) return sameCharA - sameCharB
        }
        const hasA = a.image_url || a.category === 'audio' ? 0 : 1
        const hasB = b.image_url || b.category === 'audio' ? 0 : 1
        if (hasA !== hasB) return hasA - hasB
        // Always sort newest at the top (created_at / updated_at descending)
        const timeA = a.created_at || a.updated_at || ''
        const timeB = b.created_at || b.updated_at || ''
        if (timeA !== timeB) return timeB.localeCompare(timeA)
        return a.name.localeCompare(b.name, 'zh-CN')
      })
    }, [replacePopover, replacePool, replaceCategory, replaceSearch, assetMap])

    const applyChipReplacement = useCallback(
      (targetAsset: Asset, replaceAll: boolean) => {
        const el = editorRef.current
        if (!el || !replacePopover) return
        if (replaceAll) {
          const chips = el.querySelectorAll<HTMLSpanElement>('[data-asset-id]')
          chips.forEach((chip) => {
            if (chip.dataset.assetId === replacePopover.assetId) {
              populateChipInner(
                chip,
                targetAsset.id,
                targetAsset.name,
                targetAsset,
                showSyncedVoices,
                excludedVoiceSet.has(targetAsset.id),
              )
            }
          })
        } else if (el.contains(replacePopover.chipEl)) {
          populateChipInner(
            replacePopover.chipEl,
            targetAsset.id,
            targetAsset.name,
            targetAsset,
            showSyncedVoices,
            excludedVoiceSet.has(targetAsset.id),
          )
        }
        setReplacePopover(null)
        setPendingReplaceTarget(null)
        setReplaceSearch('')
        emitChange('action')
        el.focus({ preventScroll: true })
      },
      [replacePopover, showSyncedVoices, excludedVoiceSet, emitChange],
    )

    const handleToggleVoiceExcluded = (assetId: string, exclude: boolean) => {
      if (exclude) {
        if (!excludedVoiceSet.has(assetId)) {
          setExcludedVoices([...effectiveExcludedVoices, assetId])
        }
        setVoicePopover(null)
      } else {
        setExcludedVoices(effectiveExcludedVoices.filter((id) => id !== assetId))
      }
    }

    return (
      <div
        ref={containerRef}
        className={`relative flex flex-1 flex-col min-h-0 ${className}`}
        onMouseLeave={() => setHoverPreview(null)}
      >
        <div
          ref={editorRef}
          contentEditable
          spellCheck={false}
          suppressContentEditableWarning
          onInput={() => {
            saveSelection()
            emitChange('typing')
            checkMentionTrigger()
          }}
          onKeyUp={() => {
            saveSelection()
            checkMentionTrigger()
          }}
          onKeyDown={handleKeyDown}
          onCopy={(e) => handleCopyOrCut(e, false)}
          onCut={(e) => handleCopyOrCut(e, true)}
          onPaste={handlePaste}
          onClick={handleClick}
          onMouseOver={handleMouseOver}
          onMouseOut={(e) => {
            const rel = e.relatedTarget as HTMLElement | null
            if (!rel || !rel.closest?.('[data-asset-id]')) {
              setHoverPreview(null)
            }
          }}
          data-placeholder={
            placeholder ||
            '输入分镜画面与动作提示词；按 @ 键弹出资产列表，或点击左侧资产卡片直接插入无损参考图...'
          }
          className={`studio-input flex-1 overflow-y-auto whitespace-pre-wrap break-words font-mono text-[13px] leading-8 empty:before:content-[attr(data-placeholder)] empty:before:text-[var(--text-muted)] ${editorClassName || 'min-h-[260px]'}`}
        />

        {/* Subtle Footer: Undo/Redo Buttons + Word Count */}
        <div className="mt-1.5 flex items-center justify-between text-[11px] text-[var(--text-muted)]">
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={handleUndo}
              disabled={!historyMeta.canUndo}
              title="撤销 (Ctrl+Z)"
              className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-35 disabled:pointer-events-none transition cursor-pointer"
            >
              <Undo2 className="h-3 w-3" /> 撤销
            </button>
            <button
              type="button"
              onClick={handleRedo}
              disabled={!historyMeta.canRedo}
              title="重做 (Ctrl+Y / Ctrl+Shift+Z)"
              className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-35 disabled:pointer-events-none transition cursor-pointer"
            >
              <Redo2 className="h-3 w-3" /> 重做
            </button>
          </div>
          <span>{value.replace(TOKEN_RE, '').length} 字</span>
        </div>

        {/* Clickable Inline Chip Voice Audio Player & Delete/Restore Popover */}
        {showSyncedVoices &&
          voicePopover &&
          activePopoverAsset &&
          activePopoverAsset.voice_config?.sample_audio_url && (
            <div
              ref={voicePopoverRef}
              style={{
                top: voicePopover.top,
                left: voicePopover.left,
                backgroundColor: 'var(--bg-elevated)',
                boxShadow: 'var(--shadow-modal)',
              }}
              className="absolute z-50 w-80 rounded-2xl border border-[var(--hairline)] p-3.5 space-y-2.5"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  {activePopoverAsset.image_url && (
                    <img
                      src={activePopoverAsset.image_url}
                      alt={activePopoverAsset.name}
                      className="h-7 w-7 rounded-lg object-cover shrink-0"
                    />
                  )}
                  <div className="min-w-0">
                    <div className="truncate text-xs font-semibold text-[var(--text-primary)] inline-flex items-center gap-1">
                      <Volume2 className="h-3.5 w-3.5 text-[var(--success)] shrink-0" />
                      {activePopoverAsset.voice_config?.name || activePopoverAsset.name}
                    </div>
                    <div className="truncate text-[10px] text-[var(--text-muted)]">
                      {activePopoverAsset.category === 'audio'
                        ? '独立音频参考 · 生成视频时作为 @音频 传入'
                        : isPopoverVoiceExcluded
                          ? '当前分镜已移除此音色参考'
                          : '生成视频时将自动同步携带该人物音色'}
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setVoicePopover(null)}
                  className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>

              <audio
                key={activePopoverAsset.voice_config.sample_audio_url}
                controls
                autoPlay
                src={activePopoverAsset.voice_config.sample_audio_url}
                className="h-9 w-full"
              />

              {activePopoverAsset.category !== 'audio' && (
                <div className="flex items-center justify-between pt-0.5">
                  <span className="text-[10px] text-[var(--text-muted)]">
                    不影响提示词里的人物图
                  </span>
                  {isPopoverVoiceExcluded ? (
                    <button
                      type="button"
                      onClick={() => handleToggleVoiceExcluded(activePopoverAsset.id, false)}
                      className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] font-medium text-[var(--success)] hover:bg-[var(--success-soft)] transition"
                    >
                      <RotateCcw className="h-3 w-3" /> 恢复音色引用
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => handleToggleVoiceExcluded(activePopoverAsset.id, true)}
                      className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] font-medium text-[var(--danger)] hover:bg-[var(--danger-soft)] transition"
                    >
                      <Trash2 className="h-3 w-3" /> 删除音色引用
                    </button>
                  )}
                </div>
              )}
            </div>
          )}

        {/* Floating Adaptive-Ratio Hover Preview Card (Portal to body, matches exact image aspect ratio) */}
        {hoverPreview && hoverPreview.asset.image_url && !replacePopover && (
          <ChipHoverPreviewCard
            asset={hoverPreview.asset}
            anchorTop={hoverPreview.anchorTop}
            anchorBottom={hoverPreview.anchorBottom}
            anchorLeft={hoverPreview.anchorLeft}
            anchorRight={hoverPreview.anchorRight}
          />
        )}

        {/* Inline @Chip Replacement Picker Popover (Portal to body, never clipped) */}
        {replacePopover &&
          createPortal(
            <div
              ref={replacePopoverRef}
              style={{
                top: replacePopover.top,
                left: replacePopover.left,
                backgroundColor: 'var(--bg-elevated)',
                boxShadow: 'var(--shadow-modal)',
              }}
              className="fixed z-[125] w-[352px] overflow-hidden rounded-2xl border border-[var(--hairline)] backdrop-blur-xl"
            >
              {pendingReplaceTarget ? (
                <div className="p-4 space-y-3.5">
                  <div className="flex items-center justify-between gap-2">
                    <button
                      type="button"
                      onClick={() => setPendingReplaceTarget(null)}
                      className="inline-flex items-center gap-1 rounded-lg px-1.5 py-1 text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] transition cursor-pointer"
                    >
                      <ChevronLeft className="h-3.5 w-3.5" /> 重选
                    </button>
                    <span className="text-xs font-semibold text-[var(--text-primary)]">
                      选择替换范围
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        setReplacePopover(null)
                        setPendingReplaceTarget(null)
                        setReplaceSearch('')
                      }}
                      className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>

                  {/* Old -> New Visual Comparison */}
                  <div className="card-subtle flex items-center gap-2 p-2.5">
                    <div className="flex min-w-0 flex-1 items-center gap-1.5">
                      {assetMap.get(replacePopover.assetId)?.image_url ? (
                        <img
                          src={assetMap.get(replacePopover.assetId)!.image_url!}
                          alt={replacePopover.assetName}
                          className="h-9 w-9 shrink-0 rounded-lg object-cover"
                        />
                      ) : (
                        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-[var(--bg-media)]">
                          <ImageIcon className="h-4 w-4 text-[var(--text-muted)]" />
                        </div>
                      )}
                      <span className="truncate text-[11px] text-[var(--text-secondary)]">
                        {replacePopover.assetName}
                      </span>
                    </div>
                    <ArrowRight className="h-4 w-4 shrink-0 text-[var(--accent)]" />
                    <div className="flex min-w-0 flex-1 items-center gap-1.5">
                      {pendingReplaceTarget.image_url ? (
                        <img
                          src={pendingReplaceTarget.image_url}
                          alt={pendingReplaceTarget.name}
                          className="h-9 w-9 shrink-0 rounded-lg object-cover ring-1 ring-[var(--accent)]/40"
                        />
                      ) : (
                        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-[var(--bg-media)]">
                          <ImageIcon className="h-4 w-4 text-[var(--text-muted)]" />
                        </div>
                      )}
                      <span className="truncate text-[11px] font-semibold text-[var(--text-primary)]">
                        {pendingReplaceTarget.name}
                      </span>
                    </div>
                  </div>

                  <p className="text-[11.5px] leading-relaxed text-[var(--text-secondary)]">
                    当前提示词中共有{' '}
                    <strong className="font-mono text-[var(--accent-text)]">
                      {replacePopover.occurrenceCount}
                    </strong>{' '}
                    处引用了原{CAT_LABEL[replacePopover.category] || '资产'}，请选择替换方式：
                  </p>

                  <div className="grid grid-cols-2 gap-2 pt-0.5">
                    <button
                      type="button"
                      onClick={() => applyChipReplacement(pendingReplaceTarget, false)}
                      className="studio-btn justify-center py-2 text-xs font-medium cursor-pointer"
                    >
                      只替换这一个
                    </button>
                    <button
                      type="button"
                      onClick={() => applyChipReplacement(pendingReplaceTarget, true)}
                      className="studio-btn-primary justify-center py-2 text-xs font-semibold cursor-pointer"
                    >
                      全部替换 ({replacePopover.occurrenceCount} 处)
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  <div className="border-b border-[var(--hairline)] px-3 py-2.5 space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <RefreshCw className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
                        <span className="truncate text-xs font-semibold text-[var(--text-primary)]">
                          更换{CAT_LABEL[replacePopover.category] || '资产'}
                        </span>
                        <span className="rounded-md bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)] shrink-0">
                          共 {replacePopover.occurrenceCount} 处
                        </span>
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        {episodeAssets && (
                          <div className="inline-flex rounded-lg bg-[var(--bg-subtle)] p-0.5 text-[10px]">
                            <button
                              type="button"
                              onClick={() => setReplaceScope('episode')}
                              className={`rounded-md px-1.5 py-0.5 font-medium transition cursor-pointer ${
                                replaceScope === 'episode'
                                  ? 'bg-[var(--bg-surface)] text-[var(--accent-text)] shadow-sm'
                                  : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                              }`}
                            >
                              本集
                            </button>
                            <button
                              type="button"
                              onClick={() => setReplaceScope('all')}
                              className={`rounded-md px-1.5 py-0.5 font-medium transition cursor-pointer ${
                                replaceScope === 'all'
                                  ? 'bg-[var(--bg-surface)] text-[var(--accent-text)] shadow-sm'
                                  : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                              }`}
                            >
                              全部
                            </button>
                          </div>
                        )}
                        <button
                          type="button"
                          onClick={() => {
                            setReplacePopover(null)
                            setReplaceSearch('')
                          }}
                          className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                        >
                          <X className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>

                    {/* 6 Category Partition Tabs (defaults to clicked asset's original category) */}
                    <div className="grid grid-cols-3 gap-1 rounded-xl bg-[var(--bg-subtle)] p-1 text-[10.5px]">
                      {REPLACE_PARTITIONS.map((p) => {
                        const active = replaceCategory === p.key
                        return (
                          <button
                            key={p.key}
                            type="button"
                            onClick={() => setReplaceCategory(p.key)}
                            className={`rounded-lg py-1 font-medium transition text-center whitespace-nowrap cursor-pointer ${
                              active
                                ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-sm'
                                : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                            }`}
                          >
                            {p.label}
                            <span className="ml-0.5 text-[9.5px] opacity-65">
                              {replaceCategoryCounts[p.key] ?? 0}
                            </span>
                          </button>
                        )
                      })}
                    </div>

                    <div className="relative">
                      <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
                      <input
                        ref={replaceSearchInputRef}
                        type="text"
                        value={replaceSearch}
                        onChange={(e) => setReplaceSearch(e.target.value)}
                        placeholder={`搜索${episodeAssets && replaceScope === 'episode' ? '本集' : '全剧'}${CAT_LABEL[replaceCategory] || '资产'}...`}
                        className="studio-input py-1.5 pl-8 pr-7 text-xs"
                      />
                      {replaceSearch && (
                        <button
                          type="button"
                          onClick={() => setReplaceSearch('')}
                          className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="max-h-60 overflow-y-auto p-1.5 space-y-0.5">
                    {replaceCandidates.length === 0 ? (
                      <div className="py-6 text-center text-xs text-[var(--text-muted)]">
                        {episodeAssets && replaceScope === 'episode'
                          ? `本集暂无「${CAT_LABEL[replaceCategory] || '资产'}」分区内容，可切换分区或点右上角「全部」`
                          : `暂无「${CAT_LABEL[replaceCategory] || '资产'}」分区内容`}
                      </div>
                    ) : (
                      replaceCandidates.map((a) => {
                        const isCurrent = a.id === replacePopover.assetId
                        return (
                          <button
                            key={a.id}
                            type="button"
                            disabled={isCurrent}
                            title={isCurrent ? `${a.name}（当前已引用）` : `替换为：${a.name}`}
                            onClick={() => {
                              if (isCurrent) return
                              setPendingReplaceTarget(a)
                            }}
                            className={`flex w-full items-center gap-2.5 rounded-xl px-2.5 py-1.5 text-left transition ${
                              isCurrent
                                ? 'opacity-55 cursor-default bg-[var(--bg-subtle)]/60'
                                : 'text-[var(--text-primary)] hover:bg-[var(--accent-soft)]/70 cursor-pointer'
                            }`}
                          >
                            <div
                              className="h-9 w-9 shrink-0 overflow-hidden rounded-lg flex items-center justify-center"
                              style={{
                                backgroundColor:
                                  a.category === 'audio' ? 'var(--success-soft)' : 'var(--bg-media)',
                              }}
                            >
                              {a.category === 'audio' ? (
                                <Volume2 className="h-4 w-4 text-[var(--success)]" />
                              ) : a.image_url ? (
                                <img
                                  src={a.image_url}
                                  alt={a.name}
                                  className="h-full w-full object-cover"
                                />
                              ) : (
                                <ImageIcon className="h-4 w-4 text-[var(--text-muted)] opacity-50" />
                              )}
                            </div>
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1.5">
                                <span className="truncate text-xs font-medium">{a.name}</span>
                                {isCurrent && (
                                  <span className="shrink-0 rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[9.5px] font-medium text-[var(--text-muted)]">
                                    当前
                                  </span>
                                )}
                              </div>
                              <div className="text-[10px] text-[var(--text-muted)]">
                                {a.category === 'audio'
                                  ? '音频 · 🔊 视频声音参考'
                                  : `${CAT_LABEL[a.category] || '资产'} · ${a.image_url ? '无损原图' : '待出图'}${
                                      showSyncedVoices &&
                                      a.category === 'character' &&
                                      a.voice_config?.sample_audio_url
                                        ? ' · 🔊 同步音色'
                                        : ''
                                    }`}
                              </div>
                            </div>
                          </button>
                        )
                      })
                    )}
                  </div>
                </>
              )}
            </div>,
            document.body,
          )}

        {/* Vertical @ Mention Asset Picker Dropdown (Portal to body: never clipped by modals + Filename Search) */}
        {mentionOpen &&
          createPortal(
            <div
              ref={mentionPopoverRef}
              style={{
                top: mentionPos.top,
                left: mentionPos.left,
                backgroundColor: 'var(--bg-elevated)',
                boxShadow: 'var(--shadow-modal)',
              }}
              className="fixed z-[120] w-80 overflow-hidden rounded-2xl border border-[var(--hairline)] backdrop-blur-xl"
            >
            <div className="border-b border-[var(--hairline)] px-2.5 py-2 space-y-1.5">
              <div className="flex items-center justify-between px-0.5 text-[11px] text-[var(--text-muted)]">
                <span>{showSyncedVoices ? '选择引用资产或音频' : '选择引用资产（无损原图）'}</span>
                <span>{filteredAssets.length} 项</span>
              </div>
              <div className="relative">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
                <input
                  ref={mentionSearchInputRef}
                  type="text"
                  value={mentionSearch}
                  onChange={(e) => {
                    setMentionSearch(e.target.value)
                    setMentionIndex(0)
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'ArrowDown') {
                      e.preventDefault()
                      if (filteredAssets.length > 0) {
                        setMentionIndex((i) => (i + 1) % filteredAssets.length)
                      }
                    } else if (e.key === 'ArrowUp') {
                      e.preventDefault()
                      if (filteredAssets.length > 0) {
                        setMentionIndex((i) => (i - 1 + filteredAssets.length) % filteredAssets.length)
                      }
                    } else if (e.key === 'Enter') {
                      e.preventDefault()
                      const target = filteredAssets[mentionIndex]
                      if (target) insertAssetAtCaret(target, true)
                    } else if (e.key === 'Escape') {
                      e.preventDefault()
                      setMentionOpen(false)
                      setMentionSearch('')
                      editorRef.current?.focus()
                    }
                  }}
                  placeholder="按文件名搜索..."
                  className="studio-input py-1.5 pl-8 pr-7 text-xs"
                />
                {mentionSearch && (
                  <button
                    type="button"
                    onClick={() => {
                      setMentionSearch('')
                      setMentionIndex(0)
                      mentionSearchInputRef.current?.focus()
                    }}
                    className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    title="清空搜索"
                  >
                    <X className="h-3 w-3" />
                  </button>
                )}
              </div>
            </div>
            <div className="max-h-60 overflow-y-auto p-1.5 space-y-0.5">
              {filteredAssets.length === 0 ? (
                <div className="py-6 text-center text-xs text-[var(--text-muted)]">
                  没有匹配的资产
                </div>
              ) : (
                filteredAssets.map((a, idx) => (
                  <button
                    key={a.id}
                    type="button"
                    title={a.name}
                    onMouseDown={(e) => {
                      e.preventDefault()
                      insertAssetAtCaret(a, true)
                    }}
                    className={`flex w-full items-center gap-2.5 rounded-xl px-2.5 py-1.5 text-left transition ${
                      idx === mentionIndex
                        ? 'bg-[var(--accent-soft)] text-[var(--accent-text)]'
                        : 'text-[var(--text-primary)] hover:bg-[var(--bg-hover)]'
                    }`}
                  >
                    <div
                      className="h-9 w-9 shrink-0 overflow-hidden rounded-lg flex items-center justify-center"
                      style={{
                        backgroundColor:
                          a.category === 'audio' ? 'var(--success-soft)' : 'var(--bg-media)',
                      }}
                    >
                      {a.category === 'audio' ? (
                        <Volume2 className="h-4 w-4 text-[var(--success)]" />
                      ) : a.image_url ? (
                        <img
                          src={a.image_url}
                          alt={a.name}
                          className="h-full w-full object-cover"
                        />
                      ) : (
                        <ImageIcon className="h-4 w-4 text-[var(--text-muted)] opacity-50" />
                      )}
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-xs font-medium">{a.name}</div>
                      <div className="text-[10px] text-[var(--text-muted)]">
                        {a.category === 'audio'
                          ? '音频 · 🔊 视频声音参考'
                          : `${CAT_LABEL[a.category] || '资产'} · ${a.image_url ? '无损原图' : '待出图'}${
                              showSyncedVoices && a.category === 'character' && a.voice_config?.sample_audio_url
                                ? ' · 🔊 同步音色'
                                : ''
                            }`}
                      </div>
                    </div>
                  </button>
                ))
              )}
            </div>
          </div>,
            document.body,
          )}
      </div>
    )
  },
)

function ChipHoverPreviewCard({
  asset,
  anchorTop,
  anchorBottom,
  anchorLeft,
  anchorRight,
}: {
  asset: Asset
  anchorTop: number
  anchorBottom: number
  anchorLeft: number
  anchorRight: number
}) {
  const cardRef = useRef<HTMLDivElement | null>(null)
  const [pos, setPos] = useState<{ top: number; left: number; ready: boolean }>({
    top: anchorBottom + 8,
    left: anchorLeft,
    ready: false,
  })

  const reposition = useCallback(() => {
    const el = cardRef.current
    if (!el) return
    const cardW = el.offsetWidth
    const cardH = el.offsetHeight
    const vw = window.innerWidth
    const vh = window.innerHeight
    const pad = 12
    const gap = 8

    const spaceBelow = vh - anchorBottom - pad
    const spaceAbove = anchorTop - pad
    const spaceRight = vw - anchorRight - pad
    const spaceLeft = anchorLeft - pad

    let top = anchorBottom + gap
    let left = Math.max(pad, Math.min(vw - cardW - pad, anchorLeft))

    if (spaceBelow >= cardH + gap) {
      top = anchorBottom + gap
    } else if (spaceAbove >= cardH + gap) {
      top = anchorTop - cardH - gap
    } else if (spaceRight >= cardW + gap) {
      left = anchorRight + gap
      top = Math.max(pad, Math.min(vh - cardH - pad, (anchorTop + anchorBottom) / 2 - cardH / 2))
    } else if (spaceLeft >= cardW + gap) {
      left = anchorLeft - cardW - gap
      top = Math.max(pad, Math.min(vh - cardH - pad, (anchorTop + anchorBottom) / 2 - cardH / 2))
    } else if (spaceBelow >= spaceAbove) {
      top = Math.max(pad, Math.min(vh - cardH - pad, anchorBottom + gap))
    } else {
      top = Math.max(pad, anchorTop - cardH - gap)
    }

    setPos({ top, left, ready: true })
  }, [anchorTop, anchorBottom, anchorLeft, anchorRight])

  useLayoutEffect(() => {
    reposition()
  }, [reposition, asset.image_url])

  return createPortal(
    <div
      ref={cardRef}
      style={{
        top: pos.top,
        left: pos.left,
        opacity: pos.ready ? 1 : 0,
        backgroundColor: 'var(--bg-elevated)',
        boxShadow: 'var(--shadow-modal)',
      }}
      className="pointer-events-none fixed z-[140] w-fit overflow-hidden rounded-2xl border border-[var(--hairline)] p-2 transition-opacity duration-100"
    >
      <img
        src={asset.image_url!}
        alt={asset.name}
        onLoad={reposition}
        style={{
          width: 'auto',
          height: 'auto',
          maxWidth: 'min(520px, 58vw)',
          maxHeight: 'min(560px, 74vh)',
          display: 'block',
        }}
        className="rounded-xl"
      />
      <div className="mt-1.5 flex w-0 min-w-full items-center justify-between gap-1.5 px-1 text-[11px]">
        <span className="truncate font-medium text-[var(--text-primary)]">{asset.name}</span>
        <span className="pill-badge shrink-0 text-[10px]">
          {CAT_LABEL[asset.category] || '资产'}
        </span>
      </div>
    </div>,
    document.body,
  )
}

// Helper to upgrade legacy "@图片N 名字" prompts into inline [[asset:id|name]] chips cleanly
export function upgradeLegacyPromptTokens(
  prompt: string,
  boundAssets: Array<{ slot: number; asset_id: string; name: string }>,
): string {
  if (!prompt || prompt.includes('[[asset:') || !boundAssets?.length) return prompt
  let out = prompt
  for (const ba of boundAssets) {
    const escapedName = ba.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const reWithName = new RegExp(`@图片${ba.slot}\\s*${escapedName}`, 'g')
    out = out.replace(reWithName, `[[asset:${ba.asset_id}|${ba.name}]]`)
    const reSlotOnly = new RegExp(`@图片${ba.slot}(?![0-9])`, 'g')
    out = out.replace(reSlotOnly, `[[asset:${ba.asset_id}|${ba.name}]]`)
  }
  return out
}

export { escapeHtml }
