import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  FileText,
  Film,
  Loader2,
  Mic,
  Play,
  RefreshCw,
  Volume2,
  XCircle,
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { api } from '../api/client'
import { useStudio } from '../context/StudioContext'
import type { DialogueCheckLine, DialogueCheckResult, Episode, Shot } from '../types'
import { Modal } from './OverlayPrimitives'

interface DialogueCheckModalProps {
  open: boolean
  onClose: () => void
  projectId: string
  episode: Episode | null
  shot: Shot | null
}

function fmtSec(sec: number | null | undefined): string {
  if (sec === null || sec === undefined || Number.isNaN(sec)) return '--:--'
  const total = Math.max(0, Math.floor(sec))
  const m = Math.floor(total / 60)
  const s = total % 60
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

export function DialogueCheckModal({
  open,
  onClose,
  projectId,
  episode,
  shot,
}: DialogueCheckModalProps) {
  const { notify } = useStudio()
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const lineRefs = useRef<Record<number, HTMLDivElement | null>>({})

  const [loadingCache, setLoadingCache] = useState(false)
  const [analyzing, setAnalyzing] = useState(false)
  const [result, setResult] = useState<DialogueCheckResult | null>(null)
  const [displaySec, setDisplaySec] = useState(0)
  const [activeLineIndex, setActiveLineIndex] = useState<number | null>(null)
  const [activeSpokenIdx, setActiveSpokenIdx] = useState<number | null>(null)
  const [playbackRate, setPlaybackRate] = useState(1)
  const [autoScroll, setAutoScroll] = useState(true)
  const [filterMode, setFilterMode] = useState<'all' | 'shot' | 'issues'>('all')
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const lastScrolledLineRef = useRef<number | null>(null)
  const resultRef = useRef<DialogueCheckResult | null>(null)
  resultRef.current = result

  const videoUrl = shot?.video_url || ''

  // Fetch cached dialogue check whenever modal opens for a shot/video
  useEffect(() => {
    if (!open || !projectId || !shot) return
    setResult(null)
    setErrorMsg(null)
    setDisplaySec(0)
    setActiveLineIndex(null)
    setActiveSpokenIdx(null)
    setFilterMode('all')
    lastScrolledLineRef.current = null
    if (!shot.video_url) return

    let cancelled = false
    setLoadingCache(true)
    api
      .getShotDialogueCheck(projectId, shot.id)
      .then((res) => {
        if (cancelled) return
        if (res.result) {
          setResult(res.result)
        }
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setLoadingCache(false)
      })
    return () => {
      cancelled = true
    }
  }, [open, projectId, shot?.id, shot?.video_url])

  // Sync playback rate on video element
  useEffect(() => {
    if (videoRef.current) {
      videoRef.current.playbackRate = playbackRate
    }
  }, [playbackRate, open, videoUrl])

  const handleRunCheck = async (force = false) => {
    if (!projectId || !shot || !shot.video_url || analyzing) return
    setAnalyzing(true)
    setErrorMsg(null)
    try {
      const res = await api.runShotDialogueCheck(projectId, shot.id, force)
      setResult(res.result)
      const s = res.result.summary
      const bad = s.mismatched + s.missing + (res.result.extra_segments?.length || 0)
      if (bad === 0 && s.total > 0) {
        notify(`语音对词完成：本片段 ${s.total} 句台词全部准确！`, 'success')
      } else if (s.total > 0) {
        notify(
          `语音对词完成：准确 ${s.matched} 句，偏差 ${s.mismatched} 句，漏说 ${s.missing} 句`,
          'info',
        )
      } else {
        notify('语音识别完成，已展示全部识别文本与原剧本对照', 'info')
      }
    } catch (err: any) {
      const msg = err.message || '语音对词失败'
      setErrorMsg(msg)
      notify(msg, 'error')
    } finally {
      setAnalyzing(false)
    }
  }

  // Fallback raw script lines when not yet analyzed
  const rawFallbackLines = useMemo<DialogueCheckLine[]>(() => {
    if (!episode?.script_content) return []
    return episode.script_content
      .split(/\r?\n/)
      .map((raw, idx) => ({ raw: raw.trim(), idx }))
      .filter((x) => Boolean(x.raw))
      .map(({ raw, idx }) => ({
        index: idx,
        kind: /^\d{1,3}-\d{1,3}\s+/.test(raw) ? 'scene' : raw.startsWith('△') ? 'action' : 'action',
        raw,
        speaker: '',
        speech: '',
        lang: 'other',
        in_shot: false,
        status: null,
        start: null,
        end: null,
        spoken_text: '',
        similarity: null,
        diff: [],
      }))
  }, [episode?.script_content])

  const allLines = result?.lines || rawFallbackLines

  // Only update React state when integer second, active script line, or active subtitle actually changes
  // (avoids 4x/sec full modal re-renders during 12Mbps video playback)
  const handleVideoTimeUpdate = (t: number) => {
    const secInt = Math.floor(t)
    setDisplaySec((prev) => (prev === secInt ? prev : secInt))
    const curRes = resultRef.current
    if (!curRes) return

    let nextLine: number | null = null
    for (const ln of curRes.lines) {
      if (ln.start !== null && ln.end !== null) {
        if (t >= Math.max(0, ln.start - 0.15) && t <= ln.end + 0.25) {
          nextLine = ln.index
          break
        }
      }
    }
    setActiveLineIndex((prev) => (prev === nextLine ? prev : nextLine))

    const segs = curRes.spoken_segments || []
    let nextSpoken: number | null = null
    for (let i = 0; i < segs.length; i++) {
      const s = segs[i]
      if (t >= Math.max(0, s.start - 0.15) && t <= s.end + 0.25) {
        nextSpoken = i
        break
      }
    }
    setActiveSpokenIdx((prev) => (prev === nextSpoken ? prev : nextSpoken))
  }

  const activeSpokenSegment =
    activeSpokenIdx !== null && result?.spoken_segments?.[activeSpokenIdx]
      ? result.spoken_segments[activeSpokenIdx]
      : null

  // Auto-scroll highlighted script line into view smoothly during playback
  useEffect(() => {
    if (!autoScroll || activeLineIndex === null) return
    if (lastScrolledLineRef.current === activeLineIndex) return
    const el = lineRefs.current[activeLineIndex]
    if (el) {
      lastScrolledLineRef.current = activeLineIndex
      el.scrollIntoView({ behavior: 'smooth', block: 'center' })
    }
  }, [activeLineIndex, autoScroll])

  // Scroll to first line of current shot right after analysis completes
  useEffect(() => {
    if (!result) return
    const firstShotLine = result.lines.find((l) => l.in_shot)
    if (firstShotLine) {
      window.setTimeout(() => {
        const el = lineRefs.current[firstShotLine.index]
        el?.scrollIntoView({ behavior: 'smooth', block: 'center' })
      }, 120)
    }
  }, [result])

  const seekAndPlay = (sec: number | null | undefined) => {
    if (sec === null || sec === undefined || !videoRef.current) return
    videoRef.current.currentTime = Math.max(0, sec - 0.1)
    videoRef.current.play().catch(() => {})
  }

  const issueLines = useMemo(
    () =>
      (result?.lines || []).filter(
        (l) => l.in_shot && (l.status === 'mismatch' || l.status === 'missing'),
      ),
    [result],
  )

  const visibleLines = useMemo(() => {
    if (filterMode === 'shot') return allLines.filter((l) => l.in_shot || l.kind === 'scene')
    if (filterMode === 'issues') {
      return allLines.filter((l) => l.in_shot && (l.status === 'mismatch' || l.status === 'missing'))
    }
    return allLines
  }, [allLines, filterMode])

  const summary = result?.summary
  const extraSegments = result?.extra_segments || []

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={`对照台词 · ${episode?.title || ''} ${shot ? `· 片段 #${shot.order_index} (${shot.scene_code})` : ''}`}
      maxWidthClass="max-w-6xl"
      disableBackdropBlur
    >
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12 h-[74vh] min-h-[520px]">
        {/* Left Column: Video Player + Controls + Issue Summary */}
        <div className="lg:col-span-5 flex flex-col min-h-0 gap-3">
          {/* Video Box */}
          <div
            className="relative flex flex-1 min-h-[240px] items-center justify-center overflow-hidden rounded-2xl border border-[var(--hairline)]"
            style={{ backgroundColor: 'var(--bg-media)' }}
          >
            {videoUrl ? (
              <video
                ref={videoRef}
                key={videoUrl}
                src={videoUrl}
                controls
                playsInline
                preload="auto"
                onTimeUpdate={(e) => handleVideoTimeUpdate(e.currentTarget.currentTime)}
                onLoadedMetadata={(e) => {
                  e.currentTarget.playbackRate = playbackRate
                }}
                className="h-full w-full bg-black object-contain"
              />
            ) : (
              <div className="flex flex-col items-center justify-center gap-2 text-xs text-[var(--text-muted)]">
                <Film className="h-8 w-8 opacity-40" />
                <span>当前片段尚未生成视频，可先在右侧浏览原剧本</span>
              </div>
            )}

            {/* Live Recognized Subtitle Overlay */}
            {activeSpokenSegment && (
              <div className="pointer-events-none absolute inset-x-3 bottom-12 flex justify-center">
                <div className="max-w-full rounded-xl bg-black/82 px-3 py-1.5 text-center text-xs font-medium text-white shadow-lg">
                  {activeSpokenSegment.text}
                </div>
              </div>
            )}
          </div>

          {/* Action & Speed Bar */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="inline-flex items-center gap-1 rounded-xl bg-[var(--bg-subtle)] p-0.5 text-[11px]">
              {[0.75, 1, 1.25].map((r) => (
                <button
                  key={r}
                  type="button"
                  onClick={() => setPlaybackRate(r)}
                  className={`rounded-lg px-2 py-1 font-mono font-medium transition cursor-pointer ${
                    playbackRate === r
                      ? 'bg-[var(--accent)] text-white shadow-sm'
                      : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  {r}x
                </button>
              ))}
              <span className="px-2 font-mono text-[11px] text-[var(--text-muted)]">
                {fmtSec(displaySec)}
              </span>
            </div>

            {videoUrl && (
              <button
                type="button"
                onClick={() => handleRunCheck(Boolean(result))}
                disabled={analyzing || loadingCache}
                className="studio-btn-primary text-xs px-3.5 py-1.5 cursor-pointer disabled:opacity-65"
              >
                {analyzing ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin" /> 语音识别中...
                  </>
                ) : result ? (
                  <>
                    <RefreshCw className="h-3.5 w-3.5" /> 重新对词
                  </>
                ) : (
                  <>
                    <Mic className="h-3.5 w-3.5" /> 开始语音对词
                  </>
                )}
              </button>
            )}
          </div>

          {/* Error Banner */}
          {errorMsg && (
            <div className="flex items-start gap-2 rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-600 dark:text-rose-300">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
              <span className="break-words">{errorMsg}</span>
            </div>
          )}

          {/* Summary & Quick Issue Jumper */}
          {summary && (
            <div className="card-subtle p-3 space-y-2.5 max-h-[210px] overflow-y-auto">
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <span className="font-semibold text-[var(--text-primary)]">
                  对词结果（{summary.total} 句）
                </span>
                <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300">
                  <CheckCircle2 className="h-3 w-3" /> 准确 {summary.matched}
                </span>
                {summary.mismatched > 0 && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-rose-500/15 px-2 py-0.5 text-[11px] font-semibold text-rose-600 dark:text-rose-300">
                    <XCircle className="h-3 w-3" /> 有误 {summary.mismatched}
                  </span>
                )}
                {summary.missing > 0 && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-2 py-0.5 text-[11px] font-semibold text-amber-700 dark:text-amber-300">
                    <AlertTriangle className="h-3 w-3" /> 漏说 {summary.missing}
                  </span>
                )}
                {extraSegments.length > 0 && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-rose-500/15 px-2 py-0.5 text-[11px] font-semibold text-rose-600 dark:text-rose-300">
                    多说/改词段 {extraSegments.length}
                  </span>
                )}
              </div>

              {issueLines.length === 0 && extraSegments.length === 0 && summary.total > 0 && (
                <div className="text-[11.5px] text-emerald-700 dark:text-emerald-300">
                  全部台词与原剧本一致，点击右侧任意一句可跳转复听。
                </div>
              )}

              {issueLines.length > 0 && (
                <div className="space-y-1.5">
                  <div className="text-[11px] font-medium text-rose-600 dark:text-rose-300">
                    异常台词快速定位：
                  </div>
                  {issueLines.map((ln) => (
                    <button
                      key={ln.index}
                      type="button"
                      onClick={() => {
                        if (ln.start !== null) seekAndPlay(ln.start)
                        lineRefs.current[ln.index]?.scrollIntoView({
                          behavior: 'smooth',
                          block: 'center',
                        })
                      }}
                      className="flex w-full items-center justify-between gap-2 rounded-lg bg-rose-500/10 px-2.5 py-1.5 text-left text-[11px] text-rose-700 hover:bg-rose-500/18 dark:text-rose-200 transition cursor-pointer"
                    >
                      <span className="truncate flex-1">
                        {ln.status === 'missing' ? '[漏说] ' : '[偏差] '}
                        {ln.speech}
                      </span>
                      {ln.start !== null && (
                        <span className="shrink-0 font-mono text-[10px] opacity-80">
                          {fmtSec(ln.start)} ▶
                        </span>
                      )}
                    </button>
                  ))}
                </div>
              )}

              {extraSegments.length > 0 && (
                <div className="space-y-1.5 pt-1 border-t border-[var(--hairline)]">
                  <div className="text-[11px] font-medium text-rose-600 dark:text-rose-300">
                    视频中出现原剧本之外的语音（疑似改词/多说）：
                  </div>
                  {extraSegments.map((ex, idx) => (
                    <button
                      key={`${ex.start}-${idx}`}
                      type="button"
                      onClick={() => seekAndPlay(ex.start)}
                      className="flex w-full items-center justify-between gap-2 rounded-lg bg-rose-500/10 px-2.5 py-1.5 text-left text-[11px] text-rose-700 hover:bg-rose-500/18 dark:text-rose-200 transition cursor-pointer"
                    >
                      <span className="truncate flex-1">“{ex.text}”</span>
                      <span className="shrink-0 font-mono text-[10px] opacity-80">
                        {fmtSec(ex.start)} ▶
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Right Column: Original Episode Script with Live Playback Highlight & Error Markers */}
        <div className="lg:col-span-7 flex flex-col min-h-0 rounded-2xl border border-[var(--hairline)] bg-[var(--bg-subtle)]/35 overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--hairline)] bg-[var(--bg-surface)] px-4 py-2.5 shrink-0">
            <div className="flex items-center gap-2">
              <FileText className="h-4 w-4 text-[var(--accent)]" />
              <span className="text-xs font-semibold text-[var(--text-primary)]">
                本集原剧本对照
              </span>
              {result && (
                <div className="inline-flex rounded-lg bg-[var(--bg-subtle)] p-0.5 text-[11px]">
                  {[
                    { key: 'all' as const, label: '完整剧本' },
                    { key: 'shot' as const, label: `本片段 (${summary?.total || 0})` },
                    {
                      key: 'issues' as const,
                      label: `仅看错漏 (${issueLines.length})`,
                    },
                  ].map((t) => (
                    <button
                      key={t.key}
                      type="button"
                      onClick={() => setFilterMode(t.key)}
                      className={`rounded-md px-2 py-0.5 font-medium transition cursor-pointer ${
                        filterMode === t.key
                          ? 'bg-[var(--accent)] text-white shadow-sm'
                          : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                      }`}
                    >
                      {t.label}
                    </button>
                  ))}
                </div>
              )}
            </div>
            <label className="inline-flex items-center gap-1.5 text-[11px] text-[var(--text-secondary)] cursor-pointer select-none">
              <input
                type="checkbox"
                checked={autoScroll}
                onChange={(e) => setAutoScroll(e.target.checked)}
                className="rounded accent-[var(--accent)]"
              />
              播放自动跟随
            </label>
          </div>

          <div className="flex-1 overflow-y-auto p-4 space-y-2">
            {visibleLines.length === 0 ? (
              <div className="flex h-full flex-col items-center justify-center gap-2 text-xs text-[var(--text-muted)]">
                <CheckCircle2 className="h-7 w-7 text-emerald-500 opacity-70" />
                <span>{filterMode === 'issues' ? '太棒了，本片段没有错词或漏说台词！' : '暂无剧本正文'}</span>
              </div>
            ) : (
              visibleLines.map((ln) => {
                const isActive = activeLineIndex === ln.index
                if (ln.kind === 'scene') {
                  return (
                    <div
                      key={ln.index}
                      ref={(el) => {
                        lineRefs.current[ln.index] = el
                      }}
                      className="pt-2 pb-1 text-xs font-bold text-[var(--accent-text)] border-b border-[var(--hairline)]"
                    >
                      {ln.raw}
                    </div>
                  )
                }

                if (!ln.in_shot) {
                  return (
                    <div
                      key={ln.index}
                      ref={(el) => {
                        lineRefs.current[ln.index] = el
                      }}
                      className={`rounded-lg px-2.5 py-1 text-xs leading-relaxed ${
                        ln.kind === 'dialogue'
                          ? 'text-[var(--text-primary)]/75'
                          : 'text-[var(--text-muted)]'
                      }`}
                    >
                      {ln.raw}
                    </div>
                  )
                }

                const isMatch = ln.status === 'match'
                const isMismatch = ln.status === 'mismatch'
                const isMissing = ln.status === 'missing'
                const canSeek = ln.start !== null

                return (
                  <div
                    key={ln.index}
                    ref={(el) => {
                      lineRefs.current[ln.index] = el
                    }}
                    onClick={() => {
                      if (canSeek) seekAndPlay(ln.start)
                    }}
                    className={`rounded-xl border px-3 py-2.5 text-xs transition ${
                      canSeek ? 'cursor-pointer' : ''
                    } ${
                      isActive
                        ? 'border-[var(--accent)] bg-[var(--accent-soft)] shadow-sm ring-2 ring-[var(--accent)]/35'
                        : isMismatch || isMissing
                          ? 'border-rose-500/45 bg-rose-500/8 hover:bg-rose-500/12'
                          : isMatch
                            ? 'border-emerald-500/30 bg-emerald-500/6 hover:bg-emerald-500/10'
                            : 'border-[var(--hairline)] bg-[var(--bg-surface)]'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 flex-1 leading-relaxed text-[var(--text-primary)]">
                        {ln.speaker && (
                          <span className="mr-1.5 font-semibold text-[var(--accent-text)]">
                            {ln.speaker}:
                          </span>
                        )}
                        {isMismatch && ln.diff.length > 0 ? (
                          <span>
                            {ln.diff.map((d, dIdx) => {
                              if (d.op === 'equal') {
                                return (
                                  <span key={dIdx} className="mr-1">
                                    {d.text}
                                  </span>
                                )
                              }
                              if (d.op === 'delete') {
                                return (
                                  <span
                                    key={dIdx}
                                    className="mr-1 rounded bg-rose-500/20 px-1 py-0.5 font-semibold text-rose-700 line-through dark:text-rose-300"
                                    title="原剧本有，但视频未准确说出"
                                  >
                                    {d.text}
                                  </span>
                                )
                              }
                              return null
                            })}
                          </span>
                        ) : (
                          <span>{ln.speech || ln.raw}</span>
                        )}
                      </div>

                      <div className="flex shrink-0 items-center gap-1.5">
                        {canSeek && (
                          <span className="inline-flex items-center gap-0.5 rounded-md bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                            <Play className="h-2.5 w-2.5 fill-current" />
                            {fmtSec(ln.start)}
                          </span>
                        )}
                        {isMatch && (
                          <span className="inline-flex items-center gap-0.5 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10.5px] font-semibold text-emerald-700 dark:text-emerald-300">
                            <CheckCircle2 className="h-3 w-3" /> 准确
                          </span>
                        )}
                        {isMismatch && (
                          <span className="inline-flex items-center gap-0.5 rounded-full bg-rose-500/18 px-2 py-0.5 text-[10.5px] font-semibold text-rose-600 dark:text-rose-300">
                            <XCircle className="h-3 w-3" /> 偏差
                          </span>
                        )}
                        {isMissing && (
                          <span className="inline-flex items-center gap-0.5 rounded-full bg-amber-500/18 px-2 py-0.5 text-[10.5px] font-semibold text-amber-700 dark:text-amber-300">
                            <AlertTriangle className="h-3 w-3" /> 漏说
                          </span>
                        )}
                      </div>
                    </div>

                    {/* Show actual recognized spoken text when mismatch detected */}
                    {isMismatch && ln.spoken_text && (
                      <div className="mt-2 flex items-start gap-1.5 rounded-lg bg-[var(--bg-surface)]/90 px-2.5 py-1.5 text-[11px]">
                        <Volume2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-500" />
                        <div className="min-w-0 flex-1 text-[var(--text-secondary)]">
                          <span className="font-medium text-rose-600 dark:text-rose-300">
                            实际语音：
                          </span>
                          {ln.diff.map((d, dIdx) => {
                            if (d.op === 'equal') {
                              return (
                                <span key={dIdx} className="mr-1">
                                  {d.text}
                                </span>
                              )
                            }
                            if (d.op === 'insert') {
                              return (
                                <span
                                  key={dIdx}
                                  className="mr-1 rounded bg-rose-500/20 px-1 py-0.5 font-semibold text-rose-700 dark:text-rose-300"
                                  title="视频实际多说或改成了此词"
                                >
                                  {d.text}
                                </span>
                              )
                            }
                            return null
                          })}
                        </div>
                      </div>
                    )}
                  </div>
                )
              })
            )}
          </div>
        </div>
      </div>
    </Modal>
  )
}
