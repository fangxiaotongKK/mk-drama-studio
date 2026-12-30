import {
  Check,
  Download,
  Loader2,
  Mic,
  Pause,
  Play,
  Scissors,
  UserCheck,
  Volume2,
  X,
} from 'lucide-react'
import React, { useEffect, useMemo, useRef, useState } from 'react'
import { api } from '../api/client'
import type { Asset } from '../types'
import { buildDefaultVoiceName } from '../utils/assetDisplay'
import { useSplitCanvasDockPct } from './OverlayPrimitives'

interface VoiceExtractModalProps {
  open: boolean
  onClose: () => void
  projectId: string
  shotId: string
  shotOrderIndex: number
  videoUrl: string
  episodeNumber?: number
  characters: Asset[]
  onBound: () => Promise<void> | void
  onNotify: (msg: string, type?: 'success' | 'error' | 'info') => void
}

function fmtSec(sec: number) {
  const s = Math.max(0, sec)
  const mins = Math.floor(s / 60)
  const rem = s - mins * 60
  return mins > 0 ? `${mins}:${rem.toFixed(1).padStart(4, '0')}` : `${rem.toFixed(2)}s`
}

export function VoiceExtractModal({
  open,
  onClose,
  projectId,
  shotId,
  shotOrderIndex,
  videoUrl,
  episodeNumber,
  characters,
  onBound,
  onNotify,
}: VoiceExtractModalProps) {
  const dockLeftPct = useSplitCanvasDockPct()
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const trackRef = useRef<HTMLDivElement | null>(null)
  const draggingRef = useRef<'none' | 'start' | 'end' | 'range'>('none')
  const dragOriginRef = useRef<{ x: number; start: number; end: number }>({ x: 0, start: 0, end: 0 })

  const [duration, setDuration] = useState<number>(5)
  const [currentTime, setCurrentTime] = useState<number>(0)
  const [isPlaying, setIsPlaying] = useState<boolean>(false)
  const [loopSegment, setLoopSegment] = useState<boolean>(false)
  const [startSec, setStartSec] = useState<number>(0)
  const [endSec, setEndSec] = useState<number>(5)
  const [waveform, setWaveform] = useState<number[]>([])
  const [hasAudioTrack, setHasAudioTrack] = useState<boolean>(true)
  const [loadingWave, setLoadingWave] = useState<boolean>(false)

  const [charScope, setCharScope] = useState<'episode' | 'all'>('episode')
  const [selectedCharId, setSelectedCharId] = useState<string>('')
  const [voiceName, setVoiceName] = useState<string>('')
  const [format, setFormat] = useState<'mp3' | 'wav'>('mp3')
  const [syncAllVariants, setSyncAllVariants] = useState<boolean>(true)

  const [extracting, setExtracting] = useState<boolean>(false)
  const [extractedPreview, setExtractedPreview] = useState<{
    audio_url: string
    filename: string
    duration_sec: number
  } | null>(null)

  // Characters in current episode vs all project characters
  const episodeCharacters = useMemo(() => {
    if (!episodeNumber) return characters
    const matched = characters.filter((c) => c.episode_tags.includes(episodeNumber))
    return matched.length > 0 ? matched : characters
  }, [characters, episodeNumber])

  const displayedCharacters = charScope === 'episode' ? episodeCharacters : characters
  const selectedChar = useMemo(
    () => characters.find((c) => c.id === selectedCharId) || null,
    [characters, selectedCharId],
  )

  // Reset state & decode audio waveform whenever modal opens
  useEffect(() => {
    if (!open || !videoUrl) return
    setExtractedPreview(null)
    setLoopSegment(false)
    setIsPlaying(false)
    setCurrentTime(0)
    setStartSec(0)
    setEndSec(5)
    setWaveform([])
    setHasAudioTrack(true)
    setCharScope('episode')

    const firstChar = episodeCharacters[0] || characters[0]
    if (firstChar) {
      setSelectedCharId(firstChar.id)
      setVoiceName(buildDefaultVoiceName(firstChar, characters))
    } else {
      setSelectedCharId('')
      setVoiceName(`片段${shotOrderIndex}·提取音色`)
    }

    let cancelled = false
    const decodeWave = async () => {
      setLoadingWave(true)
      try {
        const resp = await fetch(videoUrl)
        const buf = await resp.arrayBuffer()
        const AudioCtx = window.AudioContext || (window as any).webkitAudioContext
        if (!AudioCtx) return
        const ctx = new AudioCtx()
        try {
          const decoded = await ctx.decodeAudioData(buf.slice(0))
          if (cancelled) return
          const channel = decoded.getChannelData(0)
          const bars = 96
          const blockSize = Math.max(1, Math.floor(channel.length / bars))
          const peaks: number[] = []
          let rawMaxPeak = 0
          for (let i = 0; i < bars; i++) {
            let sum = 0
            const base = i * blockSize
            const end = Math.min(channel.length, base + blockSize)
            for (let j = base; j < end; j++) {
              const v = Math.abs(channel[j])
              if (v > sum) sum = v
            }
            peaks.push(sum)
            if (sum > rawMaxPeak) rawMaxPeak = sum
          }
          if (rawMaxPeak < 0.002) {
            setHasAudioTrack(false)
            setWaveform(peaks.map(() => 0.08))
          } else {
            setWaveform(peaks.map((p) => Math.max(0.08, p / rawMaxPeak)))
            setHasAudioTrack(true)
          }
        } catch {
          if (!cancelled) {
            setHasAudioTrack(false)
            setWaveform([])
          }
        } finally {
          ctx.close().catch(() => {})
        }
      } catch {
        // Ignore network/decode fallback
      } finally {
        if (!cancelled) setLoadingWave(false)
      }
    }
    decodeWave()
    return () => {
      cancelled = true
    }
  }, [open, videoUrl, shotOrderIndex])

  // Update default voice name when picking a different character
  const handleSelectChar = (c: Asset) => {
    setSelectedCharId(c.id)
    setVoiceName(buildDefaultVoiceName(c, characters))
  }

  // Keep video playback within [startSec, endSec] when previewing selection
  const handleTimeUpdate = () => {
    const v = videoRef.current
    if (!v) return
    const t = v.currentTime
    setCurrentTime(t)
    if (loopSegment && t >= endSec - 0.03) {
      v.currentTime = startSec
      if (v.paused) {
        v.play().catch(() => {})
      }
    }
  }

  const handlePlaySelection = () => {
    const v = videoRef.current
    if (!v) return
    if (isPlaying && loopSegment) {
      v.pause()
      setLoopSegment(false)
      return
    }
    setLoopSegment(true)
    v.muted = false
    if (v.volume === 0) v.volume = 1
    v.currentTime = startSec
    v.play().catch(() => {})
  }

  const handleTogglePlay = () => {
    const v = videoRef.current
    if (!v) return
    setLoopSegment(false)
    if (v.paused) {
      v.muted = false
      if (v.volume === 0) v.volume = 1
      v.play().catch(() => {})
    } else {
      v.pause()
    }
  }

  // Timeline drag logic
  const pxToSec = (clientX: number) => {
    const rect = trackRef.current?.getBoundingClientRect()
    if (!rect || rect.width <= 0) return 0
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width))
    return Number((ratio * duration).toFixed(2))
  }

  const handleTrackPointerDown = (
    e: React.PointerEvent,
    mode: 'start' | 'end' | 'range',
  ) => {
    e.stopPropagation()
    ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
    draggingRef.current = mode
    dragOriginRef.current = { x: e.clientX, start: startSec, end: endSec }
  }

  const handleTrackPointerMove = (e: React.PointerEvent) => {
    const mode = draggingRef.current
    if (mode === 'none') return
    const minSpan = Math.min(0.25, duration)
    if (mode === 'start') {
      const next = Math.max(0, Math.min(endSec - minSpan, pxToSec(e.clientX)))
      setStartSec(next)
      if (videoRef.current) videoRef.current.currentTime = next
    } else if (mode === 'end') {
      const next = Math.min(duration, Math.max(startSec + minSpan, pxToSec(e.clientX)))
      setEndSec(next)
      if (videoRef.current) videoRef.current.currentTime = next
    } else if (mode === 'range') {
      const rect = trackRef.current?.getBoundingClientRect()
      if (!rect || rect.width <= 0) return
      const dxSec = ((e.clientX - dragOriginRef.current.x) / rect.width) * duration
      const span = dragOriginRef.current.end - dragOriginRef.current.start
      let ns = dragOriginRef.current.start + dxSec
      ns = Math.max(0, Math.min(duration - span, ns))
      setStartSec(Number(ns.toFixed(2)))
      setEndSec(Number((ns + span).toFixed(2)))
    }
  }

  const handleTrackPointerUp = () => {
    draggingRef.current = 'none'
  }

  const handleExtractOnly = async (triggerDownload: boolean) => {
    setExtracting(true)
    try {
      const res = await api.extractShotVoice(projectId, shotId, {
        start_sec: startSec,
        end_sec: endSec,
        format,
        target_asset_id: null,
        voice_name: voiceName.trim() || `片段${shotOrderIndex}_原声`,
      })
      setExtractedPreview({
        audio_url: res.audio_url,
        filename: res.filename,
        duration_sec: res.duration_sec,
      })
      if (triggerDownload) {
        const a = document.createElement('a')
        a.href = res.audio_url
        a.download = res.filename
        a.click()
        onNotify(`已提取并下载 ${res.duration_sec}s 音频`, 'success')
      } else {
        onNotify(`音频片段提取完成 (${res.duration_sec}s)`, 'success')
      }
    } catch (e: any) {
      onNotify(e.message || '提取音频失败', 'error')
    } finally {
      setExtracting(false)
    }
  }

  const handleExtractAndBind = async () => {
    if (!selectedCharId) {
      onNotify('请先在右侧选择要绑定音色的人物', 'error')
      return
    }
    setExtracting(true)
    try {
      const res = await api.extractShotVoice(projectId, shotId, {
        start_sec: startSec,
        end_sec: endSec,
        format,
        target_asset_id: selectedCharId,
        voice_name:
          voiceName.trim() ||
          (selectedChar ? buildDefaultVoiceName(selectedChar, characters) : '角色音色'),
        sync_all_variants: syncAllVariants,
      })
      setExtractedPreview({
        audio_url: res.audio_url,
        filename: res.filename,
        duration_sec: res.duration_sec,
      })
      await onBound()
      onNotify(
        `已将 ${res.duration_sec}s 音色提取并绑定给「${res.bound_asset_name || selectedChar?.name}」，分镜引用该人物时将自动同步音色`,
        'success',
      )
    } catch (e: any) {
      onNotify(e.message || '绑定人物音色失败', 'error')
    } finally {
      setExtracting(false)
    }
  }

  if (!open) return null

  const startPct = duration > 0 ? (startSec / duration) * 100 : 0
  const endPct = duration > 0 ? (endSec / duration) * 100 : 100
  const playheadPct = duration > 0 ? Math.min(100, (currentTime / duration) * 100) : 0
  const selectedSpan = Math.max(0, endSec - startSec)

  return (
    <div
      className={`fixed z-50 flex items-center justify-center ${
        dockLeftPct ? 'top-0 bottom-0 left-0 p-3' : 'inset-0 p-4'
      }`}
      style={{
        width: dockLeftPct ? `${dockLeftPct}%` : undefined,
        backgroundColor: dockLeftPct ? 'rgba(15, 23, 42, 0.24)' : 'rgba(15, 23, 42, 0.56)',
        backdropFilter: dockLeftPct ? undefined : 'blur(8px)',
      }}
    >
      <div
        className="flex max-h-[92vh] w-full max-w-5xl flex-col overflow-hidden rounded-3xl"
        style={{ backgroundColor: 'var(--bg-surface)', boxShadow: 'var(--shadow-modal)' }}
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b border-[var(--hairline)] px-6 py-4">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-[var(--accent-soft)] text-[var(--accent)]">
              <Scissors className="h-4 w-4" />
            </div>
            <div>
              <h3 className="text-sm font-semibold text-[var(--text-primary)]">
                提取人物音色 · 片段 #{shotOrderIndex}
              </h3>
              <p className="text-[11px] text-[var(--text-muted)]">
                拖动波形入点/出点截取单人说话片段，可下载或直接绑定给本集人物作为音色参考
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-xl p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body: 2-column Split */}
        <div className="grid flex-1 grid-cols-1 gap-5 overflow-y-auto p-6 lg:grid-cols-12">
          {/* Left 7/12: Video Preview + Interactive Waveform Range Trimmer */}
          <div className="flex flex-col gap-4 lg:col-span-7">
            <div
              className="relative flex h-72 w-full items-center justify-center overflow-hidden rounded-2xl bg-black"
              style={{ boxShadow: 'var(--shadow-card)' }}
            >
              <video
                ref={videoRef}
                src={videoUrl}
                controls
                onLoadedMetadata={(e) => {
                  e.currentTarget.muted = false
                  e.currentTarget.volume = 1
                  const d = e.currentTarget.duration
                  if (Number.isFinite(d) && d > 0) {
                    const cleanD = Number(d.toFixed(2))
                    setDuration(cleanD)
                    setStartSec(0)
                    setEndSec(cleanD)
                  }
                }}
                onTimeUpdate={handleTimeUpdate}
                onPlay={() => setIsPlaying(true)}
                onPause={() => setIsPlaying(false)}
                className="h-full w-full object-contain"
              />
              <div className="pointer-events-none absolute top-3 right-3 rounded-lg bg-black/65 px-2.5 py-1 font-mono text-[11px] text-white backdrop-blur-md">
                {fmtSec(currentTime)} / {fmtSec(duration)}
              </div>
              {!hasAudioTrack && !loadingWave && (
                <div className="absolute top-3 left-3 rounded-lg bg-amber-500/95 px-2.5 py-1 text-[11px] font-medium text-white backdrop-blur-md">
                  当前视频音轨为静音（如演示占位视频），请切换到真实生成的视频版本后再提取
                </div>
              )}
            </div>

            {/* Playback & Mark In/Out Controls */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={handleTogglePlay}
                  className="studio-btn text-xs px-3 py-1.5"
                >
                  {isPlaying && !loopSegment ? (
                    <Pause className="h-3.5 w-3.5" />
                  ) : (
                    <Play className="h-3.5 w-3.5" />
                  )}
                  {isPlaying && !loopSegment ? '暂停' : '播放全段'}
                </button>
                <button
                  type="button"
                  onClick={handlePlaySelection}
                  className={`studio-btn text-xs px-3 py-1.5 ${
                    isPlaying && loopSegment
                      ? 'bg-[var(--accent-soft)] text-[var(--accent-text)]'
                      : ''
                  }`}
                >
                  {isPlaying && loopSegment ? (
                    <Pause className="h-3.5 w-3.5" />
                  ) : (
                    <Volume2 className="h-3.5 w-3.5 text-[var(--success)]" />
                  )}
                  {isPlaying && loopSegment ? '停止试听' : `试听选区 (${selectedSpan.toFixed(1)}s)`}
                </button>
              </div>

              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => {
                    const t = Number(Math.min(endSec - 0.2, currentTime).toFixed(2))
                    setStartSec(Math.max(0, t))
                  }}
                  className="studio-btn text-[11px] px-2.5 py-1.5"
                >
                  设为起点
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const t = Number(Math.max(startSec + 0.2, currentTime).toFixed(2))
                    setEndSec(Math.min(duration, t))
                  }}
                  className="studio-btn text-[11px] px-2.5 py-1.5"
                >
                  设为终点
                </button>
              </div>
            </div>

            {/* Interactive Audio Waveform & Dual-Handle Range Selector */}
            <div className="card-subtle p-4 space-y-3 select-none">
              <div className="flex items-center justify-between text-[11px] text-[var(--text-secondary)]">
                <span>拖动左右滑块或中间蓝框选择人物说话区间</span>
                <span className="font-mono font-semibold text-[var(--accent-text)]">
                  已选：{fmtSec(startSec)} → {fmtSec(endSec)}（共 {selectedSpan.toFixed(2)}s）
                </span>
              </div>

              <div
                ref={trackRef}
                onPointerMove={handleTrackPointerMove}
                onPointerUp={handleTrackPointerUp}
                onPointerCancel={handleTrackPointerUp}
                onClick={(e) => {
                  const t = pxToSec(e.clientX)
                  if (videoRef.current) videoRef.current.currentTime = t
                  setCurrentTime(t)
                }}
                className="relative h-20 w-full cursor-pointer overflow-hidden rounded-xl bg-[var(--bg-media)]"
              >
                {/* Waveform Bars */}
                <div className="flex h-full w-full items-center justify-between gap-[2px] px-1.5">
                  {(waveform.length > 0
                    ? waveform
                    : Array.from({ length: 72 }, (_, i) => 0.18 + ((i * 19) % 7) * 0.06)
                  ).map((amp, idx) => {
                    const barPct = (idx / Math.max(1, (waveform.length || 72) - 1)) * 100
                    const inside = barPct >= startPct && barPct <= endPct
                    return (
                      <div
                        key={idx}
                        className="flex-1 rounded-full transition-colors"
                        style={{
                          height: `${Math.round(amp * 82)}%`,
                          backgroundColor: inside
                            ? 'var(--accent)'
                            : 'rgba(148, 163, 184, 0.35)',
                        }}
                      />
                    )
                  })}
                </div>

                {/* Unselected Dimmed Masks */}
                <div
                  className="pointer-events-none absolute inset-y-0 left-0 bg-black/30"
                  style={{ width: `${startPct}%` }}
                />
                <div
                  className="pointer-events-none absolute inset-y-0 right-0 bg-black/30"
                  style={{ width: `${Math.max(0, 100 - endPct)}%` }}
                />

                {/* Selected Draggable Range Box */}
                <div
                  onPointerDown={(e) => handleTrackPointerDown(e, 'range')}
                  className="absolute inset-y-0 cursor-grab active:cursor-grabbing border-y-2 border-[var(--accent)] bg-[var(--accent)]/12"
                  style={{
                    left: `${startPct}%`,
                    width: `${Math.max(1, endPct - startPct)}%`,
                  }}
                />

                {/* Left Start Handle */}
                <div
                  onPointerDown={(e) => handleTrackPointerDown(e, 'start')}
                  className="absolute inset-y-0 z-20 flex w-3.5 -translate-x-1/2 cursor-ew-resize items-center justify-center rounded-l-md bg-[var(--accent)] shadow"
                  style={{ left: `${startPct}%` }}
                  title="拖动调整起点"
                >
                  <div className="h-6 w-0.5 rounded bg-white/90" />
                </div>

                {/* Right End Handle */}
                <div
                  onPointerDown={(e) => handleTrackPointerDown(e, 'end')}
                  className="absolute inset-y-0 z-20 flex w-3.5 -translate-x-1/2 cursor-ew-resize items-center justify-center rounded-r-md bg-[var(--accent)] shadow"
                  style={{ left: `${endPct}%` }}
                  title="拖动调整终点"
                >
                  <div className="h-6 w-0.5 rounded bg-white/90" />
                </div>

                {/* Live Playhead */}
                <div
                  className="pointer-events-none absolute inset-y-0 z-10 w-0.5 bg-amber-400 shadow"
                  style={{ left: `${playheadPct}%` }}
                />
              </div>

              {/* Numeric Fine-tune Inputs */}
              <div className="grid grid-cols-3 gap-2.5 pt-1">
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--text-muted)]">起点（秒）</label>
                  <input
                    type="number"
                    step="0.1"
                    min={0}
                    max={Math.max(0, endSec - 0.2)}
                    value={startSec}
                    onChange={(e) => {
                      const v = Math.max(0, Math.min(endSec - 0.2, Number(e.target.value) || 0))
                      setStartSec(Number(v.toFixed(2)))
                    }}
                    className="studio-input py-1.5 text-xs font-mono"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--text-muted)]">终点（秒）</label>
                  <input
                    type="number"
                    step="0.1"
                    min={Math.min(duration, startSec + 0.2)}
                    max={duration}
                    value={endSec}
                    onChange={(e) => {
                      const v = Math.min(duration, Math.max(startSec + 0.2, Number(e.target.value) || 0))
                      setEndSec(Number(v.toFixed(2)))
                    }}
                    className="studio-input py-1.5 text-xs font-mono"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--text-muted)]">导出格式</label>
                  <select
                    value={format}
                    onChange={(e) => setFormat(e.target.value as 'mp3' | 'wav')}
                    className="studio-input py-1.5 text-xs"
                  >
                    <option value="mp3">MP3（推荐 · 体积小）</option>
                    <option value="wav">WAV（无损原音）</option>
                  </select>
                </div>
              </div>
            </div>

            {/* Extracted Audio Preview Strip */}
            {extractedPreview && (
              <div className="flex flex-col gap-2 rounded-2xl bg-[var(--success-soft)] p-3.5">
                <div className="flex items-center justify-between text-xs">
                  <span className="inline-flex items-center gap-1.5 font-medium text-[var(--success)]">
                    <Check className="h-3.5 w-3.5" /> 已提取片段（{extractedPreview.duration_sec}s）
                  </span>
                  <a
                    href={extractedPreview.audio_url}
                    download={extractedPreview.filename}
                    className="inline-flex items-center gap-1 font-medium text-[var(--accent-text)] hover:underline"
                  >
                    <Download className="h-3.5 w-3.5" /> 下载文件
                  </a>
                </div>
                <audio controls src={extractedPreview.audio_url} className="h-8 w-full" />
              </div>
            )}
          </div>

          {/* Right 5/12: Bind Directly to Current Episode Character */}
          <div className="flex flex-col justify-between gap-4 rounded-2xl bg-[var(--bg-subtle)]/65 p-4 lg:col-span-5">
            <div className="space-y-3.5">
              <div className="flex items-center justify-between">
                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                  <UserCheck className="h-4 w-4 text-[var(--accent)]" /> 绑定为人物音色参考
                </span>
                <div className="inline-flex rounded-lg bg-[var(--bg-surface)] p-0.5 text-[11px]">
                  <button
                    type="button"
                    onClick={() => setCharScope('episode')}
                    className={`rounded-md px-2 py-0.5 font-medium transition ${
                      charScope === 'episode'
                        ? 'bg-[var(--accent-soft)] text-[var(--accent-text)]'
                        : 'text-[var(--text-secondary)]'
                    }`}
                  >
                    本集人物 ({episodeCharacters.length})
                  </button>
                  <button
                    type="button"
                    onClick={() => setCharScope('all')}
                    className={`rounded-md px-2 py-0.5 font-medium transition ${
                      charScope === 'all'
                        ? 'bg-[var(--accent-soft)] text-[var(--accent-text)]'
                        : 'text-[var(--text-secondary)]'
                    }`}
                  >
                    全部 ({characters.length})
                  </button>
                </div>
              </div>

              {/* Character Picker List */}
              <div className="max-h-60 space-y-1.5 overflow-y-auto pr-1">
                {displayedCharacters.length === 0 ? (
                  <div className="py-10 text-center text-xs text-[var(--text-muted)]">
                    暂无人物资产，可先点击下方「仅提取并下载」
                  </div>
                ) : (
                  displayedCharacters.map((c) => {
                    const active = c.id === selectedCharId
                    const hasVoice = Boolean(c.voice_config?.sample_audio_url)
                    return (
                      <button
                        key={c.id}
                        type="button"
                        onClick={() => handleSelectChar(c)}
                        className={`flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left transition ${
                          active
                            ? 'bg-[var(--accent-soft)] ring-2 ring-[var(--accent)]'
                            : 'bg-[var(--bg-surface)] hover:bg-[var(--bg-hover)]'
                        }`}
                      >
                        <div
                          className="h-9 w-9 shrink-0 overflow-hidden rounded-lg flex items-center justify-center"
                          style={{ backgroundColor: 'var(--bg-media)' }}
                        >
                          {c.image_url ? (
                            <img src={c.image_url} alt={c.name} className="h-full w-full object-cover" />
                          ) : (
                            <Mic className="h-4 w-4 text-[var(--text-muted)] opacity-50" />
                          )}
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-xs font-semibold text-[var(--text-primary)]">
                            {c.name}
                          </div>
                          <div className="truncate text-[10px] text-[var(--text-muted)]">
                            {hasVoice
                              ? `已有音色：${c.voice_config?.name || '原声'}（绑定将替换）`
                              : '待绑定音色'}
                          </div>
                        </div>
                        {active && (
                          <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-[var(--accent)] text-white">
                            <Check className="h-3 w-3" />
                          </span>
                        )}
                      </button>
                    )
                  })
                )}
              </div>

              <div>
                <label className="mb-1 block text-xs text-[var(--text-secondary)]">音色名称</label>
                <input
                  className="studio-input text-xs"
                  placeholder="如：林晚·原声音色"
                  value={voiceName}
                  onChange={(e) => setVoiceName(e.target.value)}
                />
              </div>

              <label className="flex items-center gap-2 text-xs text-[var(--text-secondary)] cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={syncAllVariants}
                  onChange={(e) => setSyncAllVariants(e.target.checked)}
                  className="rounded accent-[var(--accent)]"
                />
                同步至该人物全部子形象（主形象 + 换装子形态）
              </label>
            </div>

            {/* Action Buttons */}
            <div className="space-y-2 pt-2 border-t border-[var(--hairline)]">
              <button
                type="button"
                onClick={handleExtractAndBind}
                disabled={extracting || !selectedCharId}
                className="studio-btn-primary w-full py-2.5 text-xs"
              >
                {extracting ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Mic className="h-4 w-4" />
                )}
                {selectedChar
                  ? `提取并绑定给「${selectedChar.name}」`
                  : '请先选择目标人物'}
              </button>

              <button
                type="button"
                onClick={() => handleExtractOnly(true)}
                disabled={extracting}
                className="studio-btn w-full py-2 text-xs bg-[var(--bg-surface)]"
              >
                <Download className="h-3.5 w-3.5 text-[var(--accent)]" />
                仅提取并下载选中片段 ({format.toUpperCase()})
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
