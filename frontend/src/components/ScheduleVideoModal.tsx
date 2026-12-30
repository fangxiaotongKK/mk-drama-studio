import { Check, Clock, Trash2, X } from 'lucide-react'
import React, { useEffect, useMemo, useState } from 'react'
import { api } from '../api/client'
import { useStudio } from '../context/StudioContext'
import type { CatalogModelItem, ScheduledVideoJob, Shot } from '../types'
import { ModelSelect } from './ModelSelect'
import { useSplitCanvasDockPct } from './OverlayPrimitives'
import {
  getLastVideoModelKey,
  resolvePreferredCatalogKey,
  setLastVideoModelKey,
} from '../utils/modelPreferences'

function pad2(n: number) {
  return String(Math.max(0, Math.floor(n))).padStart(2, '0')
}

function toDateStr(d: Date) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

function toTimeStr(d: Date) {
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
}

function formatCountdown(diffSec: number) {
  if (diffSec <= 0) return '即将开始'
  const h = Math.floor(diffSec / 3600)
  const m = Math.floor((diffSec % 3600) / 60)
  const s = Math.floor(diffSec % 60)
  if (h > 0) return `${h}时${m}分${s}秒后`
  if (m > 0) return `${m}分${s}秒后`
  return `${s}秒后`
}

function useScheduleTimeState(open: boolean) {
  const [dateVal, setDateVal] = useState('')
  const [timeVal, setTimeVal] = useState('23:00:00')
  const [nowSec, setNowSec] = useState(() => Math.floor(Date.now() / 1000))

  useEffect(() => {
    if (!open) return
    const target = new Date(Date.now() + 30 * 60 * 1000)
    target.setSeconds(0, 0)
    setDateVal(toDateStr(target))
    setTimeVal(toTimeStr(target))
    setNowSec(Math.floor(Date.now() / 1000))
    const timer = window.setInterval(() => setNowSec(Math.floor(Date.now() / 1000)), 1000)
    return () => window.clearInterval(timer)
  }, [open])

  const targetDate = useMemo(() => {
    if (!dateVal || !timeVal) return null
    const [hh = '00', mm = '00', ss = '00'] = timeVal.split(':')
    const dt = new Date(`${dateVal}T${pad2(Number(hh))}:${pad2(Number(mm))}:${pad2(Number(ss))}`)
    return Number.isNaN(dt.getTime()) ? null : dt
  }, [dateVal, timeVal])

  const diffSec = targetDate ? Math.floor(targetDate.getTime() / 1000) - nowSec : -1

  const setOffsetMin = (mins: number) => {
    const d = new Date(Date.now() + mins * 60 * 1000)
    d.setSeconds(0, 0)
    setDateVal(toDateStr(d))
    setTimeVal(toTimeStr(d))
  }

  const setClock = (h: number, m: number) => {
    const d = new Date()
    d.setHours(h, m, 0, 0)
    if (d.getTime() <= Date.now() + 10_000) d.setDate(d.getDate() + 1)
    setDateVal(toDateStr(d))
    setTimeVal(toTimeStr(d))
  }

  return { dateVal, setDateVal, timeVal, setTimeVal, targetDate, diffSec, nowSec, setOffsetMin, setClock }
}

/* ================== 1. 单个分镜定时弹窗（极简独立页） ================== */

interface SingleShotScheduleModalProps {
  open: boolean
  onClose: () => void
  projectId: string
  episodeId: string
  shot: Shot | null
  videoCatalog: CatalogModelItem[]
  defaultModelKey: string
  defaultRes: string
  excludedVoiceIds: string[]
  schedules: ScheduledVideoJob[]
  onChanged: () => Promise<void> | void
  onNotify: (msg: string, type?: 'success' | 'error' | 'info') => void
}

export function SingleShotScheduleModal({
  open,
  onClose,
  projectId,
  episodeId,
  shot,
  videoCatalog,
  defaultModelKey,
  defaultRes,
  excludedVoiceIds,
  schedules,
  onChanged,
  onNotify,
}: SingleShotScheduleModalProps) {
  const { confirmDelete } = useStudio()
  const dockLeftPct = useSplitCanvasDockPct()
  const t = useScheduleTimeState(open)
  const [modelKey, setModelKey] = useState('')
  const [resolution, setResolution] = useState('720P')
  const [submitting, setSubmitting] = useState(false)

  useEffect(() => {
    if (!open || !shot) return
    const pref = resolvePreferredCatalogKey(
      videoCatalog,
      shot.video_model_id,
      defaultModelKey,
      getLastVideoModelKey(),
    )
    setModelKey(pref)
    setResolution(shot.resolution || defaultRes || '720P')
  }, [open, shot?.id, defaultModelKey, defaultRes, videoCatalog])

  if (!open || !shot) return null

  const selectedModel = videoCatalog.find((m) => m.key === modelKey) || videoCatalog[0]
  const supportedRes = selectedModel?.resolutions || ['720P', '1080P']
  const shotPendingSchedules = schedules.filter(
    (s) => s.status === 'pending' && s.shot_ids.includes(shot.id),
  )

  const handleSubmit = async () => {
    if (!t.targetDate || t.diffSec < 5) {
      onNotify('请选择晚于当前的时间', 'error')
      return
    }
    setSubmitting(true)
    try {
      const label = `${toDateStr(t.targetDate)} ${toTimeStr(t.targetDate)}`
      await api.createShotSchedule(projectId, episodeId, {
        scope: 'shot',
        shot_ids: [shot.id],
        scheduled_ts: t.targetDate.getTime() / 1000,
        scheduled_label: label,
        provider_id: selectedModel?.provider_id || modelKey || undefined,
        model_name: selectedModel?.model_id || undefined,
        resolution,
        interval_sec: 0,
        excluded_voice_asset_ids: excludedVoiceIds,
      })
      await onChanged()
      onNotify(`片段 #${shot.order_index} 已定时于 ${label}`, 'success')
      onClose()
    } catch (e: any) {
      onNotify(e.message || '设置失败', 'error')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div
      className={`fixed z-50 flex items-center justify-center ${
        dockLeftPct ? 'top-0 bottom-0 left-0 p-3' : 'inset-0 p-4'
      }`}
      style={{
        width: dockLeftPct ? `${dockLeftPct}%` : undefined,
        backgroundColor: dockLeftPct ? 'rgba(15, 23, 42, 0.24)' : 'rgba(15, 23, 42, 0.48)',
        backdropFilter: dockLeftPct ? undefined : 'blur(8px)',
      }}
    >
      <div
        className="flex w-full max-w-md flex-col overflow-hidden rounded-3xl"
        style={{ backgroundColor: 'var(--bg-surface)', boxShadow: 'var(--shadow-modal)' }}
      >
        <div className="flex items-center justify-between border-b border-[var(--hairline)] px-5 py-3.5">
          <div className="flex items-center gap-2">
            <Clock className="h-4 w-4 text-[var(--accent)]" />
            <h3 className="text-sm font-semibold text-[var(--text-primary)]">
              定时生成 · 片段 #{shot.order_index}
            </h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-xl p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="p-5 space-y-4">
          {/* Date + Time */}
          <div className="space-y-2.5">
            <div className="flex items-center justify-between text-xs">
              <span className="text-[var(--text-secondary)]">开始时间</span>
              <span
                className={`font-mono text-[11px] font-medium ${
                  t.diffSec >= 5 ? 'text-[var(--accent-text)]' : 'text-[var(--danger)]'
                }`}
              >
                {t.diffSec >= 5 ? formatCountdown(t.diffSec) : '需晚于当前时间'}
              </span>
            </div>
            <div className="grid grid-cols-2 gap-2.5">
              <input
                type="date"
                value={t.dateVal}
                onChange={(e) => t.setDateVal(e.target.value)}
                className="studio-input text-xs font-mono"
              />
              <input
                type="time"
                step={1}
                value={t.timeVal}
                onChange={(e) => t.setTimeVal(e.target.value)}
                className="studio-input text-xs font-mono"
              />
            </div>
            <div className="flex flex-wrap gap-1.5">
              {[
                { label: '10分后', fn: () => t.setOffsetMin(10) },
                { label: '30分后', fn: () => t.setOffsetMin(30) },
                { label: '1小时后', fn: () => t.setOffsetMin(60) },
                { label: '23:00', fn: () => t.setClock(23, 0) },
                { label: '02:00', fn: () => t.setClock(2, 0) },
              ].map((p) => (
                <button
                  key={p.label}
                  type="button"
                  onClick={p.fn}
                  className="rounded-lg bg-[var(--bg-subtle)] px-2.5 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--accent-soft)] hover:text-[var(--accent-text)] transition"
                >
                  {p.label}
                </button>
              ))}
            </div>
          </div>

          {/* Model + Resolution */}
          <div className="grid grid-cols-3 gap-2.5">
            <div className="col-span-2">
              <label className="mb-1 block text-xs text-[var(--text-secondary)]">模型</label>
              <ModelSelect
                capability="video"
                models={videoCatalog}
                value={modelKey}
                onChange={(k) => {
                  setModelKey(k)
                  setLastVideoModelKey(k)
                  const m = videoCatalog.find((x) => x.key === k)
                  if (m && m.resolutions.length > 0 && !m.resolutions.includes(resolution)) {
                    setResolution(m.resolutions[0])
                  }
                }}
              />
            </div>
            <div>
              <label className="mb-1 block text-xs text-[var(--text-secondary)]">清晰度</label>
              <select
                value={resolution}
                onChange={(e) => setResolution(e.target.value)}
                className="studio-input text-xs"
              >
                {supportedRes.map((r) => (
                  <option key={r} value={r}>
                    {r}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {/* Existing schedules on this shot */}
          {shotPendingSchedules.length > 0 && (
            <div className="space-y-1.5 pt-2 border-t border-[var(--hairline)]">
              {shotPendingSchedules.map((sch) => (
                <div
                  key={sch.id}
                  className="flex items-center justify-between rounded-xl bg-[var(--accent-soft)]/60 px-3 py-2 text-xs"
                >
                  <span className="font-mono text-[var(--text-primary)]">{sch.scheduled_label}</span>
                  <button
                    type="button"
                    onClick={async () => {
                      const ok = await confirmDelete({
                        title: '取消该定时任务？',
                        message: `取消后 ${sch.scheduled_label} 将不再自动提交该分镜生成视频。`,
                        confirmLabel: '确认取消定时',
                      })
                      if (!ok) return
                      await api.cancelShotSchedule(projectId, sch.id)
                      await onChanged()
                      onNotify('已取消定时', 'info')
                    }}
                    className="inline-flex items-center gap-1 text-[11px] text-[var(--danger)] hover:underline"
                  >
                    <Trash2 className="h-3 w-3" /> 取消
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-[var(--hairline)] px-5 py-3">
          <button type="button" onClick={onClose} className="studio-btn text-xs">
            取消
          </button>
          <button
            type="button"
            onClick={handleSubmit}
            disabled={submitting || t.diffSec < 5}
            className="studio-btn-primary text-xs px-4"
          >
            {submitting ? '保存中...' : '确认定时'}
          </button>
        </div>
      </div>
    </div>
  )
}

/* ================== 2. 批量定时生成弹窗（独立自由勾选） ================== */

interface BatchScheduleModalProps {
  open: boolean
  onClose: () => void
  projectId: string
  episodeId: string
  shots: Shot[]
  videoCatalog: CatalogModelItem[]
  defaultModelKey: string
  defaultRes: string
  schedules: ScheduledVideoJob[]
  onChanged: () => Promise<void> | void
  onNotify: (msg: string, type?: 'success' | 'error' | 'info') => void
}

export function BatchScheduleModal({
  open,
  onClose,
  projectId,
  episodeId,
  shots,
  videoCatalog,
  defaultModelKey,
  defaultRes,
  schedules,
  onChanged,
  onNotify,
}: BatchScheduleModalProps) {
  const { confirmDelete } = useStudio()
  const dockLeftPct = useSplitCanvasDockPct()
  const t = useScheduleTimeState(open)
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [modelKey, setModelKey] = useState('')
  const [resolution, setResolution] = useState('720P')
  const [intervalSec, setIntervalSec] = useState(15)
  const [submitting, setSubmitting] = useState(false)

  useEffect(() => {
    if (!open) return
    // Default check ungenerated shots
    setSelectedIds(shots.filter((s) => s.status !== 'ready').map((s) => s.id))
    setModelKey(
      resolvePreferredCatalogKey(videoCatalog, getLastVideoModelKey(), defaultModelKey),
    )
    setResolution(defaultRes || '720P')
    setIntervalSec(15)
  }, [open, shots, defaultModelKey, defaultRes, videoCatalog])

  if (!open) return null

  const selectedModel = videoCatalog.find((m) => m.key === modelKey) || videoCatalog[0]
  const supportedRes = selectedModel?.resolutions || ['720P', '1080P']
  const pendingSchedules = schedules.filter((s) => s.status === 'pending')
  const shotMap = new Map(shots.map((s) => [s.id, s]))
  const allChecked = shots.length > 0 && selectedIds.length === shots.length

  const toggleShot = (id: string) => {
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    )
  }

  const handleSubmit = async () => {
    if (selectedIds.length === 0) {
      onNotify('请先勾选至少一个分镜', 'error')
      return
    }
    if (!t.targetDate || t.diffSec < 5) {
      onNotify('请选择晚于当前的时间', 'error')
      return
    }
    setSubmitting(true)
    try {
      const orderedIds = shots.filter((s) => selectedIds.includes(s.id)).map((s) => s.id)
      const label = `${toDateStr(t.targetDate)} ${toTimeStr(t.targetDate)}`
      await api.createShotSchedule(projectId, episodeId, {
        scope: 'episode',
        shot_ids: orderedIds,
        scheduled_ts: t.targetDate.getTime() / 1000,
        scheduled_label: label,
        provider_id: selectedModel?.provider_id || modelKey || undefined,
        model_name: selectedModel?.model_id || undefined,
        resolution,
        interval_sec: intervalSec,
      })
      await onChanged()
      onNotify(`已定时 ${orderedIds.length} 个分镜于 ${label}`, 'success')
      onClose()
    } catch (e: any) {
      onNotify(e.message || '设置失败', 'error')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div
      className={`fixed z-50 flex items-center justify-center ${
        dockLeftPct ? 'top-0 bottom-0 left-0 p-3' : 'inset-0 p-4'
      }`}
      style={{
        width: dockLeftPct ? `${dockLeftPct}%` : undefined,
        backgroundColor: dockLeftPct ? 'rgba(15, 23, 42, 0.24)' : 'rgba(15, 23, 42, 0.48)',
        backdropFilter: dockLeftPct ? undefined : 'blur(8px)',
      }}
    >
      <div
        className="flex max-h-[88vh] w-full max-w-xl flex-col overflow-hidden rounded-3xl"
        style={{ backgroundColor: 'var(--bg-surface)', boxShadow: 'var(--shadow-modal)' }}
      >
        <div className="flex items-center justify-between border-b border-[var(--hairline)] px-6 py-4">
          <div className="flex items-center gap-2">
            <Clock className="h-4 w-4 text-[var(--accent)]" />
            <h3 className="text-sm font-semibold text-[var(--text-primary)]">批量定时生成</h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-xl p-1 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-6 space-y-5">
          {/* Shot Multi-Select Grid */}
          <div className="space-y-2.5">
            <div className="flex items-center justify-between text-xs">
              <span className="text-[var(--text-secondary)]">
                选择分镜（已选 <strong className="text-[var(--accent-text)]">{selectedIds.length}</strong>/{shots.length}）
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() =>
                    setSelectedIds(shots.filter((s) => s.status !== 'ready').map((s) => s.id))
                  }
                  className="text-[11px] text-[var(--text-secondary)] hover:text-[var(--accent-text)]"
                >
                  仅选未生成
                </button>
                <button
                  type="button"
                  onClick={() => setSelectedIds(allChecked ? [] : shots.map((s) => s.id))}
                  className="text-[11px] font-medium text-[var(--accent-text)] hover:underline"
                >
                  {allChecked ? '取消全选' : '全选'}
                </button>
              </div>
            </div>

            <div className="grid grid-cols-4 gap-2 max-h-40 overflow-y-auto pr-0.5">
              {shots.map((s) => {
                const checked = selectedIds.includes(s.id)
                const isReady = s.status === 'ready'
                return (
                  <button
                    key={s.id}
                    type="button"
                    onClick={() => toggleShot(s.id)}
                    className={`flex items-center justify-between rounded-xl px-2.5 py-2 text-xs transition ${
                      checked
                        ? 'bg-[var(--accent-soft)] ring-1.5 ring-[var(--accent)] text-[var(--accent-text)] font-medium'
                        : 'bg-[var(--bg-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]'
                    }`}
                  >
                    <span className="flex items-center gap-1.5 truncate font-mono">
                      <span>#{s.order_index}</span>
                      <span
                        className={`h-1.5 w-1.5 rounded-full shrink-0 ${
                          isReady ? 'bg-[var(--success)]' : 'bg-[var(--warning)]'
                        }`}
                        title={isReady ? '已有视频' : '未生成'}
                      />
                    </span>
                    <span
                      className={`flex h-4 w-4 shrink-0 items-center justify-center rounded ${
                        checked
                          ? 'bg-[var(--accent)] text-white'
                          : 'border border-[var(--text-muted)]/40'
                      }`}
                    >
                      {checked && <Check className="h-2.5 w-2.5" />}
                    </span>
                  </button>
                )
              })}
            </div>
          </div>

          {/* Date + Time */}
          <div className="space-y-2.5">
            <div className="flex items-center justify-between text-xs">
              <span className="text-[var(--text-secondary)]">开始时间</span>
              <span
                className={`font-mono text-[11px] font-medium ${
                  t.diffSec >= 5 ? 'text-[var(--accent-text)]' : 'text-[var(--danger)]'
                }`}
              >
                {t.diffSec >= 5 ? formatCountdown(t.diffSec) : '需晚于当前时间'}
              </span>
            </div>
            <div className="grid grid-cols-2 gap-2.5">
              <input
                type="date"
                value={t.dateVal}
                onChange={(e) => t.setDateVal(e.target.value)}
                className="studio-input text-xs font-mono"
              />
              <input
                type="time"
                step={1}
                value={t.timeVal}
                onChange={(e) => t.setTimeVal(e.target.value)}
                className="studio-input text-xs font-mono"
              />
            </div>
            <div className="flex flex-wrap gap-1.5">
              {[
                { label: '10分后', fn: () => t.setOffsetMin(10) },
                { label: '30分后', fn: () => t.setOffsetMin(30) },
                { label: '1小时后', fn: () => t.setOffsetMin(60) },
                { label: '23:00', fn: () => t.setClock(23, 0) },
                { label: '00:30', fn: () => t.setClock(0, 30) },
                { label: '02:00', fn: () => t.setClock(2, 0) },
              ].map((p) => (
                <button
                  key={p.label}
                  type="button"
                  onClick={p.fn}
                  className="rounded-lg bg-[var(--bg-subtle)] px-2.5 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--accent-soft)] hover:text-[var(--accent-text)] transition"
                >
                  {p.label}
                </button>
              ))}
            </div>
          </div>

          {/* Model + Resolution + Interval */}
          <div className="grid grid-cols-12 gap-2.5">
            <div className="col-span-6">
              <label className="mb-1 block text-xs text-[var(--text-secondary)]">模型</label>
              <ModelSelect
                capability="video"
                models={videoCatalog}
                value={modelKey}
                onChange={(k) => {
                  setModelKey(k)
                  setLastVideoModelKey(k)
                  const m = videoCatalog.find((x) => x.key === k)
                  if (m && m.resolutions.length > 0 && !m.resolutions.includes(resolution)) {
                    setResolution(m.resolutions[0])
                  }
                }}
              />
            </div>
            <div className="col-span-3">
              <label className="mb-1 block text-xs text-[var(--text-secondary)]">清晰度</label>
              <select
                value={resolution}
                onChange={(e) => setResolution(e.target.value)}
                className="studio-input text-xs"
              >
                {supportedRes.map((r) => (
                  <option key={r} value={r}>
                    {r}
                  </option>
                ))}
              </select>
            </div>
            <div className="col-span-3">
              <label className="mb-1 block text-xs text-[var(--text-secondary)]">间隔</label>
              <select
                value={intervalSec}
                onChange={(e) => setIntervalSec(Number(e.target.value))}
                className="studio-input text-xs"
              >
                <option value={0}>同时</option>
                <option value={10}>10秒</option>
                <option value={15}>15秒</option>
                <option value={30}>30秒</option>
                <option value={60}>60秒</option>
              </select>
            </div>
          </div>

          {/* Pending Schedule Queue */}
          {pendingSchedules.length > 0 && (
            <div className="space-y-1.5 pt-2 border-t border-[var(--hairline)]">
              <div className="text-xs text-[var(--text-secondary)]">待执行计划 ({pendingSchedules.length})</div>
              <div className="space-y-1.5 max-h-32 overflow-y-auto">
                {pendingSchedules.map((sch) => {
                  const nums = sch.shot_ids
                    .map((id) => shotMap.get(id)?.order_index)
                    .filter((n) => n !== undefined)
                    .map((n) => `#${n}`)
                  return (
                    <div
                      key={sch.id}
                      className="flex items-center justify-between gap-2 rounded-xl bg-[var(--bg-subtle)] px-3 py-2 text-xs"
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="font-mono text-[var(--text-primary)] shrink-0">
                          {sch.scheduled_label}
                        </span>
                        <span className="truncate text-[11px] text-[var(--text-muted)]">
                          {nums.slice(0, 5).join(' ')}
                          {nums.length > 5 ? ` 等${nums.length}镜` : ''}
                        </span>
                      </div>
                      <button
                        type="button"
                        onClick={async () => {
                          const ok = await confirmDelete({
                            title: '取消该批量定时任务？',
                            message: `取消后 ${sch.scheduled_label} 将不再自动批量提交这 ${sch.shot_ids.length} 条分镜。`,
                            confirmLabel: '确认取消定时',
                          })
                          if (!ok) return
                          await api.cancelShotSchedule(projectId, sch.id)
                          await onChanged()
                          onNotify('已取消定时', 'info')
                        }}
                        className="inline-flex shrink-0 items-center gap-1 text-[11px] text-[var(--danger)] hover:underline"
                      >
                        <Trash2 className="h-3 w-3" /> 取消
                      </button>
                    </div>
                  )
                })}
              </div>
            </div>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-[var(--hairline)] px-6 py-3.5">
          <button type="button" onClick={onClose} className="studio-btn text-xs">
            取消
          </button>
          <button
            type="button"
            onClick={handleSubmit}
            disabled={submitting || selectedIds.length === 0 || t.diffSec < 5}
            className="studio-btn-primary text-xs px-4"
          >
            {submitting ? '保存中...' : `确认定时 (${selectedIds.length} 镜)`}
          </button>
        </div>
      </div>
    </div>
  )
}
