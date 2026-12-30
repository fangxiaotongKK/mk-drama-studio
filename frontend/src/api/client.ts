import type {
  Asset,
  CanvasBrowseAsset,
  CanvasDoc,
  CanvasEdge,
  CanvasNode,
  CanvasSummary,
  CanvasViewport,
  CapabilityType,
  CatalogModelItem,
  DialogueCheckResult,
  Episode,
  HDEnhanceConfig,
  HDEnhanceImageResult,
  ModelProvider,
  Project,
  ScheduledVideoJob,
  Shot,
  StudioTask,
  TaskConcurrencyConfig,
} from '../types'
import { broadcastStudioMutation } from '../utils/crossTabSync'

async function req<T>(url: string, options?: RequestInit): Promise<T> {
  const res = await fetch(url, options)
  if (!res.ok) {
    let msg = `请求失败 (${res.status})`
    try {
      const err = await res.json()
      msg = err.detail || err.message || msg
    } catch {
      // ignore
    }
    throw new Error(msg)
  }
  const data = await res.json()
  broadcastStudioMutation(url, options?.method)
  return data
}

function jsonReq<T>(url: string, method: string, body?: unknown): Promise<T> {
  return req<T>(url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
}

export const api = {
  // Projects
  listProjects: () => req<Project[]>('/api/projects'),
  getProject: (id: string) => req<Project>(`/api/projects/${id}`),
  createProject: (formData: FormData) =>
    req<Project>('/api/projects', { method: 'POST', body: formData }),
  updateProject: (id: string, data: Partial<Project>) =>
    jsonReq<Project>(`/api/projects/${id}`, 'PATCH', data),
  deleteProject: (id: string) => jsonReq<{ ok: boolean }>(`/api/projects/${id}`, 'DELETE'),

  // Episodes & Script
  listEpisodes: (projectId: string, includeDeleted = false) =>
    req<Episode[]>(`/api/projects/${projectId}/episodes?include_deleted=${includeDeleted}`),
  createEpisode: (projectId: string, data: { title: string; script_content: string }) =>
    jsonReq<Episode>(`/api/projects/${projectId}/episodes`, 'POST', data),
  supplementScript: (projectId: string, formData: FormData) =>
    req<{ added: number; episodes: Episode[] }>(`/api/projects/${projectId}/episodes/supplement`, {
      method: 'POST',
      body: formData,
    }),
  updateEpisode: (projectId: string, episodeId: string, data: Partial<Episode>) =>
    jsonReq<Episode>(`/api/projects/${projectId}/episodes/${episodeId}`, 'PATCH', data),
  duplicateEpisode: (projectId: string, episodeId: string) =>
    jsonReq<{ id: string }>(`/api/projects/${projectId}/episodes/${episodeId}/duplicate`, 'POST'),
  deleteEpisode: (projectId: string, episodeId: string) =>
    jsonReq<{ ok: boolean }>(`/api/projects/${projectId}/episodes/${episodeId}`, 'DELETE'),
  restoreEpisode: (projectId: string, episodeId: string) =>
    jsonReq<{ ok: boolean }>(`/api/projects/${projectId}/episodes/${episodeId}/restore`, 'POST'),
  optimizeScript: (projectId: string, episodeId: string, providerId?: string) =>
    jsonReq<StudioTask>(
      `/api/projects/${projectId}/episodes/${episodeId}/optimize-script${providerId ? `?provider_id=${providerId}` : ''}`,
      'POST',
    ),
  parseSummary: (projectId: string, providerId?: string) =>
    jsonReq<StudioTask>(
      `/api/projects/${projectId}/parse-summary${providerId ? `?provider_id=${providerId}` : ''}`,
      'POST',
    ),
  extractAssets: (projectId: string, providerId?: string) =>
    jsonReq<StudioTask>(
      `/api/projects/${projectId}/extract-assets${providerId ? `?provider_id=${providerId}` : ''}`,
      'POST',
    ),

  // Automation & Gemini Pro Web Bridge
  getDefaultRules: (projectId: string) =>
    req<{ default_storyboard_rules: string }>(`/api/projects/${projectId}/default-rules`),
  autoParseAll: (projectId: string, providerId?: string) =>
    jsonReq<{ ok: boolean; tasks: StudioTask[] }>(`/api/projects/${projectId}/auto-parse-all`, 'POST', {
      provider_id: providerId || null,
    }),
  batchSplitAllShots: (projectId: string, providerId?: string) =>
    jsonReq<{ ok: boolean; count: number; tasks: StudioTask[] }>(
      `/api/projects/${projectId}/batch-split-all-shots`,
      'POST',
      { provider_id: providerId || null },
    ),
  exportBridgePrompt: (
    projectId: string,
    data: {
      mode: 'script_and_assets' | 'storyboard'
      episode_id?: string | null
      start_episode?: number | null
      end_episode?: number | null
      custom_script?: string | null
      storyboard_rules?: string | null
    },
  ) =>
    jsonReq<{ mode: string; prompt: string; episode_count?: number; char_count?: number }>(
      `/api/projects/${projectId}/bridge/export-prompt`,
      'POST',
      data,
    ),
  getGemInstructions: (projectId: string) =>
    req<{ instructions: string }>(`/api/projects/${projectId}/bridge/gem-instructions`),
  importBridgeJson: (
    projectId: string,
    data: { raw_json_text: string; replace_existing_shots?: boolean },
  ) =>
    jsonReq<{
      ok: boolean
      summary_updated: boolean
      episodes_synced: number
      assets_added: number
      assets_updated?: number
      shots_created: number
    }>(`/api/projects/${projectId}/bridge/import-json`, 'POST', data),
  exportSlatePrep: (
    projectId: string,
    data: {
      episode_id: string
      language?: '英文' | '中文' | '中英双语'
      duration_mode?: 'breakthrough' | 'standard'
      extra_note?: string
    },
  ) =>
    jsonReq<{
      prompt: string
      episode_number: number
      episode_title: string
      asset_counts: { character: number; scene: number; prop: number }
      ready_image_count?: number
      char_count: number
    }>(`/api/projects/${projectId}/bridge/export-slate-prep`, 'POST', data),
  openEpisodeAssetsFolder: (
    projectId: string,
    episodeId: string,
    includeMaterialIds: string[] = [],
  ) =>
    jsonReq<{
      ok: boolean
      count: number
      folder_path: string
      files: string[]
      skipped?: string[]
      opened: boolean
    }>(`/api/projects/${projectId}/bridge/open-episode-assets-folder`, 'POST', {
      episode_id: episodeId,
      open_folder: true,
      include_material_ids: includeMaterialIds,
    }),
  importSlateText: (
    projectId: string,
    data: {
      episode_id: string
      raw_text: string
      trim_ledger?: boolean
      target_shot_id?: string | null
      staging_frame_asset_id?: string | null
    },
  ) =>
    jsonReq<{
      ok: boolean
      action: 'created' | 'updated'
      shot: Shot
      parsed: {
        slate_code: string
        scene_code: string
        scene_title: string
        duration: number
        matched_count: number
        matched_assets: string[]
        unmatched_mentions: string[]
        ledger_trimmed: boolean
        has_ledger: boolean
      }
    }>(`/api/projects/${projectId}/bridge/import-slate-text`, 'POST', data),

  // Assets
  listAssets: (projectId: string, category?: string, episode?: number) => {
    const q = new URLSearchParams()
    if (category) q.set('category', category)
    if (episode !== undefined) q.set('episode', String(episode))
    const qs = q.toString()
    return req<Asset[]>(`/api/projects/${projectId}/assets${qs ? `?${qs}` : ''}`)
  },
  listDeletedAssets: (projectId: string) =>
    req<Asset[]>(`/api/projects/${projectId}/assets?only_deleted=true`),
  createAsset: (
    projectId: string,
    data: {
      category: string
      parent_id?: string | null
      name: string
      role_type?: string | null
      description?: string
      prompt?: string
      episode_tags?: number[]
      voice_description?: string
    },
  ) => jsonReq<Asset>(`/api/projects/${projectId}/assets`, 'POST', data),
  updateAsset: (projectId: string, assetId: string, data: Partial<Asset>) =>
    jsonReq<Asset>(`/api/projects/${projectId}/assets/${assetId}`, 'PATCH', data),
  deleteAsset: (projectId: string, assetId: string, permanent = false) =>
    jsonReq<{ ok: boolean; permanent?: boolean }>(
      `/api/projects/${projectId}/assets/${assetId}${permanent ? '?permanent=true' : ''}`,
      'DELETE',
    ),
  restoreAsset: (projectId: string, assetId: string) =>
    jsonReq<Asset>(`/api/projects/${projectId}/assets/${assetId}/restore`, 'POST'),
  clearAssetTrash: (projectId: string) =>
    jsonReq<{ ok: boolean; removed: number }>(`/api/projects/${projectId}/assets/trash/clear`, 'POST'),
  uploadAssetImage: (projectId: string, assetId: string, file: File, label?: string) => {
    const fd = new FormData()
    fd.append('file', file)
    if (label) fd.append('label', label)
    return req<Asset>(`/api/projects/${projectId}/assets/${assetId}/upload-image`, {
      method: 'POST',
      body: fd,
    })
  },
  clearAssetImage: (projectId: string, assetId: string) =>
    req<Asset>(`/api/projects/${projectId}/assets/${assetId}/image`, { method: 'DELETE' }),
  uploadMaterial: (projectId: string, file: File, name: string, category = 'material') => {
    const fd = new FormData()
    fd.append('file', file)
    fd.append('name', name)
    fd.append('category', category)
    return req<Asset>(`/api/projects/${projectId}/assets/upload-material`, {
      method: 'POST',
      body: fd,
    })
  },
  generateAssetImage: (
    projectId: string,
    assetId: string,
    data: {
      provider_id?: string
      prompt?: string
      resolution?: string
      quality?: string
      output_format?: string
      ratio?: string
      mode?: string
      reference_asset_ids?: string[]
    },
  ) => jsonReq<StudioTask>(`/api/projects/${projectId}/assets/${assetId}/generate`, 'POST', data),
  batchGenerateAssets: (
    projectId: string,
    category?: string,
    providerId?: string,
    ratio?: string,
    resolution?: string,
    assetIds?: string[],
    quality?: string,
    outputFormat?: string,
  ) => {
    const q = new URLSearchParams()
    if (category) q.set('category', category)
    if (providerId) q.set('provider_id', providerId)
    if (ratio) q.set('ratio', ratio)
    if (resolution) q.set('resolution', resolution)
    if (quality) q.set('quality', quality)
    if (outputFormat) q.set('output_format', outputFormat)
    return jsonReq<{ count: number; tasks: StudioTask[] }>(
      `/api/projects/${projectId}/assets/batch-generate?${q.toString()}`,
      'POST',
      assetIds && assetIds.length > 0 ? { asset_ids: assetIds } : {},
    )
  },
  selectAssetVersion: (projectId: string, assetId: string, versionId: string) =>
    jsonReq<Asset>(
      `/api/projects/${projectId}/assets/${assetId}/versions/${versionId}/select`,
      'POST',
    ),
  replaceAssetFromDraft: (
    projectId: string,
    assetId: string,
    body: { draft_asset_id: string; version_id?: string; name?: string; prompt?: string },
  ) =>
    jsonReq<Asset>(
      `/api/projects/${projectId}/assets/${assetId}/replace-from-draft`,
      'POST',
      body,
    ),
  uploadVoiceSample: (projectId: string, assetId: string, formData: FormData) =>
    req<Asset>(`/api/projects/${projectId}/assets/${assetId}/voice/upload`, {
      method: 'POST',
      body: formData,
    }),
  deleteVoiceSample: (projectId: string, assetId: string, syncAllVariants = true) =>
    jsonReq<Asset>(
      `/api/projects/${projectId}/assets/${assetId}/voice?sync_all_variants=${syncAllVariants}`,
      'DELETE',
    ),
  generateVoiceSample: (
    projectId: string,
    assetId: string,
    data: {
      provider_id?: string
      voice_name?: string
      mode?: string
      description?: string
      sample_text?: string
      sync_all_variants?: boolean
    },
  ) => jsonReq<StudioTask>(`/api/projects/${projectId}/assets/${assetId}/voice/generate`, 'POST', data),
  rewriteAssetPrompt: (projectId: string, assetId: string, prompt: string) => {
    const fd = new FormData()
    fd.append('prompt', prompt)
    return req<{ prompt: string }>(`/api/projects/${projectId}/assets/${assetId}/rewrite-prompt`, {
      method: 'POST',
      body: fd,
    })
  },
  downloadAssetsZip: (projectId: string, assetIds?: string[], targetPath?: string | null) =>
    jsonReq<{
      file_path?: string | null
      filename: string
      zip_url?: string | null
      count: number
      voice_count?: number
    }>(`/api/projects/${projectId}/assets/download-zip`, 'POST', {
      asset_ids: assetIds ?? null,
      target_path: targetPath || null,
    }),
  exportAssetsExcel: (
    projectId: string,
    layout: 'stacked' | 'single_row' = 'stacked',
    targetPath?: string | null,
  ) =>
    jsonReq<{
      file_path: string
      file_url?: string | null
      filename: string
      layout: string
      counts: {
        character_groups: number
        scene_groups: number
        prop_groups: number
        embedded_images: number
      }
    }>(`/api/projects/${projectId}/assets/export-excel`, 'POST', {
      layout,
      target_path: targetPath || null,
    }),
  importAssetsExcel: (projectId: string, file: File) => {
    const fd = new FormData()
    fd.append('file', file)
    return req<{
      ok: boolean
      created: number
      updated: number
      images_imported: number
      per_category: { character: number; scene: number; prop: number }
    }>(`/api/projects/${projectId}/assets/import-excel`, {
      method: 'POST',
      body: fd,
    })
  },
  downloadEpisodeAssetsZip: (projectId: string, episodeNumber: number) =>
    jsonReq<{
      zip_url: string
      filename: string
      count: number
      voice_count: number
      breakdown: Record<string, number>
    }>(`/api/projects/${projectId}/assets/download-episode-zip`, 'POST', {
      episode_number: episodeNumber,
    }),

  // Shots
  listShots: (projectId: string, episodeId: string, includeDeleted = false) =>
    req<Shot[]>(
      `/api/projects/${projectId}/episodes/${episodeId}/shots?include_deleted=${includeDeleted}`,
    ),
  splitShots: (projectId: string, episodeId: string, providerId?: string) =>
    jsonReq<StudioTask>(
      `/api/projects/${projectId}/episodes/${episodeId}/split-shots${providerId ? `?provider_id=${providerId}` : ''}`,
      'POST',
    ),
  createShot: (projectId: string, data: Partial<Shot> & { episode_id: string }) =>
    jsonReq<Shot>(`/api/projects/${projectId}/shots`, 'POST', data),
  updateShot: (projectId: string, shotId: string, data: Partial<Shot>) =>
    jsonReq<Shot>(`/api/projects/${projectId}/shots/${shotId}`, 'PATCH', data),
  deleteShot: (projectId: string, shotId: string) =>
    jsonReq<{ ok: boolean }>(`/api/projects/${projectId}/shots/${shotId}`, 'DELETE'),
  restoreShot: (projectId: string, shotId: string) =>
    jsonReq<Shot>(`/api/projects/${projectId}/shots/${shotId}/restore`, 'POST'),
  generateShotKeyframe: (
    projectId: string,
    shotId: string,
    data: { slot: 'first_frame' | 'last_frame'; provider_id?: string; prompt?: string },
  ) => jsonReq<StudioTask>(`/api/projects/${projectId}/shots/${shotId}/generate-keyframe`, 'POST', data),
  uploadShotFrame: (projectId: string, shotId: string, slot: 'first_frame' | 'last_frame', file: File) => {
    const fd = new FormData()
    fd.append('slot', slot)
    fd.append('file', file)
    return req<Shot>(`/api/projects/${projectId}/shots/${shotId}/upload-frame`, {
      method: 'POST',
      body: fd,
    })
  },
  assignFrameFromAsset: (
    projectId: string,
    shotId: string,
    slot: 'first_frame' | 'last_frame',
    assetId: string,
  ) =>
    jsonReq<Shot>(`/api/projects/${projectId}/shots/${shotId}/assign-frame-from-asset`, 'POST', {
      slot,
      asset_id: assetId,
    }),
  uploadShotVideo: (projectId: string, shotId: string, file: File) => {
    const fd = new FormData()
    fd.append('file', file)
    return req<Shot>(`/api/projects/${projectId}/shots/${shotId}/upload-video`, {
      method: 'POST',
      body: fd,
    })
  },
  generateShotVideo: (
    projectId: string,
    shotId: string,
    data: {
      provider_id?: string
      model_name?: string
      prompt?: string
      resolution?: string
      ratio?: string
      duration?: number
      generation_mode?: 'multi_ref' | 'first_last_frame'
      excluded_voice_asset_ids?: string[]
    },
  ) => jsonReq<StudioTask>(`/api/projects/${projectId}/shots/${shotId}/generate-video`, 'POST', data),
  batchGenerateShots: (
    projectId: string,
    data: { shot_ids: string[]; provider_id?: string; resolution?: string },
  ) =>
    jsonReq<{ count: number; tasks: StudioTask[] }>(
      `/api/projects/${projectId}/shots/batch-generate`,
      'POST',
      data,
    ),
  selectShotVersion: (projectId: string, shotId: string, versionId: string) =>
    jsonReq<Shot>(`/api/projects/${projectId}/shots/${shotId}/versions/${versionId}/select`, 'POST'),
  deleteShotVersion: (projectId: string, shotId: string, versionId: string) =>
    req<Shot>(`/api/projects/${projectId}/shots/${shotId}/versions/${versionId}`, {
      method: 'DELETE',
    }),
  saveShotStaging: (
    projectId: string,
    shotId: string,
    data: {
      image_data_url: string
      config: Record<string, any>
      bind_to_shot: boolean
      set_as_first_frame: boolean
      name: string
    },
  ) =>
    jsonReq<{ shot: Shot; material_asset_id: string; staging_image_url: string }>(
      `/api/projects/${projectId}/shots/${shotId}/staging`,
      'POST',
      data,
    ),
  captureShotFrame: (
    projectId: string,
    shotId: string,
    data: { timestamp_sec: number; name?: string; set_as_next_first_frame?: boolean },
  ) =>
    jsonReq<{
      asset_id: string
      name: string
      image_url: string
      applied_to_next_shot_id?: string | null
    }>(`/api/projects/${projectId}/shots/${shotId}/capture-frame`, 'POST', data),
  extractShotFramePreview: (
    projectId: string,
    shotId: string,
    timestamp_sec: number,
    enhance = true,
  ) =>
    jsonReq<{
      image_data_url: string
      timestamp_sec: number
      fps: number
      duration_sec: number
      width: number
      height: number
    }>(`/api/projects/${projectId}/shots/${shotId}/extract-frame-preview`, 'POST', {
      timestamp_sec,
      enhance,
    }),
  saveLabeledFrame: (
    projectId: string,
    shotId: string,
    data: {
      image_data_url: string
      name: string
      bind_to_next_shot: boolean
      set_as_next_first_frame: boolean
    },
  ) =>
    jsonReq<{
      asset_id: string
      name: string
      image_url: string
      applied_to_next_shot_id?: string | null
    }>(`/api/projects/${projectId}/shots/${shotId}/save-labeled-frame`, 'POST', data),
  extractShotVoice: (
    projectId: string,
    shotId: string,
    data: {
      start_sec: number
      end_sec: number
      format?: 'mp3' | 'wav'
      target_asset_id?: string | null
      voice_name?: string
      sync_all_variants?: boolean
    },
  ) =>
    jsonReq<{
      ok: boolean
      audio_url: string
      filename: string
      duration_sec: number
      bound_asset_id?: string | null
      bound_asset_name?: string | null
    }>(`/api/projects/${projectId}/shots/${shotId}/extract-voice`, 'POST', data),
  getShotDialogueCheck: (projectId: string, shotId: string) =>
    req<{
      cached: boolean
      has_video: boolean
      video_url?: string | null
      result: DialogueCheckResult | null
    }>(`/api/projects/${projectId}/shots/${shotId}/dialogue-check`),
  runShotDialogueCheck: (projectId: string, shotId: string, force = false) =>
    jsonReq<{
      cached: boolean
      has_video: boolean
      video_url?: string | null
      result: DialogueCheckResult
    }>(`/api/projects/${projectId}/shots/${shotId}/dialogue-check`, 'POST', { force }),
  compressShotVideo: (
    projectId: string,
    shotId: string,
    versionId?: string | null,
    shortSide = 480,
  ) =>
    jsonReq<{
      ok: boolean
      cached: boolean
      video_url: string
      filename: string
      short_side: number
      original_mb: number
      compressed_mb: number
      saved_pct: number
    }>(`/api/projects/${projectId}/shots/${shotId}/compress-video`, 'POST', {
      version_id: versionId || null,
      short_side: shortSide,
    }),
  listShotSchedules: (projectId: string, episodeId: string) =>
    req<ScheduledVideoJob[]>(`/api/projects/${projectId}/episodes/${episodeId}/schedules`),
  createShotSchedule: (
    projectId: string,
    episodeId: string,
    data: {
      scope: 'shot' | 'episode'
      shot_ids: string[]
      scheduled_ts: number
      scheduled_label: string
      provider_id?: string
      model_name?: string
      resolution?: string
      interval_sec?: number
      excluded_voice_asset_ids?: string[]
    },
  ) =>
    jsonReq<ScheduledVideoJob>(
      `/api/projects/${projectId}/episodes/${episodeId}/schedules`,
      'POST',
      data,
    ),
  cancelShotSchedule: (projectId: string, scheduleId: string) =>
    jsonReq<{ ok: boolean }>(`/api/projects/${projectId}/schedules/${scheduleId}`, 'DELETE'),
  rewriteShotPrompt: (projectId: string, shotId: string, prompt: string) => {
    const fd = new FormData()
    fd.append('prompt', prompt)
    return req<{ prompt: string }>(`/api/projects/${projectId}/shots/${shotId}/rewrite-prompt`, {
      method: 'POST',
      body: fd,
    })
  },

  // Exports
  exportEpisodePackage: (
    projectId: string,
    episodeId: string,
    data: {
      items: Array<{ shot_id: string; version_id?: string }>
      include_script_table: boolean
      include_audio: boolean
      target_dir?: string | null
      skip_zip?: boolean
      zip_only?: boolean
      target_zip_path?: string | null
    },
  ) =>
    jsonReq<{
      zip_path: string
      zip_url: string
      zip_name?: string
      local_file?: string | null
      local_folder?: string | null
      clip_count: number
      files: string[]
    }>(`/api/projects/${projectId}/episodes/${episodeId}/export/package`, 'POST', data),
  exportEpisodeConcat: (
    projectId: string,
    episodeId: string,
    data: { items: Array<{ shot_id: string; version_id?: string }> },
  ) =>
    jsonReq<{
      video_url: string
      file_path: string
      clip_count: number
      total_duration: number
    }>(`/api/projects/${projectId}/episodes/${episodeId}/export/concat-preview`, 'POST', data),

  // Providers
  listProviders: (capability?: CapabilityType) =>
    req<ModelProvider[]>(`/api/providers${capability ? `?capability=${capability}` : ''}`),
  listModelCatalog: (capability: CapabilityType, refresh = false) =>
    req<CatalogModelItem[]>(
      `/api/providers/catalog?capability=${capability}&refresh=${refresh}`,
    ),
  createProvider: (data: Omit<ModelProvider, 'id' | 'created_at' | 'updated_at'>) =>
    jsonReq<ModelProvider>('/api/providers', 'POST', data),
  updateProvider: (id: string, data: Omit<ModelProvider, 'id' | 'created_at' | 'updated_at'>) =>
    jsonReq<ModelProvider>(`/api/providers/${id}`, 'PUT', data),
  deleteProvider: (id: string) => jsonReq<{ ok: boolean }>(`/api/providers/${id}`, 'DELETE'),
  testProvider: (id: string) =>
    jsonReq<{ ok: boolean; message: string }>(`/api/providers/${id}/test`, 'POST'),
  getPinnedModels: () => req<{ image: string[]; video: string[] }>('/api/providers/pinned-models'),
  savePinnedModels: (data: { image: string[]; video: string[] }) =>
    jsonReq<{ image: string[]; video: string[] }>('/api/providers/pinned-models', 'PUT', data),
  togglePinnedModel: (capability: 'image' | 'video', model_key: string) =>
    jsonReq<{ image: string[]; video: string[]; pinned: boolean }>(
      '/api/providers/pinned-models/toggle',
      'POST',
      { capability, model_key },
    ),

  // Tasks
  listTasks: (projectId?: string) =>
    req<StudioTask[]>(`/api/tasks${projectId ? `?project_id=${projectId}` : ''}`),
  retryTask: (taskId: string) => jsonReq<StudioTask>(`/api/tasks/${taskId}/retry`, 'POST'),
  recoverTask: (taskId: string, remoteTaskId?: string) =>
    jsonReq<{
      shot_id: string
      version_id: string
      video_url: string
      label: string
      remote_task_id?: string
    }>(`/api/tasks/${taskId}/recover`, 'POST', remoteTaskId ? { remote_task_id: remoteTaskId } : {}),
  clearCompletedTasks: () => jsonReq<{ ok: boolean }>('/api/tasks/completed', 'DELETE'),

  // System Update (manual only)
  checkUpdate: () =>
    req<{
      ok: boolean
      git_available: boolean
      remote_configured: boolean
      remote_url?: string
      branch?: string
      current_commit?: { hash: string; message: string; date: string } | null
      latest_commit?: { hash: string; message: string; date: string } | null
      has_update: boolean
      behind_count: number
      commits: Array<{ hash: string; message: string; date: string }>
      message: string
    }>('/api/system/check-update'),
  applyUpdate: () =>
    jsonReq<{
      ok: boolean
      changed_count?: number
      current_commit?: { hash: string; message: string; date: string } | null
      requirements_installed?: boolean
      backend_changed?: boolean
      frontend_changed?: boolean
      message: string
    }>('/api/system/apply-update', 'POST'),
  restartServer: () =>
    jsonReq<{ ok: boolean; message: string }>('/api/system/restart', 'POST'),
  pickFolder: (title = '选择导出文件夹', initialDir = '') =>
    jsonReq<{ path: string; cancelled: boolean }>('/api/system/pick-folder', 'POST', {
      title,
      initial_dir: initialDir,
    }),
  pickSaveFile: (
    title = '另存为 ZIP 压缩包',
    defaultName = 'export.zip',
    initialDir = '',
    filterSpec = '',
  ) =>
    jsonReq<{ path: string; cancelled: boolean }>('/api/system/pick-save-file', 'POST', {
      title,
      default_name: defaultName,
      initial_dir: initialDir,
      filter_spec: filterSpec,
    }),
  openFolder: (path: string) =>
    jsonReq<{ ok: boolean; message?: string }>('/api/system/open-folder', 'POST', { path }),

  // Infinite Canvas Studio
  listCanvases: (scope: 'global' | 'project' | 'episode' | 'all' = 'global', projectId?: string) => {
    const q = new URLSearchParams({ scope })
    if (projectId) q.set('project_id', projectId)
    return req<CanvasSummary[]>(`/api/canvases?${q.toString()}`)
  },
  createCanvas: (data: {
    name: string
    scope?: 'global' | 'project' | 'episode'
    project_id?: string | null
    episode_id?: string | null
  }) => jsonReq<CanvasDoc>('/api/canvases', 'POST', data),
  getOrCreateScopedCanvas: (
    scope: 'project' | 'episode',
    projectId: string,
    episodeId?: string,
  ) => {
    const q = new URLSearchParams({ scope, project_id: projectId })
    if (episodeId) q.set('episode_id', episodeId)
    return req<CanvasDoc>(`/api/canvases/scoped?${q.toString()}`)
  },
  getCanvas: (canvasId: string) => req<CanvasDoc>(`/api/canvases/${canvasId}`),
  updateCanvas: (
    canvasId: string,
    data: {
      name?: string
      viewport?: CanvasViewport
      nodes?: CanvasNode[]
      edges?: CanvasEdge[]
    },
  ) => jsonReq<CanvasDoc>(`/api/canvases/${canvasId}`, 'PATCH', data),
  deleteCanvas: (canvasId: string) => jsonReq<{ ok: boolean }>(`/api/canvases/${canvasId}`, 'DELETE'),
  uploadCanvasMedia: (canvasId: string, file: File) => {
    const fd = new FormData()
    fd.append('file', file)
    return req<{
      kind: 'image' | 'video'
      media_url: string
      media_path: string
      width: number
      height: number
      filename: string
    }>(`/api/canvases/${canvasId}/upload`, {
      method: 'POST',
      body: fd,
    })
  },
  browseCanvasAssets: (params: {
    projectId?: string
    episodeNumber?: number
    category?: string
    q?: string
  }) => {
    const qs = new URLSearchParams()
    if (params.projectId) qs.set('project_id', params.projectId)
    if (params.episodeNumber && params.episodeNumber > 0) {
      qs.set('episode_number', String(params.episodeNumber))
    }
    if (params.category && params.category !== 'all') qs.set('category', params.category)
    if (params.q && params.q.trim()) qs.set('q', params.q.trim())
    const s = qs.toString()
    return req<{
      projects: Array<{ id: string; name: string; style_name: string; video_ratio: string }>
      episodes: Array<{ id: string; episode_number: number; title: string }>
      assets: CanvasBrowseAsset[]
    }>(`/api/canvases/assets-browse${s ? `?${s}` : ''}`)
  },
  generateCanvasImage: (
    canvasId: string,
    data: {
      source_node_id: string
      prompt: string
      provider_id?: string
      model_name?: string
      ratio?: string
      resolution?: string
      quality?: string
      output_format?: string
      count?: number
      in_place?: boolean
      reference_items?: Array<{
        type: 'asset' | 'media'
        asset_id?: string
        media_url?: string
        media_path?: string
        name?: string
      }>
      reference_node_ids?: string[]
    },
  ) =>
    jsonReq<{
      ok: boolean
      tasks: StudioTask[]
      result_nodes: CanvasNode[]
      new_edges: CanvasEdge[]
    }>(`/api/canvases/${canvasId}/generate-image`, 'POST', data),
  generateCanvasVideo: (
    canvasId: string,
    data: {
      source_node_id: string
      prompt: string
      provider_id?: string
      model_name?: string
      ratio?: string
      resolution?: string
      duration?: number
      in_place?: boolean
      reference_items?: Array<{
        type: 'asset' | 'media'
        asset_id?: string
        media_url?: string
        media_path?: string
        name?: string
      }>
      reference_node_ids?: string[]
      excluded_voice_asset_ids?: string[]
    },
  ) =>
    jsonReq<{
      ok: boolean
      task: StudioTask
      result_node: CanvasNode
      new_edge?: CanvasEdge | null
      new_edges?: CanvasEdge[]
      replaced_in_place?: boolean
    }>(`/api/canvases/${canvasId}/generate-video`, 'POST', data),
  hdEnhanceCanvasNode: (
    canvasId: string,
    data: {
      source_node_id: string
      media_url?: string
      media_path?: string
      title?: string
    },
  ) =>
    jsonReq<{
      ok: boolean
      task: StudioTask
      result_node: CanvasNode
      new_edge: CanvasEdge
    }>(`/api/canvases/${canvasId}/hd-enhance`, 'POST', data),

  getCanvasCacheStats: () =>
    req<{
      total_files: number
      total_bytes: number
      total_mb: number
      orphan_files: number
      orphan_bytes: number
      orphan_mb: number
    }>('/api/canvases/cache/stats'),

  cleanupCanvasCache: () =>
    jsonReq<{
      ok: boolean
      deleted_files: number
      freed_bytes: number
      freed_mb: number
      remaining_files: number
      remaining_bytes: number
      remaining_mb: number
    }>('/api/canvases/cache/cleanup', 'POST', {}),
  extractCanvasVideoFrame: (
    canvasId: string,
    data: { media_url?: string; media_path?: string; timestamp_sec: number; label?: string },
  ) =>
    jsonReq<{
      media_url: string
      media_path: string
      width: number
      height: number
      label: string
    }>(`/api/canvases/${canvasId}/extract-frame`, 'POST', data),
  compressCanvasVideo: (
    canvasId: string,
    data: { media_url?: string; media_path?: string; short_side?: number },
  ) =>
    jsonReq<{
      media_url: string
      filename: string
      original_bytes: number
      compressed_bytes: number
    }>(`/api/canvases/${canvasId}/compress-video`, 'POST', data),
  importCanvasMediaToAsset: (data: {
    project_id: string
    media_url?: string
    media_path?: string
    mode: 'replace' | 'create'
    target_asset_id?: string
    category?: string
    name?: string
    episode_tags?: number[]
    prompt?: string
  }) =>
    jsonReq<{ ok: boolean; mode: 'replace' | 'create'; asset: Asset }>(
      '/api/canvases/import-to-asset',
      'POST',
      data,
    ),

  // HD Enhance Config & AI Image Upscale
  getHDEnhanceConfig: () => req<HDEnhanceConfig>('/api/providers/hd-enhance-config'),
  saveHDEnhanceConfig: (data: {
    primary_model_key: string
    fallback_model_key: string
    use_fallback: boolean
    ratio: string
    resolution: string
    prompt: string
  }) => jsonReq<HDEnhanceConfig>('/api/providers/hd-enhance-config', 'PUT', data),
  hdEnhanceImage: (data: {
    image_data_url: string
    primary_model_key?: string
    fallback_model_key?: string
    use_fallback?: boolean
    ratio?: string
    resolution?: string
    prompt?: string
  }) => jsonReq<HDEnhanceImageResult>('/api/providers/hd-enhance-image', 'POST', data),

  // Task Queue Concurrency Settings (independent image / video / other pools)
  getTaskConcurrency: () => req<TaskConcurrencyConfig>('/api/tasks/concurrency'),
  saveTaskConcurrency: (data: { image?: number; video?: number; other?: number }) =>
    jsonReq<TaskConcurrencyConfig>('/api/tasks/concurrency', 'PUT', data),
}
