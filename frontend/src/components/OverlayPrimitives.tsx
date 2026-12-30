import { X } from 'lucide-react'
import React, { useEffect, useState } from 'react'
import { useLocation } from 'react-router-dom'
import { useStudio } from '../context/StudioContext'

/**
 * Returns the left pane width percentage when the right-hand project split canvas is currently visible,
 * so non-canvas workbench modals dock cleanly over the left pane without covering or blurring the canvas.
 */
export function useSplitCanvasDockPct(allowOverSplitCanvas = false): number | null {
  const { splitCanvasOpen, splitCanvasMaximized, splitLeftPct } = useStudio()
  const { pathname } = useLocation()
  if (allowOverSplitCanvas) return null
  if (!splitCanvasOpen || splitCanvasMaximized) return null
  if (!/^\/projects\/[^/]+\/(script|assets|episodes)(\/|$)/.test(pathname)) return null
  return splitLeftPct
}

interface ModalProps {
  open: boolean
  onClose: () => void
  title: string
  subtitle?: string
  maxWidthClass?: string
  disableBackdropBlur?: boolean
  dockLeftPct?: number | null
  allowOverSplitCanvas?: boolean
  children: React.ReactNode
  footer?: React.ReactNode
}

/**
 * 统一弹窗组件：
 * - 柔和不过暗的磨砂遮罩（避免底层发黑闪烁）
 * - 入场/退场严格对称的 Q 弹曲线，支持随时打断
 * - 支持点击空白区域 + Escape 键关闭
 * - 分屏画布开启时自动停靠在左侧工坊区域，不遮挡、不模糊右侧画布（画布自身弹窗可通过 allowOverSplitCanvas 放开）
 */
export function Modal({
  open,
  onClose,
  title,
  subtitle,
  maxWidthClass = 'max-w-lg',
  disableBackdropBlur = false,
  dockLeftPct = null,
  allowOverSplitCanvas = false,
  children,
  footer,
}: ModalProps) {
  const autoDockLeftPct = useSplitCanvasDockPct(allowOverSplitCanvas)
  const effectiveDockLeftPct = dockLeftPct ?? autoDockLeftPct
  const [mounted, setMounted] = useState(open)
  const [visible, setVisible] = useState(false)

  useEffect(() => {
    if (open) {
      setMounted(true)
      const raf = requestAnimationFrame(() => setVisible(true))
      return () => cancelAnimationFrame(raf)
    } else {
      setVisible(false)
      const t = setTimeout(() => setMounted(false), 240)
      return () => clearTimeout(t)
    }
  }, [open])

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose])

  if (!mounted) return null

  const isDockedLeft = Boolean(effectiveDockLeftPct && effectiveDockLeftPct > 0)

  return (
    <div
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
      style={{
        width: isDockedLeft ? `${effectiveDockLeftPct}%` : undefined,
        backgroundColor: isDockedLeft ? 'rgba(15, 23, 42, 0.24)' : 'var(--overlay-backdrop)',
      }}
      className={`fixed z-50 flex items-center justify-center ${
        isDockedLeft ? 'top-0 bottom-0 left-0 p-3' : 'inset-0 p-5'
      } ${
        disableBackdropBlur || isDockedLeft ? '' : 'backdrop-blur-[6px]'
      } overlay-fade ${
        visible ? 'opacity-100' : 'opacity-0'
      }`}
    >
      <div
        style={{
          backgroundColor: 'var(--bg-elevated)',
          boxShadow: 'var(--shadow-modal)',
        }}
        className={`flex max-h-[88vh] w-full ${maxWidthClass} flex-col overflow-hidden rounded-3xl modal-spring ${
          visible ? 'opacity-100 scale-100 translate-y-0' : 'opacity-0 scale-[0.96] translate-y-2'
        }`}
      >
        <div className="flex items-start justify-between gap-4 px-6 pt-5 pb-3.5 border-b border-[var(--hairline)]">
          <div className="min-w-0">
            <h3 className="truncate text-[15px] font-semibold text-[var(--text-primary)]">
              {title}
            </h3>
            {subtitle && (
              <p className="mt-0.5 truncate text-xs text-[var(--text-secondary)]">{subtitle}</p>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="studio-icon-btn -mr-1 -mt-0.5 shrink-0"
            aria-label="关闭"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-6 py-4">{children}</div>

        {footer && (
          <div className="flex items-center justify-between gap-3 px-6 py-3.5 border-t border-[var(--hairline)] bg-[var(--bg-subtle)]/50">
            {footer}
          </div>
        )}
      </div>
    </div>
  )
}

interface DrawerProps {
  open: boolean
  onClose: () => void
  title: string
  subtitle?: string
  headerRight?: React.ReactNode
  children: React.ReactNode
}

/**
 * 统一右侧抽屉组件：
 * - 所有抽屉严格保持同一紧凑宽度 (w-[420px])
 * - 柔和磨砂玻璃 + 对称平滑推拉动效 + 点击空白/Esc 退出
 */
export function Drawer({ open, onClose, title, subtitle, headerRight, children }: DrawerProps) {
  const [mounted, setMounted] = useState(open)
  const [visible, setVisible] = useState(false)

  useEffect(() => {
    if (open) {
      setMounted(true)
      const raf = requestAnimationFrame(() => setVisible(true))
      return () => cancelAnimationFrame(raf)
    } else {
      setVisible(false)
      const t = setTimeout(() => setMounted(false), 260)
      return () => clearTimeout(t)
    }
  }, [open])

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose])

  if (!mounted) return null

  return (
    <div
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
      style={{ backgroundColor: 'var(--overlay-backdrop)' }}
      className={`fixed inset-0 z-50 flex justify-end backdrop-blur-[4px] overlay-fade ${
        visible ? 'opacity-100' : 'opacity-0'
      }`}
    >
      <div
        style={{
          backgroundColor: 'var(--bg-elevated)',
          boxShadow: 'var(--shadow-modal)',
        }}
        className={`flex h-full w-full max-w-[420px] flex-col drawer-spring ${
          visible ? 'translate-x-0' : 'translate-x-full'
        }`}
      >
        <div className="flex items-center justify-between gap-3 px-5 py-4 border-b border-[var(--hairline)]">
          <div className="min-w-0">
            <h3 className="truncate text-sm font-semibold text-[var(--text-primary)]">{title}</h3>
            {subtitle && (
              <p className="mt-0.5 truncate text-xs text-[var(--text-secondary)]">{subtitle}</p>
            )}
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            {headerRight}
            <button
              type="button"
              onClick={onClose}
              className="studio-icon-btn"
              aria-label="关闭抽屉"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>
        <div className="flex-1 overflow-y-auto p-4">{children}</div>
      </div>
    </div>
  )
}
