import {
  ArrowRight,
  FileUp,
  Film,
  Layers,
  Plus,
  Search,
  Trash2,
  X,
} from 'lucide-react'
import React, { useEffect, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { api } from '../api/client'
import { AppLayout } from '../components/AppLayout'
import { useStudio } from '../context/StudioContext'
import type { Project } from '../types'

const STYLE_PRESETS: Record<string, Array<{ name: string; prompt: string }>> = {
  漫剧: [
    { name: '2D国风半厚涂', prompt: '2D国风半厚涂漫剧风格，电影级光影，精致五官，线条利落' },
    { name: '2D韩漫插画', prompt: '2D韩漫精绘插画风格，高对比暗黑华丽光影，修长比例' },
    { name: '3D CG动画高清渲染', prompt: '3D CG高清动画电影渲染，虚幻引擎5质感，电影级景深' },
    { name: '2D赛璐璐平涂', prompt: '日式2D赛璐璐动画平涂风格，干净硬边阴影，色彩通透' },
    { name: '3D古风', prompt: '3D国风玄幻CG质感，衣袂飘逸材质真实，体积光层次' },
    { name: '美漫写实风格', prompt: '美式漫画厚涂写实风格，硬朗光影与戏剧化轮廓线条' },
  ],
  短剧: [
    { name: '真人影视质感', prompt: '电影级真人影视拍摄质感，35mm镜头景深，自然肤质与主副光' },
    { name: '真人古风', prompt: '高规格古装影视剧实拍质感，服化道精致考究，电影调色' },
    { name: '3D现代', prompt: '写实3D现代都市影视质感，精致光线反射' },
  ],
  解说剧: [
    { name: '漫剧风格', prompt: '高辨识度漫剧解说视觉风格，构图醒目，强情绪氛围' },
    { name: '2D油画风格', prompt: '厚重笔触2D古典油画质感，强明暗戏剧冲突' },
  ],
}

export function HomePage() {
  const navigate = useNavigate()
  const { notify, confirmDelete, refreshTasks, dataSyncVersion } = useStudio()
  const [projects, setProjects] = useState<Project[]>([])
  const [search, setSearch] = useState('')
  const [loading, setLoading] = useState(true)

  const [name, setName] = useState('')
  const [region, setRegion] = useState('海外')
  const [styleType, setStyleType] = useState<'漫剧' | '短剧' | '解说剧'>('短剧')
  const [styleName, setStyleName] = useState('真人影视质感')
  const [stylePrompt, setStylePrompt] = useState(STYLE_PRESETS['短剧'][0].prompt)
  const [videoRatio, setVideoRatio] = useState('9:16')
  const [scriptText, setScriptText] = useState('')
  const [scriptFile, setScriptFile] = useState<File | null>(null)
  const [scriptDragging, setScriptDragging] = useState(false)
  const [submitting, setSubmitting] = useState(false)

  const handleScriptFileSelect = (f: File | null | undefined) => {
    if (!f) {
      setScriptFile(null)
      return
    }
    const ext = (f.name.split('.').pop() || '').toLowerCase()
    const allowed = ['txt', 'md', 'pdf', 'doc', 'docx']
    if (!allowed.includes(ext)) {
      notify('仅支持 TXT / MD / PDF / DOC / DOCX 格式的剧本文件', 'error')
      return
    }
    setScriptFile(f)
    const stem = f.name.replace(/\.[^.]+$/, '').trim()
    if (!name.trim() && stem) {
      setName(stem)
    }
    if (ext === 'txt' || ext === 'md') {
      const reader = new FileReader()
      reader.onload = () => {
        const text = String(reader.result || '')
        if (text.trim()) setScriptText(text)
      }
      reader.readAsText(f, 'utf-8')
    }
    notify(`已载入剧本文件：${f.name}`, 'success')
  }

  const loadProjects = async () => {
    try {
      setProjects(await api.listProjects())
    } catch (e: any) {
      notify(e.message, 'error')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    loadProjects()
  }, [dataSyncVersion])

  const handleStyleTypeChange = (nextType: '漫剧' | '短剧' | '解说剧') => {
    setStyleType(nextType)
    const first = STYLE_PRESETS[nextType][0]
    setStyleName(first.name)
    setStylePrompt(first.prompt)
  }

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!name.trim()) {
      notify('请输入项目名称', 'error')
      return
    }
    setSubmitting(true)
    try {
      const fd = new FormData()
      fd.append('name', name.trim())
      fd.append('region', region)
      fd.append('style_type', styleType)
      fd.append('style_name', styleName)
      fd.append('style_prompt', stylePrompt)
      fd.append('video_ratio', videoRatio)
      fd.append('scene_ratio', '16:9')
      fd.append('image_resolution', '2K')
      fd.append('video_resolution', '720P')
      fd.append('optimize_script_format', 'false')
      if (scriptText.trim()) fd.append('script_text', scriptText)
      if (scriptFile) fd.append('script_file', scriptFile)

      const proj = await api.createProject(fd)
      await refreshTasks()
      notify(`已创建「${proj.name}」`, 'success')
      navigate(`/projects/${proj.id}/script`)
    } catch (err: any) {
      notify(err.message, 'error')
    } finally {
      setSubmitting(false)
    }
  }

  const handleDelete = async (e: React.MouseEvent, id: string, title: string) => {
    e.preventDefault()
    e.stopPropagation()
    const ok = await confirmDelete({
      title: `删除项目「${title}」？`,
      message: '将永久删除该项目下的全部剧本、资产图、音色与分镜视频记录，此操作不可撤销。',
      confirmLabel: '确认永久删除',
    })
    if (!ok) return
    try {
      await api.deleteProject(id)
      notify('项目已删除', 'info')
      loadProjects()
    } catch (err: any) {
      notify(err.message, 'error')
    }
  }

  const filtered = projects.filter((p) =>
    p.name.toLowerCase().includes(search.trim().toLowerCase()),
  )

  return (
    <AppLayout>
      <div className="h-full overflow-y-auto px-6 py-5">
        {/* Full-Width Widescreen 2-Column Split: Left Spacious Script/Creation Workspace, Right Project Gallery */}
        <div className="grid h-full min-h-[640px] grid-cols-1 gap-6 xl:grid-cols-12">
          {/* Left 7/12: Spacious New Project & Script Workspace */}
          <section className="card-surface flex flex-col p-6 xl:col-span-7">
            <div className="mb-5">
              <h1 className="text-lg font-semibold text-[var(--text-primary)]">新建漫剧项目</h1>
              <p className="mt-0.5 text-xs text-[var(--text-secondary)]">
                上传剧本后支持拆解分集、角色场景道具资产与分镜提示词
              </p>
            </div>

            <form onSubmit={handleCreate} className="flex flex-1 flex-col gap-4">
              <div className="grid grid-cols-1 gap-3 md:grid-cols-12">
                <div className="md:col-span-4">
                  <label className="mb-1.5 block text-xs text-[var(--text-secondary)]">项目名称</label>
                  <input
                    className="studio-input"
                    placeholder="输入剧集名称，如：Three Years After Leaving Him"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                  />
                </div>
                <div className="md:col-span-2">
                  <label className="mb-1.5 block text-xs text-[var(--text-secondary)]">地区</label>
                  <select
                    className="studio-input"
                    value={region}
                    onChange={(e) => setRegion(e.target.value)}
                  >
                    <option value="海外">海外</option>
                    <option value="国内">国内</option>
                  </select>
                </div>
                <div className="md:col-span-2">
                  <label className="mb-1.5 block text-xs text-[var(--text-secondary)]">剧种</label>
                  <select
                    className="studio-input"
                    value={styleType}
                    onChange={(e) => handleStyleTypeChange(e.target.value as any)}
                  >
                    <option value="短剧">短剧</option>
                    <option value="漫剧">漫剧</option>
                    <option value="解说剧">解说剧</option>
                  </select>
                </div>
                <div className="md:col-span-2">
                  <label className="mb-1.5 block text-xs text-[var(--text-secondary)]">画风预设</label>
                  <select
                    className="studio-input"
                    value={styleName}
                    onChange={(e) => {
                      const next = e.target.value
                      setStyleName(next)
                      const found = STYLE_PRESETS[styleType].find((s) => s.name === next)
                      if (found) setStylePrompt(found.prompt)
                    }}
                  >
                    {STYLE_PRESETS[styleType].map((s) => (
                      <option key={s.name} value={s.name}>
                        {s.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="md:col-span-2">
                  <label className="mb-1.5 block text-xs text-[var(--text-secondary)]">比例</label>
                  <select
                    className="studio-input"
                    value={videoRatio}
                    onChange={(e) => setVideoRatio(e.target.value)}
                  >
                    {['9:16', '16:9', '1:1', '3:4', '4:3', '21:9'].map((r) => (
                      <option key={r} value={r}>
                        {r}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {/* Tall Spacious Script Input Area Filling Remaining Height */}
              <div
                onDragEnter={(e) => {
                  e.preventDefault()
                  e.stopPropagation()
                  setScriptDragging(true)
                }}
                onDragOver={(e) => {
                  e.preventDefault()
                  e.stopPropagation()
                  e.dataTransfer.dropEffect = 'copy'
                  if (!scriptDragging) setScriptDragging(true)
                }}
                onDragLeave={(e) => {
                  e.preventDefault()
                  e.stopPropagation()
                  if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                    setScriptDragging(false)
                  }
                }}
                onDrop={(e) => {
                  e.preventDefault()
                  e.stopPropagation()
                  setScriptDragging(false)
                  const dropped = e.dataTransfer.files?.[0]
                  if (dropped) handleScriptFileSelect(dropped)
                }}
                className={`card-subtle relative flex flex-1 flex-col p-4 gap-3 transition ${
                  scriptDragging ? 'ring-2 ring-[var(--accent)] bg-[var(--accent-soft)]/25' : ''
                }`}
              >
                {scriptDragging && (
                  <div className="pointer-events-none absolute inset-0 z-20 flex flex-col items-center justify-center gap-2 rounded-2xl border-2 border-dashed border-[var(--accent)] bg-[var(--bg-elevated)]/90 backdrop-blur-[2px]">
                    <FileUp className="h-7 w-7 text-[var(--accent)]" />
                    <div className="text-sm font-semibold text-[var(--accent-text)]">
                      松手即可上传剧本文件（TXT / PDF / DOCX）
                    </div>
                  </div>
                )}
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-medium text-[var(--text-secondary)]">
                    完整剧本导入区 · 支持拖拽 TXT / PDF / DOCX（{scriptText.length.toLocaleString()} 字）
                  </span>
                  <div className="flex items-center gap-1.5">
                    <label className="studio-btn cursor-pointer text-xs bg-[var(--bg-surface)]">
                      <FileUp className="h-3.5 w-3.5 text-[var(--accent)]" />
                      {scriptFile ? scriptFile.name : '上传剧本文件'}
                      <input
                        type="file"
                        accept=".txt,.md,.pdf,.doc,.docx"
                        className="hidden"
                        onChange={(e) => {
                          handleScriptFileSelect(e.target.files?.[0] || null)
                          e.target.value = ''
                        }}
                      />
                    </label>
                    {scriptFile && (
                      <button
                        type="button"
                        onClick={() => setScriptFile(null)}
                        className="studio-icon-btn p-1.5 hover:text-[var(--danger)]"
                        title="移除已选剧本文件"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>
                </div>

                <textarea
                  className="studio-input flex-1 min-h-[300px] resize-none font-mono text-[13px] leading-7"
                  placeholder="在此直接粘贴多集完整剧本正文，或直接将 TXT / PDF / DOCX 剧本文件拖拽到此处（支持按“第1集 / 第2集”自动切分，或创建后点击「Gemini Pro 一键拆解」同步全流程）..."
                  value={scriptText}
                  onChange={(e) => setScriptText(e.target.value)}
                />

                <div className="flex flex-wrap items-center justify-end gap-3 pt-1">
                  <button
                    type="submit"
                    disabled={submitting || !name.trim()}
                    className="studio-btn-primary px-6 py-2.5"
                  >
                    <Plus className="h-4 w-4" />
                    {submitting ? '创建中...' : '创建项目并进入流程'}
                  </button>
                </div>
              </div>
            </form>
          </section>

          {/* Right 5/12: Project Gallery Column */}
          <section className="card-surface flex flex-col p-6 xl:col-span-5 overflow-hidden">
            <div className="mb-4 flex items-center justify-between gap-3">
              <h2 className="text-[15px] font-semibold text-[var(--text-primary)]">
                我的项目 · {projects.length}
              </h2>
              <div className="relative w-56">
                <Search className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-[var(--text-muted)]" />
                <input
                  className="studio-input pl-9 py-1.5 text-xs"
                  placeholder="搜索项目..."
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
              </div>
            </div>

            <div className="flex-1 overflow-y-auto pr-1">
              {loading ? (
                <div className="py-20 text-center text-xs text-[var(--text-muted)]">加载中...</div>
              ) : filtered.length === 0 ? (
                <div className="flex h-64 flex-col items-center justify-center text-center gap-2 text-xs text-[var(--text-muted)]">
                  <Film className="h-8 w-8 opacity-35" />
                  <span>暂无匹配项目</span>
                </div>
              ) : (
                <div className="grid grid-cols-1 gap-4 2xl:grid-cols-2">
                  {filtered.map((p) => (
                    <Link
                      key={p.id}
                      to={`/projects/${p.id}/script`}
                      className="card-subtle card-surface-interactive group flex flex-col overflow-hidden"
                    >
                      <div
                        className="relative h-36 w-full overflow-hidden"
                        style={{ backgroundColor: 'var(--bg-media)' }}
                      >
                        {p.cover_url ? (
                          <img
                            src={p.cover_url}
                            alt={p.name}
                            className="h-full w-full object-cover transition duration-500 group-hover:scale-105"
                          />
                        ) : (
                          <div className="flex h-full w-full items-center justify-center text-[var(--text-muted)]">
                            <Film className="h-9 w-9 opacity-40" />
                          </div>
                        )}
                        <div className="absolute left-3 top-3 flex items-center gap-1.5">
                          <span className="rounded-full bg-black/55 px-2.5 py-0.5 text-[11px] font-medium text-white backdrop-blur-md">
                            {p.style_name}
                          </span>
                          <span className="rounded-full bg-black/55 px-2 py-0.5 text-[11px] text-white/90 backdrop-blur-md">
                            {p.video_ratio}
                          </span>
                        </div>
                        <button
                          onClick={(e) => handleDelete(e, p.id, p.name)}
                          className="absolute right-3 top-3 rounded-xl bg-black/55 p-1.5 text-white/80 opacity-0 backdrop-blur-md transition hover:bg-rose-600 hover:text-white group-hover:opacity-100"
                          title="删除项目"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>

                      <div className="flex flex-1 flex-col justify-between p-4 space-y-3 bg-[var(--bg-surface)]/70">
                        <div>
                          <h3 className="truncate text-[14px] font-semibold text-[var(--text-primary)] group-hover:text-[var(--accent-text)] transition">
                            {p.name}
                          </h3>
                          <p className="mt-1 line-clamp-2 text-xs text-[var(--text-secondary)]">
                            {p.summary?.synopsis || p.style_prompt}
                          </p>
                        </div>

                        <div className="flex items-center justify-between pt-2 border-t border-[var(--hairline)] text-xs text-[var(--text-secondary)]">
                          <div className="flex items-center gap-3">
                            <span>{p.stats.episodes} 集</span>
                            <span className="inline-flex items-center gap-1">
                              <Layers className="h-3.5 w-3.5 text-[var(--accent)]" />
                              {p.stats.assets_ready}/{p.stats.assets_total}
                            </span>
                            <span className="inline-flex items-center gap-1">
                              <Film className="h-3.5 w-3.5 text-[var(--success)]" />
                              {p.stats.shots_ready}/{p.stats.shots_total}
                            </span>
                          </div>
                          <ArrowRight className="h-4 w-4 text-[var(--accent)] transition group-hover:translate-x-0.5" />
                        </div>
                      </div>
                    </Link>
                  ))}
                </div>
              )}
            </div>
          </section>
        </div>
      </div>
    </AppLayout>
  )
}
