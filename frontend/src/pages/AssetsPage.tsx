import {
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  Eye,
  History,
  ImagePlus,
  Layers,
  Loader2,
  Mic,
  Pencil,
  Plus,
  ScanFace,
  Search,
  Sparkles,
  Trash2,
  Upload,
  Volume2,
  Wand2,
  ZoomIn,
} from 'lucide-react'
import React, { useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { api } from '../api/client'
import { AppLayout } from '../components/AppLayout'
import { AssetImageEditorModal } from '../components/AssetImageEditorModal'
import { ImageLightboxModal } from '../components/ImageLightboxModal'
import { Modal } from '../components/OverlayPrimitives'
import {
  extractAssetIdsFromPrompt,
  RichPromptEditor,
  type RichPromptEditorHandle,
} from '../components/RichPromptEditor'
import { useStudio } from '../context/StudioContext'
import type { Asset, AssetVersion, CatalogModelItem, Episode, Project } from '../types'

type CategoryTab = 'character' | 'scene' | 'prop'

function getAssetEntityKey(asset: Pick<Asset, 'category' | 'name'>): string {
  const raw = (asset.name || '').trim()
  if (!raw) return ''
  if (asset.category === 'character') {
    const stripped = raw.replace(/^(?:人物|角色|群像)[_\-\s·]+/, '')
    const base = stripped.split(/[_\-·（(\s]/)[0]?.trim() || stripped
    return base.toLowerCase()
  }
  if (asset.category === 'scene') {
    let stripped = raw.replace(/^场景[_\-\s·]+/, '')
    stripped = stripped.replace(/^第[\d+\-,、~～]+集[_\-\s·]+/, '')
    const base = stripped.split(/[_\-·（(\s]/)[0]?.trim() || stripped
    return base.toLowerCase()
  }
  if (asset.category === 'prop') {
    let stripped = raw.replace(/^道具[_\-\s·]+/, '')
    stripped = stripped.replace(/^第[\d+\-,、~～]+集[_\-\s·]+/, '')
    const base = stripped.split(/[_\-·（(\s]/)[0]?.trim() || stripped
    return base.toLowerCase()
  }
  return raw.toLowerCase()
}

const WASH_PRESETS: Array<{ id: string; label: string; prompt: string }> = [
  {
    id: 'banana_char',
    label: '1. banana人物洗图',
    prompt:
      '高清化处理图中这个人物，提高分辨率，并让人物皮肤质感细腻真实，毛孔清晰可见，皮肤完美无瑕，人物的皮肤和面部无任何反光和油腻感，无cg感，面部无任何白色反光，皮肤哑光无反光，并提高皮肤真实质感，',
  },
  {
    id: 'sd55_char',
    label: '2. sd5.5人物洗图',
    prompt: `参考 图中人物重新生成同一张人物画面。构图、机位、透视、人物位置、脸型、五官、表情、发型、服装、配饰、姿势站位、背景与原图完全一致，修复人物皮肤以及头发、服装、配饰等皮肤以外物料的真实质感，不得改成其他发型、其他服装或其他构图。

只修皮肤：必须保持原图肤色的明度、色相、饱和度与底色，不得压暗、晒黑、美白、偏黄、偏灰、偏粉，不得改成更深或更浅的肤色。原有的血色、红润、底色一律保持原样，不加算、不减去。

清除面部及所有露出皮肤上的脏痕、斑驳污渍、油膜和白色镜面反光，以及蜡质、油腻、塑料或CG的不真实质感。只去油膜和白色镜面反光，保留原肤色固有明度与自然柔和高光；原肤色固有的亮度与自然柔光高光不是油膜，即使偏亮也须保留，不得一并压掉。皮肤改为真实哑光质感，细微毛孔与自然微纹理清晰可读，尤其额、鼻翼、颊；有皮下体积与透光，妆感薄透，不盖住毛孔。柔和自然光，面部无油腻感，无cg感。所有露出皮肤的质感须统一。哑光是指无油膜、无发白的镜面反光，不是把皮肤抹平，也不是压低中间调与肤色明度，更不是去掉自然柔和高光。

同时修复皮肤以外的物料质感：头发、服装布料、脚饰、金属扣件、皮革、饰品等材质要重新生成正确贴图，质感真实，细节清晰；款式、花纹、形制与原图一致。衣服、头发的贴图材质质感要重新生成，避免出现重复性纹理、鱼鳞类纹理、噪点等等。只去除错误纹理：噪点、重复性纹理、鱼鳞类纹理、平铺感、规则阵列；此处「脏斑」仅指这类错误纹理，不得把身上的脏乱、污渍、破损清掉。禁止塑料感、玩具感、不自然的CG感。

禁止磨皮、厚粉底、空洞无毛孔的塑料脸或蜡像脸。禁止给皮肤加油光。禁止改变构图、站位与背景。画幅须与原图一致`,
  },
  {
    id: 'sd55_char_disheveled',
    label: '3. sd5.5人物洗图（狼狈状态）',
    prompt: `参考图中人物重新生成同一张人物画面。构图、机位、透视、人物位置、脸型、五官、表情、发型、服装、配饰、姿势站位、背景与原图完全一致，修复人物皮肤以及头发、服装、配饰等皮肤以外物料的真实质感，不得改成其他发型、其他服装或其他构图。

只修皮肤：必须保持原图肤色的明度、色相、饱和度与底色，不得压暗、晒黑、美白、偏黄、偏灰、偏粉，不得改成更深或更浅的肤色。原有的血色、红润、底色一律保持原样，不加算、不减去。

清除面部及所有露出皮肤上的脏痕、斑驳污渍、油膜和白色镜面反光，以及蜡质、油腻、塑料或CG的不真实质感。只去油膜和白色镜面反光，保留原肤色固有明度与自然柔和高光；原肤色固有的亮度与自然柔光高光不是油膜，即使偏亮也须保留，不得一并压掉。皮肤改为真实哑光质感，细微毛孔与自然微纹理清晰可读，尤其额、鼻翼、颊；有皮下体积与透光，妆感薄透，不盖住毛孔。柔和自然光，面部无油腻感，无cg感。所有露出皮肤的质感须统一。哑光是指无油膜、无发白的镜面反光，不是把皮肤抹平，也不是压低中间调与肤色明度，更不是去掉自然柔和高光。

同时修复皮肤以外的物料质感：头发、服装布料、脚饰、金属扣件、皮革、饰品等材质要重新生成正确贴图，质感真实，细节清晰；款式、花纹、形制与原图一致。衣服、头发的贴图材质质感要重新生成，避免出现重复性纹理、鱼鳞类纹理、噪点等等。只去除错误纹理：噪点、重复性纹理、鱼鳞类纹理、平铺感、规则阵列；此处「脏斑」仅指这类错误纹理，不得把身上的脏乱、污渍、破损清掉。禁止塑料感、玩具感、不自然的CG感。

人物如果身上是脏乱的状态，不能去除，要保留；但是脏乱的材质也要真实。身上作为造型的脏乱状态必须保留，并把脏乱材质重新生成得真实。衣服、头发、配饰上的湿痕、水光、污渍、破损等如为服装或造型本身的设计，须原样保留，不得当作皮肤脏痕一起清除，也不得清掉；须修成真实物料的湿迹，如布料吸水、布纹变重、布面水光，不要修成皮肤脏痕。只清皮肤本身的脏、油腻与不真实质感。

禁止磨皮、厚粉底、空洞无毛孔的塑料脸或蜡像脸。禁止给皮肤加油光。禁止改变构图、站位与背景。画幅须与原图一致，`,
  },
  {
    id: 'sd55_scene',
    label: '4. sd5.5场景洗图',
    prompt: `参考图中场景重新生成同一画面，构图、机位、透视、空间布局、主体位置与原图一致。若原图存在建筑、物体或人物结构错误、透视扭曲、构件错位、残缺或崩坏，须按真实物理与结构逻辑修复为正确、完整、可成立的形态；人物解剖、比例、五官与四肢关系须正确，不得沿用错误。

在锁定构图与结构的前提下，重新生成全部光影、材质与细节。整体光感须保持或略强于原图，不得压暗画面。光照须自然写实，符合真实物理，明确主光、环境光、反射光与阴影的方向、软硬和衰减；保留并加强原图中的光线能量，包括光束、透射光、反射光与高光，高光通透、干净、有能量，不要把高光修成发灰发闷的柔光。可按透视适度加强空气透视与空间纵深，疏密对比清楚，层次自然，光影具有设计感与观赏性。所有材质须重新生成正确贴图，质感真实，表面物理特性准确；去除噪点、脏斑、重复贴图、平铺感，以及鱼鳞状、规则阵列等错误纹理。细节增强，画质清晰锐利，结构、接缝、边缘与比例全部正确。（保持原图整体的色调不改变。）

禁止出现瑕疵、错误纹理、错误贴图、错误结构、畸变、伪影与不自然的塑料感或CG感。最终画面：自然的暗部过渡、细腻的胶片色彩，但必须保住原图的亮度与光线能量，不得压低高光，也不得引入明显颗粒或模糊。16:9。`,
  },
]

export function AssetsPage() {
  const { projectId } = useParams<{ projectId: string }>()
  const [searchParams] = useSearchParams()
  const navigate = useNavigate()
  const { notify, confirmDelete, refreshTasks, taskVersion, providers, tasks } = useStudio()

  const [project, setProject] = useState<Project | null>(null)
  const [episodes, setEpisodes] = useState<Episode[]>([])
  const [assets, setAssets] = useState<Asset[]>([])
  const [tab, setTab] = useState<CategoryTab>(
    (searchParams.get('category') as CategoryTab) || 'character',
  )
  const [episodeFilter, setEpisodeFilter] = useState<string>(searchParams.get('episode') || 'all')
  const [search, setSearch] = useState('')
  const [expandedParents, setExpandedParents] = useState<Record<string, boolean>>({})

  const returnTo = searchParams.get('returnTo') || ''
  const [selectedAssetId, setSelectedAssetId] = useState<string | null>(
    searchParams.get('assetId') || null,
  )
  const [draftAssetId, setDraftAssetId] = useState('')
  const [detailPrompt, setDetailPrompt] = useState('')
  const [detailModelId, setDetailModelId] = useState('')
  const [imageCatalog, setImageCatalog] = useState<CatalogModelItem[]>([])
  const [detailRes, setDetailRes] = useState('2K')
  const [detailRatio, setDetailRatio] = useState('auto')
  const [detailQuality, setDetailQuality] = useState('标准画质')
  const [refTab, setRefTab] = useState<'peers' | 'upload'>('peers')
  const detailEditorRef = useRef<RichPromptEditorHandle | null>(null)
  const [promptSaveState, setPromptSaveState] = useState<'idle' | 'saving' | 'saved'>('idle')
  const savedDetailPromptRef = useRef<string>('')
  const detailSaveTimerRef = useRef<number | null>(null)

  const [showCreateModal, setShowCreateModal] = useState(false)
  const [createParentId, setCreateParentId] = useState<string | null>(null)
  const [newName, setNewName] = useState('')
  const [newRoleType, setNewRoleType] = useState('主角')
  const [newDesc, setNewDesc] = useState('')
  const [newEpTags, setNewEpTags] = useState<number[]>([1])
  const [newVoiceDesc, setNewVoiceDesc] = useState('')
  const [newImageFile, setNewImageFile] = useState<File | null>(null)
  const [newImagePreview, setNewImagePreview] = useState<string | null>(null)
  const [creatingAsset, setCreatingAsset] = useState(false)

  const [voiceAsset, setVoiceAsset] = useState<Asset | null>(null)
  const [voiceName, setVoiceName] = useState('')
  const [voiceDesc, setVoiceDesc] = useState('')
  const [voiceSyncAll, setVoiceSyncAll] = useState(true)
  const [voiceFile, setVoiceFile] = useState<File | null>(null)
  const [editorOpen, setEditorOpen] = useState(false)
  const [editorAutoMask, setEditorAutoMask] = useState(false)
  const [showWashModal, setShowWashModal] = useState(false)
  const [washModelId, setWashModelId] = useState('')
  const [washRes, setWashRes] = useState('2K')
  const [washRatio, setWashRatio] = useState('16:9')
  const [washQuality, setWashQuality] = useState('标准画质')
  const [washPresetId, setWashPresetId] = useState('banana_char')
  const [washPrompt, setWashPrompt] = useState(WASH_PRESETS[0].prompt)
  const [washSubmitting, setWashSubmitting] = useState(false)
  const [submittingAssetIds, setSubmittingAssetIds] = useState<string[]>([])
  const [showBatchModal, setShowBatchModal] = useState(false)
  const [batchModelId, setBatchModelId] = useState('')
  const [batchRatio, setBatchRatio] = useState('auto')
  const [batchRes, setBatchRes] = useState('2K')
  const [batchCatFilter, setBatchCatFilter] = useState<'all' | CategoryTab>('character')
  const [batchSearch, setBatchSearch] = useState('')
  const [batchSelectedIds, setBatchSelectedIds] = useState<string[]>([])
  const [inspectingVersion, setInspectingVersion] = useState<AssetVersion | null>(null)
  const [lightbox, setLightbox] = useState<{ src: string; title: string } | null>(null)
  const [renamingAsset, setRenamingAsset] = useState<Asset | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  const [renameSaving, setRenameSaving] = useState(false)

  const activeTaskByAssetId = useMemo(() => {
    const m = new Map<string, (typeof tasks)[number]>()
    for (const t of tasks) {
      if (
        t.target_type === 'asset' &&
        t.target_id &&
        (t.status === 'queued' || t.status === 'running')
      ) {
        m.set(t.target_id, t)
      }
    }
    return m
  }, [tasks])

  const isAssetGenerating = (asset: Asset) =>
    submittingAssetIds.includes(asset.id) ||
    asset.status === 'generating' ||
    activeTaskByAssetId.has(asset.id)

  useEffect(() => {
    api
      .listModelCatalog('image')
      .then((list) => {
        setImageCatalog(list)
        setDetailModelId((prev) => (list.some((m) => m.key === prev) ? prev : list[0]?.key || ''))
      })
      .catch(() => {})
  }, [providers])

  const activeImageModel = imageCatalog.find((m) => m.key === detailModelId) || imageCatalog[0]
  const supportedImageRes = activeImageModel?.resolutions || ['1K', '2K', '4K']
  const supportedImageRatios = useMemo(() => {
    const raw = (activeImageModel?.allowed_ratios || ['16:9', '9:16', '1:1', '4:3', '3:4', '3:2', '2:3']).filter(
      (r) => r && r !== 'auto',
    )
    return raw.length > 0 ? raw : ['16:9', '9:16', '1:1', '4:3', '3:4']
  }, [activeImageModel])

  const loadData = async () => {
    if (!projectId) return
    try {
      const [proj, eps, asts] = await Promise.all([
        api.getProject(projectId),
        api.listEpisodes(projectId),
        api.listAssets(projectId),
      ])
      setProject(proj)
      setEpisodes(eps)
      setAssets(asts)
      setDetailRes((prev) => prev || proj.image_resolution || '2K')
    } catch (e: any) {
      notify(e.message, 'error')
    }
  }

  useEffect(() => {
    loadData()
  }, [projectId, taskVersion])

  const selectedAsset = useMemo(
    () => assets.find((a) => a.id === selectedAssetId) || null,
    [assets, selectedAssetId],
  )

  useEffect(() => {
    if (selectedAsset) {
      const nextP = selectedAsset.prompt || selectedAsset.description || ''
      setDraftAssetId(selectedAsset.id)
      setDetailPrompt(nextP)
      savedDetailPromptRef.current = `${selectedAsset.id}::${nextP}`
      setPromptSaveState('idle')
      setDetailRatio('auto')
    }
  }, [selectedAsset?.id])

  // Auto-save asset prompt on any change (500ms debounce, strictly gated by draftAssetId === selectedAsset.id)
  useEffect(() => {
    if (!projectId || !selectedAsset || draftAssetId !== selectedAsset.id) return
    const key = `${selectedAsset.id}::${detailPrompt}`
    if (!savedDetailPromptRef.current || key === savedDetailPromptRef.current) return
    const targetId = selectedAsset.id
    setPromptSaveState('saving')
    if (detailSaveTimerRef.current) window.clearTimeout(detailSaveTimerRef.current)
    detailSaveTimerRef.current = window.setTimeout(() => {
      savedDetailPromptRef.current = key
      api
        .updateAsset(projectId, targetId, { prompt: detailPrompt })
        .then((updated) => {
          setAssets((prev) => prev.map((a) => (a.id === updated.id ? updated : a)))
          setPromptSaveState('saved')
        })
        .catch(() => setPromptSaveState('idle'))
    }, 500)
    return () => {
      if (detailSaveTimerRef.current) {
        window.clearTimeout(detailSaveTimerRef.current)
        detailSaveTimerRef.current = null
      }
    }
  }, [draftAssetId, detailPrompt, selectedAsset?.id, projectId])

  const nonMaterialAssets = assets.filter(
    (a) => a.category !== 'material' && a.category !== 'audio' && a.category !== 'undefined',
  )
  const countByCat = (cat: CategoryTab) => {
    const list = nonMaterialAssets.filter((a) => a.category === cat)
    return { ready: list.filter((a) => a.status === 'ready').length, total: list.length }
  }

  const filteredRoots = useMemo(() => {
    return nonMaterialAssets.filter((a) => {
      if (a.category !== tab || a.parent_id) return false
      if (episodeFilter !== 'all') {
        const epNum = Number(episodeFilter)
        if (a.episode_tags.length > 0 && !a.episode_tags.includes(epNum)) return false
      }
      if (search.trim()) {
        const q = search.trim().toLowerCase()
        const children = nonMaterialAssets.filter((c) => c.parent_id === a.id)
        const matchSelf =
          a.name.toLowerCase().includes(q) || a.description.toLowerCase().includes(q)
        const matchChild = children.some((c) => c.name.toLowerCase().includes(q))
        if (!matchSelf && !matchChild) return false
      }
      return true
    })
  }, [nonMaterialAssets, tab, episodeFilter, search])

  const getVariants = (parentId: string) =>
    nonMaterialAssets.filter((a) => a.parent_id === parentId)

  const pendingCount = nonMaterialAssets.filter(
    (a) => a.category === tab && a.status !== 'ready',
  ).length
  const totalReady = nonMaterialAssets.filter((a) => a.status === 'ready').length

  const openCreate = (parentId: string | null = null) => {
    const parent = parentId ? assets.find((a) => a.id === parentId) : null
    const filterEp = episodeFilter !== 'all' && /^\d+$/.test(episodeFilter) ? Number(episodeFilter) : null
    const defaultEps =
      parent && parent.episode_tags && parent.episode_tags.length > 0
        ? [...parent.episode_tags]
        : filterEp !== null
          ? [filterEp]
          : episodes.length > 0
            ? [episodes[0].episode_number]
            : [1]

    setCreateParentId(parentId)
    setNewName(parent ? parent.name : '')
    setNewRoleType(parent?.role_type || '主角')
    setNewDesc('')
    setNewEpTags(defaultEps)
    setNewVoiceDesc('')
    if (newImagePreview) URL.revokeObjectURL(newImagePreview)
    setNewImageFile(null)
    setNewImagePreview(null)
    setShowCreateModal(true)
  }

  const handleCreateAsset = async (e?: React.FormEvent) => {
    e?.preventDefault()
    if (!projectId || !newName.trim() || creatingAsset) return
    setCreatingAsset(true)
    try {
      const created = await api.createAsset(projectId, {
        category: tab,
        parent_id: createParentId,
        name: newName.trim(),
        role_type: tab === 'character' ? newRoleType : null,
        description: newDesc,
        episode_tags: newEpTags,
        voice_description: newVoiceDesc,
      })
      if (newImageFile) {
        await api.uploadAssetImage(projectId, created.id, newImageFile)
      }
      setShowCreateModal(false)
      if (newImagePreview) URL.revokeObjectURL(newImagePreview)
      setNewImageFile(null)
      setNewImagePreview(null)
      if (createParentId) {
        setExpandedParents((prev) => ({ ...prev, [createParentId]: true }))
      }
      await loadData()
      notify(
        newImageFile ? `已新增「${created.name}」并上传图片` : `已新增「${created.name}」`,
        'success',
      )
    } catch (err: any) {
      notify(err.message, 'error')
    } finally {
      setCreatingAsset(false)
    }
  }

  const handleQuickGenerate = async (asset: Asset) => {
    if (!projectId) return
    const aid = asset.id
    setSubmittingAssetIds((prev) => (prev.includes(aid) ? prev : [...prev, aid]))
    try {
      await api.generateAssetImage(projectId, aid, {
        provider_id: detailModelId || undefined,
        resolution: detailRes || project?.image_resolution || '2K',
        ratio: 'auto',
      })
      await refreshTasks()
      await loadData()
      notify(`已加入生图队列：${asset.name}`, 'info')
    } catch (e: any) {
      notify(e.message, 'error')
    } finally {
      setSubmittingAssetIds((prev) => prev.filter((x) => x !== aid))
    }
  }

  const batchEligibleAssets = useMemo(
    () =>
      nonMaterialAssets.filter(
        (a) => a.category === 'character' || a.category === 'scene' || a.category === 'prop',
      ),
    [nonMaterialAssets],
  )

  const batchVisibleAssets = useMemo(() => {
    const q = batchSearch.trim().toLowerCase()
    return batchEligibleAssets.filter((a) => {
      if (batchCatFilter !== 'all' && a.category !== batchCatFilter) return false
      if (q && !a.name.toLowerCase().includes(q)) return false
      return true
    })
  }, [batchEligibleAssets, batchCatFilter, batchSearch])

  const openBatchModal = () => {
    const defaultKey = detailModelId || imageCatalog[0]?.key || ''
    setBatchModelId(defaultKey)
    const m = imageCatalog.find((x) => x.key === defaultKey)
    setBatchRes(m?.resolutions?.[0] || project?.image_resolution || '2K')
    setBatchRatio('auto')
    setBatchCatFilter(tab)
    setBatchSearch('')
    const pendingInCurrent = batchEligibleAssets
      .filter((a) => a.category === tab && a.status !== 'ready')
      .map((a) => a.id)
    setBatchSelectedIds(
      pendingInCurrent.length > 0
        ? pendingInCurrent
        : batchEligibleAssets.filter((a) => a.status !== 'ready').map((a) => a.id),
    )
    setShowBatchModal(true)
  }

  const handleBatchGenerate = async () => {
    if (!projectId || batchSelectedIds.length === 0) return
    try {
      const res = await api.batchGenerateAssets(
        projectId,
        undefined,
        batchModelId || detailModelId || undefined,
        batchRatio,
        batchRes,
        batchSelectedIds,
      )
      setShowBatchModal(false)
      await refreshTasks()
      await loadData()
      notify(`已批量加入 ${res.count} 项生图任务`, 'success')
    } catch (e: any) {
      notify(e.message, 'error')
    }
  }

  const handleDownloadZip = async () => {
    if (!projectId) return
    try {
      const res = await api.downloadAssetsZip(projectId)
      if (res.count === 0) {
        notify('暂无可打包资产图', 'error')
        return
      }
      window.open(res.zip_url, '_blank')
      notify(`已打包 ${res.count} 张资产图`, 'success')
    } catch (e: any) {
      notify(e.message, 'error')
    }
  }

  const handleUploadImage = async (assetId: string, file: File) => {
    if (!projectId) return
    try {
      await api.uploadAssetImage(projectId, assetId, file)
      await loadData()
      notify('图片上传成功', 'success')
    } catch (e: any) {
      notify(e.message, 'error')
    }
  }

  const handleDetailGenerate = async () => {
    if (!projectId || !selectedAsset) return
    const aid = selectedAsset.id
    const refIds = extractAssetIdsFromPrompt(detailPrompt)
    setSubmittingAssetIds((prev) => (prev.includes(aid) ? prev : [...prev, aid]))
    try {
      await api.updateAsset(projectId, aid, { prompt: detailPrompt })
      await api.generateAssetImage(projectId, aid, {
        provider_id: detailModelId || undefined,
        prompt: detailPrompt,
        resolution: detailRes,
        quality: detailQuality,
        ratio: detailRatio,
        reference_asset_ids: refIds,
      })
      await refreshTasks()
      await loadData()
      notify(`已提交「${selectedAsset.name}」生图任务`, 'info')
    } catch (e: any) {
      notify(e.message, 'error')
    } finally {
      setSubmittingAssetIds((prev) => prev.filter((x) => x !== aid))
    }
  }

  const handleOpenVoice = (asset: Asset) => {
    setVoiceAsset(asset)
    setVoiceName(asset.voice_config?.name || `${asset.name}·原声音色`)
    setVoiceDesc(asset.voice_config?.description || '')
    setVoiceSyncAll(asset.voice_config?.sync_all_variants ?? true)
    setVoiceFile(null)
  }

  const handleSaveVoice = async (e?: React.FormEvent) => {
    e?.preventDefault()
    if (!projectId || !voiceAsset) return
    if (!voiceFile) {
      notify('请选择从视频提取或录制的参考音频文件', 'error')
      return
    }
    try {
      const fd = new FormData()
      fd.append('voice_name', voiceName)
      fd.append('description', voiceDesc)
      fd.append('sync_all_variants', String(voiceSyncAll))
      fd.append('file', voiceFile)
      await api.uploadVoiceSample(projectId, voiceAsset.id, fd)
      await loadData()
      setVoiceAsset(null)
      notify('角色参考音色已绑定，分镜引用该人物时将自动携带', 'success')
    } catch (err: any) {
      notify(err.message, 'error')
    }
  }

  const handleDeleteVoice = async (asset: Asset, syncAll = true) => {
    if (!projectId) return
    const ok = await confirmDelete({
      title: `删除「${asset.name}」的参考音色？`,
      message: syncAll
        ? '将同时清除该角色及其所有换装形态绑定的参考音频，后续需重新上传或从视频提取。'
        : '将清除当前卡片绑定的参考音频，后续需重新上传。',
      confirmLabel: '确认删除音色',
    })
    if (!ok) return
    try {
      await api.deleteVoiceSample(projectId, asset.id, syncAll)
      await loadData()
      if (voiceAsset?.id === asset.id) {
        setVoiceAsset(null)
      }
      notify(`已删除「${asset.name}」参考音色`, 'info')
    } catch (err: any) {
      notify(err.message, 'error')
    }
  }

  const detailFamily = useMemo(() => {
    if (!selectedAsset) return []
    const rootId = selectedAsset.parent_id || selectedAsset.id
    const root = assets.find((a) => a.id === rootId)
    const kids = assets.filter((a) => a.parent_id === rootId)
    return root ? [root, ...kids] : [selectedAsset]
  }, [selectedAsset, assets])

  const catLabel = tab === 'character' ? '角色' : tab === 'scene' ? '场景' : '道具'

  return (
    <AppLayout
      project={project}
      backTo={selectedAsset ? undefined : `/projects/${projectId}/script`}
      backLabel={selectedAsset ? undefined : '剧本'}
      onRatioChange={async (ratio) => {
        if (!projectId) return
        const p = await api.updateProject(projectId, { video_ratio: ratio })
        setProject(p)
      }}
      topRight={
        !selectedAsset && (
          <div className="flex items-center gap-2">
            <button onClick={handleDownloadZip} className="studio-btn text-xs">
              <Download className="h-3.5 w-3.5" /> 打包下载
            </button>
            <button
              onClick={openBatchModal}
              disabled={batchEligibleAssets.length === 0}
              className="studio-btn-primary text-xs"
            >
              <Sparkles className="h-3.5 w-3.5" /> 批量生图 ({pendingCount})
            </button>
          </div>
        )
      }
    >
      {selectedAsset ? (
        /* ================== Asset Detail Workbench ================== */
        <div className="flex h-full flex-col overflow-hidden">
          <div className="flex items-center justify-between border-b border-[var(--hairline)] px-6 py-3">
            <div className="flex items-center gap-3">
              <button onClick={() => setSelectedAssetId(null)} className="studio-btn text-xs">
                <ArrowLeft className="h-3.5 w-3.5" /> 资产库
              </button>
              <button
                type="button"
                onClick={() => {
                  setRenamingAsset(selectedAsset)
                  setRenameDraft(selectedAsset.name)
                }}
                title={`${selectedAsset.name}（点击查看完整名称或修改）`}
                className="inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-sm font-semibold text-[var(--text-primary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--accent-text)] transition cursor-pointer"
              >
                <span>{selectedAsset.name}</span>
                <Pencil className="h-3 w-3 opacity-60" />
              </button>
              <span className="pill-badge">{selectedAsset.parent_id ? '子形态' : '主形象'}</span>
              {selectedAsset.category === 'character' && (
                <button onClick={() => handleOpenVoice(selectedAsset)} className="studio-btn text-xs">
                  <Mic className="h-3.5 w-3.5 text-[var(--success)]" />
                  {selectedAsset.voice_config?.name || '绑定音色'}
                </button>
              )}
            </div>
          </div>

          <div className="flex flex-1 overflow-hidden">
            {/* Center Preview + Bottom Variant & Version Strips */}
            <div className="flex flex-1 flex-col overflow-hidden p-5 gap-4">
              <div
                className="group relative flex flex-1 items-center justify-center overflow-hidden rounded-2xl"
                style={{ backgroundColor: 'var(--bg-media)', boxShadow: 'var(--shadow-card)' }}
              >
                {selectedAsset.image_url ? (
                  <>
                    <img
                      src={selectedAsset.image_url}
                      alt={selectedAsset.name}
                      onClick={() =>
                        setLightbox({ src: selectedAsset.image_url!, title: selectedAsset.name })
                      }
                      title="点击放大查看无损原图（支持滚轮缩放与拖拽）"
                      className={`max-h-full max-w-full object-contain transition cursor-zoom-in ${
                        isAssetGenerating(selectedAsset) ? 'opacity-45 scale-[0.99]' : ''
                      }`}
                    />
                    {!isAssetGenerating(selectedAsset) && (
                      <button
                        type="button"
                        onClick={() =>
                          setLightbox({ src: selectedAsset.image_url!, title: selectedAsset.name })
                        }
                        className="absolute bottom-3.5 left-3.5 inline-flex items-center gap-1.5 rounded-xl bg-black/55 px-2.5 py-1 text-[11px] font-medium text-white/90 opacity-0 backdrop-blur-md transition group-hover:opacity-100 hover:bg-black/75"
                      >
                        <ZoomIn className="h-3.5 w-3.5" /> 点击放大看原图
                      </button>
                    )}
                  </>
                ) : !isAssetGenerating(selectedAsset) ? (
                  <div className="text-center space-y-2 text-[var(--text-muted)]">
                    <ImagePlus className="mx-auto h-10 w-10 opacity-40" />
                    <div className="text-xs">暂无定妆图</div>
                  </div>
                ) : null}

                {isAssetGenerating(selectedAsset) && (
                  <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-3 bg-black/25 backdrop-blur-[3px]">
                    <div
                      className="flex h-14 w-14 items-center justify-center rounded-2xl shadow-lg"
                      style={{ backgroundColor: 'var(--bg-elevated)' }}
                    >
                      <Loader2 className="h-7 w-7 animate-spin text-[var(--accent)]" />
                    </div>
                    <div className="rounded-full bg-black/65 px-4 py-1.5 text-xs font-medium text-white backdrop-blur-md">
                      {activeTaskByAssetId.get(selectedAsset.id)?.status === 'queued'
                        ? '正在排队生图中...'
                        : '正在生成资产图中...'}
                    </div>
                  </div>
                )}

                {/* Floating Contrast-Safe Controls */}
                <div className="absolute right-4 top-4 flex items-center gap-2">
                  {selectedAsset.image_url && (
                    <button
                      type="button"
                      onClick={() => {
                        const defaultPreset =
                          selectedAsset.category === 'scene' ? WASH_PRESETS[3] : WASH_PRESETS[0]
                        setWashPresetId(defaultPreset.id)
                        setWashPrompt(defaultPreset.prompt)
                        const chosenModel = detailModelId || imageCatalog[0]?.key || ''
                        setWashModelId(chosenModel)
                        const mObj = imageCatalog.find((x) => x.key === chosenModel)
                        setWashRes(mObj?.resolutions?.[1] || mObj?.resolutions?.[0] || detailRes || '2K')
                        setWashRatio(selectedAsset.category === 'prop' ? '1:1' : '16:9')
                        setWashQuality(detailQuality || '标准画质')
                        setShowWashModal(true)
                      }}
                      className="rounded-xl px-3 py-1.5 text-xs font-medium text-white backdrop-blur-md transition inline-flex items-center gap-1.5 hover:brightness-110"
                      style={{ backgroundColor: 'rgba(16, 185, 129, 0.9)' }}
                      title="以当前图片为无损参考进行高清洗图与质感修复"
                    >
                      <Wand2 className="h-3.5 w-3.5" /> 洗图
                    </button>
                  )}
                  {selectedAsset.image_url && selectedAsset.category === 'character' && (
                    <button
                      type="button"
                      onClick={() => {
                        setEditorAutoMask(true)
                        setEditorOpen(true)
                      }}
                      className="rounded-xl px-3 py-1.5 text-xs font-medium text-white backdrop-blur-md transition inline-flex items-center gap-1.5 hover:brightness-110"
                      style={{ backgroundColor: 'rgba(79, 70, 229, 0.88)' }}
                      title="自动识别并遮盖全身正面与侧面的小脸（保留左侧大特写与背面头）"
                    >
                      <ScanFace className="h-3.5 w-3.5" /> 一键去小头
                    </button>
                  )}
                  {selectedAsset.image_url && (
                    <button
                      type="button"
                      onClick={() => {
                        setEditorAutoMask(false)
                        setEditorOpen(true)
                      }}
                      className="rounded-xl bg-black/60 px-3 py-1.5 text-xs font-medium text-white backdrop-blur-md hover:bg-black/75 transition inline-flex items-center gap-1.5"
                      title="在图片上画笔、箭头、矩形框、圆框、色块标注或去小头"
                    >
                      <Pencil className="h-3.5 w-3.5" /> 编辑
                    </button>
                  )}
                  <label className="cursor-pointer rounded-xl bg-black/60 px-3 py-1.5 text-xs font-medium text-white backdrop-blur-md hover:bg-black/75 transition inline-flex items-center gap-1.5">
                    <Upload className="h-3.5 w-3.5" /> {selectedAsset.image_url ? '替换' : '上传'}
                    <input
                      type="file"
                      accept="image/*"
                      className="hidden"
                      onChange={(e) => {
                        const f = e.target.files?.[0]
                        if (f) handleUploadImage(selectedAsset.id, f)
                      }}
                    />
                  </label>
                  {selectedAsset.image_url && (
                    <a
                      href={selectedAsset.image_url}
                      download={`${selectedAsset.name}.png`}
                      className="rounded-xl bg-black/60 p-2 text-white backdrop-blur-md hover:bg-black/75 transition"
                      title="下载原图"
                    >
                      <Download className="h-3.5 w-3.5" />
                    </a>
                  )}
                </div>
              </div>

              <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                <div className="card-surface p-3.5">
                  <div className="mb-2.5 flex items-center justify-between text-xs text-[var(--text-secondary)]">
                    <span>主形象与子形态 · {detailFamily.length}</span>
                    <button
                      onClick={() => openCreate(selectedAsset.parent_id || selectedAsset.id)}
                      className="inline-flex items-center gap-1 font-medium text-[var(--accent-text)] hover:underline"
                    >
                      <Plus className="h-3.5 w-3.5" /> 新增子{catLabel}
                    </button>
                  </div>
                  <div className="flex gap-2.5 overflow-x-auto pb-1">
                    {detailFamily.map((item) => {
                      const itemGenerating = isAssetGenerating(item)
                      return (
                        <div
                          key={item.id}
                          onClick={() => setSelectedAssetId(item.id)}
                          role="button"
                          tabIndex={0}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault()
                              setSelectedAssetId(item.id)
                            }
                          }}
                          className={`flex w-28 shrink-0 flex-col overflow-hidden rounded-xl text-left transition cursor-pointer ${
                            item.id === selectedAsset.id
                              ? 'ring-2 ring-[var(--accent)] bg-[var(--accent-soft)]'
                              : 'bg-[var(--bg-subtle)] hover:bg-[var(--bg-hover)]'
                          }`}
                        >
                          <div
                            className="relative h-16 w-full"
                            style={{ backgroundColor: 'var(--bg-media)' }}
                          >
                            {item.image_url ? (
                              <img src={item.image_url} className="h-full w-full object-cover" />
                            ) : !itemGenerating ? (
                              <div className="flex h-full items-center justify-center text-[10px] text-[var(--text-muted)]">
                                待生成
                              </div>
                            ) : null}
                            {itemGenerating && (
                              <div className="absolute inset-0 flex flex-col items-center justify-center gap-1 bg-black/45 text-[10px] font-medium text-white backdrop-blur-[1px]">
                                <Loader2 className="h-4 w-4 animate-spin" />
                                <span>生成中...</span>
                              </div>
                            )}
                            {!item.parent_id && (
                              <span className="absolute left-1.5 top-1.5 rounded-md bg-black/65 px-1.5 py-0.5 text-[9px] text-white">
                                主
                              </span>
                            )}
                          </div>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation()
                              setRenamingAsset(item)
                              setRenameDraft(item.name)
                            }}
                            title={`${item.name}（点击查看完整名称或修改）`}
                            className="block w-full truncate px-2 py-1.5 text-left text-[11px] font-medium text-[var(--text-primary)] hover:bg-black/5 hover:text-[var(--accent-text)] transition cursor-pointer"
                          >
                            {item.name}
                          </button>
                        </div>
                      )
                    })}
                  </div>
                </div>

                <div className="card-surface p-3.5 space-y-2.5">
                  <div className="flex items-center justify-between gap-2 text-xs text-[var(--text-secondary)]">
                    <span className="inline-flex items-center gap-1.5">
                      <History className="h-3.5 w-3.5" /> 历史版本 · {selectedAsset.versions.length}
                    </span>
                    {(() => {
                      const activeVer =
                        selectedAsset.versions.find((v) => v.is_selected) ||
                        selectedAsset.versions[0]
                      if (!activeVer) return null
                      return (
                        <button
                          type="button"
                          onClick={() => setInspectingVersion(activeVer)}
                          className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--accent-text)] hover:underline"
                          title="查看当前选中版本生成时的完整提示词"
                        >
                          <Eye className="h-3 w-3" /> 查看当前提示词
                        </button>
                      )
                    })()}
                  </div>

                  <div className="flex gap-2.5 overflow-x-auto pb-1">
                    {selectedAsset.versions.length === 0 && (
                      <div className="py-6 text-xs text-[var(--text-muted)]">暂无历史记录</div>
                    )}
                    {selectedAsset.versions.map((v) => (
                      <div
                        key={v.id}
                        onClick={async () => {
                          if (!projectId) return
                          await api.selectAssetVersion(projectId, selectedAsset.id, v.id)
                          await loadData()
                          notify(`已切换至 ${v.label}`, 'success')
                        }}
                        className={`group relative flex w-28 shrink-0 cursor-pointer flex-col overflow-hidden rounded-xl text-left transition ${
                          v.is_selected
                            ? 'ring-2 ring-[var(--success)] bg-[var(--success-soft)]'
                            : 'bg-[var(--bg-subtle)] hover:bg-[var(--bg-hover)]'
                        }`}
                      >
                        <img src={v.image_url} className="h-16 w-full object-cover" />
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation()
                            setInspectingVersion(v)
                          }}
                          className="absolute left-1 top-1 rounded-md bg-black/65 px-1.5 py-0.5 text-[9.5px] font-medium text-white opacity-0 backdrop-blur-sm transition hover:bg-[var(--accent)] group-hover:opacity-100"
                          title="查看该版本当时使用的提示词"
                        >
                          提示词
                        </button>
                        {v.is_selected && (
                          <span className="absolute right-1.5 top-1.5 rounded-full bg-[var(--success)] p-0.5 text-white">
                            <Check className="h-2.5 w-2.5" />
                          </span>
                        )}
                        <div className="truncate px-2 py-1.5 text-[10px] font-medium text-[var(--text-primary)]">
                          {v.label}
                        </div>
                      </div>
                    ))}
                  </div>

                  {/* Inline prompt preview for currently selected historical version */}
                  {(() => {
                    const activeVer =
                      selectedAsset.versions.find((v) => v.is_selected) ||
                      selectedAsset.versions[0]
                    if (!activeVer) return null
                    const readablePrompt = (activeVer.prompt || '')
                      .replace(/\[\[asset:[^|\]]+\|([^\]]+)\]\]/g, '@$1')
                      .trim()
                    return (
                      <div className="rounded-xl bg-[var(--bg-subtle)]/80 px-3 py-2 space-y-1">
                        <div className="flex items-center justify-between gap-2 text-[10.5px]">
                          <span className="font-medium text-[var(--text-secondary)] truncate">
                            {activeVer.label}
                            {activeVer.resolution ? ` · ${activeVer.resolution}` : ''} · 当时提示词
                          </span>
                          <div className="flex shrink-0 items-center gap-2">
                            <button
                              type="button"
                              onClick={() => setInspectingVersion(activeVer)}
                              className="text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                            >
                              展开全文
                            </button>
                            <button
                              type="button"
                              onClick={async () => {
                                if (!readablePrompt) return
                                await navigator.clipboard.writeText(readablePrompt)
                                notify('已复制该版本提示词', 'success')
                              }}
                              className="text-[var(--text-muted)] hover:text-[var(--accent-text)]"
                            >
                              复制
                            </button>
                            {activeVer.prompt?.trim() && (
                              <button
                                type="button"
                                onClick={() => {
                                  setDetailPrompt(activeVer.prompt)
                                  notify(`已将 ${activeVer.label} 的提示词填入编辑框`, 'success')
                                }}
                                className="font-medium text-[var(--accent-text)] hover:underline"
                              >
                                填入编辑框
                              </button>
                            )}
                          </div>
                        </div>
                        <div className="line-clamp-2 whitespace-pre-wrap break-words text-[11px] leading-relaxed text-[var(--text-primary)]/90">
                          {readablePrompt || '（该版本为手动上传或未记录提示词）'}
                        </div>
                      </div>
                    )
                  })()}
                </div>
              </div>
            </div>

            {/* Right Inspector */}
            <aside className="flex w-[420px] shrink-0 flex-col border-l border-[var(--hairline)] bg-[var(--bg-surface)]/70 p-5 overflow-y-auto space-y-4">
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-semibold text-[var(--text-primary)]">生成参数</h3>
              </div>

              {/* 2-Category Multi-Reference & Fast-Switch Picker: 同实体其他形态 / 本地上传 */}
              {(() => {
                const selectedRootId = selectedAsset.parent_id || selectedAsset.id
                const selectedEntityKey = getAssetEntityKey(selectedAsset)
                const peerCandidates = assets
                  .filter((a) => {
                    if (a.id === selectedAsset.id || a.category !== selectedAsset.category) {
                      return false
                    }
                    const sameFamily = (a.parent_id || a.id) === selectedRootId
                    const sameEntity =
                      Boolean(selectedEntityKey) && getAssetEntityKey(a) === selectedEntityKey
                    return sameFamily || sameEntity
                  })
                  .sort((a, b) => {
                    const rank = (item: Asset) =>
                      item.image_url ? 0 : isAssetGenerating(item) ? 1 : 2
                    const diff = rank(a) - rank(b)
                    if (diff !== 0) return diff
                    return a.name.localeCompare(b.name, 'zh-CN')
                  })
                const uploadCandidates = assets.filter(
                  (a) => a.category === 'material' && Boolean(a.image_url),
                )
                const peerTabLabel =
                  selectedAsset.category === 'character'
                    ? '同人物服装'
                    : selectedAsset.category === 'scene'
                      ? '同场景形态'
                      : '同道具形态'
                const peerEmptyText =
                  selectedAsset.category === 'character'
                    ? '该人物暂无其他服装（可在左下角新增子角色）'
                    : selectedAsset.category === 'scene'
                      ? '该场景暂无其他形态（可在左下角新增子场景）'
                      : '该道具暂无其他形态（可在左下角新增子道具）'
                const list = refTab === 'peers' ? peerCandidates : uploadCandidates

                return (
                  <div className="space-y-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <div className="inline-flex rounded-xl bg-[var(--bg-subtle)] p-1 text-[11px]">
                        <button
                          type="button"
                          onClick={() => setRefTab('peers')}
                          className={`rounded-lg px-2.5 py-1 font-medium transition ${
                            refTab === 'peers'
                              ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-sm'
                              : 'text-[var(--text-secondary)]'
                          }`}
                        >
                          {peerTabLabel}
                          {peerCandidates.length > 0 ? ` · ${peerCandidates.length}` : ''}
                        </button>
                        <button
                          type="button"
                          onClick={() => setRefTab('upload')}
                          className={`rounded-lg px-2.5 py-1 font-medium transition ${
                            refTab === 'upload'
                              ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-sm'
                              : 'text-[var(--text-secondary)]'
                          }`}
                        >
                          本地上传
                          {uploadCandidates.length > 0 ? ` · ${uploadCandidates.length}` : ''}
                        </button>
                      </div>

                      {refTab === 'upload' && (
                        <label className="studio-btn cursor-pointer px-2.5 py-1 text-[11px]">
                          <Upload className="h-3 w-3 text-[var(--accent)]" /> 上传参考图
                          <input
                            type="file"
                            accept="image/*"
                            className="hidden"
                            onChange={async (e) => {
                              const f = e.target.files?.[0]
                              if (!f || !projectId) return
                              try {
                                const created = await api.uploadMaterial(
                                  projectId,
                                  f,
                                  f.name,
                                  'material',
                                )
                                await loadData()
                                detailEditorRef.current?.insertAsset(created)
                                notify(`已上传并引用：${created.name}`, 'success')
                              } catch (err: any) {
                                notify(err.message, 'error')
                              }
                            }}
                          />
                        </label>
                      )}
                    </div>

                    <div className="card-subtle max-h-48 overflow-y-auto p-2">
                      {list.length === 0 ? (
                        <div className="py-5 text-center text-[11px] text-[var(--text-muted)]">
                          {refTab === 'peers'
                            ? peerEmptyText
                            : '暂无本地上传参考图，点击右上角上传'}
                        </div>
                      ) : (
                        <div className="grid grid-cols-2 gap-1.5">
                          {list.map((a) => {
                            const hasImg = Boolean(a.image_url)
                            const itemGenerating = isAssetGenerating(a)
                            if (refTab === 'peers' && !hasImg) {
                              return (
                                <div
                                  key={a.id}
                                  onClick={() => setSelectedAssetId(a.id)}
                                  role="button"
                                  tabIndex={0}
                                  onKeyDown={(e) => {
                                    if (e.key === 'Enter' || e.key === ' ') {
                                      e.preventDefault()
                                      setSelectedAssetId(a.id)
                                    }
                                  }}
                                  title={`${a.name}（${itemGenerating ? '生成中' : '未上传'}，点击跳转到该资产生成/上传页）`}
                                  className="group relative flex items-center gap-1.5 rounded-xl border border-dashed border-[var(--hairline)] bg-[var(--bg-subtle)]/45 p-1.5 text-[11px] text-[var(--text-secondary)] hover:border-[var(--accent)]/60 hover:bg-[var(--bg-hover)] transition cursor-pointer"
                                >
                                  <div
                                    className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg"
                                    style={{ backgroundColor: 'var(--bg-media)' }}
                                  >
                                    {itemGenerating ? (
                                      <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent)]" />
                                    ) : (
                                      <ImagePlus className="h-3.5 w-3.5 text-[var(--text-muted)] opacity-75" />
                                    )}
                                  </div>
                                  <div className="min-w-0 flex-1">
                                    <div className="truncate text-[11px] text-[var(--text-secondary)]">
                                      {a.name}
                                    </div>
                                    <div className="text-[9.5px] text-[var(--text-muted)]">
                                      {itemGenerating ? '生成中...' : '未上传'}
                                    </div>
                                  </div>
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation()
                                      setSelectedAssetId(a.id)
                                    }}
                                    className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded-lg bg-[var(--accent)] px-2 py-1 text-[10px] font-medium text-white opacity-0 shadow-sm transition group-hover:opacity-100 hover:opacity-95"
                                    title={`跳转到「${a.name}」的生成/上传页面`}
                                  >
                                    去上传
                                  </button>
                                </div>
                              )
                            }

                            return (
                              <div
                                key={a.id}
                                className="group row-item flex items-center gap-1.5 p-1.5 text-[11px] text-[var(--text-primary)]"
                              >
                                <button
                                  type="button"
                                  onClick={() => {
                                    detailEditorRef.current?.insertAsset(a)
                                    notify(`已引用参考图：${a.name}`, 'success')
                                  }}
                                  className="flex flex-1 min-w-0 items-center gap-2 text-left cursor-pointer"
                                  title={`${a.name}（点击直接引用到提示词作为参考图）`}
                                >
                                  <img
                                    src={a.image_url!}
                                    className="h-7 w-7 shrink-0 rounded-lg object-cover"
                                  />
                                  <span className="truncate">{a.name}</span>
                                </button>
                                {refTab === 'peers' && (
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation()
                                      setSelectedAssetId(a.id)
                                    }}
                                    className="shrink-0 rounded-md p-1 text-[var(--text-muted)] opacity-0 transition hover:bg-[var(--accent-soft)] hover:text-[var(--accent-text)] group-hover:opacity-100"
                                    title={`跳转到「${a.name}」详情页`}
                                  >
                                    <ArrowUpRight className="h-3 w-3" />
                                  </button>
                                )}
                                {refTab === 'upload' && (
                                  <button
                                    type="button"
                                    onClick={async (e) => {
                                      e.stopPropagation()
                                      if (!projectId) return
                                      const ok = await confirmDelete({
                                        title: `删除上传参考图「${a.name}」？`,
                                        message: '删除后该上传素材将无法再被生图或分镜引用。',
                                        confirmLabel: '确认删除',
                                      })
                                      if (!ok) return
                                      try {
                                        await api.deleteAsset(projectId, a.id)
                                        await loadData()
                                        notify(`已删除参考图：${a.name}`, 'info')
                                      } catch (err: any) {
                                        notify(err.message || '删除失败', 'error')
                                      }
                                    }}
                                    className="shrink-0 rounded-md p-1 text-[var(--text-muted)] opacity-0 transition hover:bg-[var(--danger-soft)] hover:text-[var(--danger)] group-hover:opacity-100"
                                    title="删除该上传参考图"
                                  >
                                    <Trash2 className="h-3 w-3" />
                                  </button>
                                )}
                              </div>
                            )
                          })}
                        </div>
                      )}
                    </div>
                  </div>
                )
              })()}

              <div className="flex flex-col space-y-1.5">
                <div className="flex items-center justify-between">
                  <label className="block text-xs text-[var(--text-secondary)]">提示词</label>
                  {promptSaveState === 'saving' && (
                    <span className="text-[11px] text-[var(--accent-text)]">自动保存中...</span>
                  )}
                  {promptSaveState === 'saved' && (
                    <span className="text-[11px] text-[var(--success)]">已自动保存</span>
                  )}
                </div>
                <RichPromptEditor
                  ref={detailEditorRef}
                  value={detailPrompt}
                  onChange={(val) => setDetailPrompt(val)}
                  assets={assets.filter((a) => a.id !== selectedAsset.id)}
                  showSyncedVoices={false}
                  placeholder="输入生图提示词；点击上方参考图或按 @ 键插入无损参考图..."
                  className="min-h-[210px]"
                />
              </div>

              <div>
                <div className="mb-1.5 flex items-center justify-between gap-2">
                  <label className="text-xs text-[var(--text-secondary)]">生图模型</label>
                  {activeImageModel?.price_label && (
                    <span
                      className="rounded-md bg-amber-500/12 px-1.5 py-0.5 font-mono text-[10.5px] font-semibold text-amber-700 dark:text-amber-300"
                      title="实时模型单价"
                    >
                      {activeImageModel.price_label}
                    </span>
                  )}
                </div>
                <select
                  className="studio-input text-xs"
                  value={detailModelId}
                  onChange={(e) => {
                    const nextKey = e.target.value
                    setDetailModelId(nextKey)
                    const m = imageCatalog.find((x) => x.key === nextKey)
                    if (m && m.resolutions.length > 0 && !m.resolutions.includes(detailRes)) {
                      setDetailRes(m.resolutions[0])
                    }
                    const validRatios = (m?.allowed_ratios || []).filter((r) => r && r !== 'auto')
                    if (detailRatio !== 'auto' && validRatios.length > 0 && !validRatios.includes(detailRatio)) {
                      setDetailRatio('auto')
                    }
                  }}
                >
                  {imageCatalog.map((m) => (
                    <option key={m.key} value={m.key}>
                      {m.name} · {m.price_label}
                    </option>
                  ))}
                </select>
              </div>

              <div
                className={`grid gap-2 ${
                  ['zhenzhen-image-g-v2.6-lowprice', 'tt-image-2.5', 'tt-image-2.6'].includes(
                    activeImageModel?.model_id || '',
                  )
                    ? 'grid-cols-3'
                    : 'grid-cols-2'
                }`}
              >
                <div>
                  <label className="mb-1.5 block text-xs text-[var(--text-secondary)]">尺寸比例</label>
                  <select
                    className="studio-input text-xs"
                    value={detailRatio}
                    onChange={(e) => setDetailRatio(e.target.value)}
                    title="自动：读取提示词内尺寸；指定具体比例时优先按此处比例生成"
                  >
                    <option value="auto">自动</option>
                    {supportedImageRatios.map((r) => (
                      <option key={r} value={r}>
                        {r}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="mb-1.5 block text-xs text-[var(--text-secondary)]">分辨率</label>
                  <select
                    className="studio-input text-xs"
                    value={detailRes}
                    onChange={(e) => setDetailRes(e.target.value)}
                  >
                    {supportedImageRes.map((r) => (
                      <option key={r} value={r}>
                        {r}
                      </option>
                    ))}
                  </select>
                </div>
                {['zhenzhen-image-g-v2.6-lowprice', 'tt-image-2.5', 'tt-image-2.6'].includes(
                  activeImageModel?.model_id || '',
                ) && (
                  <div>
                    <label className="mb-1.5 block text-xs text-[var(--text-secondary)]">画质</label>
                    <select
                      className="studio-input text-xs"
                      value={detailQuality}
                      onChange={(e) => setDetailQuality(e.target.value)}
                    >
                      {['低画质', '标准画质', '高清画质'].map((q) => (
                        <option key={q} value={q}>
                          {q}
                        </option>
                      ))}
                    </select>
                  </div>
                )}
              </div>

              <button
                onClick={handleDetailGenerate}
                disabled={isAssetGenerating(selectedAsset)}
                className="studio-btn-primary w-full py-2.5 text-sm disabled:opacity-75"
              >
                {isAssetGenerating(selectedAsset) ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" /> 正在生成中...
                  </>
                ) : (
                  <>
                    <Sparkles className="h-4 w-4" /> 生成{catLabel}形象
                  </>
                )}
              </button>

              {returnTo && (
                <button
                  type="button"
                  onClick={() => navigate(returnTo)}
                  className="studio-btn w-full py-2.5 text-xs"
                >
                  <ArrowLeft className="h-3.5 w-3.5" /> 返回分集工作台
                </button>
              )}
            </aside>
          </div>
        </div>
      ) : (
        /* ================== Asset Library Grid ================== */
        <div className="flex h-full flex-col overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--hairline)] px-6 py-3">
            <div className="inline-flex rounded-xl bg-[var(--bg-subtle)] p-1 gap-1">
              {(['character', 'scene', 'prop'] as CategoryTab[]).map((cat) => {
                const c = countByCat(cat)
                const label = cat === 'character' ? '角色' : cat === 'scene' ? '场景' : '道具'
                return (
                  <button
                    key={cat}
                    onClick={() => setTab(cat)}
                    className={`rounded-lg px-3.5 py-1.5 text-xs font-medium transition ${
                      tab === cat
                        ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-sm'
                        : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    {label} {c.ready}/{c.total}
                  </button>
                )
              })}
            </div>

            <div className="flex flex-wrap items-center gap-2.5">
              <div className="relative w-52">
                <Search className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-[var(--text-muted)]" />
                <input
                  className="studio-input py-1.5 pl-9 text-xs"
                  placeholder={`搜索${catLabel}...`}
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
              </div>

              <select
                className="rounded-xl bg-[var(--bg-subtle)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] focus:outline-none"
                value={episodeFilter}
                onChange={(e) => setEpisodeFilter(e.target.value)}
              >
                <option value="all">全部集数</option>
                {episodes.map((ep) => (
                  <option key={ep.id} value={String(ep.episode_number)}>
                    第{ep.episode_number}集
                  </option>
                ))}
              </select>

              <button onClick={() => openCreate(null)} className="studio-btn text-xs">
                <Plus className="h-3.5 w-3.5 text-[var(--accent)]" /> 新增{catLabel}
              </button>
            </div>
          </div>

          <div className="flex-1 overflow-y-auto px-7 py-6">
            {filteredRoots.length === 0 ? (
              <div className="card-surface flex flex-col items-center justify-center py-20 text-center space-y-3">
                <Layers className="h-9 w-9 text-[var(--text-muted)] opacity-45" />
                <div className="text-xs text-[var(--text-muted)]">暂无{catLabel}资产</div>
                <button onClick={() => openCreate(null)} className="studio-btn-primary text-xs">
                  <Plus className="h-3.5 w-3.5" /> 新增{catLabel}
                </button>
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
                {filteredRoots.map((asset) => {
                  const variants = getVariants(asset.id)
                  const expanded = expandedParents[asset.id] ?? true
                  const generating = isAssetGenerating(asset)
                  return (
                    <div key={asset.id} className="card-surface flex flex-col overflow-hidden">
                      <div className="flex gap-3.5 p-4">
                        <div
                          onClick={() => {
                            if (asset.image_url) {
                              setLightbox({ src: asset.image_url, title: asset.name })
                            } else {
                              setSelectedAssetId(asset.id)
                            }
                          }}
                          className={`relative h-28 w-28 shrink-0 overflow-hidden rounded-xl group ${
                            asset.image_url ? 'cursor-zoom-in' : 'cursor-pointer'
                          }`}
                          style={{ backgroundColor: 'var(--bg-media)' }}
                          title={asset.image_url ? '点击放大查看原图' : '进入详情生图'}
                        >
                          {asset.image_url ? (
                            <>
                              <img
                                src={asset.image_url}
                                alt={asset.name}
                                className="h-full w-full object-cover transition duration-300 group-hover:scale-105"
                              />
                              <span className="pointer-events-none absolute bottom-1.5 right-1.5 rounded-lg bg-black/60 p-1 text-white opacity-0 backdrop-blur-sm transition group-hover:opacity-100">
                                <ZoomIn className="h-3 w-3" />
                              </span>
                            </>
                          ) : !generating ? (
                            <div className="flex h-full flex-col items-center justify-center gap-1 text-[11px] text-[var(--text-muted)]">
                              <ImagePlus className="h-5 w-5 opacity-50" />
                              待生成
                            </div>
                          ) : null}
                          {generating && (
                            <div className="absolute inset-0 flex flex-col items-center justify-center gap-1.5 bg-black/45 text-[11px] font-medium text-white backdrop-blur-[2px]">
                              <Loader2 className="h-5 w-5 animate-spin" />
                              <span>生成中...</span>
                            </div>
                          )}
                          <span
                            className={`absolute left-1.5 top-1.5 rounded-full px-2 py-0.5 text-[10px] font-medium backdrop-blur-md ${
                              generating
                                ? 'bg-indigo-600/90 text-white'
                                : asset.status === 'ready'
                                  ? 'bg-emerald-600/85 text-white'
                                  : 'bg-amber-600/85 text-white'
                            }`}
                          >
                            {generating
                              ? '生成中'
                              : asset.status === 'ready'
                                ? '已定妆'
                                : '待生成'}
                          </span>
                        </div>

                        <div className="flex flex-1 flex-col justify-between min-w-0">
                          <div>
                            <div className="flex items-center justify-between gap-2">
                              <button
                                type="button"
                                onClick={() => {
                                  setRenamingAsset(asset)
                                  setRenameDraft(asset.name)
                                }}
                                title={`${asset.name}（点击查看完整名称或修改）`}
                                className="truncate text-left text-sm font-semibold text-[var(--text-primary)] hover:text-[var(--accent-text)] hover:underline transition cursor-pointer"
                              >
                                {asset.name}
                              </button>
                              <div className="flex items-center gap-1 shrink-0">
                                {asset.role_type && (
                                  <span className="pill-badge pill-accent">{asset.role_type}</span>
                                )}
                                <button
                                  onClick={async () => {
                                    if (!projectId) return
                                    const ok = await confirmDelete({
                                      title: `删除资产「${asset.name}」？`,
                                      message: '删除后该资产及其历史出图版本将被移除，不可恢复。',
                                      confirmLabel: '确认删除',
                                    })
                                    if (!ok) return
                                    await api.deleteAsset(projectId, asset.id)
                                    loadData()
                                  }}
                                  className="studio-icon-btn p-1 hover:text-[var(--danger)]"
                                  title="删除"
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                </button>
                              </div>
                            </div>
                            <p className="mt-1 truncate text-xs text-[var(--text-secondary)]">
                              {asset.description || asset.prompt}
                            </p>
                            {asset.episode_tags.length > 0 && (
                              <div className="mt-1.5 flex flex-wrap gap-1">
                                {asset.episode_tags.map((ep) => (
                                  <span key={ep} className="pill-badge text-[10px]">
                                    第{ep}集
                                  </span>
                                ))}
                              </div>
                            )}
                          </div>

                          <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                            <button
                              onClick={() => setSelectedAssetId(asset.id)}
                              className="studio-btn text-[11px] px-2.5 py-1"
                            >
                              详情
                            </button>
                            <button
                              onClick={() => handleQuickGenerate(asset)}
                              className="studio-btn-primary text-[11px] px-2.5 py-1"
                            >
                              <Sparkles className="h-3 w-3" /> 生图
                            </button>
                            <label className="studio-btn cursor-pointer text-[11px] px-2.5 py-1">
                              <Upload className="h-3 w-3" /> {asset.image_url ? '替换' : '上传'}
                              <input
                                type="file"
                                accept="image/*"
                                className="hidden"
                                onChange={(e) => {
                                  const f = e.target.files?.[0]
                                  if (f) handleUploadImage(asset.id, f)
                                }}
                              />
                            </label>
                            {asset.category === 'character' && (
                              <button
                                onClick={() => handleOpenVoice(asset)}
                                className="studio-btn text-[11px] px-2.5 py-1"
                              >
                                <Mic className="h-3 w-3 text-[var(--success)]" /> 音色
                              </button>
                            )}
                          </div>
                        </div>
                      </div>

                      {asset.category === 'character' && asset.voice_config?.sample_audio_url && (
                        <div className="flex items-center justify-between gap-2 border-t border-[var(--hairline)] bg-[var(--bg-subtle)]/55 px-4 py-2 text-[11px] text-[var(--text-secondary)]">
                          <span className="inline-flex items-center gap-1.5 truncate min-w-0">
                            <Volume2 className="h-3.5 w-3.5 text-[var(--success)] shrink-0" />
                            <span className="truncate">{asset.voice_config.name}</span>
                          </span>
                          <div className="flex items-center gap-1.5 shrink-0">
                            <audio
                              controls
                              src={asset.voice_config.sample_audio_url}
                              className="h-7 w-44"
                            />
                            <button
                              type="button"
                              onClick={() => handleOpenVoice(asset)}
                              className="rounded-lg px-1.5 py-0.5 text-[10px] text-[var(--accent-text)] hover:bg-[var(--accent-soft)] transition"
                              title="替换角色音色音频"
                            >
                              替换
                            </button>
                            <button
                              type="button"
                              onClick={() => handleDeleteVoice(asset, true)}
                              className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--danger-soft)] hover:text-[var(--danger)] transition"
                              title="删除角色音色"
                            >
                              <Trash2 className="h-3 w-3" />
                            </button>
                          </div>
                        </div>
                      )}

                      <div className="border-t border-[var(--hairline)] bg-[var(--bg-subtle)]/35 px-4 py-2.5">
                        <div className="flex items-center justify-between text-[11px] text-[var(--text-secondary)]">
                          <button
                            onClick={() =>
                              setExpandedParents((prev) => ({ ...prev, [asset.id]: !expanded }))
                            }
                            className="inline-flex items-center gap-1 hover:text-[var(--text-primary)]"
                          >
                            {expanded ? (
                              <ChevronDown className="h-3.5 w-3.5" />
                            ) : (
                              <ChevronRight className="h-3.5 w-3.5" />
                            )}
                            子形态 · {variants.length}
                          </button>
                          <button
                            onClick={() => openCreate(asset.id)}
                            className="font-medium text-[var(--accent-text)] hover:underline"
                          >
                            + 新增
                          </button>
                        </div>

                        {expanded && variants.length > 0 && (
                          <div className="mt-2 space-y-1">
                            {variants.map((v) => (
                              <div
                                key={v.id}
                                className="row-item flex items-center justify-between px-2 py-1.5"
                              >
                                <div className="flex items-center gap-2 min-w-0 flex-1">
                                  <button
                                    type="button"
                                    onClick={() => setSelectedAssetId(v.id)}
                                    title="点击进入该子形态详情"
                                    className="shrink-0 cursor-pointer"
                                  >
                                    {v.image_url ? (
                                      <img
                                        src={v.image_url}
                                        className="h-7 w-7 rounded-lg object-cover shrink-0"
                                      />
                                    ) : (
                                      <div
                                        className="h-7 w-7 rounded-lg shrink-0"
                                        style={{ backgroundColor: 'var(--bg-media)' }}
                                      />
                                    )}
                                  </button>
                                  <div className="min-w-0 flex-1">
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setRenamingAsset(v)
                                        setRenameDraft(v.name)
                                      }}
                                      title={`${v.name}（点击查看完整名称或修改）`}
                                      className="block w-full truncate text-left text-xs text-[var(--text-primary)] hover:text-[var(--accent-text)] hover:underline transition cursor-pointer"
                                    >
                                      {v.name}
                                    </button>
                                    {v.episode_tags.length > 0 && (
                                      <div className="mt-0.5 flex flex-wrap gap-1">
                                        {v.episode_tags.map((ep) => (
                                          <span
                                            key={ep}
                                            className="rounded bg-[var(--bg-subtle)] px-1 py-0.2 text-[9px] text-[var(--text-muted)]"
                                          >
                                            第{ep}集
                                          </span>
                                        ))}
                                      </div>
                                    )}
                                  </div>
                                </div>
                                <button
                                  onClick={() => handleQuickGenerate(v)}
                                  className="pill-badge pill-accent hover:opacity-85"
                                >
                                  {v.status === 'ready' ? '重绘' : '生成'}
                                </button>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </div>

          <div className="glass-bar flex items-center justify-between border-t border-[var(--hairline)] px-6 py-3">
            <div className="text-xs text-[var(--text-secondary)]">
              已完成 <strong className="text-[var(--success)]">{totalReady}</strong> /{' '}
              {nonMaterialAssets.length} 项定妆
            </div>
            <button
              onClick={() => navigate(`/projects/${projectId}/episodes`)}
              className="studio-btn-primary text-xs px-4 py-2"
            >
              下一步：分集视频 <ArrowRight className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* Create Asset Modal */}
      <Modal
        open={showCreateModal}
        onClose={() => setShowCreateModal(false)}
        title={createParentId ? `新增子${catLabel}` : `新增${catLabel}`}
        footer={
          <div className="flex w-full justify-end gap-2">
            <button
              type="button"
              onClick={() => setShowCreateModal(false)}
              className="studio-btn text-xs"
            >
              取消
            </button>
            <button
              type="button"
              onClick={() => handleCreateAsset()}
              disabled={!newName.trim() || creatingAsset}
              className="studio-btn-primary text-xs"
            >
              {creatingAsset ? '提交中...' : '确认新增'}
            </button>
          </div>
        }
      >
        <div className="space-y-3.5">
          <div className="grid grid-cols-2 gap-3">
            <div className={tab === 'character' ? '' : 'col-span-2'}>
              <label className="mb-1 block text-xs text-[var(--text-secondary)]">名称</label>
              <input
                className="studio-input"
                placeholder={createParentId ? '如：林晚 · 礼服' : `输入${catLabel}名称`}
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
              />
            </div>
            {tab === 'character' && (
              <div>
                <label className="mb-1 block text-xs text-[var(--text-secondary)]">角色类型</label>
                <select
                  className="studio-input"
                  value={newRoleType}
                  onChange={(e) => setNewRoleType(e.target.value)}
                >
                  <option value="主角">主角</option>
                  <option value="配角">配角</option>
                  <option value="群演">群演</option>
                </select>
              </div>
            )}
          </div>
          <div>
            <label className="mb-1 block text-xs text-[var(--text-secondary)]">设定描述</label>
            <textarea
              rows={3}
              className="studio-input text-xs"
              placeholder="外貌、服装材质、光影氛围..."
              value={newDesc}
              onChange={(e) => setNewDesc(e.target.value)}
            />
          </div>
          <div>
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <label className="text-xs text-[var(--text-secondary)]">
                关联集数
                <span className="ml-1.5 text-[11px] font-medium text-[var(--accent-text)]">
                  （已选 {newEpTags.length} 集）
                </span>
              </label>
              {episodes.length > 0 && (
                <div className="flex items-center gap-2 text-[11px]">
                  <button
                    type="button"
                    onClick={() => setNewEpTags(episodes.map((ep) => ep.episode_number))}
                    className="text-[var(--accent-text)] hover:underline cursor-pointer"
                  >
                    全选
                  </button>
                  {newEpTags.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setNewEpTags([])}
                      className="text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                    >
                      清空
                    </button>
                  )}
                </div>
              )}
            </div>
            <div className="flex flex-wrap gap-1.5">
              {episodes.map((ep) => {
                const checked = newEpTags.includes(ep.episode_number)
                return (
                  <button
                    key={ep.id}
                    type="button"
                    onClick={() =>
                      setNewEpTags((prev) =>
                        checked
                          ? prev.filter((x) => x !== ep.episode_number)
                          : [...prev, ep.episode_number],
                      )
                    }
                    className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs transition cursor-pointer ${
                      checked
                        ? 'bg-[var(--accent)] font-semibold text-white shadow-sm ring-1 ring-[var(--accent)]'
                        : 'bg-[var(--bg-subtle)] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    {checked && <Check className="h-3 w-3 shrink-0" />}
                    第{ep.episode_number}集
                  </button>
                )
              })}
            </div>
          </div>
          <div>
            <label className="mb-1.5 block text-xs text-[var(--text-secondary)]">
              图片（可选，可直接上传）
            </label>
            <div className="card-subtle flex items-center justify-between gap-3 p-2.5">
              {newImagePreview && newImageFile ? (
                <>
                  <div className="flex items-center gap-2.5 min-w-0">
                    <img
                      src={newImagePreview}
                      alt={newImageFile.name}
                      onClick={() => setLightbox({ src: newImagePreview, title: newImageFile.name })}
                      className="h-12 w-16 shrink-0 cursor-zoom-in rounded-lg object-cover"
                      style={{ backgroundColor: 'var(--bg-media)' }}
                      title="点击放大查看"
                    />
                    <span className="truncate text-xs text-[var(--text-primary)]">
                      {newImageFile.name}
                    </span>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <label className="studio-btn cursor-pointer text-[11px] py-1 px-2.5 bg-[var(--bg-surface)]">
                      <Upload className="h-3 w-3 text-[var(--accent)]" /> 替换
                      <input
                        type="file"
                        accept="image/*"
                        className="hidden"
                        onChange={(e) => {
                          const f = e.target.files?.[0]
                          e.target.value = ''
                          if (!f) return
                          if (newImagePreview) URL.revokeObjectURL(newImagePreview)
                          setNewImageFile(f)
                          setNewImagePreview(URL.createObjectURL(f))
                        }}
                      />
                    </label>
                    <button
                      type="button"
                      onClick={() => {
                        if (newImagePreview) URL.revokeObjectURL(newImagePreview)
                        setNewImageFile(null)
                        setNewImagePreview(null)
                      }}
                      className="rounded-lg px-2 py-1 text-[11px] text-[var(--text-muted)] hover:bg-[var(--danger-soft)] hover:text-[var(--danger)] transition"
                    >
                      清除
                    </button>
                  </div>
                </>
              ) : (
                <>
                  <span className="text-xs text-[var(--text-muted)]">
                    未选择图片（也可新增后再 AI 生图或上传）
                  </span>
                  <label className="studio-btn cursor-pointer text-xs py-1.5 px-3 bg-[var(--bg-surface)] shrink-0">
                    <Upload className="h-3.5 w-3.5 text-[var(--accent)]" /> 上传图片
                    <input
                      type="file"
                      accept="image/*"
                      className="hidden"
                      onChange={(e) => {
                        const f = e.target.files?.[0]
                        e.target.value = ''
                        if (!f) return
                        if (newImagePreview) URL.revokeObjectURL(newImagePreview)
                        setNewImageFile(f)
                        setNewImagePreview(URL.createObjectURL(f))
                      }}
                    />
                  </label>
                </>
              )}
            </div>
          </div>

          {tab === 'character' && (
            <div>
              <label className="mb-1 block text-xs text-[var(--text-secondary)]">音色描述</label>
              <input
                className="studio-input text-xs"
                placeholder="如：清冷干练女声"
                value={newVoiceDesc}
                onChange={(e) => setNewVoiceDesc(e.target.value)}
              />
            </div>
          )}
        </div>
      </Modal>

      {/* Voice Binding Modal (Local Audio Upload / Replace / Delete) */}
      <Modal
        open={Boolean(voiceAsset)}
        onClose={() => setVoiceAsset(null)}
        title={`${voiceAsset?.voice_config?.sample_audio_url ? '管理角色参考音色' : '上传角色参考音色'} · ${voiceAsset?.name || ''}`}
        subtitle="上传或替换提取的人物原声音频，在分镜引用该人物时自动同步带出音色参考"
        footer={
          <div className="flex w-full items-center justify-between gap-2">
            <div>
              {voiceAsset?.voice_config?.sample_audio_url && (
                <button
                  type="button"
                  onClick={() => voiceAsset && handleDeleteVoice(voiceAsset, voiceSyncAll)}
                  className="inline-flex items-center gap-1 rounded-xl px-3 py-1.5 text-xs font-medium text-[var(--danger)] hover:bg-[var(--danger-soft)] transition"
                >
                  <Trash2 className="h-3.5 w-3.5" /> 删除音色
                </button>
              )}
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setVoiceAsset(null)}
                className="studio-btn text-xs"
              >
                取消
              </button>
              <button
                type="button"
                onClick={() => handleSaveVoice()}
                disabled={!voiceFile}
                className="studio-btn-primary text-xs"
              >
                {voiceAsset?.voice_config?.sample_audio_url ? '替换并保存' : '上传并绑定'}
              </button>
            </div>
          </div>
        }
      >
        <div className="space-y-4">
          {voiceAsset?.voice_config?.sample_audio_url && (
            <div className="card-subtle p-3 space-y-2">
              <div className="flex items-center justify-between gap-2 text-[11px] text-[var(--text-secondary)]">
                <span>当前已绑定：{voiceAsset.voice_config.name || '角色原声'}</span>
                <button
                  type="button"
                  onClick={() => voiceAsset && handleDeleteVoice(voiceAsset, voiceSyncAll)}
                  className="inline-flex items-center gap-1 text-[var(--danger)] hover:underline"
                >
                  <Trash2 className="h-3 w-3" /> 删除
                </button>
              </div>
              <audio
                controls
                src={voiceAsset.voice_config.sample_audio_url}
                className="h-8 w-full"
              />
            </div>
          )}

          <div>
            <label className="mb-1 block text-xs text-[var(--text-secondary)]">音色名称</label>
            <input
              className="studio-input text-xs"
              value={voiceName}
              onChange={(e) => setVoiceName(e.target.value)}
            />
          </div>

          <div className="card-subtle p-5 text-center space-y-2.5">
            <p className="text-xs text-[var(--text-secondary)]">
              {voiceAsset?.voice_config?.sample_audio_url
                ? '选择新的单人原声音频文件以替换当前音色 · MP3 / WAV / M4A'
                : '上传从生成视频中提取的单人原声 · MP3 / WAV / M4A'}
            </p>
            <label className="studio-btn cursor-pointer text-xs bg-[var(--bg-surface)] inline-flex">
              <Upload className="h-3.5 w-3.5 text-[var(--accent)]" />
              {voiceFile
                ? voiceFile.name
                : voiceAsset?.voice_config?.sample_audio_url
                  ? '选择新音频替换'
                  : '选择音频文件'}
              <input
                type="file"
                accept="audio/*"
                className="hidden"
                onChange={(e) => setVoiceFile(e.target.files?.[0] || null)}
              />
            </label>
          </div>

          <label className="flex items-center gap-2 text-xs text-[var(--text-secondary)] cursor-pointer">
            <input
              type="checkbox"
              checked={voiceSyncAll}
              onChange={(e) => setVoiceSyncAll(e.target.checked)}
              className="rounded accent-[var(--accent)]"
            />
            同步至该角色全部子形象
          </label>
        </div>
      </Modal>

      {/* Batch Generate Selective Picker Modal */}
      <Modal
        open={showBatchModal}
        onClose={() => setShowBatchModal(false)}
        title={`批量生图（已选 ${batchSelectedIds.length} 项）`}
        maxWidthClass="max-w-2xl"
        footer={
          <div className="flex w-full items-center justify-between gap-2">
            <span className="text-xs text-[var(--text-secondary)]">
              已勾选 <strong className="text-[var(--text-primary)]">{batchSelectedIds.length}</strong> /{' '}
              {batchEligibleAssets.length} 项
              {(() => {
                const m = imageCatalog.find((x) => x.key === batchModelId)
                const opt = m?.resolution_options?.[0]
                if (opt && opt.price > 0 && batchSelectedIds.length > 0) {
                  const unit = m?.price_label?.includes('算力')
                    ? '算力'
                    : m?.price_label?.includes('积分')
                      ? '积分'
                      : ''
                  const total = opt.price * batchSelectedIds.length
                  const fmt =
                    total < 1
                      ? total.toFixed(3).replace(/0+$/, '').replace(/\.$/, '')
                      : total.toFixed(2).replace(/\.?0+$/, '')
                  return (
                    <span className="ml-2 rounded-md bg-amber-500/12 px-1.5 py-0.5 font-mono text-[11px] font-semibold text-amber-700 dark:text-amber-300">
                      预估 {fmt}
                      {unit}
                    </span>
                  )
                }
                return null
              })()}
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setShowBatchModal(false)}
                className="studio-btn text-xs"
              >
                取消
              </button>
              <button
                type="button"
                onClick={handleBatchGenerate}
                disabled={batchSelectedIds.length === 0}
                className="studio-btn-primary text-xs"
              >
                <Sparkles className="h-3.5 w-3.5" /> 开始批量生图 ({batchSelectedIds.length})
              </button>
            </div>
          </div>
        }
      >
        <div className="space-y-3.5">
          {/* Model + Ratio + Resolution */}
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-12">
            <div className="sm:col-span-6">
              <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">生图模型</label>
              <select
                className="studio-input text-xs py-1.5"
                value={batchModelId}
                onChange={(e) => {
                  const nextKey = e.target.value
                  setBatchModelId(nextKey)
                  const m = imageCatalog.find((x) => x.key === nextKey)
                  if (m && m.resolutions.length > 0 && !m.resolutions.includes(batchRes)) {
                    setBatchRes(m.resolutions[0])
                  }
                }}
              >
                {imageCatalog.map((m) => (
                  <option key={m.key} value={m.key}>
                    {m.name} · {m.price_label}
                  </option>
                ))}
              </select>
            </div>
            <div className="sm:col-span-3">
              <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">尺寸比例</label>
              <select
                className="studio-input text-xs py-1.5"
                value={batchRatio}
                onChange={(e) => setBatchRatio(e.target.value)}
              >
                <option value="auto">自动</option>
                {(
                  imageCatalog.find((x) => x.key === batchModelId)?.allowed_ratios || [
                    '16:9',
                    '9:16',
                    '1:1',
                    '4:3',
                    '3:4',
                  ]
                )
                  .filter((r) => r && r !== 'auto')
                  .map((r) => (
                    <option key={r} value={r}>
                      {r}
                    </option>
                  ))}
              </select>
            </div>
            <div className="sm:col-span-3">
              <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">分辨率</label>
              <select
                className="studio-input text-xs py-1.5"
                value={batchRes}
                onChange={(e) => setBatchRes(e.target.value)}
              >
                {(
                  imageCatalog.find((x) => x.key === batchModelId)?.resolutions || [
                    '1K',
                    '2K',
                    '4K',
                  ]
                ).map((r) => (
                  <option key={r} value={r}>
                    {r}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {/* Category Filter + Quick Select Controls */}
          <div className="card-subtle p-3 space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="inline-flex rounded-xl bg-[var(--bg-surface)] p-0.5 text-[11px]">
                {(
                  [
                    ['all', `全部 (${batchEligibleAssets.length})`],
                    [
                      'character',
                      `角色 (${batchEligibleAssets.filter((a) => a.category === 'character').length})`,
                    ],
                    [
                      'scene',
                      `场景 (${batchEligibleAssets.filter((a) => a.category === 'scene').length})`,
                    ],
                    [
                      'prop',
                      `道具 (${batchEligibleAssets.filter((a) => a.category === 'prop').length})`,
                    ],
                  ] as const
                ).map(([k, lbl]) => (
                  <button
                    key={k}
                    type="button"
                    onClick={() => setBatchCatFilter(k)}
                    className={`rounded-lg px-2.5 py-1 font-medium transition ${
                      batchCatFilter === k
                        ? 'bg-[var(--accent)] text-white shadow-sm'
                        : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    {lbl}
                  </button>
                ))}
              </div>

              <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                <button
                  type="button"
                  onClick={() => {
                    const visPending = batchVisibleAssets
                      .filter((a) => a.status !== 'ready')
                      .map((a) => a.id)
                    setBatchSelectedIds((prev) => Array.from(new Set([...prev, ...visPending])))
                  }}
                  className="rounded-lg bg-[var(--bg-surface)] px-2 py-1 text-[var(--text-secondary)] hover:text-[var(--accent-text)] transition"
                >
                  选当前待生图
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const visIds = batchVisibleAssets.map((a) => a.id)
                    setBatchSelectedIds((prev) => Array.from(new Set([...prev, ...visIds])))
                  }}
                  className="rounded-lg bg-[var(--bg-surface)] px-2 py-1 text-[var(--text-secondary)] hover:text-[var(--accent-text)] transition"
                >
                  全选当前
                </button>
                <button
                  type="button"
                  onClick={() => setBatchSelectedIds(batchEligibleAssets.map((a) => a.id))}
                  className="rounded-lg bg-[var(--bg-surface)] px-2 py-1 text-[var(--text-secondary)] hover:text-[var(--accent-text)] transition"
                >
                  全选全部
                </button>
                <button
                  type="button"
                  onClick={() => setBatchSelectedIds([])}
                  className="rounded-lg bg-[var(--bg-surface)] px-2 py-1 text-[var(--text-muted)] hover:text-[var(--danger)] transition"
                >
                  清空
                </button>
              </div>
            </div>

            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-[var(--text-muted)]" />
              <input
                className="studio-input py-1 pl-8 text-xs"
                placeholder="筛选角色 / 场景 / 道具名称..."
                value={batchSearch}
                onChange={(e) => setBatchSearch(e.target.value)}
              />
            </div>

            <div className="grid max-h-64 grid-cols-1 gap-1.5 overflow-y-auto pr-0.5 sm:grid-cols-2">
              {batchVisibleAssets.map((a) => {
                const checked = batchSelectedIds.includes(a.id)
                const catTag =
                  a.category === 'character' ? '角色' : a.category === 'scene' ? '场景' : '道具'
                return (
                  <label
                    key={a.id}
                    className={`flex cursor-pointer items-center gap-2 rounded-xl border px-2.5 py-2 text-xs transition select-none ${
                      checked
                        ? 'border-[var(--accent)] bg-[var(--accent-soft)]/60 text-[var(--text-primary)]'
                        : 'border-transparent bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() =>
                        setBatchSelectedIds((prev) =>
                          prev.includes(a.id) ? prev.filter((x) => x !== a.id) : [...prev, a.id],
                        )
                      }
                      className="h-3.5 w-3.5 shrink-0 accent-[var(--accent)] rounded"
                    />
                    <div
                      className="h-7 w-7 shrink-0 overflow-hidden rounded-lg flex items-center justify-center text-[9px] text-[var(--text-muted)]"
                      style={{ backgroundColor: 'var(--bg-media)' }}
                    >
                      {a.image_url ? (
                        <img src={a.image_url} alt={a.name} className="h-full w-full object-cover" />
                      ) : (
                        '待图'
                      )}
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-medium text-[11.5px] text-[var(--text-primary)]">
                        {a.name}
                      </div>
                      <div className="flex items-center gap-1.5 text-[10px]">
                        <span className="text-[var(--text-muted)]">{catTag}</span>
                        <span
                          className={
                            a.status === 'ready'
                              ? 'text-[var(--success)]'
                              : 'text-amber-600 dark:text-amber-400'
                          }
                        >
                          {a.status === 'ready' ? '已出图' : '待生图'}
                        </span>
                      </div>
                    </div>
                  </label>
                )
              })}
              {batchVisibleAssets.length === 0 && (
                <div className="col-span-full py-6 text-center text-xs text-[var(--text-muted)]">
                  没有匹配的资产
                </div>
              )}
            </div>
          </div>
        </div>
      </Modal>

      {/* Wash Image (洗图) Modal */}
      <Modal
        open={showWashModal && Boolean(selectedAsset)}
        onClose={() => setShowWashModal(false)}
        title={`洗图 · ${selectedAsset?.name || ''}`}
        subtitle="以当前图片为无损参考重新精修画质与材质，原图保留在历史版本中"
        maxWidthClass="max-w-3xl"
        footer={
          <div className="flex w-full items-center justify-end gap-2">
            <button
              type="button"
              onClick={() => setShowWashModal(false)}
              className="studio-btn text-xs"
            >
              取消
            </button>
            <button
              type="button"
              disabled={washSubmitting || !washPrompt.trim()}
              onClick={async () => {
                if (!projectId || !selectedAsset) return
                setWashSubmitting(true)
                const aid = selectedAsset.id
                setSubmittingAssetIds((prev) => (prev.includes(aid) ? prev : [...prev, aid]))
                try {
                  const chosen = imageCatalog.find((m) => m.key === washModelId)
                  const washHasQuality = ['zhenzhen-image-g-v2.6-lowprice', 'tt-image-2.5', 'tt-image-2.6'].includes(
                    chosen?.model_id || '',
                  )
                  await api.generateAssetImage(projectId, aid, {
                    provider_id: washModelId || undefined,
                    prompt: washPrompt.trim(),
                    resolution: washRes,
                    quality: washHasQuality ? washQuality : undefined,
                    ratio: washRatio,
                    mode: 'wash',
                    reference_asset_ids: [aid],
                  })
                  setShowWashModal(false)
                  await refreshTasks()
                  await loadData()
                  notify(`已提交洗图任务 · ${selectedAsset.name}`, 'success')
                } catch (err: any) {
                  notify(err.message || '提交洗图失败', 'error')
                } finally {
                  setWashSubmitting(false)
                  setSubmittingAssetIds((prev) => prev.filter((x) => x !== aid))
                }
              }}
              className="studio-btn-primary text-xs px-5"
            >
              {washSubmitting ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Wand2 className="h-3.5 w-3.5" />
              )}
              {washSubmitting ? '提交中...' : '开始洗图'}
            </button>
          </div>
        }
      >
        {(() => {
          const washModelObj = imageCatalog.find((x) => x.key === washModelId) || imageCatalog[0]
          const washHasQuality = ['zhenzhen-image-g-v2.6-lowprice', 'tt-image-2.5', 'tt-image-2.6'].includes(
            washModelObj?.model_id || '',
          )
          const washRatios = (
            washModelObj?.allowed_ratios || ['16:9', '9:16', '1:1', '4:3', '3:4']
          ).filter((r) => r && r !== 'auto')
          const washResList = washModelObj?.resolutions || ['1K', '2K', '4K']
          return (
            <div className="space-y-4">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-12">
                <div className={washHasQuality ? 'sm:col-span-5' : 'sm:col-span-6'}>
                  <label className="mb-1.5 block text-xs text-[var(--text-secondary)]">洗图模型</label>
                  <select
                    className="studio-input text-xs"
                    value={washModelId}
                    onChange={(e) => {
                      const nextKey = e.target.value
                      setWashModelId(nextKey)
                      const found = imageCatalog.find((x) => x.key === nextKey)
                      if (found && found.resolutions.length > 0 && !found.resolutions.includes(washRes)) {
                        setWashRes(found.resolutions[0])
                      }
                    }}
                  >
                    {imageCatalog.map((m) => (
                      <option key={m.key} value={m.key}>
                        {m.name} · {m.price_label}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="sm:col-span-3">
                  <label className="mb-1.5 block text-xs text-[var(--text-secondary)]">尺寸比例</label>
                  <select
                    className="studio-input text-xs"
                    value={washRatio}
                    onChange={(e) => setWashRatio(e.target.value)}
                  >
                    <option value="auto">自动（按提示词）</option>
                    {washRatios.map((r) => (
                      <option key={r} value={r}>
                        {r}
                      </option>
                    ))}
                  </select>
                </div>
                <div className={washHasQuality ? 'sm:col-span-2' : 'sm:col-span-3'}>
                  <label className="mb-1.5 block text-xs text-[var(--text-secondary)]">分辨率</label>
                  <select
                    className="studio-input text-xs"
                    value={washRes}
                    onChange={(e) => setWashRes(e.target.value)}
                  >
                    {washResList.map((r) => (
                      <option key={r} value={r}>
                        {r}
                      </option>
                    ))}
                  </select>
                </div>
                {washHasQuality && (
                  <div className="sm:col-span-2">
                    <label className="mb-1.5 block text-xs text-[var(--text-secondary)]">画质</label>
                    <select
                      className="studio-input text-xs"
                      value={washQuality}
                      onChange={(e) => setWashQuality(e.target.value)}
                    >
                      <option value="低画质">低画质</option>
                      <option value="标准画质">标准画质</option>
                      <option value="高清画质">高清画质</option>
                    </select>
                  </div>
                )}
              </div>

              <div className="space-y-1.5">
                <div className="text-xs text-[var(--text-secondary)]">
                  快捷洗图提示词（点击填入，支持下方自由修改）
                </div>
                <div className="grid grid-cols-2 gap-2">
                  {WASH_PRESETS.map((p) => {
                    const active = washPresetId === p.id
                    return (
                      <button
                        key={p.id}
                        type="button"
                        onClick={() => {
                          setWashPresetId(p.id)
                          setWashPrompt(p.prompt)
                        }}
                        className={`rounded-xl px-3 py-2 text-left text-xs font-medium transition border ${
                          active
                            ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent-text)] shadow-sm'
                            : 'border-[var(--hairline)] bg-[var(--bg-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]'
                        }`}
                      >
                        {p.label}
                      </button>
                    )
                  })}
                </div>
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-xs text-[var(--text-secondary)]">
                  <span>洗图提示词</span>
                  <span className="text-[11px] text-[var(--text-muted)]">{washPrompt.length} 字</span>
                </div>
                <textarea
                  rows={10}
                  value={washPrompt}
                  onChange={(e) => setWashPrompt(e.target.value)}
                  className="studio-input font-mono text-xs leading-6 resize-y"
                  placeholder="点击上方候选洗图提示词，或直接编辑..."
                />
              </div>
            </div>
          )
        })()}
      </Modal>

      {/* Asset Version Prompt Inspector Modal */}
      <Modal
        open={Boolean(inspectingVersion)}
        onClose={() => setInspectingVersion(null)}
        title={`历史版本提示词 · ${inspectingVersion?.label || ''}`}
        subtitle={
          inspectingVersion
            ? `${inspectingVersion.resolution || ''}${inspectingVersion.quality ? ` · ${inspectingVersion.quality}` : ''}${inspectingVersion.created_at ? ` · ${inspectingVersion.created_at.replace('T', ' ').slice(0, 16)}` : ''}`
            : ''
        }
        maxWidthClass="max-w-2xl"
        footer={
          inspectingVersion ? (
            <div className="flex w-full items-center justify-between gap-2">
              <button
                type="button"
                onClick={async () => {
                  const clean = (inspectingVersion.prompt || '')
                    .replace(/\[\[asset:[^|\]]+\|([^\]]+)\]\]/g, '@$1')
                    .trim()
                  if (!clean) {
                    notify('该版本暂无提示词', 'info')
                    return
                  }
                  await navigator.clipboard.writeText(clean)
                  notify('已复制该版本提示词', 'success')
                }}
                className="studio-btn text-xs"
              >
                <Copy className="h-3.5 w-3.5 text-[var(--accent)]" /> 复制提示词
              </button>
              <div className="flex items-center gap-2">
                {inspectingVersion.prompt?.trim() && (
                  <button
                    type="button"
                    onClick={() => {
                      setDetailPrompt(inspectingVersion.prompt)
                      setInspectingVersion(null)
                      notify(`已将 ${inspectingVersion.label} 的提示词填入编辑框`, 'success')
                    }}
                    className="studio-btn text-xs"
                  >
                    填入提示词框
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setInspectingVersion(null)}
                  className="studio-btn-primary text-xs"
                >
                  关闭
                </button>
              </div>
            </div>
          ) : null
        }
      >
        {inspectingVersion && (
          <div className="space-y-3">
            {inspectingVersion.image_url && (
              <div
                className="flex max-h-56 items-center justify-center overflow-hidden rounded-2xl p-2"
                style={{ backgroundColor: 'var(--bg-media)' }}
              >
                <img
                  src={inspectingVersion.image_url}
                  alt={inspectingVersion.label}
                  onClick={() =>
                    setLightbox({
                      src: inspectingVersion.image_url,
                      title: `${selectedAsset?.name || ''} · ${inspectingVersion.label}`,
                    })
                  }
                  title="点击放大查看原图"
                  className="max-h-52 cursor-zoom-in object-contain rounded-xl"
                />
              </div>
            )}
            <div className="max-h-[45vh] overflow-y-auto rounded-2xl bg-[var(--bg-subtle)] p-4 whitespace-pre-wrap break-words text-xs leading-7 text-[var(--text-primary)]">
              {(inspectingVersion.prompt || '')
                .replace(/\[\[asset:[^|\]]+\|([^\]]+)\]\]/g, '@$1')
                .trim() || '（该版本为手动上传或未记录提示词）'}
            </div>
          </div>
        )}
      </Modal>

      {/* Asset Image Editor & One-Click Small Head Masking */}
      {selectedAsset?.image_url && (
        <AssetImageEditorModal
          open={editorOpen}
          onClose={() => {
            setEditorOpen(false)
            setEditorAutoMask(false)
          }}
          imageUrl={selectedAsset.image_url}
          assetName={selectedAsset.name}
          isCharacter={selectedAsset.category === 'character'}
          autoMaskOnOpen={editorAutoMask}
          onNotify={notify}
          onSave={async (file, versionLabel) => {
            if (!projectId) return
            await api.uploadAssetImage(projectId, selectedAsset.id, file, versionLabel)
            await loadData()
            notify(`已保存新版本（${versionLabel}），历史原图已保留`, 'success')
          }}
        />
      )}

      <ImageLightboxModal
        open={Boolean(lightbox)}
        src={lightbox?.src || null}
        title={lightbox?.title}
        onClose={() => setLightbox(null)}
      />

      {/* View Full Asset Name & Rename Modal */}
      <Modal
        open={Boolean(renamingAsset)}
        onClose={() => setRenamingAsset(null)}
        title="查看与修改名称"
        maxWidthClass="max-w-md"
        footer={
          <div className="flex w-full justify-end gap-2">
            <button
              type="button"
              onClick={() => setRenamingAsset(null)}
              className="studio-btn text-xs"
            >
              取消
            </button>
            <button
              type="button"
              disabled={!renameDraft.trim() || renameSaving}
              onClick={async () => {
                if (!projectId || !renamingAsset || !renameDraft.trim()) return
                setRenameSaving(true)
                try {
                  const nextName = renameDraft.trim()
                  await api.updateAsset(projectId, renamingAsset.id, { name: nextName })
                  setRenamingAsset(null)
                  await loadData()
                  notify(`已更名为「${nextName}」`, 'success')
                } catch (e: any) {
                  notify(e.message || '修改名称失败', 'error')
                } finally {
                  setRenameSaving(false)
                }
              }}
              className="studio-btn-primary text-xs"
            >
              {renameSaving ? '保存中...' : '保存名称'}
            </button>
          </div>
        }
      >
        <div className="space-y-2.5">
          <div className="text-[11px] text-[var(--text-muted)]">完整名称（修改后将同步更新至所有引用处）</div>
          <input
            autoFocus
            className="studio-input text-xs"
            value={renameDraft}
            onChange={(e) => setRenameDraft(e.target.value)}
            onKeyDown={async (e) => {
              if (e.key === 'Enter' && renameDraft.trim() && !renameSaving && projectId && renamingAsset) {
                e.preventDefault()
                setRenameSaving(true)
                try {
                  const nextName = renameDraft.trim()
                  await api.updateAsset(projectId, renamingAsset.id, { name: nextName })
                  setRenamingAsset(null)
                  await loadData()
                  notify(`已更名为「${nextName}」`, 'success')
                } catch (err: any) {
                  notify(err.message || '修改名称失败', 'error')
                } finally {
                  setRenameSaving(false)
                }
              }
            }}
          />
        </div>
      </Modal>
    </AppLayout>
  )
}
