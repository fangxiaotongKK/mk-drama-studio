import {
  ArrowRight,
  BookOpen,
  FilePlus2,
  FileText,
  FileUp,
  Save,
  Sparkles,
  Wand2,
} from 'lucide-react'
import React, { useEffect, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { api } from '../api/client'
import { AppLayout } from '../components/AppLayout'
import { GeminiBridgeModal } from '../components/GeminiBridgeModal'
import { Modal } from '../components/OverlayPrimitives'
import { useStudio } from '../context/StudioContext'
import type { Episode, Project } from '../types'

function countWordStyle(text: string): number {
  const s = text || ''
  const cjk = (s.match(/[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/g) || []).length
  const words = (s.match(/[A-Za-z0-9]+(?:'[A-Za-z0-9]+)*/g) || []).length
  return cjk + words
}

export function ScriptPage() {
  const { projectId } = useParams<{ projectId: string }>()
  const navigate = useNavigate()
  const { notify, refreshTasks, taskVersion } = useStudio()

  const [project, setProject] = useState<Project | null>(null)
  const [episodes, setEpisodes] = useState<Episode[]>([])
  const [activeTab, setActiveTab] = useState<'script' | 'summary'>('script')
  const [selectedEpId, setSelectedEpId] = useState<string>('')
  const [draftTitle, setDraftTitle] = useState('')
  const [draftContent, setDraftContent] = useState('')

  const [showSupplement, setShowSupplement] = useState(false)
  const [showBridge, setShowBridge] = useState(false)
  const [supText, setSupText] = useState('')
  const [supFile, setSupFile] = useState<File | null>(null)
  const [saving, setSaving] = useState(false)

  const loadData = async () => {
    if (!projectId) return
    try {
      const [proj, eps] = await Promise.all([api.getProject(projectId), api.listEpisodes(projectId)])
      setProject(proj)
      setEpisodes(eps)
      if (eps.length > 0) {
        setSelectedEpId((prev) => (eps.some((e) => e.id === prev) ? prev : eps[0].id))
      }
    } catch (e: any) {
      notify(e.message, 'error')
    }
  }

  useEffect(() => {
    loadData()
  }, [projectId, taskVersion])

  const currentEp = episodes.find((e) => e.id === selectedEpId) || episodes[0]

  useEffect(() => {
    if (currentEp) {
      setDraftTitle(currentEp.title)
      setDraftContent(currentEp.script_content)
    }
  }, [currentEp?.id, currentEp?.script_content])

  const handleSaveEpisode = async () => {
    if (!projectId || !currentEp) return
    setSaving(true)
    try {
      await api.updateEpisode(projectId, currentEp.id, {
        title: draftTitle,
        script_content: draftContent,
      })
      notify('剧本已保存', 'success')
      loadData()
    } catch (e: any) {
      notify(e.message, 'error')
    } finally {
      setSaving(false)
    }
  }

  const handleAddEpisode = async () => {
    if (!projectId) return
    try {
      const nextNum = episodes.length + 1
      const ep = await api.createEpisode(projectId, {
        title: `第${nextNum}集`,
        script_content: `【场次 ${nextNum}-1】场景名称 日 内\n人物：\n△ 画面动作...\n角色：台词...`,
      })
      await loadData()
      setSelectedEpId(ep.id)
      setActiveTab('script')
      notify(`已新增 ${ep.title}`, 'success')
    } catch (e: any) {
      notify(e.message, 'error')
    }
  }

  const handleSupplement = async (e?: React.FormEvent) => {
    e?.preventDefault()
    if (!projectId) return
    const fd = new FormData()
    if (supText.trim()) fd.append('script_text', supText)
    if (supFile) fd.append('script_file', supFile)
    try {
      const res = await api.supplementScript(projectId, fd)
      setShowSupplement(false)
      setSupText('')
      setSupFile(null)
      await loadData()
      notify(`已补录 ${res.added} 集剧本`, 'success')
    } catch (err: any) {
      notify(err.message, 'error')
    }
  }

  const handleOptimize = async () => {
    if (!projectId || !currentEp) return
    try {
      await api.updateEpisode(projectId, currentEp.id, {
        title: draftTitle,
        script_content: draftContent,
      })
      await api.optimizeScript(projectId, currentEp.id)
      await refreshTasks()
      notify('已提交排版优化任务', 'info')
    } catch (e: any) {
      notify(e.message, 'error')
    }
  }

  const totalChars = episodes.reduce((acc, e) => acc + countWordStyle(e.script_content || ''), 0)

  return (
    <AppLayout
      project={project}
      backTo="/"
      backLabel="项目"
      onRatioChange={async (ratio) => {
        if (!projectId) return
        const p = await api.updateProject(projectId, { video_ratio: ratio })
        setProject(p)
      }}
    >
      <div className="flex h-full overflow-hidden">
        {/* Left Directory */}
        <aside className="flex w-64 shrink-0 flex-col border-r border-[var(--hairline)] bg-[var(--bg-surface)]/55">
          <div className="flex items-center justify-between px-4 py-3.5">
            <span className="text-xs font-semibold text-[var(--text-secondary)]">
              分集目录 · {episodes.length} 集
            </span>
            <button onClick={handleAddEpisode} className="studio-icon-btn" title="新增分集">
              <FilePlus2 className="h-4 w-4" />
            </button>
          </div>

          <div className="flex-1 overflow-y-auto px-2.5 pb-3 space-y-1">
            <button
              onClick={() => setActiveTab('summary')}
              className={`row-item flex w-full items-center gap-2.5 px-3 py-2 text-left text-xs font-medium ${
                activeTab === 'summary'
                  ? 'bg-[var(--accent-soft)] text-[var(--accent-text)]'
                  : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
            >
              <BookOpen className="h-3.5 w-3.5 shrink-0" />
              <span>剧本摘要</span>
            </button>

            <div className="pt-3 pb-1 px-3 text-[11px] text-[var(--text-muted)]">分集正文</div>

            {episodes.map((ep) => {
              const active = activeTab === 'script' && currentEp?.id === ep.id
              return (
                <button
                  key={ep.id}
                  onClick={() => {
                    setSelectedEpId(ep.id)
                    setActiveTab('script')
                  }}
                  className={`row-item flex w-full items-center justify-between px-3 py-2 text-left text-xs ${
                    active
                      ? 'bg-[var(--accent-soft)] text-[var(--accent-text)] font-medium'
                      : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <span className="truncate">
                    <span className="mr-1.5 font-mono opacity-55">
                      {String(ep.episode_number).padStart(2, '0')}
                    </span>
                    {ep.title}
                  </span>
                  <span className="ml-2 shrink-0 text-[10px] text-[var(--text-muted)]">
                    {countWordStyle(ep.script_content)}字
                  </span>
                </button>
              )
            })}
          </div>

          <div className="p-3 border-t border-[var(--hairline)]">
            <button
              onClick={() => setShowSupplement(true)}
              className="studio-btn w-full text-xs justify-center"
            >
              <FileUp className="h-3.5 w-3.5 text-[var(--accent)]" /> 补录剧本
            </button>
          </div>
        </aside>

        {/* Main Full-Width Full-Height Script Editor */}
        <div className="flex flex-1 flex-col min-w-0 overflow-hidden">
          <div className="flex items-center justify-between border-b border-[var(--hairline)] px-6 py-2.5">
            <div className="flex items-center gap-3">
              <div className="inline-flex rounded-xl bg-[var(--bg-subtle)] p-1 text-xs">
                <button
                  onClick={() => setActiveTab('script')}
                  className={`rounded-lg px-3 py-1 font-medium transition ${
                    activeTab === 'script'
                      ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-sm'
                      : 'text-[var(--text-secondary)]'
                  }`}
                >
                  <FileText className="mr-1.5 inline h-3.5 w-3.5" /> 正文
                </button>
                <button
                  onClick={() => setActiveTab('summary')}
                  className={`rounded-lg px-3 py-1 font-medium transition ${
                    activeTab === 'summary'
                      ? 'bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-sm'
                      : 'text-[var(--text-secondary)]'
                  }`}
                >
                  <BookOpen className="mr-1.5 inline h-3.5 w-3.5" /> 摘要
                </button>
              </div>
              <span className="text-xs text-[var(--text-muted)]">
                全剧累计 {totalChars.toLocaleString()} 字
              </span>
            </div>

            {activeTab === 'script' && currentEp && (
              <div className="flex items-center gap-2">
                <button onClick={handleOptimize} className="studio-btn text-xs">
                  <Wand2 className="h-3.5 w-3.5 text-[var(--accent)]" /> AI 规整排版
                </button>
                <button
                  onClick={handleSaveEpisode}
                  disabled={saving}
                  className="studio-btn-primary text-xs"
                >
                  <Save className="h-3.5 w-3.5" /> {saving ? '保存中...' : '保存'}
                </button>
              </div>
            )}
          </div>

          <div className="flex-1 overflow-y-auto p-5 flex flex-col">
            {activeTab === 'script' && currentEp ? (
              <div className="card-surface flex flex-1 flex-col p-5 gap-3.5 min-h-[500px]">
                <input
                  className="studio-input text-base font-semibold"
                  value={draftTitle}
                  onChange={(e) => setDraftTitle(e.target.value)}
                />
                <textarea
                  className="studio-input flex-1 font-mono text-[14px] leading-8 resize-none"
                  value={draftContent}
                  onChange={(e) => setDraftContent(e.target.value)}
                />
              </div>
            ) : (
              <div className="space-y-5">
                <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
                  <div className="card-surface p-4">
                    <div className="text-xs text-[var(--text-muted)]">题材类型</div>
                    <div className="mt-1 text-sm font-semibold text-[var(--text-primary)]">
                      {project?.summary?.genre || '待解析'}
                    </div>
                  </div>
                  <div className="card-surface p-4">
                    <div className="text-xs text-[var(--text-muted)]">情感基调</div>
                    <div className="mt-1 text-sm font-semibold text-[var(--text-primary)]">
                      {project?.summary?.tone || '待解析'}
                    </div>
                  </div>
                  <div className="card-surface p-4">
                    <div className="text-xs text-[var(--text-muted)]">背景与时长</div>
                    <div className="mt-1 text-sm font-semibold text-[var(--text-primary)]">
                      {project?.summary?.era || '架空'} ·{' '}
                      {project?.summary?.estimated_duration || `${episodes.length} 集`}
                    </div>
                  </div>
                </div>

                <div className="card-surface p-5 space-y-2">
                  <h3 className="text-sm font-semibold text-[var(--text-primary)]">故事梗概</h3>
                  <p className="text-sm leading-relaxed text-[var(--text-secondary)]">
                    {project?.summary?.synopsis || '使用「Gemini Pro 网页版桥接」或下方全自动解析生成摘要。'}
                  </p>
                </div>

                <div className="card-surface p-5 space-y-3">
                  <h3 className="text-sm font-semibold text-[var(--text-primary)]">主要角色</h3>
                  <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
                    {(project?.summary?.main_characters || []).map((ch, idx) => (
                      <div key={idx} className="card-subtle p-3.5 space-y-1">
                        <div className="flex items-center justify-between">
                          <span className="font-semibold text-[var(--accent-text)]">{ch.name}</span>
                          {ch.alias && (
                            <span className="text-xs text-[var(--text-muted)]">{ch.alias}</span>
                          )}
                        </div>
                        {ch.desire && (
                          <div className="text-xs text-[var(--text-secondary)]">诉求：{ch.desire}</div>
                        )}
                        {ch.arc && (
                          <div className="text-xs text-[var(--text-muted)]">轨迹：{ch.arc}</div>
                        )}
                      </div>
                    ))}
                  </div>
                </div>

                {(project?.summary?.relationships || []).length > 0 && (
                  <div className="card-surface p-5 space-y-2">
                    <h3 className="text-sm font-semibold text-[var(--text-primary)]">人物关系</h3>
                    <ul className="space-y-1.5 text-sm text-[var(--text-secondary)] list-disc pl-5">
                      {project?.summary?.relationships?.map((r, i) => <li key={i}>{r}</li>)}
                    </ul>
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="glass-bar flex items-center justify-end border-t border-[var(--hairline)] px-6 py-3">
            <div className="flex items-center gap-2.5">
              <button
                onClick={() => navigate(`/projects/${projectId}/assets`)}
                className="studio-btn text-xs"
              >
                直接进资产库
              </button>
              <button
                onClick={() => setShowBridge(true)}
                className="studio-btn-primary text-xs px-4 py-2"
              >
                <Sparkles className="h-3.5 w-3.5" /> Gemini 拆解并同步资产库
                <ArrowRight className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        </div>
      </div>

      <Modal
        open={showSupplement}
        onClose={() => setShowSupplement(false)}
        title="补录剧本"
        subtitle="自动按分集标题切分并追加"
        footer={
          <div className="flex w-full justify-end gap-2">
            <button
              type="button"
              onClick={() => setShowSupplement(false)}
              className="studio-btn text-xs"
            >
              取消
            </button>
            <button
              type="button"
              onClick={() => handleSupplement()}
              disabled={!supText.trim() && !supFile}
              className="studio-btn-primary text-xs"
            >
              解析追加
            </button>
          </div>
        }
      >
        <div className="space-y-3">
          <div className="card-subtle flex items-center justify-between p-3">
            <span className="text-xs text-[var(--text-secondary)]">TXT / PDF / DOCX</span>
            <label className="studio-btn cursor-pointer text-xs bg-[var(--bg-surface)]">
              <FileUp className="h-3.5 w-3.5 text-[var(--accent)]" />
              {supFile ? supFile.name : '选择文件'}
              <input
                type="file"
                accept=".txt,.md,.pdf,.doc,.docx"
                className="hidden"
                onChange={(e) => setSupFile(e.target.files?.[0] || null)}
              />
            </label>
          </div>
          <textarea
            rows={8}
            className="studio-input font-mono text-xs"
            placeholder="或直接粘贴后续剧本文本..."
            value={supText}
            onChange={(e) => setSupText(e.target.value)}
          />
        </div>
      </Modal>

      {projectId && (
        <GeminiBridgeModal
          open={showBridge}
          onClose={() => setShowBridge(false)}
          projectId={projectId}
          episodes={episodes}
          onImported={() => {
            navigate(`/projects/${projectId}/assets`)
          }}
        />
      )}
    </AppLayout>
  )
}
