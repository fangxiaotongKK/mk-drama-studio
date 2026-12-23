import { Check, ClipboardCopy, ExternalLink, Sparkles, UploadCloud } from 'lucide-react'
import { useEffect, useState } from 'react'
import { api } from '../api/client'
import { useStudio } from '../context/StudioContext'
import type { Episode } from '../types'
import { Modal } from './OverlayPrimitives'

interface GeminiBridgeModalProps {
  open: boolean
  onClose: () => void
  projectId: string
  episodes: Episode[]
  onImported: () => Promise<void> | void
}

export function GeminiBridgeModal({
  open,
  onClose,
  projectId,
  episodes,
  onImported,
}: GeminiBridgeModalProps) {
  const { notify } = useStudio()
  const [epRange, setEpRange] = useState<string>('all')
  const [exportedPrompt, setExportedPrompt] = useState('')
  const [copied, setCopied] = useState(false)
  const [gemCopied, setGemCopied] = useState(false)
  const [rawJson, setRawJson] = useState('')
  const [loadingPrompt, setLoadingPrompt] = useState(false)
  const [importing, setImporting] = useState(false)

  useEffect(() => {
    if (!open) return
    setExportedPrompt('')
    setRawJson('')
    setCopied(false)
  }, [open])

  const handleBuildAndCopy = async () => {
    setLoadingPrompt(true)
    try {
      let start_episode: number | null = null
      let end_episode: number | null = null
      if (epRange !== 'all') {
        const [s, e] = epRange.split('-').map((x) => Number(x))
        if (Number.isFinite(s) && Number.isFinite(e)) {
          start_episode = s
          end_episode = e
        }
      }
      const res = await api.exportBridgePrompt(projectId, {
        mode: 'script_and_assets',
        start_episode,
        end_episode,
      })
      setExportedPrompt(res.prompt)
      try {
        await navigator.clipboard.writeText(res.prompt)
        setCopied(true)
        notify('已复制指令包，直接粘贴给 Gemini 即可', 'success')
      } catch {
        notify('已生成，请手动复制左侧内容', 'info')
      }
    } catch (e: any) {
      notify(e.message, 'error')
    } finally {
      setLoadingPrompt(false)
    }
  }

  const handleImport = async () => {
    if (!rawJson.trim()) {
      notify('请先粘贴 JSON', 'error')
      return
    }
    setImporting(true)
    try {
      const res = await api.importBridgeJson(projectId, {
        raw_json_text: rawJson,
        replace_existing_shots: false,
      })
      notify(
        `同步成功：新增资产 ${res.assets_added}${res.assets_updated ? ` · 合并集数 ${res.assets_updated}` : ''}`,
        'success',
      )
      onClose()
      await onImported()
    } catch (e: any) {
      notify(e.message, 'error')
    } finally {
      setImporting(false)
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Gemini 拆解并同步资产库"
      maxWidthClass="max-w-4xl"
      footer={
        <>
          <div className="flex items-center gap-2">
            <a
              href="https://gemini.google.com/app"
              target="_blank"
              rel="noreferrer"
              className="studio-btn text-xs"
            >
              <ExternalLink className="h-3.5 w-3.5 text-[var(--accent)]" /> 打开 Gemini
            </a>
            <button
              type="button"
              onClick={async () => {
                try {
                  const res = await api.getGemInstructions(projectId)
                  await navigator.clipboard.writeText(res.instructions)
                  setGemCopied(true)
                  setTimeout(() => setGemCopied(false), 2500)
                  notify('已复制 Gem 永久规则', 'success')
                } catch (e: any) {
                  notify(e.message || '复制失败', 'error')
                }
              }}
              className="studio-btn text-xs"
              title="复制到 Gemini Gem 永久指令"
            >
              {gemCopied ? (
                <Check className="h-3.5 w-3.5 text-[var(--success)]" />
              ) : (
                <Sparkles className="h-3.5 w-3.5 text-[var(--accent)]" />
              )}
              {gemCopied ? '已复制 Gem 规则' : '复制 Gem 规则'}
            </button>
          </div>
          <div className="flex items-center gap-2">
            <button onClick={onClose} className="studio-btn text-xs">
              取消
            </button>
            <button
              onClick={handleImport}
              disabled={importing || !rawJson.trim()}
              className="studio-btn-primary text-xs px-4"
            >
              <UploadCloud className="h-3.5 w-3.5" />
              {importing ? '同步中...' : '解析并进入资产库'}
            </button>
          </div>
        </>
      }
    >
      <div className="space-y-3">
        {episodes.length > 10 && (
          <div className="flex justify-end">
            <select
              className="rounded-xl bg-[var(--bg-subtle)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] focus:outline-none"
              value={epRange}
              onChange={(e) => setEpRange(e.target.value)}
            >
              <option value="all">全部剧集（1–{episodes.length} 集）</option>
              {Array.from({ length: Math.ceil(episodes.length / 12) }, (_, idx) => {
                const s = idx * 12 + 1
                const e = Math.min(episodes.length, (idx + 1) * 12)
                return (
                  <option key={`${s}-${e}`} value={`${s}-${e}`}>
                    分批：第 {s}–{e} 集
                  </option>
                )
              })}
            </select>
          </div>
        )}

        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          <div className="card-subtle p-3.5 space-y-2.5 flex flex-col">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-[var(--text-primary)]">1. 复制指令包</span>
              <button
                type="button"
                onClick={handleBuildAndCopy}
                disabled={loadingPrompt}
                className="studio-btn-primary text-xs py-1 px-3"
              >
                {copied ? <Check className="h-3.5 w-3.5" /> : <ClipboardCopy className="h-3.5 w-3.5" />}
                {loadingPrompt ? '打包中...' : copied ? '已复制' : '生成并复制'}
              </button>
            </div>
            <textarea
              rows={11}
              readOnly
              value={exportedPrompt}
              placeholder="点击「生成并复制」打包剧本与拆解规则"
              className="studio-input flex-1 font-mono text-[11px] leading-relaxed resize-none"
            />
          </div>

          <div className="card-subtle p-3.5 space-y-2.5 flex flex-col">
            <div className="flex items-center justify-between h-7">
              <span className="text-xs font-semibold text-[var(--text-primary)]">2. 粘贴 JSON</span>
            </div>
            <textarea
              rows={11}
              value={rawJson}
              onChange={(e) => setRawJson(e.target.value)}
              placeholder="粘贴 Gemini 返回的 JSON..."
              className="studio-input flex-1 font-mono text-[11px] leading-relaxed resize-none"
            />
          </div>
        </div>
      </div>
    </Modal>
  )
}
