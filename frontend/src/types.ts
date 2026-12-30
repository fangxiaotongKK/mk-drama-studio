export interface ProjectStats {
  episodes: number
  assets_ready: number
  assets_total: number
  shots_ready: number
  shots_total: number
}

export interface ProjectSummary {
  synopsis?: string
  genre?: string
  tone?: string
  era?: string
  total_episodes?: number
  estimated_duration?: string
  main_characters?: Array<{
    name: string
    alias?: string
    desire?: string
    arc?: string
  }>
  relationships?: string[]
}

export interface Project {
  id: string
  name: string
  region: string
  style_type: string
  style_name: string
  style_prompt: string
  video_ratio: string
  scene_ratio: string
  image_resolution: string
  video_resolution: string
  optimize_script_format: boolean
  summary: ProjectSummary
  storyboard_rules?: string
  cover_url?: string | null
  stats: ProjectStats
  created_at: string
  updated_at: string
}

export interface Episode {
  id: string
  project_id: string
  episode_number: number
  title: string
  script_content: string
  status: string
  deleted_at?: string | null
  shots_total: number
  shots_ready: number
  total_duration: number
  asset_counts: {
    character: number
    scene: number
    prop: number
  }
  created_at: string
  updated_at: string
}

export interface AssetVersion {
  id: string
  version_number: number
  label: string
  image_url: string
  prompt: string
  model_id?: string | null
  resolution?: string
  quality?: string
  is_selected: boolean
  created_at: string
}

export interface VoiceConfig {
  name?: string
  mode?: 'ai' | 'upload'
  description?: string
  sample_audio_url?: string
  provider_id?: string
  sync_all_variants?: boolean
}

export interface Asset {
  id: string
  project_id: string
  category: 'character' | 'scene' | 'prop' | 'material' | 'audio' | 'undefined'
  parent_id?: string | null
  name: string
  role_type?: string | null
  description: string
  prompt: string
  episode_tags: number[]
  image_url?: string | null
  reference_images: string[]
  voice_config: VoiceConfig
  status: 'pending' | 'generating' | 'ready'
  deleted_at?: string | null
  versions: AssetVersion[]
  created_at: string
  updated_at: string
}

export interface BoundAsset {
  slot: number
  asset_id: string
  name: string
  category: string
  image_url?: string
}

export interface ShotVersion {
  id: string
  version_number: number
  kind: 'video' | 'first_frame' | 'last_frame' | 'upscale' | 'de_subtitle'
  label: string
  media_url: string
  prompt: string
  model_id?: string | null
  resolution?: string
  duration?: number
  is_selected: boolean
  created_at: string
}

export interface Shot {
  id: string
  episode_id: string
  project_id: string
  order_index: number
  scene_code: string
  scene_title: string
  prompt: string
  bound_assets: BoundAsset[]
  generation_mode: 'multi_ref' | 'first_last_frame'
  first_frame_url?: string | null
  last_frame_url?: string | null
  staging_image_url?: string | null
  staging_config: Record<string, any>
  video_model_id?: string | null
  image_model_id?: string | null
  resolution: string
  duration: number
  video_url?: string | null
  audio_url?: string | null
  status: 'pending' | 'generating' | 'ready'
  deleted_at?: string | null
  versions: ShotVersion[]
  created_at: string
  updated_at: string
}

export type CapabilityType = 'llm' | 'image' | 'video'

export interface ModelProvider {
  id: string
  capability: CapabilityType
  name: string
  protocol: string
  base_url: string
  api_key: string
  model_name: string
  is_enabled: boolean
  is_default: boolean
  cost_label: string
  config: Record<string, any>
  created_at: string
  updated_at: string
}

export interface CatalogModelItem {
  key: string
  provider_id: string
  provider_name: string
  model_id: string
  name: string
  resolutions: string[]
  resolution_options: Array<{ value: string; price: number }>
  quality_options?: Array<{ value: string; label: string }>
  format_options?: Array<{ value: string; label: string }>
  allowed_durations: number[]
  allowed_ratios: string[]
  max_images: number
  max_audios?: number | null
  billing_mode: string
  price_label: string
  reference_mode: string
  is_pinned?: boolean
}

export interface PinnedModelsMap {
  image: string[]
  video: string[]
}

export interface StudioTask {
  id: string
  project_id?: string | null
  episode_id?: string | null
  target_type: string
  target_id?: string | null
  task_type: string
  title: string
  provider_id?: string | null
  status: 'queued' | 'running' | 'succeeded' | 'failed'
  progress: number
  payload: Record<string, any>
  result: Record<string, any>
  error_message?: string | null
  created_at: string
  updated_at: string
}

export interface DialogueDiffOp {
  op: 'equal' | 'delete' | 'insert'
  text: string
}

export interface DialogueCheckLine {
  index: number
  kind: 'scene' | 'action' | 'dialogue'
  raw: string
  speaker: string
  speech: string
  lang: string
  in_shot: boolean
  status: 'match' | 'mismatch' | 'missing' | null
  start: number | null
  end: number | null
  spoken_text: string
  similarity: number | null
  diff: DialogueDiffOp[]
}

export interface DialogueCheckResult {
  fingerprint: string
  language: string
  duration: number
  summary: {
    total: number
    matched: number
    mismatched: number
    missing: number
  }
  lines: DialogueCheckLine[]
  spoken_segments: Array<{ start: number; end: number; text: string }>
  extra_segments: Array<{ start: number; end: number; text: string }>
}

export interface ScheduledVideoJob {
  id: string
  project_id: string
  episode_id: string
  scope: 'shot' | 'episode'
  shot_ids: string[]
  provider_id?: string | null
  model_name?: string | null
  resolution?: string | null
  interval_sec: number
  scheduled_label: string
  scheduled_ts: number
  status: 'pending' | 'triggered' | 'cancelled'
  created_at: string
  triggered_at?: string | null
}

export type CanvasNodeType = 'image' | 'video' | 'image_gen' | 'video_gen' | 'text'

export interface CanvasViewport {
  x: number
  y: number
  zoom: number
}

export interface CanvasNodeVersion {
  id: string
  mediaUrl: string
  mediaPath?: string | null
  naturalWidth?: number
  naturalHeight?: number
  w?: number
  h?: number
  prompt?: string
  modelKey?: string
  modelName?: string
  ratio?: string
  resolution?: string
  duration?: number
  taskId?: string | null
  createdAt?: string
}

export interface CanvasNode {
  id: string
  type: CanvasNodeType
  x: number
  y: number
  w: number
  h: number
  title: string
  status?: 'idle' | 'generating' | 'ready' | 'failed'
  error?: string | null
  taskId?: string | null
  // Media fields (image / video nodes)
  mediaUrl?: string
  mediaPath?: string
  naturalWidth?: number
  naturalHeight?: number
  // Version history for regenerated nodes
  versions?: CanvasNodeVersion[]
  activeVersionId?: string
  // Provenance for assets dragged from project library
  assetId?: string
  assetProjectId?: string
  assetCategory?: string
  hasVoice?: boolean
  voiceName?: string
  sampleAudioUrl?: string
  // Generator fields (image_gen / video_gen nodes)
  prompt?: string
  modelKey?: string
  modelName?: string
  ratio?: string
  resolution?: string
  quality?: string
  outputFormat?: string
  count?: number
  duration?: number
  excludedVoiceAssetIds?: string[]
}

export interface CanvasEdge {
  id: string
  source: string
  target: string
}

export interface CanvasSummary {
  id: string
  name: string
  scope: 'global' | 'project' | 'episode'
  project_id?: string | null
  episode_id?: string | null
  node_count: number
  edge_count: number
  cover_url?: string | null
  created_at: string
  updated_at: string
}

export interface CanvasDoc extends CanvasSummary {
  viewport: CanvasViewport
  nodes: CanvasNode[]
  edges: CanvasEdge[]
}

export interface CanvasBrowseAsset {
  id: string
  project_id: string
  project_name: string
  category: string
  parent_id?: string | null
  name: string
  role_type?: string | null
  episode_tags: number[]
  image_url: string
  image_path?: string | null
  has_voice: boolean
  voice_name?: string | null
  sample_audio_url?: string | null
  status: string
  updated_at: string
}

export interface HDEnhanceConfig {
  primary_model_key: string
  fallback_model_key: string
  use_fallback: boolean
  ratio: string
  resolution: string
  prompt: string
  default_prompt: string
}

export interface HDEnhanceImageResult {
  image_data_url: string
  width: number
  height: number
  ratio_used: string
  resolution_used: string
  model_key_used: string
  model_used: string
  used_fallback: boolean
  primary_error?: string | null
}

export interface TaskConcurrencyConfig {
  image: number
  video: number
  other: number
  active: {
    image: number
    video: number
    other: number
  }
  queued: {
    image: number
    video: number
    other: number
  }
  limits: {
    image: [number, number]
    video: [number, number]
    other: [number, number]
  }
  defaults: {
    image: number
    video: number
    other: number
  }
}
