import { ImageIcon, RotateCcw, Search, Trash2, Volume2, X } from 'lucide-react'
import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react'
import { createPortal } from 'react-dom'
import type { Asset } from '../types'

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
  span.className = isAudioAsset
    ? 'asset-chip inline-flex items-center gap-1.5 align-middle mx-0.5 my-0.5 rounded-lg bg-emerald-500/15 pl-1.5 pr-1 py-0.5 text-[12px] font-medium text-emerald-700 dark:text-emerald-300 select-none cursor-pointer transition'
    : 'asset-chip inline-flex items-center gap-1.5 align-middle mx-0.5 my-0.5 rounded-lg bg-[var(--accent-soft)] pl-1 pr-1 py-0.5 text-[12px] font-medium text-[var(--accent-text)] select-none cursor-pointer transition'

  if (isAudioAsset && asset?.voice_config?.sample_audio_url) {
    const audioBtn = document.createElement('button')
    audioBtn.type = 'button'
    audioBtn.dataset.voiceChip = assetId
    audioBtn.className =
      'inline-flex h-4 items-center justify-center rounded px-0.5 text-[11px] leading-none hover:bg-black/10 transition'
    audioBtn.textContent = '🔊'
    audioBtn.title = `独立音频参考（点击试听）：${displayName}`
    span.appendChild(audioBtn)
  } else if (asset?.image_url) {
    const img = document.createElement('img')
    img.src = asset.image_url
    img.alt = displayName
    img.draggable = false
    img.className = 'h-5 w-5 rounded object-cover shrink-0 pointer-events-none'
    span.appendChild(img)
  }

  const label = document.createElement('span')
  label.className = 'max-w-[140px] truncate pointer-events-none'
  label.textContent = `@${displayName}`
  span.appendChild(label)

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

    // Hover lossless preview state (auto-positioned above or below chip, NEVER blocking × button)
    const [hoverPreview, setHoverPreview] = useState<{
      asset: Asset
      top: number
      left: number
    } | null>(null)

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
        lastValueRef.current = value
      }
    }, [value, assetMap, showSyncedVoices, excludedVoiceSet])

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

    const emitChange = useCallback(() => {
      const el = editorRef.current
      if (!el) return
      const next = serializeNodes(el)
      lastValueRef.current = next
      onChange(next, extractAssetIdsFromPrompt(next))
    }, [onChange])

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
          emitChange()
        }
        return
      }
      if (showSyncedVoices && target?.dataset?.voiceChip && containerRef.current) {
        e.preventDefault()
        e.stopPropagation()
        setHoverPreview(null)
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
      saveSelection()
      checkMentionTrigger()
    }

    const handleMouseOver = (e: React.MouseEvent<HTMLDivElement>) => {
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
      const cRect = containerRef.current.getBoundingClientRect()
      const previewH = 176
      const previewW = 192
      const spaceAbove = chipRect.top - cRect.top
      const top =
        spaceAbove >= previewH + 12
          ? spaceAbove - previewH - 8
          : chipRect.bottom - cRect.top + 8
      const left = Math.max(8, Math.min(cRect.width - previewW - 8, chipRect.left - cRect.left))

      setHoverPreview({ asset, left, top })
    }

    const activePopoverAsset = voicePopover ? assetMap.get(voicePopover.assetId) || null : null
    const isPopoverVoiceExcluded = voicePopover ? excludedVoiceSet.has(voicePopover.assetId) : false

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
            emitChange()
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

        {/* Minimal Word Count Only (No Bottom Reminder Clutter) */}
        <div className="mt-1.5 flex justify-end text-[11px] text-[var(--text-muted)]">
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

        {/* Floating Lossless Hover Preview Card (Auto-positioned above/below chip, never obstructing ×) */}
        {hoverPreview && hoverPreview.asset.image_url && (
          <div
            style={{
              top: hoverPreview.top,
              left: hoverPreview.left,
              backgroundColor: 'var(--bg-elevated)',
              boxShadow: 'var(--shadow-modal)',
            }}
            className="pointer-events-none absolute z-40 w-48 overflow-hidden rounded-2xl p-2"
          >
            <img
              src={hoverPreview.asset.image_url}
              alt={hoverPreview.asset.name}
              className="h-32 w-full rounded-xl bg-black/20 object-contain"
            />
            <div className="mt-1.5 flex items-center justify-between px-1 text-[11px]">
              <span className="truncate font-medium text-[var(--text-primary)]">
                {hoverPreview.asset.name}
              </span>
              <span className="pill-badge text-[10px]">
                {CAT_LABEL[hoverPreview.asset.category] || '资产'}
              </span>
            </div>
          </div>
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
