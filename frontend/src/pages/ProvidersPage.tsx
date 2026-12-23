import { CheckCircle2, Cpu, Edit3, PlugZap, Plus, Star, Trash2 } from 'lucide-react'
import React, { useState } from 'react'
import { api } from '../api/client'
import { AppLayout } from '../components/AppLayout'
import { Modal } from '../components/OverlayPrimitives'
import { useStudio } from '../context/StudioContext'
import type { CapabilityType, ModelProvider } from '../types'

const CAP_META: Record<
  CapabilityType,
  { label: string; desc: string; protocols: Array<{ value: string; label: string }> }
> = {
  llm: {
    label: '文本大模型',
    desc: '剧本排版优化、摘要解析、按《批量出图规则》提取资产与自动拆镜',
    protocols: [
      { value: 'gemini_cli', label: 'Google Gemini CLI 本地直连（Google 账号免费）' },
      { value: 'google_gemini', label: 'Google AI Studio 官方免费 Gemini API' },
      { value: 'openai_compatible', label: 'OpenAI 兼容协议 (DeepSeek/通义/豆包)' },
    ],
  },
  image: {
    label: '生图模型',
    desc: '角色四视图定妆、子形象换装、场景空镜与道具产品照',
    protocols: [
      { value: 'dingdang_image', label: '叮当共振 生图 API (api.lk888.ai · 实时单价)' },
      { value: 'manju_image', label: 'Manju 免费生图 API (manju.my)' },
      { value: 'zzai_image', label: 'ZZAI 异步生图 API (api.seedance.nz)' },
      { value: 'openai_image_compatible', label: 'OpenAI 兼容生图协议' },
      { value: 'custom_async_http', label: '自定义第三方异步生图 API' },
    ],
  },
  video: {
    label: '视频模型',
    desc: '全能多图与多音色参考出片（需要首尾帧参考时可在具体模型配置内切换）',
    protocols: [
      { value: 'dingdang_video', label: '叮当共振 视频 API (api.lk888.ai · Seedance/实时单价)' },
      { value: 'manju_video', label: 'Manju 视频 API (manju.my · Seedance / HappyWan)' },
      { value: 'onion_create', label: '洋葱创作 视频 API (ai.onioncreate.xyz)' },
      { value: 'custom_async_http', label: '其他自定义异步视频 API' },
    ],
  },
}

export function ProvidersPage() {
  const { providers, refreshProviders, notify, confirmDelete } = useStudio()
  const [activeCap, setActiveCap] = useState<CapabilityType>('video')
  const [editing, setEditing] = useState<ModelProvider | null>(null)
  const [showModal, setShowModal] = useState(false)
  const [testingId, setTestingId] = useState<string | null>(null)

  const [name, setName] = useState('')
  const [protocol, setProtocol] = useState('mock')
  const [baseUrl, setBaseUrl] = useState('')
  const [apiKey, setApiKey] = useState('')
  const [modelName, setModelName] = useState('')
  const [costLabel, setCostLabel] = useState('')
  const [isDefault, setIsDefault] = useState(false)
  const [isEnabled, setIsEnabled] = useState(true)
  const [resText, setResText] = useState('480P,720P,1080P')
  const [refMode, setRefMode] = useState<'multi_ref' | 'first_last_frame'>('multi_ref')

  const list = providers.filter((p) => p.capability === activeCap)

  const openNew = () => {
    setEditing(null)
    setName('')
    setProtocol(CAP_META[activeCap].protocols[0]?.value || 'custom_async_http')
    setBaseUrl(activeCap === 'video' ? 'https://ai.onioncreate.xyz' : '')
    setApiKey('')
    setModelName('')
    setCostLabel('按量计费')
    setIsDefault(false)
    setIsEnabled(true)
    setResText(activeCap === 'image' ? '1K,2K,4K' : '480P,720P,1080P')
    setRefMode('multi_ref')
    setShowModal(true)
  }

  const openEdit = (p: ModelProvider) => {
    setEditing(p)
    setName(p.name)
    setProtocol(p.protocol)
    setBaseUrl(p.base_url)
    setApiKey(p.api_key)
    setModelName(p.model_name)
    setCostLabel(p.cost_label)
    setIsDefault(p.is_default)
    setIsEnabled(p.is_enabled)
    const res = p.config?.resolutions
    setResText(Array.isArray(res) ? res.join(',') : '480P,720P,1080P')
    setRefMode(p.config?.reference_mode === 'first_last_frame' ? 'first_last_frame' : 'multi_ref')
    setShowModal(true)
  }

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!name.trim()) return
    const payload = {
      capability: activeCap,
      name: name.trim(),
      protocol,
      base_url: baseUrl.trim(),
      api_key: apiKey.trim(),
      model_name: modelName.trim(),
      cost_label: costLabel.trim() || '自定义',
      is_default: isDefault,
      is_enabled: isEnabled,
      config: {
        ...(editing?.config || {}),
        resolutions: resText
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
        ...(activeCap === 'video' ? { reference_mode: refMode } : {}),
      },
    }
    try {
      if (editing) {
        await api.updateProvider(editing.id, payload)
        notify('渠道已更新', 'success')
      } else {
        await api.createProvider(payload)
        notify('已新增模型渠道', 'success')
      }
      setShowModal(false)
      await refreshProviders()
    } catch (err: any) {
      notify(err.message, 'error')
    }
  }

  const handleTest = async (id: string) => {
    setTestingId(id)
    try {
      const res = await api.testProvider(id)
      notify(res.message, res.ok ? 'success' : 'error')
    } catch (e: any) {
      notify(e.message, 'error')
    } finally {
      setTestingId(null)
    }
  }

  const handleSetDefault = async (p: ModelProvider) => {
    await api.updateProvider(p.id, {
      capability: p.capability,
      name: p.name,
      protocol: p.protocol,
      base_url: p.base_url,
      api_key: p.api_key,
      model_name: p.model_name,
      is_enabled: true,
      is_default: true,
      cost_label: p.cost_label,
      config: p.config,
    })
    await refreshProviders()
    notify(`已设为默认：${p.name}`, 'success')
  }

  return (
    <AppLayout
      topRight={
        <button onClick={openNew} className="studio-btn-primary text-xs">
          <Plus className="h-3.5 w-3.5" /> 新增渠道
        </button>
      }
    >
      <div className="flex h-full overflow-hidden">
        {/* Left 4 Capability Tabs */}
        <aside className="w-60 shrink-0 border-r border-[var(--hairline)] bg-[var(--bg-surface)]/55 p-3 space-y-1.5">
          <div className="px-3 pb-1.5 text-[11px] font-medium text-[var(--text-muted)]">
            3 大 AI 能力槽位
          </div>
          {(Object.keys(CAP_META) as CapabilityType[]).map((cap) => {
            const count = providers.filter((p) => p.capability === cap).length
            return (
              <button
                key={cap}
                onClick={() => setActiveCap(cap)}
                className={`row-item flex w-full items-center justify-between px-3 py-2.5 text-left text-[13px] font-medium ${
                  activeCap === cap
                    ? 'bg-[var(--accent-soft)] text-[var(--accent-text)]'
                    : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                }`}
              >
                <span>{CAP_META[cap].label}</span>
                <span className="pill-badge">{count}</span>
              </button>
            )
          })}
        </aside>

        {/* Right Provider Pool — Full-Width Widescreen */}
        <div className="flex-1 overflow-y-auto px-6 py-5">
          <div className="space-y-5">
            <div>
              <h2 className="text-lg font-semibold text-[var(--text-primary)]">
                {CAP_META[activeCap].label}
              </h2>
              <p className="mt-0.5 text-xs text-[var(--text-secondary)]">
                {CAP_META[activeCap].desc}
              </p>
            </div>

            <div className="space-y-3">
              {list.map((p) => (
                <div
                  key={p.id}
                  className={`card-surface p-4 flex flex-col gap-3 md:flex-row md:items-center md:justify-between ${
                    p.is_default ? 'ring-1 ring-[var(--accent)]/40' : ''
                  }`}
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <Cpu className="h-4 w-4 shrink-0 text-[var(--accent)]" />
                      <span className="text-sm font-semibold text-[var(--text-primary)]">
                        {p.name}
                      </span>
                      {p.is_default && (
                        <span className="pill-badge pill-accent">
                          <Star className="h-2.5 w-2.5 fill-current" /> 默认
                        </span>
                      )}
                      <span className="pill-badge pill-success">{p.cost_label}</span>
                    </div>
                    <div className="truncate font-mono text-xs text-[var(--text-muted)]">
                      {p.model_name || '-'} · {p.base_url || '本地 Mock 引擎'} · Key:{' '}
                      {p.api_key ? '••••' + p.api_key.slice(-4) : '未填写'}
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      onClick={() => handleTest(p.id)}
                      disabled={testingId === p.id}
                      className="studio-btn text-xs py-1.5 px-2.5"
                    >
                      <PlugZap className="h-3.5 w-3.5 text-[var(--success)]" />
                      {testingId === p.id ? '检测中' : '测试'}
                    </button>
                    {!p.is_default && (
                      <button
                        onClick={() => handleSetDefault(p)}
                        className="studio-btn text-xs py-1.5 px-2.5"
                      >
                        <CheckCircle2 className="h-3.5 w-3.5" /> 设为默认
                      </button>
                    )}
                    <button
                      onClick={() => openEdit(p)}
                      className="studio-icon-btn"
                      title="编辑渠道"
                    >
                      <Edit3 className="h-4 w-4" />
                    </button>
                    <button
                      onClick={async () => {
                        const ok = await confirmDelete({
                          title: `删除模型渠道「${p.name}」？`,
                          message: '删除后该渠道配置与本地保存的 API Key 将被移除，且无法撤回。',
                          confirmLabel: '确认删除',
                        })
                        if (!ok) return
                        await api.deleteProvider(p.id)
                        await refreshProviders()
                        notify('已删除', 'info')
                      }}
                      className="studio-icon-btn hover:text-[var(--danger)]"
                      title="删除渠道"
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>

      <Modal
        open={showModal}
        onClose={() => setShowModal(false)}
        title={editing ? '编辑模型渠道' : `新增${CAP_META[activeCap].label}`}
        subtitle="密钥仅保存在本机 SQLite 数据库中"
        footer={
          <div className="flex w-full justify-end gap-2">
            <button
              type="button"
              onClick={() => setShowModal(false)}
              className="studio-btn text-xs"
            >
              取消
            </button>
            <button
              type="button"
              onClick={(e) => handleSave(e as any)}
              disabled={!name.trim()}
              className="studio-btn-primary text-xs px-4"
            >
              保存
            </button>
          </div>
        }
      >
        <div className="grid grid-cols-2 gap-3">
          <div className="col-span-2">
            <label className="mb-1 block text-xs text-[var(--text-secondary)]">渠道名称</label>
            <input
              className="studio-input"
              placeholder="例如：洋葱创作 · Seedance 抽卡"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </div>

          <div className="col-span-2">
            <label className="mb-1 block text-xs text-[var(--text-secondary)]">协议类型</label>
            <select
              className="studio-input text-xs"
              value={protocol}
              onChange={(e) => setProtocol(e.target.value)}
            >
              {CAP_META[activeCap].protocols.map((pr) => (
                <option key={pr.value} value={pr.value}>
                  {pr.label}
                </option>
              ))}
            </select>
          </div>

          <div className="col-span-2">
            <label className="mb-1 block text-xs text-[var(--text-secondary)]">Base URL</label>
            <input
              className="studio-input font-mono text-xs"
              placeholder="https://api.example.com/v1"
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
            />
          </div>

          <div className="col-span-2">
            <label className="mb-1 block text-xs text-[var(--text-secondary)]">API Key</label>
            <input
              type="password"
              className="studio-input font-mono text-xs"
              placeholder="sk-..."
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
            />
          </div>

          <div>
            <label className="mb-1 block text-xs text-[var(--text-secondary)]">模型 ID</label>
            <input
              className="studio-input font-mono text-xs"
              placeholder="deepseek-chat / kling-v2"
              value={modelName}
              onChange={(e) => setModelName(e.target.value)}
            />
          </div>

          <div>
            <label className="mb-1 block text-xs text-[var(--text-secondary)]">成本标签</label>
            <input
              className="studio-input text-xs"
              placeholder="约 ¥0.2/条"
              value={costLabel}
              onChange={(e) => setCostLabel(e.target.value)}
            />
          </div>

          {(activeCap === 'image' || activeCap === 'video') && (
            <div className="col-span-2">
              <label className="mb-1 block text-xs text-[var(--text-secondary)]">
                分辨率档位
              </label>
              <input
                className="studio-input text-xs"
                value={resText}
                onChange={(e) => setResText(e.target.value)}
              />
            </div>
          )}

          {activeCap === 'video' && (
            <div className="col-span-2">
              <label className="mb-1 block text-xs text-[var(--text-secondary)]">
                视频参考模式
              </label>
              <select
                className="studio-input text-xs"
                value={refMode}
                onChange={(e) => setRefMode(e.target.value as any)}
              >
                <option value="multi_ref">全能多图参考（默认推荐）</option>
                <option value="first_last_frame">首尾帧参考模式</option>
              </select>
            </div>
          )}

          <div className="col-span-2 flex items-center gap-5 pt-1 text-xs text-[var(--text-secondary)]">
            <label className="inline-flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={isEnabled}
                onChange={(e) => setIsEnabled(e.target.checked)}
                className="rounded accent-[var(--accent)]"
              />
              启用渠道
            </label>
            <label className="inline-flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={isDefault}
                onChange={(e) => setIsDefault(e.target.checked)}
                className="rounded accent-[var(--accent)]"
              />
              设为默认
            </label>
          </div>
        </div>
      </Modal>
    </AppLayout>
  )
}
