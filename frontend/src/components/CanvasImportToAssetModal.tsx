import { Check, Loader2, RefreshCw, Upload } from 'lucide-react'
import React, { useEffect, useState } from 'react'
import { api } from '../api/client'
import type { Asset } from '../types'
import { Modal } from './OverlayPrimitives'

interface CanvasImportToAssetModalProps {
  open: boolean
  onClose: () => void
  projectId: string
  mediaUrl: string
  mediaPath?: string | null
  defaultName: string
  defaultCategory?: 'character' | 'scene' | 'prop' | 'material'
  defaultEpisodeNumber?: number
  defaultPrompt?: string | null
  existingAssets?: Asset[]
  onImported: (asset: Asset, mode: 'replace' | 'create') => Promise<void> | void
  onNotify?: (msg: string, type?: 'success' | 'error' | 'info') => void
}

const CATS: Array<{ key: 'character' | 'scene' | 'prop' | 'material'; label: string }> = [
  { key: 'character', label: '人物' },
  { key: 'scene', label: '场景' },
  { key: 'prop', label: '道具' },
  { key: 'material', label: '截帧 / 参考' },
]

export function CanvasImportToAssetModal({
  open,
  onClose,
  projectId,
  mediaUrl,
  mediaPath,
  defaultName,
  defaultCategory = 'material',
  defaultEpisodeNumber,
  defaultPrompt,
  existingAssets = [],
  onImported,
  onNotify,
}: CanvasImportToAssetModalProps) {
  const [mode, setMode] = useState<'create' | 'replace'>('create')
  const [category, setCategory] = useState<'character' | 'scene' | 'prop' | 'material'>(
    defaultCategory,
  )
  const [name, setName] = useState(defaultName)
  const [targetAssetId, setTargetAssetId] = useState('')
  const [search, setSearch] = useState('')
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (!open) return
    setMode('create')
    setCategory(defaultCategory)
    setName(defaultName)
    setTargetAssetId('')
    setSearch('')
  }, [open, defaultName, defaultCategory])

  const replaceableAssets = existingAssets.filter(
    (a) =>
      a.category !== 'audio' &&
      (a.category as string) !== '__draft__' &&
      (!search.trim() || a.name.toLowerCase().includes(search.trim().toLowerCase())),
  )

  const handleSubmit = async () => {
    if (saving) return
    if (mode === 'replace' && !targetAssetId) {
      onNotify?.('请先选择要替换的目标资产', 'info')
      return
    }
    setSaving(true)
    try {
      const res = await api.importCanvasMediaToAsset({
        project_id: projectId,
        media_url: mediaUrl,
        media_path: mediaPath || undefined,
        mode,
        target_asset_id: mode === 'replace' ? targetAssetId : undefined,
        category,
        name: name.trim() || defaultName || '画布素材',
        episode_tags: defaultEpisodeNumber ? [defaultEpisodeNumber] : [],
        prompt: defaultPrompt || undefined,
      })
      await onImported(res.asset, mode)
      onNotify?.(
        mode === 'replace'
          ? `已无损替换「${res.asset.name}」原图（旧图已保留至历史版本）`
          : `已无损入库为新资产「${res.asset.name}」`,
        'success',
      )
      onClose()
    } catch (e: any) {
      onNotify?.(e?.message || '无损导入资产失败', 'error')
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal open={open} onClose={onClose} title="从画布无损导入到项目资产" maxWidthClass="max-w-lg">
      <div className="space-y-4">
        {/* Preview Row */}
        <div className="flex items-center gap-3 rounded-2xl border border-[var(--hairline)] bg-[var(--bg-subtle)] p-2.5">
          <div className="h-16 w-16 shrink-0 overflow-hidden rounded-xl bg-[var(--bg-media)]">
            {mediaUrl && (
              <img src={mediaUrl} alt={defaultName} className="h-full w-full object-cover" />
            )}
          </div>
          <div className="min-w-0 flex-1">
            <div className="truncate text-xs font-semibold text-[var(--text-primary)]">
              {defaultName}
            </div>
            <div className="mt-1 text-[11px] text-[var(--text-muted)]">
              后端直接拷贝原始无损文件，0 压缩，自动保留原图历史版本
            </div>
          </div>
        </div>

        {/* Mode Switcher */}
        <div className="grid grid-cols-2 gap-1.5 rounded-xl bg-[var(--bg-subtle)] p-1 text-xs">
          <button
            type="button"
            onClick={() => setMode('create')}
            className={`inline-flex items-center justify-center gap-1.5 rounded-lg py-1.5 font-medium transition cursor-pointer ${
              mode === 'create'
                ? 'bg-[var(--bg-surface)] text-[var(--accent-text)] shadow-sm'
                : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
            }`}
          >
            <Upload className="h-3.5 w-3.5" /> 新增为新资产
          </button>
          <button
            type="button"
            onClick={() => setMode('replace')}
            className={`inline-flex items-center justify-center gap-1.5 rounded-lg py-1.5 font-medium transition cursor-pointer ${
              mode === 'replace'
                ? 'bg-[var(--bg-surface)] text-[var(--accent-text)] shadow-sm'
                : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
            }`}
          >
            <RefreshCw className="h-3.5 w-3.5" /> 替换已有资产图
          </button>
        </div>

        {mode === 'create' ? (
          <div className="space-y-3">
            <div>
              <label className="mb-1.5 block text-xs font-medium text-[var(--text-secondary)]">
                目标分类{defaultEpisodeNumber ? `（自动归入第 ${defaultEpisodeNumber} 集）` : ''}
              </label>
              <div className="grid grid-cols-4 gap-1.5">
                {CATS.map((c) => (
                  <button
                    key={c.key}
                    type="button"
                    onClick={() => setCategory(c.key)}
                    className={`rounded-xl py-1.5 text-xs font-medium transition cursor-pointer ${
                      category === c.key
                        ? 'bg-[var(--accent)] text-white shadow-sm'
                        : 'bg-[var(--bg-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    {c.label}
                  </button>
                ))}
              </div>
            </div>

            <div>
              <label className="mb-1.5 block text-xs font-medium text-[var(--text-secondary)]">
                资产名称
              </label>
              <input
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="输入资产名称…"
                className="studio-input text-xs"
              />
            </div>
          </div>
        ) : (
          <div className="space-y-2">
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="搜索要替换的已有资产名称…"
              className="studio-input py-1.5 text-xs"
            />
            <div className="max-h-52 overflow-y-auto space-y-1 rounded-xl border border-[var(--hairline)] p-1.5">
              {replaceableAssets.length === 0 ? (
                <div className="py-6 text-center text-xs text-[var(--text-muted)]">
                  没有匹配的已有资产
                </div>
              ) : (
                replaceableAssets.map((a) => {
                  const active = targetAssetId === a.id
                  return (
                    <button
                      key={a.id}
                      type="button"
                      onClick={() => setTargetAssetId(a.id)}
                      className={`flex w-full items-center gap-2.5 rounded-xl px-2 py-1.5 text-left text-xs transition cursor-pointer ${
                        active
                          ? 'bg-[var(--accent-soft)] text-[var(--accent-text)] ring-1 ring-[var(--accent)]/40'
                          : 'hover:bg-[var(--bg-hover)] text-[var(--text-primary)]'
                      }`}
                    >
                      <div className="h-8 w-8 shrink-0 overflow-hidden rounded-lg bg-[var(--bg-media)]">
                        {a.image_url && (
                          <img src={a.image_url} alt={a.name} className="h-full w-full object-cover" />
                        )}
                      </div>
                      <span className="truncate flex-1 font-medium">{a.name}</span>
                      {active && <Check className="h-3.5 w-3.5 shrink-0" />}
                    </button>
                  )
                })
              )}
            </div>
          </div>
        )}

        <div className="flex justify-end gap-2 pt-1">
          <button type="button" onClick={onClose} className="studio-btn text-xs px-4">
            取消
          </button>
          <button
            type="button"
            disabled={saving}
            onClick={handleSubmit}
            className="studio-btn-primary text-xs px-5 disabled:opacity-50"
          >
            {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}
            {mode === 'replace' ? '确认无损替换' : '确认无损入库'}
          </button>
        </div>
      </div>
    </Modal>
  )
}
