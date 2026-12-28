import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ClipboardPaste,
  Copy,
  ExternalLink,
  FileText,
  Film,
  FolderOpen,
  Image as ImageIcon,
  Loader2,
  Search,
  Sparkles,
} from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { api } from '../api/client'
import { useStudio } from '../context/StudioContext'
import type { Asset, Episode, Project, Shot } from '../types'
import { Modal } from './OverlayPrimitives'

interface SlateContinuityModalProps {
  open: boolean
  onClose: () => void
  projectId: string
  project: Project | null
  episode: Episode | null
  shots: Shot[]
  currentShot: Shot | null
  materialAssets: Asset[]
  onImported: (shot: Shot) => Promise<void> | void
}

export function SlateContinuityModal({
  open,
  onClose,
  projectId,
  project,
  episode,
  shots,
  currentShot,
  materialAssets,
  onImported,
}: SlateContinuityModalProps) {
  const { notify } = useStudio()

  const hasNonEmptyShots = useMemo(
    () => shots.some((s) => Boolean((s.prompt || '').trim()) || Boolean(s.video_url)),
    [shots],
  )
  const currentShotIsEmpty = useMemo(
    () =>
      Boolean(
        currentShot &&
          !(currentShot.prompt || '').trim() &&
          !currentShot.video_url,
      ),
    [currentShot],
  )

  const [tab, setTab] = useState<'import' | 'prep'>('prep')

  // Prep tab state
  const [language, setLanguage] = useState<'英文' | '中文' | '中英双语'>('英文')
  const [durationMode, setDurationMode] = useState<'breakthrough' | 'standard'>('breakthrough')
  const [extraNote, setExtraNote] = useState('')
  const [prepPrompt, setPrepPrompt] = useState('')
  const [prepMeta, setPrepMeta] = useState<{
    asset_counts: { character: number; scene: number; prop: number }
    ready_image_count?: number
    char_count: number
  } | null>(null)
  const [prepLoading, setPrepLoading] = useState(false)
  const [openingAssetsDir, setOpeningAssetsDir] = useState(false)
  const [copiedPrep, setCopiedPrep] = useState(false)
  const [selectedMaterialIds, setSelectedMaterialIds] = useState<string[]>([])
  const [showMaterialPicker, setShowMaterialPicker] = useState(false)
  const [materialPickerSearch, setMaterialPickerSearch] = useState('')

  // Import tab state
  const [rawSlate, setRawSlate] = useState('')
  const [trimLedger, setTrimLedger] = useState(true)
  const [writeMode, setWriteMode] = useState<'new' | 'current'>('new')
  const [stagingAssetId, setStagingAssetId] = useState('')
  const [importing, setImporting] = useState(false)
  const [lastUnmatched, setLastUnmatched] = useState<string[]>([])

  // Initialize sensible defaults whenever modal opens
  useEffect(() => {
    if (!open) return
    setTab(hasNonEmptyShots ? 'import' : 'prep')
    setLanguage(project?.region === '国内' ? '中文' : '英文')
    setWriteMode(currentShotIsEmpty && currentShot ? 'current' : 'new')
    setStagingAssetId(materialAssets[0]?.id || '')
    setLastUnmatched([])
    setCopiedPrep(false)
    setSelectedMaterialIds([])
    setShowMaterialPicker(false)
    setMaterialPickerSearch('')
  }, [open, episode?.id])

  // Newest captured frames first across all episodes (so Episode N-1's latest frame sits at #1)
  const sortedMaterialAssets = useMemo(
    () =>
      [...materialAssets]
        .filter((a) => Boolean(a.image_url))
        .sort((a, b) =>
          (b.created_at || b.updated_at || '').localeCompare(a.created_at || a.updated_at || ''),
        ),
    [materialAssets],
  )

  const filteredPickerMaterials = useMemo(() => {
    const q = materialPickerSearch.trim().toLowerCase()
    if (!q) return sortedMaterialAssets
    return sortedMaterialAssets.filter((m) => m.name.toLowerCase().includes(q))
  }, [sortedMaterialAssets, materialPickerSearch])

  const toggleMaterialSelection = (id: string) => {
    setSelectedMaterialIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    )
  }

  // Auto-generate prep prompt when on Prep tab or parameters change
  useEffect(() => {
    if (!open || tab !== 'prep' || !projectId || !episode?.id) return
    let cancelled = false
    setPrepLoading(true)
    api
      .exportSlatePrep(projectId, {
        episode_id: episode.id,
        language,
        duration_mode: durationMode,
        extra_note: extraNote,
      })
      .then((res) => {
        if (cancelled) return
        setPrepPrompt(res.prompt)
        setPrepMeta({
          asset_counts: res.asset_counts,
          ready_image_count: res.ready_image_count,
          char_count: res.char_count,
        })
      })
      .catch((e: any) => {
        if (!cancelled) notify(e.message || '生成开拍备料包失败', 'error')
      })
      .finally(() => {
        if (!cancelled) setPrepLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [open, tab, projectId, episode?.id, language, durationMode, extraNote])

  // Lightweight live preview while pasting a v4.4.20 slate
  const livePreview = useMemo(() => {
    const t = rawSlate.trim()
    if (!t) return null
    const mCode = t.match(/Ep\s*\d+\s*[-－—]\s*Sc\s*\d+(?:\s*[-－—]\s*Slate\s*\d+)?/i)
    const mDur =
      t.match(/【场记】[^\n]*?[｜|]\s*(\d+(?:\.\d+)?)\s*(?:秒|s\b)/i) ||
      t.match(/总时长[：:]?\s*(\d+(?:\.\d+)?)\s*(?:秒|s\b)/i)
    let rawDur: number | null = mDur ? Number(mDur[1]) : null
    if (rawDur === null) {
      const shotMatches = Array.from(t.matchAll(/Shot\s*\d+\s*[\[\(【]\s*(\d+(?:\.\d+)?)\s*(?:秒|s\b)/gi))
      if (shotMatches.length > 0) {
        rawDur = shotMatches.reduce((acc, m) => acc + Number(m[1] || 0), 0)
      }
    }
    const hasLedger = /(?:【连戏锚点】|【账本终态】)/.test(t)
    const bodyForAt = trimLedger
      ? t.split(/(?:【连戏锚点】|【账本终态】)/)[0] || t
      : t
    const atTokens = bodyForAt.match(/@[\u4e00-\u9fffA-Za-z0-9_+\-·~]+/g) || []
    const uniqueAtCount = new Set(atTokens.map((x) => x.toLowerCase())).size
    return {
      slateCode: mCode ? mCode[0].replace(/\s+/g, '') : '',
      duration:
        rawDur !== null && Number.isFinite(rawDur)
          ? Math.min(30, Math.max(4, Math.ceil(Number(rawDur.toFixed(6)))))
          : null,
      hasLedger,
      atCount: atTokens.length,
      uniqueAtCount,
    }
  }, [rawSlate, trimLedger])

  const handleCopyPrep = async () => {
    if (!prepPrompt) return
    try {
      await navigator.clipboard.writeText(prepPrompt)
      setCopiedPrep(true)
      notify('已复制本集开拍备料包，粘贴到 Gemini v4.4.20 Gem 即可开拍', 'success')
      window.setTimeout(() => setCopiedPrep(false), 2500)
    } catch {
      notify('复制失败，请手动全选复制', 'error')
    }
  }

  const handleOpenEpisodeAssets = async (explicitMaterialIds?: string[]) => {
    if (!projectId || !episode?.id) return
    const matIds = explicitMaterialIds !== undefined ? explicitMaterialIds : selectedMaterialIds
    setOpeningAssetsDir(true)
    try {
      const res = await api.openEpisodeAssetsFolder(projectId, episode.id, matIds)
      const matHint = matIds.length > 0 ? `（含你勾选的 ${matIds.length} 张截帧站位图）` : ''
      const skippedList = res.skipped || []
      const skipHint =
        skippedList.length > 0
          ? `；另有 ${skippedList.length} 项尚未出图未导出：${skippedList.slice(0, 3).join('、')}${skippedList.length > 3 ? ' 等' : ''}`
          : ''
      notify(
        `已生成 ${res.count} 张带顶部 @资产名 标签的轻量看图 JPG${matHint}并打开文件夹${skipHint}`,
        skippedList.length > 0 ? 'info' : 'success',
      )
    } catch (e: any) {
      notify(e.message || '打开本集资产图文件夹失败', 'error')
    } finally {
      setOpeningAssetsDir(false)
    }
  }

  const handleImportSlate = async () => {
    if (!projectId || !episode?.id || !rawSlate.trim()) return
    setImporting(true)
    setLastUnmatched([])
    try {
      const res = await api.importSlateText(projectId, {
        episode_id: episode.id,
        raw_text: rawSlate,
        trim_ledger: trimLedger,
        target_shot_id: writeMode === 'current' && currentShot ? currentShot.id : null,
        staging_frame_asset_id: stagingAssetId || null,
      })
      const p = res.parsed
      const ledgerHint = p.ledger_trimmed ? ' · 已自动裁掉账本并存备注' : ''
      notify(
        `${res.action === 'updated' ? '已写入当前分镜' : '已新建分镜'}（${p.duration}s · 自动绑图 ${p.matched_count} 项${ledgerHint}）`,
        'success',
      )
      await onImported(res.shot)
      if (p.unmatched_mentions.length > 0) {
        setLastUnmatched(p.unmatched_mentions)
      } else {
        setRawSlate('')
        onClose()
      }
    } catch (e: any) {
      notify(e.message || '母带解析导入失败', 'error')
    } finally {
      setImporting(false)
    }
  }

  if (!episode) return null

  return (
    <>
      <Modal
        open={open}
        onClose={() => {
          if (showMaterialPicker) {
            setShowMaterialPicker(false)
          } else {
            onClose()
          }
        }}
        title={`逐镜拆镜 · 第${episode.episode_number}集`}
        subtitle="适配 v4.4.20 一次一条母带接戏流：复制本集备料给 Gemini → 粘贴单条母带自动绑图建镜"
        maxWidthClass="max-w-3xl"
        footer={
          tab === 'prep' ? (
            <div className="flex w-full flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <a
                  href="https://gemini.google.com/app"
                  target="_blank"
                  rel="noreferrer"
                  className="studio-btn text-xs"
                >
                  <ExternalLink className="h-3.5 w-3.5 text-[var(--accent)]" /> Gemini
                </a>
                <a
                  href="https://aistudio.google.com/prompts/new_chat"
                  target="_blank"
                  rel="noreferrer"
                  className="studio-btn text-xs"
                >
                  <ExternalLink className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" /> AI Studio
                </a>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setShowMaterialPicker(true)}
                  className={`text-xs transition cursor-pointer inline-flex items-center gap-1.5 rounded-2xl px-3 py-2 font-medium ${
                    selectedMaterialIds.length > 0
                      ? 'bg-[var(--accent-soft)] text-[var(--accent-text)] ring-1 ring-[var(--accent)]/40 hover:opacity-90'
                      : 'studio-btn'
                  }`}
                  title="选择截帧/站位参考图（最新排最前），将随本集资产图一起带标打包打开"
                >
                  <ImageIcon className="h-3.5 w-3.5 text-[var(--accent)]" />
                  {selectedMaterialIds.length > 0
                    ? `已选截帧 (${selectedMaterialIds.length})`
                    : '选择截帧'}
                </button>
                <button
                  type="button"
                  onClick={() => handleOpenEpisodeAssets()}
                  disabled={
                    openingAssetsDir ||
                    ((prepMeta?.ready_image_count ?? 1) === 0 && selectedMaterialIds.length === 0)
                  }
                  className="studio-btn text-xs"
                  title="自动导出轻量看图 JPG（顶部自动印上 @资产名 标签，含已选截帧，不改原图）并打开文件夹，拖进 Gemini / AI Studio 免手打图号"
                >
                  {openingAssetsDir ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent)]" />
                  ) : (
                    <FolderOpen className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                  )}
                  打开本集资产图
                  {typeof prepMeta?.ready_image_count === 'number'
                    ? selectedMaterialIds.length > 0
                      ? ` (${prepMeta.ready_image_count}+${selectedMaterialIds.length}张)`
                      : ` (${prepMeta.ready_image_count}张)`
                    : ''}
                </button>
                <button
                  type="button"
                  onClick={handleCopyPrep}
                  disabled={prepLoading || !prepPrompt}
                  className="studio-btn-primary text-xs"
                >
                  {copiedPrep ? (
                    <>
                      <Check className="h-3.5 w-3.5" /> 已复制备料包
                    </>
                  ) : (
                    <>
                      <Copy className="h-3.5 w-3.5" /> 复制本集备料包
                    </>
                  )}
                </button>
              </div>
            </div>
          ) : (
          <div className="flex w-full flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <a
                href="https://gemini.google.com/app"
                target="_blank"
                rel="noreferrer"
                className="studio-btn text-xs"
              >
                <ExternalLink className="h-3.5 w-3.5 text-[var(--accent)]" /> Gemini
              </a>
              <a
                href="https://aistudio.google.com/prompts/new_chat"
                target="_blank"
                rel="noreferrer"
                className="studio-btn text-xs"
              >
                <ExternalLink className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" /> AI Studio
              </a>
            </div>
            <div className="flex items-center gap-2">
              <button type="button" onClick={onClose} className="studio-btn text-xs">
                取消
              </button>
              <button
                type="button"
                onClick={handleImportSlate}
                disabled={importing || !rawSlate.trim()}
                className="studio-btn-primary text-xs"
              >
                {importing ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin" /> 解析绑图中...
                  </>
                ) : (
                  <>
                    <Sparkles className="h-3.5 w-3.5" />{' '}
                    {writeMode === 'current' && currentShot
                      ? `写入片段 #${currentShot.order_index} 并自动绑图`
                      : '新建下一镜并自动绑图'}
                  </>
                )}
              </button>
            </div>
          </div>
        )
      }
    >
      <div className="space-y-4">
        {/* Top 2-Tab Switcher */}
        <div className="grid grid-cols-2 gap-1 rounded-2xl bg-[var(--bg-subtle)] p-1">
          <button
            type="button"
            onClick={() => setTab('prep')}
            className={`flex items-center justify-center gap-1.5 rounded-xl py-2 text-xs font-medium transition ${
              tab === 'prep'
                ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-sm'
                : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
            }`}
          >
            <FileText className="h-3.5 w-3.5 text-[var(--accent)]" />
            1. 复制本集开拍备料（Phase 1）
          </button>
          <button
            type="button"
            onClick={() => setTab('import')}
            className={`flex items-center justify-center gap-1.5 rounded-xl py-2 text-xs font-medium transition ${
              tab === 'import'
                ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-sm'
                : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
            }`}
          >
            <ClipboardPaste className="h-3.5 w-3.5 text-[var(--accent)]" />
            2. 粘贴单条母带建镜（自动绑图）
          </button>
        </div>

        {tab === 'prep' ? (
          <div className="space-y-3">
            {/* Compact Options Row */}
            <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-2xl bg-[var(--bg-subtle)]/75 px-3.5 py-2.5">
              <div className="flex items-center gap-2">
                <span className="text-[11px] font-medium text-[var(--text-secondary)]">对白语言</span>
                <div className="inline-flex rounded-xl bg-[var(--bg-surface)] p-0.5 text-[11px]">
                  {(['英文', '中文', '中英双语'] as const).map((lang) => (
                    <button
                      key={lang}
                      type="button"
                      onClick={() => setLanguage(lang)}
                      className={`rounded-lg px-2.5 py-1 font-medium transition ${
                        language === lang
                          ? 'bg-[var(--accent)] text-white shadow-sm'
                          : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                      }`}
                    >
                      {lang}
                    </button>
                  ))}
                </div>
              </div>

              <div className="flex items-center gap-2">
                <span className="text-[11px] font-medium text-[var(--text-secondary)]">时长模式</span>
                <div className="inline-flex rounded-xl bg-[var(--bg-surface)] p-0.5 text-[11px]">
                  <button
                    type="button"
                    onClick={() => setDurationMode('breakthrough')}
                    className={`rounded-lg px-2.5 py-1 font-medium transition ${
                      durationMode === 'breakthrough'
                        ? 'bg-[var(--accent)] text-white shadow-sm'
                        : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    突破时长 ≤30s
                  </button>
                  <button
                    type="button"
                    onClick={() => setDurationMode('standard')}
                    className={`rounded-lg px-2.5 py-1 font-medium transition ${
                      durationMode === 'standard'
                        ? 'bg-[var(--accent)] text-white shadow-sm'
                        : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    标准 ≤15s
                  </button>
                </div>
              </div>
            </div>

            {/* Summary Strip */}
            {prepMeta && (
              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--text-secondary)] px-1">
                <div className="flex items-center gap-2">
                  <span className="pill-badge pill-accent">第{episode.episode_number}集</span>
                  <span>
                    已自动筛出本集资产：人物 <strong>{prepMeta.asset_counts.character}</strong> · 场景{' '}
                    <strong>{prepMeta.asset_counts.scene}</strong> · 道具{' '}
                    <strong>{prepMeta.asset_counts.prop}</strong>
                  </span>
                </div>
                <span className="text-[var(--text-muted)]">约 {prepMeta.char_count} 字符</span>
              </div>
            )}

            {/* Optional quick note */}
            <input
              className="studio-input py-1.5 text-xs"
              placeholder="可选补充要求（如：第1条母带先把黑屏VO和办公区冲突拍完...）"
              value={extraNote}
              onChange={(e) => setExtraNote(e.target.value)}
            />

            {/* Generated Prompt Preview */}
            <div className="relative">
              <textarea
                readOnly
                rows={12}
                className="studio-input font-mono text-[11.5px] leading-relaxed"
                value={prepLoading ? '正在打包本集资产与剧本...' : prepPrompt}
              />
            </div>

            <div className="rounded-xl bg-[var(--bg-subtle)]/65 px-3 py-2 text-[11px] text-[var(--text-secondary)] leading-relaxed">
              开拍步骤：点右下角 <strong>「打开本集资产图」</strong> 自动生成顶部带{' '}
              <code className="font-mono">@资产名</code> 标牌的轻量看图 JPG（不改原图）→ 直接拖进{' '}
              <strong>Gemini / AI Studio</strong>（无需说明图号）并粘贴 <strong>备料包</strong> →
              每条视频出片后点 <strong>「截帧自动标人」</strong> 下载 PNG 拖回发 <strong>继续</strong>{' '}
              即可接戏。
            </div>
          </div>
        ) : (
          <div className="space-y-3">
            {/* Compact Import Controls */}
            <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-2xl bg-[var(--bg-subtle)]/75 px-3.5 py-2.5 text-xs">
              <div className="flex flex-wrap items-center gap-2">
                <Film className="h-3.5 w-3.5 text-[var(--accent)]" />
                <span className="text-[11px] font-medium text-[var(--text-secondary)]">写入位置</span>
                <div className="inline-flex rounded-xl bg-[var(--bg-surface)] p-0.5 text-[11px]">
                  <button
                    type="button"
                    onClick={() => setWriteMode('new')}
                    className={`rounded-lg px-2.5 py-1 font-medium transition cursor-pointer ${
                      writeMode === 'new'
                        ? 'bg-[var(--accent)] text-white shadow-sm'
                        : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    新建下一镜（片段 #{shots.length + 1}）
                  </button>
                  {currentShot && (
                    <button
                      type="button"
                      onClick={() => setWriteMode('current')}
                      className={`rounded-lg px-2.5 py-1 font-medium transition cursor-pointer ${
                        writeMode === 'current'
                          ? 'bg-[var(--accent)] text-white shadow-sm'
                          : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                      }`}
                    >
                      覆盖当前片段（片段 #{currentShot.order_index}）
                    </button>
                  )}
                </div>
              </div>

              {materialAssets.length > 0 && (
                <div className="flex items-center gap-2">
                  <span className="text-[11px] font-medium text-[var(--text-secondary)]">
                    @站位参考图 绑定
                  </span>
                  <select
                    className="max-w-[200px] truncate rounded-lg bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] focus:outline-none"
                    value={stagingAssetId}
                    onChange={(e) => setStagingAssetId(e.target.value)}
                  >
                    {materialAssets.map((m, idx) => (
                      <option key={m.id} value={m.id}>
                        {idx === 0 ? `最新：${m.name}` : m.name}
                      </option>
                    ))}
                  </select>
                </div>
              )}
            </div>

            {/* Raw Slate Textarea */}
            <textarea
              rows={12}
              autoFocus
              className="studio-input font-mono text-xs leading-relaxed"
              placeholder="直接整段粘贴 Gemini 输出的单条母带正文（可包含【客户验收回执】、```text 代码块、【场记】到【账本终态】，无需手动裁剪或转 JSON）..."
              value={rawSlate}
              onChange={(e) => setRawSlate(e.target.value)}
            />

            {/* Live Detected Metadata + Ledger Trim Option */}
            <div className="flex flex-wrap items-center justify-between gap-2 px-0.5">
              <label className="inline-flex items-center gap-2 text-xs text-[var(--text-primary)] cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={trimLedger}
                  onChange={(e) => setTrimLedger(e.target.checked)}
                  className="h-3.5 w-3.5 accent-[var(--accent)] rounded"
                />
                <span>
                  自动裁掉末尾【连戏锚点 / 账本终态】
                  <span className="text-[var(--text-muted)]">（另存为本镜「接戏账本」，不喂给视频模型）</span>
                </span>
              </label>

              {livePreview && (
                <div className="flex items-center gap-1.5 text-[11px]">
                  {livePreview.slateCode && (
                    <span className="pill-badge pill-accent font-mono">{livePreview.slateCode}</span>
                  )}
                  {livePreview.duration !== null && (
                    <span className="pill-badge bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 font-mono">
                      {livePreview.duration}s
                    </span>
                  )}
                  {livePreview.uniqueAtCount > 0 && (
                    <span className="pill-badge bg-[var(--accent-soft)] text-[var(--accent-text)] font-mono">
                      约 {livePreview.uniqueAtCount} 张资产图 · {livePreview.atCount} 处 @引用
                    </span>
                  )}
                  {livePreview.hasLedger && (
                    <span className="inline-flex items-center gap-0.5 text-emerald-600 dark:text-emerald-400">
                      <CheckCircle2 className="h-3 w-3" /> 含账本
                    </span>
                  )}
                </div>
              )}
            </div>

            {/* Unmatched @mentions alert if any after import */}
            {lastUnmatched.length > 0 && (
              <div className="rounded-xl border border-amber-500/35 bg-amber-500/10 p-3 text-xs text-amber-800 dark:text-amber-200 space-y-1.5">
                <div className="flex items-center justify-between">
                  <span className="inline-flex items-center gap-1.5 font-semibold">
                    <AlertTriangle className="h-3.5 w-3.5" /> 已成功建镜，但以下 @引用 未匹配到资产库，可回提示词框按 @ 手动补绑：
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      setRawSlate('')
                      setLastUnmatched([])
                      onClose()
                    }}
                    className="rounded-lg bg-amber-500/20 px-2 py-0.5 text-[11px] font-medium hover:bg-amber-500/30"
                  >
                    知道了，去编辑
                  </button>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {lastUnmatched.map((u) => (
                    <span
                      key={u}
                      className="rounded-md bg-amber-500/15 px-2 py-0.5 font-mono text-[11px]"
                    >
                      {u}
                    </span>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </Modal>

    {/* Captured Frame Multi-Select Picker Modal (Newest First) */}
    <Modal
      open={open && showMaterialPicker}
      onClose={() => setShowMaterialPicker(false)}
      title="选择截帧 / 站位参考图"
      subtitle="按最新时间倒序排列，选中后将与本集资产图一起带 @ 标签生成并打开文件夹"
      maxWidthClass="max-w-2xl"
      footer={
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-xs text-[var(--text-secondary)]">
            <span>
              已选 <strong className="text-[var(--accent-text)]">{selectedMaterialIds.length}</strong> 张截帧
            </span>
            {selectedMaterialIds.length > 0 && (
              <button
                type="button"
                onClick={() => setSelectedMaterialIds([])}
                className="text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)] underline cursor-pointer"
              >
                清空已选
              </button>
            )}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setShowMaterialPicker(false)}
              className="studio-btn text-xs"
            >
              确定
            </button>
            <button
              type="button"
              disabled={openingAssetsDir}
              onClick={async () => {
                setShowMaterialPicker(false)
                await handleOpenEpisodeAssets(selectedMaterialIds)
              }}
              className="studio-btn-primary text-xs"
            >
              {openingAssetsDir ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <FolderOpen className="h-3.5 w-3.5" />
              )}
              确定并打开本集资产图
            </button>
          </div>
        </div>
      }
    >
      <div className="space-y-3">
        <div className="relative">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
          <input
            type="text"
            value={materialPickerSearch}
            onChange={(e) => setMaterialPickerSearch(e.target.value)}
            placeholder="搜索截帧或站位图名称..."
            className="studio-input pl-8 text-xs"
          />
        </div>

        {filteredPickerMaterials.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-12 text-center text-xs text-[var(--text-muted)] space-y-2">
            <ImageIcon className="h-8 w-8 opacity-40" />
            <div>{sortedMaterialAssets.length === 0 ? '全剧暂无截帧/站位参考图' : '没有匹配的截帧'}</div>
          </div>
        ) : (
          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 max-h-[54vh] overflow-y-auto pr-1">
            {filteredPickerMaterials.map((m, idx) => {
              const checked = selectedMaterialIds.includes(m.id)
              const isNewest = idx === 0 && !materialPickerSearch.trim()
              const epTags = (m.episode_tags || []).filter((n) => Number.isFinite(n))
              return (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => toggleMaterialSelection(m.id)}
                  className={`group relative flex flex-col overflow-hidden rounded-2xl border text-left transition cursor-pointer ${
                    checked
                      ? 'border-[var(--accent)] bg-[var(--accent-soft)]/50 ring-2 ring-[var(--accent)]/40'
                      : 'border-[var(--hairline)] bg-[var(--bg-subtle)]/50 hover:border-[var(--accent)]/45 hover:bg-[var(--bg-hover)]/45'
                  }`}
                >
                  <div
                    className="relative flex h-36 w-full items-center justify-center overflow-hidden"
                    style={{ backgroundColor: 'var(--bg-media)' }}
                  >
                    {m.image_url && (
                      <img
                        src={m.image_url}
                        alt={m.name}
                        className="h-full w-full object-contain"
                      />
                    )}
                    <div className="absolute left-1.5 top-1.5 flex items-center gap-1">
                      {isNewest && (
                        <span className="rounded-md bg-emerald-600/90 px-1.5 py-0.5 text-[9.5px] font-semibold text-white shadow-sm">
                          最新
                        </span>
                      )}
                      {epTags.length > 0 && (
                        <span className="rounded-md bg-black/65 px-1.5 py-0.5 text-[9.5px] font-medium text-white">
                          第{epTags[0]}集
                        </span>
                      )}
                    </div>
                    <span
                      className={`absolute right-1.5 top-1.5 flex h-5 w-5 items-center justify-center rounded-full border transition ${
                        checked
                          ? 'border-[var(--accent)] bg-[var(--accent)] text-white shadow-sm'
                          : 'border-white/70 bg-black/45 text-transparent group-hover:border-white'
                      }`}
                    >
                      <Check className="h-3 w-3 stroke-[2.8]" />
                    </span>
                  </div>
                  <div className="px-2.5 py-2">
                    <div
                      className="truncate text-[11px] font-medium text-[var(--text-primary)]"
                      title={m.name}
                    >
                      {m.name}
                    </div>
                  </div>
                </button>
              )
            })}
          </div>
        )}
      </div>
    </Modal>
    </>
  )
}
