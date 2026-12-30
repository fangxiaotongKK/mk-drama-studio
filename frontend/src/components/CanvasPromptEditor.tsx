import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
} from 'react'

export interface CanvasPromptRefChip {
  slot: number
  title: string
  mediaUrl?: string
}

export interface CanvasPromptEditorHandle {
  focus: () => void
  insertRefSlot: (slot: number, replaceAtQuery?: boolean) => void
}

interface CanvasPromptEditorProps {
  value: string
  onChange: (nextVal: string) => void
  refsList: CanvasPromptRefChip[]
  height: number
  placeholder?: string
  onAtTrigger?: (info: { query: string } | null) => void
  onAtKeyDown?: (e: React.KeyboardEvent<HTMLDivElement>) => boolean // return true if handled
  onSubmitShortcut?: () => void
}

const TOKEN_RE = /@(?:图片|图)(\d+)/g

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function buildChipHtml(slot: number, refMap: Map<number, CanvasPromptRefChip>): string {
  const info = refMap.get(slot)
  const thumbHtml = info?.mediaUrl
    ? `<img src="${escapeHtml(info.mediaUrl)}" alt="" style="width:16px;height:16px;border-radius:4px;object-fit:cover;flex-shrink:0;pointer-events:none;" />`
    : ''
  const titleAttr = escapeHtml(info ? `图片${slot} · ${info.title}` : `图片${slot}`)
  return (
    `<span contenteditable="false" data-ref-slot="${slot}" title="${titleAttr}" ` +
    `style="display:inline-flex;align-items:center;gap:4px;vertical-align:middle;margin:0 2px;padding:1px 6px 1px 3px;border-radius:6px;background:var(--accent-soft);color:var(--accent-text);border:1px solid color-mix(in srgb, var(--accent) 28%, transparent);font-size:11.5px;font-weight:600;line-height:1.35;user-select:none;">` +
    thumbHtml +
    `<span>图片${slot}</span>` +
    `<button type="button" data-remove-chip="1" style="margin-left:1px;padding:0 1px;border:none;background:transparent;color:inherit;opacity:0.65;cursor:pointer;font-size:11px;line-height:1;" title="移除引用">×</button>` +
    `</span>`
  )
}

function valueToHtml(text: string, refMap: Map<number, CanvasPromptRefChip>): string {
  if (!text) return ''
  let html = ''
  let lastIdx = 0
  TOKEN_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = TOKEN_RE.exec(text)) !== null) {
    const start = m.index
    if (start > lastIdx) {
      html += escapeHtml(text.slice(lastIdx, start)).replace(/\n/g, '<br>')
    }
    const slot = Number(m[1])
    html += buildChipHtml(slot, refMap)
    lastIdx = start + m[0].length
  }
  if (lastIdx < text.length) {
    html += escapeHtml(text.slice(lastIdx)).replace(/\n/g, '<br>')
  }
  return html
}

function serializeEditorNode(root: Node): string {
  let out = ''
  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      out += (node.textContent || '').replace(/\u200B/g, '')
      return
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return
    const el = node as HTMLElement
    const slotAttr = el.getAttribute('data-ref-slot')
    if (slotAttr) {
      out += `@图片${slotAttr}`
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
    for (let i = 0; i < el.childNodes.length; i++) {
      walk(el.childNodes[i])
    }
  }
  for (let i = 0; i < root.childNodes.length; i++) {
    walk(root.childNodes[i])
  }
  return out
}

export const CanvasPromptEditor = forwardRef<CanvasPromptEditorHandle, CanvasPromptEditorProps>(
  function CanvasPromptEditor(
    {
      value,
      onChange,
      refsList,
      height,
      placeholder = '描述你想要生成的画面内容，按 @ 引用参考图…',
      onAtTrigger,
      onAtKeyDown,
      onSubmitShortcut,
    },
    ref,
  ) {
    const editorRef = useRef<HTMLDivElement | null>(null)
    const lastSerializedRef = useRef<string>('')
    const savedRangeRef = useRef<Range | null>(null)
    const composingRef = useRef<boolean>(false)

    const refMap = new Map<number, CanvasPromptRefChip>()
    for (const r of refsList) refMap.set(r.slot, r)

    // Key fingerprint of reference images so chips refresh thumbnails if refs reorder/change
    const refsFingerprint = refsList.map((r) => `${r.slot}:${r.mediaUrl || ''}`).join('|')
    const lastRefsFpRef = useRef<string>(refsFingerprint)

    const syncDomFromValue = useCallback(
      (nextText: string, force = false) => {
        const el = editorRef.current
        if (!el) return
        if (!force && nextText === lastSerializedRef.current) return
        el.innerHTML = valueToHtml(nextText, refMap)
        lastSerializedRef.current = nextText
      },
      // eslint-disable-next-line react-hooks/exhaustive-deps
      [refsFingerprint],
    )

    useEffect(() => {
      const refsChanged = refsFingerprint !== lastRefsFpRef.current
      lastRefsFpRef.current = refsFingerprint
      if (refsChanged || value !== lastSerializedRef.current) {
        if (!composingRef.current) {
          syncDomFromValue(value, refsChanged)
        }
      }
    }, [value, refsFingerprint, syncDomFromValue])

    const saveSelection = () => {
      const el = editorRef.current
      const sel = window.getSelection()
      if (!el || !sel || sel.rangeCount === 0) return
      const range = sel.getRangeAt(0)
      if (el.contains(range.commonAncestorContainer)) {
        savedRangeRef.current = range.cloneRange()
      }
    }

    const detectAtQueryAtCaret = useCallback(() => {
      if (!onAtTrigger) return
      const el = editorRef.current
      const sel = window.getSelection()
      if (!el || !sel || sel.rangeCount === 0) {
        onAtTrigger(null)
        return
      }
      const range = sel.getRangeAt(0)
      if (!el.contains(range.startContainer) || !range.collapsed) {
        onAtTrigger(null)
        return
      }
      if (range.startContainer.nodeType === Node.TEXT_NODE) {
        const txt = range.startContainer.textContent || ''
        const before = txt.slice(0, range.startOffset)
        const m = before.match(/@([^\s@\n]{0,20})$/)
        if (m) {
          onAtTrigger({ query: m[1] || '' })
          return
        }
      }
      onAtTrigger(null)
    }, [onAtTrigger])

    const emitChange = useCallback(() => {
      const el = editorRef.current
      if (!el) return
      const serialized = serializeEditorNode(el)
      lastSerializedRef.current = serialized
      onChange(serialized)
    }, [onChange])

    const placeCaretAfterNode = (node: Node) => {
      const sel = window.getSelection()
      if (!sel) return
      const r = document.createRange()
      r.setStartAfter(node)
      r.collapse(true)
      sel.removeAllRanges()
      sel.addRange(r)
      savedRangeRef.current = r.cloneRange()
    }

    useImperativeHandle(
      ref,
      () => ({
        focus: () => {
          const el = editorRef.current
          if (!el) return
          el.focus()
          const sel = window.getSelection()
          if (sel && savedRangeRef.current && el.contains(savedRangeRef.current.startContainer)) {
            sel.removeAllRanges()
            sel.addRange(savedRangeRef.current)
          }
        },
        insertRefSlot: (slot: number, replaceAtQuery = false) => {
          const el = editorRef.current
          if (!el) return
          el.focus()
          const sel = window.getSelection()
          let range: Range | null = null
          if (sel && sel.rangeCount > 0 && el.contains(sel.getRangeAt(0).startContainer)) {
            range = sel.getRangeAt(0).cloneRange()
          } else if (savedRangeRef.current && el.contains(savedRangeRef.current.startContainer)) {
            range = savedRangeRef.current.cloneRange()
          }

          if (replaceAtQuery && range && range.startContainer.nodeType === Node.TEXT_NODE) {
            const txt = range.startContainer.textContent || ''
            const before = txt.slice(0, range.startOffset)
            const m = before.match(/@([^\s@\n]{0,20})$/)
            if (m) {
              range.setStart(range.startContainer, range.startOffset - m[0].length)
            }
          }

          const tmp = document.createElement('span')
          tmp.innerHTML = buildChipHtml(slot, refMap)
          const chipEl = tmp.firstElementChild
          if (!chipEl) return
          const spaceNode = document.createTextNode(' ')

          if (range) {
            range.deleteContents()
            range.insertNode(spaceNode)
            range.insertNode(chipEl)
            placeCaretAfterNode(spaceNode)
          } else {
            el.appendChild(chipEl)
            el.appendChild(spaceNode)
            placeCaretAfterNode(spaceNode)
          }
          onAtTrigger?.(null)
          emitChange()
        },
      }),
      [emitChange, onAtTrigger, refMap],
    )

    const isEmpty = !value

    return (
      <div className="relative w-full">
        {isEmpty && (
          <div className="pointer-events-none absolute inset-0 text-[12.5px] leading-relaxed text-[var(--text-muted)] select-none">
            {placeholder}
          </div>
        )}
        <div
          ref={editorRef}
          contentEditable
          suppressContentEditableWarning
          data-canvas-scroll="1"
          style={{ height }}
          onCompositionStart={() => {
            composingRef.current = true
          }}
          onCompositionEnd={() => {
            composingRef.current = false
            saveSelection()
            emitChange()
            detectAtQueryAtCaret()
          }}
          onInput={() => {
            if (composingRef.current) return
            saveSelection()
            emitChange()
            detectAtQueryAtCaret()
          }}
          onKeyUp={() => {
            saveSelection()
            if (!composingRef.current) detectAtQueryAtCaret()
          }}
          onMouseUp={() => {
            saveSelection()
          }}
          onClick={(e) => {
            const target = e.target as HTMLElement | null
            if (target?.getAttribute('data-remove-chip') === '1') {
              e.preventDefault()
              e.stopPropagation()
              const chip = target.closest('[data-ref-slot]')
              if (chip) {
                chip.remove()
                emitChange()
              }
              return
            }
            saveSelection()
          }}
          onPaste={(e) => {
            e.preventDefault()
            const plain = e.clipboardData.getData('text/plain') || ''
            if (!plain) return
            const el = editorRef.current
            const sel = window.getSelection()
            if (!el || !sel || sel.rangeCount === 0) return
            const range = sel.getRangeAt(0)
            range.deleteContents()
            // Convert any @图片N / @图N in pasted text directly into inline thumbnail chips!
            const frag = document.createDocumentFragment()
            const holder = document.createElement('div')
            holder.innerHTML = valueToHtml(plain, refMap)
            let lastInserted: Node | null = null
            while (holder.firstChild) {
              lastInserted = holder.firstChild
              frag.appendChild(holder.firstChild)
            }
            range.insertNode(frag)
            if (lastInserted) placeCaretAfterNode(lastInserted)
            emitChange()
            detectAtQueryAtCaret()
          }}
          onCopy={(e) => {
            const sel = window.getSelection()
            if (!sel || sel.rangeCount === 0) return
            const frag = sel.getRangeAt(0).cloneContents()
            const holder = document.createElement('div')
            holder.appendChild(frag)
            const plain = serializeEditorNode(holder)
            e.clipboardData.setData('text/plain', plain)
            e.preventDefault()
          }}
          onKeyDown={(e) => {
            if (onAtKeyDown && onAtKeyDown(e)) return
            if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
              e.preventDefault()
              onSubmitShortcut?.()
            }
          }}
          className="w-full overflow-y-auto whitespace-pre-wrap break-words bg-transparent text-[12.5px] leading-relaxed text-[var(--text-primary)] focus:outline-none"
        />
      </div>
    )
  },
)
