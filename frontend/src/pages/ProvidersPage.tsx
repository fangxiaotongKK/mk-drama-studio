import {
  CheckCircle2,
  Cpu,
  Edit3,
  ExternalLink,
  Gauge,
  Image as ImageIcon,
  Layers,
  Loader2,
  PlugZap,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Sparkles,
  Star,
  Trash2,
  Video,
} from 'lucide-react'
import React, { useEffect, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { api } from '../api/client'
import { AppLayout } from '../components/AppLayout'
import { ModelSelect } from '../components/ModelSelect'
import { Modal } from '../components/OverlayPrimitives'
import { useStudio } from '../context/StudioContext'
import type { CatalogModelItem, ModelProvider, TaskConcurrencyConfig } from '../types'

type VisibleCapability = 'image' | 'video'
type SettingsTab = VisibleCapability | 'hd_enhance' | 'concurrency'

const DEFAULT_HD_PROMPT =
  '提高图1的分辨率和清晰度，并重新生成，注意要保持整个场景的光影、光照、色调、氛围、配色等都不变，人物穿着长相也不变。'

const HD_RATIO_OPTIONS: Array<{ value: string; label: string }> = [
  { value: 'original', label: '原图比例（默认推荐）' },
  { value: '9:16', label: '9:16 竖屏' },
  { value: '16:9', label: '16:9 横屏' },
  { value: '1:1', label: '1:1 方图' },
  { value: '3:4', label: '3:4 竖图' },
  { value: '4:3', label: '4:3 横图' },
  { value: '21:9', label: '21:9 宽银幕' },
]

const HD_RES_OPTIONS = ['2K', '1.5K', '1K', '4K']

const PROTOCOL_WEBSITE_URLS: Record<string, string> = {
  dingdang_image: 'https://dd.lk888.ai/',
  dingdang_video: 'https://dd.lk888.ai/',
  wlzai_image: 'https://wlzai.top/',
  dapengyou_banana: 'https://api.dapengyouai.me/',
  dapengyou_banana3: 'https://api.dapengyouai.me/',
  dapengyou_image: 'https://api.dapengyouai.me/',
  dapengyou_native: 'https://api.dapengyouai.me/',
  aicreate_image: 'https://aicreate.site:9000/home.html',
  manju_image: 'https://manju.my/',
  manju_video: 'https://manju.my/',
  zzai_image: 'https://api.seedance.nz/',
  onion_create: 'https://ai.onioncreate.xyz/',
}

function resolveProviderWebsiteUrl(p: Pick<ModelProvider, 'protocol' | 'base_url' | 'config'>): string {
  const custom = typeof p.config?.website_url === 'string' ? p.config.website_url.trim() : ''
  if (custom) {
    return /^https?:\/\//i.test(custom) ? custom : `https://${custom}`
  }
  if (PROTOCOL_WEBSITE_URLS[p.protocol]) {
    return PROTOCOL_WEBSITE_URLS[p.protocol]
  }
  const rawBase = (p.base_url || '').trim()
  if (rawBase) {
    try {
      const normalized = /^https?:\/\//i.test(rawBase) ? rawBase : `https://${rawBase}`
      return new URL(normalized).origin + '/'
    } catch {
      return ''
    }
  }
  return ''
}

const CAP_META: Record<
  VisibleCapability,
  { label: string; desc: string; protocols: Array<{ value: string; label: string }> }
> = {
  image: {
    label: '生图模型',
    desc: '角色六视图定妆、子形象换装、场景空镜与道具产品照',
    protocols: [
      { value: 'dingdang_image', label: '叮当共振 生图 API (api.lk888.ai · 实时单价)' },
      { value: 'wlzai_image', label: '微粒子AI 生图 API (wlzai.top · 实时单价)' },
      { value: 'dapengyou_banana', label: '大朋友AI · Banana 2/2.1/Pro (api.dapengyouai.me · Gemini原生)' },
      { value: 'dapengyou_banana3', label: '大朋友AI · Banana 3 按次 (api.dapengyouai.me · 8K/Gemini原生)' },
      { value: 'dapengyou_image', label: '大朋友AI · 普通 Image 4K (api.dapengyouai.me · $0.003/张)' },
      { value: 'dapengyou_native', label: '大朋友AI · 原生 Image 2.5/6 (api.dapengyouai.me · 原生通道)' },
      { value: 'aicreate_image', label: 'aicreate 生图 API (aicreate.site:9000 · 实时积分单价)' },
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
  const [searchParams, setSearchParams] = useSearchParams()
  const initialTabParam = searchParams.get('tab')
  const [activeTab, setActiveTab] = useState<SettingsTab>(
    initialTabParam === 'video' || initialTabParam === 'hd_enhance' || initialTabParam === 'concurrency'
      ? initialTabParam
      : 'image',
  )
  const activeCap: VisibleCapability = activeTab === 'video' ? 'video' : 'image'
  const [editing, setEditing] = useState<ModelProvider | null>(null)
  const [showModal, setShowModal] = useState(false)
  const [testingId, setTestingId] = useState<string | null>(null)
  const [togglingId, setTogglingId] = useState<string | null>(null)

  // Task queue concurrency state (independent image / video / other pools)
  const [concConfig, setConcConfig] = useState<TaskConcurrencyConfig | null>(null)
  const [concLoading, setConcLoading] = useState(false)
  const [concSaving, setConcSaving] = useState(false)
  const [concImage, setConcImage] = useState(10)
  const [concVideo, setConcVideo] = useState(10)
  const [concOther, setConcOther] = useState(6)

  const loadConcurrency = async (silent = false) => {
    if (!silent) setConcLoading(true)
    try {
      const cfg = await api.getTaskConcurrency()
      setConcConfig(cfg)
      setConcImage(cfg.image)
      setConcVideo(cfg.video)
      setConcOther(cfg.other)
    } catch {
      // ignore on older server
    } finally {
      if (!silent) setConcLoading(false)
    }
  }

  useEffect(() => {
    const tabParam = searchParams.get('tab')
    if (
      tabParam === 'image' ||
      tabParam === 'video' ||
      tabParam === 'hd_enhance' ||
      tabParam === 'concurrency'
    ) {
      setActiveTab(tabParam)
    }
  }, [searchParams])

  useEffect(() => {
    void loadConcurrency(false)
  }, [])

  useEffect(() => {
    if (activeTab !== 'concurrency') return
    void loadConcurrency(true)
    const timer = window.setInterval(() => {
      void loadConcurrency(true)
    }, 3000)
    return () => window.clearInterval(timer)
  }, [activeTab])

  const handleSaveConcurrency = async () => {
    setConcSaving(true)
    try {
      const saved = await api.saveTaskConcurrency({
        image: concImage,
        video: concVideo,
        other: concOther,
      })
      setConcConfig(saved)
      setConcImage(saved.image)
      setConcVideo(saved.video)
      setConcOther(saved.other)
      notify(`并发设置已保存并立即生效（生图 ${saved.image} / 视频 ${saved.video} / 其他 ${saved.other}）`, 'success')
    } catch (e: any) {
      notify(e?.message || '保存并发设置失败', 'error')
    } finally {
      setConcSaving(false)
    }
  }

  const selectTab = (tab: SettingsTab) => {
    setActiveTab(tab)
    if (searchParams.get('tab')) {
      setSearchParams(tab === 'image' ? {} : { tab }, { replace: true })
    }
  }

  // HD Enhance configuration state
  const [imageCatalog, setImageCatalog] = useState<CatalogModelItem[]>([])
  const [hdLoading, setHdLoading] = useState(false)
  const [hdSaving, setHdSaving] = useState(false)
  const [hdPrimaryKey, setHdPrimaryKey] = useState('')
  const [hdFallbackKey, setHdFallbackKey] = useState('')
  const [hdRatio, setHdRatio] = useState('original')
  const [hdResolution, setHdResolution] = useState('2K')
  const [hdPrompt, setHdPrompt] = useState(DEFAULT_HD_PROMPT)
  const [hdDefaultPrompt, setHdDefaultPrompt] = useState(DEFAULT_HD_PROMPT)

  useEffect(() => {
    let active = true
    setHdLoading(true)
    Promise.all([api.listModelCatalog('image'), api.getHDEnhanceConfig()])
      .then(([cat, cfg]) => {
        if (!active) return
        setImageCatalog(cat || [])
        setHdPrimaryKey(cfg.primary_model_key || '')
        setHdFallbackKey(cfg.use_fallback === false ? '' : cfg.fallback_model_key || '')
        setHdRatio(cfg.ratio || 'original')
        setHdResolution(cfg.resolution || '2K')
        setHdPrompt(cfg.prompt || DEFAULT_HD_PROMPT)
        setHdDefaultPrompt(cfg.default_prompt || DEFAULT_HD_PROMPT)
      })
      .catch(() => {})
      .finally(() => {
        if (active) setHdLoading(false)
      })
    return () => {
      active = false
    }
  }, [providers])

  const handleSaveHdConfig = async () => {
    setHdSaving(true)
    try {
      const saved = await api.saveHDEnhanceConfig({
        primary_model_key: hdPrimaryKey,
        fallback_model_key: hdFallbackKey,
        use_fallback: Boolean(hdFallbackKey),
        ratio: hdRatio || 'original',
        resolution: hdResolution || '2K',
        prompt: hdPrompt.trim() || hdDefaultPrompt,
      })
      setHdPrimaryKey(saved.primary_model_key || '')
      setHdFallbackKey(saved.use_fallback === false ? '' : saved.fallback_model_key || '')
      setHdRatio(saved.ratio || 'original')
      setHdResolution(saved.resolution || '2K')
      setHdPrompt(saved.prompt || hdDefaultPrompt)
      notify('高清增强配置已保存', 'success')
    } catch (e: any) {
      notify(e?.message || '保存高清增强配置失败', 'error')
    } finally {
      setHdSaving(false)
    }
  }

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
  const [websiteUrl, setWebsiteUrl] = useState('')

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
    setWebsiteUrl('')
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
    setWebsiteUrl(typeof p.config?.website_url === 'string' ? p.config.website_url : '')
    setShowModal(true)
  }

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!name.trim()) return
    const nextConfig: Record<string, any> = {
      ...(editing?.config || {}),
      resolutions: resText
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
      ...(activeCap === 'video' ? { reference_mode: refMode } : {}),
    }
    if (websiteUrl.trim()) {
      nextConfig.website_url = websiteUrl.trim()
    } else {
      delete nextConfig.website_url
    }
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
      config: nextConfig,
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

  const handleToggleEnabled = async (p: ModelProvider) => {
    if (togglingId === p.id) return
    const nextEnabled = !p.is_enabled
    setTogglingId(p.id)
    try {
      await api.updateProvider(p.id, {
        capability: p.capability,
        name: p.name,
        protocol: p.protocol,
        base_url: p.base_url,
        api_key: p.api_key,
        model_name: p.model_name,
        is_enabled: nextEnabled,
        is_default: nextEnabled ? p.is_default : false,
        cost_label: p.cost_label,
        config: p.config,
      })
      await refreshProviders()
      notify(
        nextEnabled
          ? `已启用：${p.name}`
          : `已停用：${p.name}（该渠道模型将从下拉列表隐藏）`,
        nextEnabled ? 'success' : 'info',
      )
    } catch (e: any) {
      notify(e?.message || '切换渠道状态失败', 'error')
    } finally {
      setTogglingId(null)
    }
  }

  return (
    <AppLayout
      topRight={
        activeTab === 'hd_enhance' ? (
          <button
            onClick={handleSaveHdConfig}
            disabled={hdSaving}
            className="studio-btn-primary text-xs"
          >
            {hdSaving ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Save className="h-3.5 w-3.5" />
            )}
            保存高清增强配置
          </button>
        ) : activeTab === 'concurrency' ? (
          <button
            onClick={handleSaveConcurrency}
            disabled={concSaving || concLoading}
            className="studio-btn-primary text-xs"
          >
            {concSaving ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Save className="h-3.5 w-3.5" />
            )}
            保存并立即生效
          </button>
        ) : (
          <button onClick={openNew} className="studio-btn-primary text-xs">
            <Plus className="h-3.5 w-3.5" /> 新增渠道
          </button>
        )
      }
    >
      <div className="flex h-full overflow-hidden">
        {/* Left Navigation: AI Model Channels + HD Enhance & Concurrency Settings */}
        <aside className="w-60 shrink-0 border-r border-[var(--hairline)] bg-[var(--bg-surface)]/55 p-3 space-y-1.5">
          <div className="px-3 pb-1 text-[11px] font-medium text-[var(--text-muted)]">
            模型与 API 渠道
          </div>
          {(Object.keys(CAP_META) as VisibleCapability[]).map((cap) => {
            const capRows = providers.filter((p) => p.capability === cap)
            const totalCount = capRows.length
            const enabledCount = capRows.filter((p) => p.is_enabled).length
            return (
              <button
                key={cap}
                onClick={() => selectTab(cap)}
                className={`row-item flex w-full items-center justify-between px-3 py-2.5 text-left text-[13px] font-medium ${
                  activeTab === cap
                    ? 'bg-[var(--accent-soft)] text-[var(--accent-text)]'
                    : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                }`}
              >
                <span>{CAP_META[cap].label}</span>
                <span
                  className="pill-badge"
                  title={`已启用 ${enabledCount} / 共 ${totalCount} 个渠道`}
                >
                  {enabledCount < totalCount ? `${enabledCount}/${totalCount}` : totalCount}
                </span>
              </button>
            )
          })}

          <div className="px-3 pt-3 pb-1 text-[11px] font-medium text-[var(--text-muted)]">
            增强与处理参数
          </div>
          <button
            onClick={() => selectTab('hd_enhance')}
            className={`row-item flex w-full items-center justify-between px-3 py-2.5 text-left text-[13px] font-medium ${
              activeTab === 'hd_enhance'
                ? 'bg-[var(--accent-soft)] text-[var(--accent-text)]'
                : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
            }`}
          >
            <span className="inline-flex items-center gap-1.5">
              <Sparkles className="h-3.5 w-3.5" /> 高清增强
            </span>
            <span className="pill-badge pill-accent">AI</span>
          </button>

          <button
            onClick={() => selectTab('concurrency')}
            className={`row-item flex w-full items-center justify-between px-3 py-2.5 text-left text-[13px] font-medium ${
              activeTab === 'concurrency'
                ? 'bg-[var(--accent-soft)] text-[var(--accent-text)]'
                : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
            }`}
          >
            <span className="inline-flex items-center gap-1.5">
              <Gauge className="h-3.5 w-3.5" /> 并发控制
            </span>
            <span
              className="pill-badge"
              title={`当前并发上限：生图 ${concImage} · 视频 ${concVideo}`}
            >
              {concImage}/{concVideo}
            </span>
          </button>
        </aside>

        {/* Right Panel: Either HD Enhance Settings OR Provider Pool */}
        <div className="flex-1 overflow-y-auto px-6 py-5">
          {activeTab === 'hd_enhance' ? (
            <div className="max-w-3xl space-y-5">
              <div>
                <h2 className="text-lg font-semibold text-[var(--text-primary)] flex items-center gap-2">
                  <Sparkles className="h-5 w-5 text-[var(--accent)]" /> 高清增强配置
                </h2>
                <p className="mt-1 text-xs text-[var(--text-secondary)]">
                  用于「截帧自动标人」中点击「高清增强」时，自动将无标签原图提交给生图模型进行高清重绘，高清完成后自动重新识别人物并贴标签。
                </p>
              </div>

              {hdLoading ? (
                <div className="card-surface p-8 flex items-center justify-center gap-2 text-xs text-[var(--text-muted)]">
                  <Loader2 className="h-4 w-4 animate-spin text-[var(--accent)]" /> 正在加载高清增强配置…
                </div>
              ) : (
                <div className="card-surface p-5 space-y-5">
                  <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                    <div>
                      <label className="mb-1.5 block text-xs font-semibold text-[var(--text-primary)]">
                        默认生图模型
                      </label>
                      <ModelSelect
                        capability="image"
                        models={imageCatalog}
                        value={hdPrimaryKey}
                        placeholder="请先在「生图模型」配置可用渠道"
                        onChange={(nextKey) => setHdPrimaryKey(nextKey)}
                      />
                      <p className="mt-1 text-[11px] text-[var(--text-muted)]">
                        优先使用该模型执行高清重绘（默认：即梦 5.5 叮当·10图参考）
                      </p>
                    </div>

                    <div>
                      <label className="mb-1.5 block text-xs font-semibold text-[var(--text-primary)]">
                        备选生图模型（默认失败时自动切换）
                      </label>
                      <ModelSelect
                        capability="image"
                        models={imageCatalog}
                        value={hdFallbackKey}
                        emptyOptionLabel="不使用备选模型"
                        onChange={(nextKey) => setHdFallbackKey(nextKey)}
                      />
                      <p className="mt-1 text-[11px] text-[var(--text-muted)]">
                        默认模型报错、限流或超时时自动启用备选（默认：Seedream 5.5）
                      </p>
                    </div>

                    <div>
                      <label className="mb-1.5 block text-xs font-semibold text-[var(--text-primary)]">
                        输出画幅比例
                      </label>
                      <select
                        className="studio-input text-xs"
                        value={hdRatio}
                        onChange={(e) => setHdRatio(e.target.value)}
                      >
                        {HD_RATIO_OPTIONS.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div>
                      <label className="mb-1.5 block text-xs font-semibold text-[var(--text-primary)]">
                        输出分辨率
                      </label>
                      <select
                        className="studio-input text-xs"
                        value={hdResolution}
                        onChange={(e) => setHdResolution(e.target.value)}
                      >
                        {HD_RES_OPTIONS.map((res) => (
                          <option key={res} value={res}>
                            {res}
                            {res === '2K' ? '（默认推荐）' : ''}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>

                  <div>
                    <div className="mb-1.5 flex items-center justify-between">
                      <label className="text-xs font-semibold text-[var(--text-primary)]">
                        高清增强提示词
                      </label>
                      <button
                        type="button"
                        onClick={() => setHdPrompt(hdDefaultPrompt)}
                        className="inline-flex items-center gap-1 rounded-lg px-2 py-0.5 text-[11px] font-medium text-[var(--accent-text)] hover:bg-[var(--accent-soft)] cursor-pointer transition"
                      >
                        <RotateCcw className="h-3 w-3" /> 恢复默认提示词
                      </button>
                    </div>
                    <textarea
                      rows={4}
                      className="studio-input text-xs leading-relaxed"
                      value={hdPrompt}
                      onChange={(e) => setHdPrompt(e.target.value)}
                      placeholder={hdDefaultPrompt}
                    />
                    <p className="mt-1 text-[11px] text-[var(--text-muted)]">
                      提示：系统会自动提交不含人物姓名标签的纯净原图作为「图1」，生成高清图后再自动重新识别人物贴标签。
                    </p>
                  </div>

                  <div className="flex items-center justify-end gap-2 border-t border-[var(--hairline)] pt-4">
                    <button
                      type="button"
                      onClick={() => {
                        setHdRatio('original')
                        setHdResolution('2K')
                        setHdPrompt(hdDefaultPrompt)
                      }}
                      className="studio-btn text-xs"
                    >
                      重置参数
                    </button>
                    <button
                      type="button"
                      disabled={hdSaving}
                      onClick={handleSaveHdConfig}
                      className="studio-btn-primary text-xs px-5"
                    >
                      {hdSaving ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Save className="h-3.5 w-3.5" />
                      )}
                      保存高清增强配置
                    </button>
                  </div>
                </div>
              )}
            </div>
          ) : activeTab === 'concurrency' ? (
            <div className="max-w-3xl space-y-5">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <h2 className="text-lg font-semibold text-[var(--text-primary)] flex items-center gap-2">
                    <Gauge className="h-5 w-5 text-[var(--accent)]" /> 任务并发控制
                  </h2>
                  <p className="mt-1 text-xs text-[var(--text-secondary)]">
                    生图、生视频与其他任务使用各自独立的并发通道，互不排队阻塞。修改后点击「保存并立即生效」即可实时调整，无需重启工坊。
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => void loadConcurrency(false)}
                  className="studio-btn shrink-0 px-2.5 py-1.5 text-xs"
                  title="刷新实时运行状态"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${concLoading ? 'animate-spin' : ''}`} /> 刷新状态
                </button>
              </div>

              {/* Live Pool Status Summary */}
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div className="card-surface p-3.5 flex items-center justify-between">
                  <div className="space-y-0.5">
                    <div className="flex items-center gap-1.5 text-xs font-medium text-[var(--text-secondary)]">
                      <ImageIcon className="h-3.5 w-3.5 text-[var(--accent)]" /> 生图通道
                    </div>
                    <div className="text-[11px] text-[var(--text-muted)]">
                      运行 {concConfig?.active?.image ?? 0} · 排队 {concConfig?.queued?.image ?? 0}
                    </div>
                  </div>
                  <div className="text-lg font-bold tabular-nums text-[var(--text-primary)]">
                    {concConfig?.active?.image ?? 0}
                    <span className="text-xs font-normal text-[var(--text-muted)]">
                      /{concConfig?.image ?? concImage}
                    </span>
                  </div>
                </div>

                <div className="card-surface p-3.5 flex items-center justify-between">
                  <div className="space-y-0.5">
                    <div className="flex items-center gap-1.5 text-xs font-medium text-[var(--text-secondary)]">
                      <Video className="h-3.5 w-3.5 text-emerald-500" /> 视频通道
                    </div>
                    <div className="text-[11px] text-[var(--text-muted)]">
                      运行 {concConfig?.active?.video ?? 0} · 排队 {concConfig?.queued?.video ?? 0}
                    </div>
                  </div>
                  <div className="text-lg font-bold tabular-nums text-[var(--text-primary)]">
                    {concConfig?.active?.video ?? 0}
                    <span className="text-xs font-normal text-[var(--text-muted)]">
                      /{concConfig?.video ?? concVideo}
                    </span>
                  </div>
                </div>

                <div className="card-surface p-3.5 flex items-center justify-between">
                  <div className="space-y-0.5">
                    <div className="flex items-center gap-1.5 text-xs font-medium text-[var(--text-secondary)]">
                      <Layers className="h-3.5 w-3.5 text-amber-500" /> 其他通道
                    </div>
                    <div className="text-[11px] text-[var(--text-muted)]">
                      运行 {concConfig?.active?.other ?? 0} · 排队 {concConfig?.queued?.other ?? 0}
                    </div>
                  </div>
                  <div className="text-lg font-bold tabular-nums text-[var(--text-primary)]">
                    {concConfig?.active?.other ?? 0}
                    <span className="text-xs font-normal text-[var(--text-muted)]">
                      /{concConfig?.other ?? concOther}
                    </span>
                  </div>
                </div>
              </div>

              {/* Adjustable Sliders & Quick Presets */}
              <div className="card-surface p-5 space-y-6">
                {[
                  {
                    key: 'image' as const,
                    title: '生图并发上限',
                    desc: '包含：画布生图、资产库生图、分镜首帧图、高清增强（与视频通道完全隔离，不会再被视频生成堵住）',
                    value: concImage,
                    setValue: setConcImage,
                    min: concConfig?.limits?.image?.[0] ?? 1,
                    max: concConfig?.limits?.image?.[1] ?? 30,
                    presets: [3, 5, 10, 15, 20, 30],
                    icon: <ImageIcon className="h-4 w-4 text-[var(--accent)]" />,
                  },
                  {
                    key: 'video' as const,
                    title: '视频并发上限',
                    desc: '包含：分集视频生成、画布视频生成、定时批量视频任务（请结合渠道账号的并发限额合理设置）',
                    value: concVideo,
                    setValue: setConcVideo,
                    min: concConfig?.limits?.video?.[0] ?? 1,
                    max: concConfig?.limits?.video?.[1] ?? 30,
                    presets: [3, 5, 10, 15, 20, 30],
                    icon: <Video className="h-4 w-4 text-emerald-500" />,
                  },
                  {
                    key: 'other' as const,
                    title: '其他任务并发上限',
                    desc: '包含：剧本拆镜、提取资产、配音合成、大纲解析等辅助任务',
                    value: concOther,
                    setValue: setConcOther,
                    min: concConfig?.limits?.other?.[0] ?? 1,
                    max: concConfig?.limits?.other?.[1] ?? 20,
                    presets: [2, 4, 6, 10, 15, 20],
                    icon: <Layers className="h-4 w-4 text-amber-500" />,
                  },
                ].map((item) => (
                  <div
                    key={item.key}
                    className="space-y-2.5 border-b border-[var(--hairline)] pb-5 last:border-b-0 last:pb-0"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <div className="flex items-center gap-1.5 text-sm font-semibold text-[var(--text-primary)]">
                          {item.icon}
                          <span>{item.title}</span>
                        </div>
                        <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">{item.desc}</p>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <input
                          type="number"
                          min={item.min}
                          max={item.max}
                          value={item.value}
                          onChange={(e) => {
                            const n = Number(e.target.value)
                            if (Number.isFinite(n)) {
                              item.setValue(Math.max(item.min, Math.min(item.max, Math.round(n))))
                            }
                          }}
                          className="studio-input w-20 text-center text-sm font-bold tabular-nums"
                        />
                        <span className="text-xs text-[var(--text-muted)]">个同时</span>
                      </div>
                    </div>

                    <div className="flex items-center gap-3">
                      <span className="w-5 text-[11px] tabular-nums text-[var(--text-muted)]">
                        {item.min}
                      </span>
                      <input
                        type="range"
                        min={item.min}
                        max={item.max}
                        step={1}
                        value={item.value}
                        onChange={(e) => item.setValue(Number(e.target.value))}
                        className="flex-1 accent-[var(--accent)] cursor-pointer"
                      />
                      <span className="w-6 text-right text-[11px] tabular-nums text-[var(--text-muted)]">
                        {item.max}
                      </span>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-[11px] text-[var(--text-muted)]">快捷预设：</span>
                      {item.presets.map((p) => (
                        <button
                          key={p}
                          type="button"
                          onClick={() => item.setValue(p)}
                          className={`rounded-lg border px-2.5 py-0.5 text-[11px] font-medium tabular-nums transition cursor-pointer ${
                            item.value === p
                              ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent-text)]'
                              : 'border-[var(--hairline)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
                          }`}
                        >
                          {p}
                        </button>
                      ))}
                    </div>
                  </div>
                ))}

                <div className="flex items-center justify-between gap-2 border-t border-[var(--hairline)] pt-4">
                  <button
                    type="button"
                    onClick={() => {
                      setConcImage(concConfig?.defaults?.image ?? 10)
                      setConcVideo(concConfig?.defaults?.video ?? 10)
                      setConcOther(concConfig?.defaults?.other ?? 6)
                    }}
                    className="studio-btn text-xs"
                  >
                    <RotateCcw className="h-3.5 w-3.5" /> 恢复推荐默认 (10 / 10 / 6)
                  </button>
                  <button
                    type="button"
                    disabled={concSaving}
                    onClick={handleSaveConcurrency}
                    className="studio-btn-primary text-xs px-5"
                  >
                    {concSaving ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Save className="h-3.5 w-3.5" />
                    )}
                    保存并立即生效
                  </button>
                </div>
              </div>
            </div>
          ) : (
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
                  className={`card-surface p-4 flex flex-col gap-3 md:flex-row md:items-center md:justify-between transition-colors ${
                    p.is_enabled && p.is_default ? 'ring-1 ring-[var(--accent)]/40' : ''
                  }`}
                >
                  <div
                    className={`min-w-0 flex-1 space-y-1 transition-opacity ${
                      p.is_enabled ? '' : 'opacity-55'
                    }`}
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <Cpu
                        className={`h-4 w-4 shrink-0 ${
                          p.is_enabled ? 'text-[var(--accent)]' : 'text-[var(--text-muted)]'
                        }`}
                      />
                      <span className="text-sm font-semibold text-[var(--text-primary)]">
                        {p.name}
                      </span>
                      {!p.is_enabled && (
                        <span className="pill-badge bg-slate-200/80 text-slate-600 dark:bg-slate-700/80 dark:text-slate-300">
                          已停用
                        </span>
                      )}
                      {p.is_enabled && p.is_default && (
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

                  <div className="flex shrink-0 items-center gap-2">
                    <button
                      type="button"
                      role="switch"
                      aria-checked={p.is_enabled}
                      aria-label={p.is_enabled ? `停用 ${p.name}` : `启用 ${p.name}`}
                      disabled={togglingId === p.id}
                      onClick={() => handleToggleEnabled(p)}
                      title={
                        p.is_enabled
                          ? '点击停用该渠道（模型将从所有下拉列表隐藏）'
                          : '点击启用该渠道'
                      }
                      className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors cursor-pointer disabled:opacity-50 ${
                        p.is_enabled
                          ? 'border-transparent bg-[var(--accent)]'
                          : 'border-slate-400/70 bg-slate-300 hover:bg-slate-400/80 dark:border-slate-500 dark:bg-slate-600 dark:hover:bg-slate-500'
                      }`}
                    >
                      <span
                        className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow ring-1 ring-black/10 transition-transform ${
                          p.is_enabled ? 'translate-x-[18px]' : 'translate-x-[2px]'
                        }`}
                      />
                    </button>
                    {(() => {
                      const siteUrl = resolveProviderWebsiteUrl(p)
                      if (!siteUrl) return null
                      return (
                        <a
                          href={siteUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="studio-btn text-xs py-1.5 px-2.5"
                          title={`前往渠道官网充值 / 管理：${siteUrl}`}
                        >
                          <ExternalLink className="h-3.5 w-3.5 text-[var(--accent)]" />
                          官网充值
                        </a>
                      )
                    })()}
                    <button
                      onClick={() => handleTest(p.id)}
                      disabled={testingId === p.id}
                      className="studio-btn text-xs py-1.5 px-2.5"
                    >
                      <PlugZap className="h-3.5 w-3.5 text-[var(--success)]" />
                      {testingId === p.id ? '检测中' : '测试'}
                    </button>
                    {p.is_enabled && !p.is_default && (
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
          )}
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
              onChange={(e) => {
                const next = e.target.value
                setProtocol(next)
                if (!editing && next === 'wlzai_image') {
                  if (!name.trim()) setName('微粒子AI · 生图 API (wlzai.top)')
                  setBaseUrl('https://wlzai.top/v1')
                  setModelName('WLZ-Lite')
                  setCostLabel('微粒子AI 实时定价')
                  setResText('1K,2K,4K')
                } else if (!editing && next === 'dapengyou_banana') {
                  if (!name.trim()) setName('大朋友AI · Banana 2/2.1/Pro (api.dapengyouai.me)')
                  setBaseUrl('https://api.dapengyouai.me')
                  setModelName('gemini-nano-banana-2.1')
                  setCostLabel('大朋友AI 实时定价 ($0.05~$0.07/张)')
                  setResText('1K,2K,4K')
                } else if (!editing && next === 'dapengyou_banana3') {
                  if (!name.trim()) setName('大朋友AI · Banana 3 按次 (api.dapengyouai.me)')
                  setBaseUrl('https://api.dapengyouai.me')
                  setModelName('gemini-nano-banana-3')
                  setCostLabel('大朋友AI 实时定价 ($0.10/张)')
                  setResText('1K,2K,4K,8K')
                } else if (!editing && next === 'dapengyou_image') {
                  if (!name.trim()) setName('大朋友AI · 普通 Image 4K (api.dapengyouai.me)')
                  setBaseUrl('https://api.dapengyouai.me')
                  setModelName('gpt-image-2.6')
                  setCostLabel('大朋友AI 实时定价 ($0.003/张)')
                  setResText('1K,2K,4K')
                } else if (!editing && next === 'dapengyou_native') {
                  if (!name.trim()) setName('大朋友AI · 原生 Image 2.5/6 (api.dapengyouai.me)')
                  setBaseUrl('https://api.dapengyouai.me')
                  setModelName('gpt-image-2.6-flare')
                  setCostLabel('大朋友AI 实时定价 ($0.17~$0.40/张)')
                  setResText('1K,2K,4K')
                } else if (!editing && next === 'aicreate_image') {
                  if (!name.trim()) setName('aicreate · 生图 API (aicreate.site:9000)')
                  setBaseUrl('https://aicreate.site:9000')
                  setModelName('seedream-5.5')
                  setCostLabel('aicreate 实时积分定价')
                  setResText('1K,1.5K,2K,4K')
                }
              }}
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
            <label className="mb-1 block text-xs text-[var(--text-secondary)]">
              官网 / 充值链接（留空自动匹配默认官网）
            </label>
            <input
              className="studio-input font-mono text-xs"
              placeholder={
                resolveProviderWebsiteUrl({ protocol, base_url: baseUrl, config: {} }) ||
                'https://example.com/'
              }
              value={websiteUrl}
              onChange={(e) => setWebsiteUrl(e.target.value)}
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
              placeholder="tt-image-2.5 / seedance-2.5"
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
