import {
  Activity,
  ArrowLeft,
  ArrowUpCircle,
  ChevronRight,
  Cpu,
  FileText,
  Film,
  Home,
  Layers,
  LayoutGrid,
  Moon,
  Sun,
} from 'lucide-react'
import React, { useState } from 'react'
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom'
import { useStudio } from '../context/StudioContext'
import type { Project } from '../types'
import { UpdateCheckModal } from './UpdateCheckModal'

interface AppLayoutProps {
  children: React.ReactNode
  project?: Project | null
  backTo?: string
  backLabel?: string
  onRatioChange?: (ratio: string) => void
  topRight?: React.ReactNode
}

const RATIOS = ['9:16', '16:9', '21:9', '3:4', '4:3', '1:1']

export function AppLayout({
  children,
  project,
  backTo,
  backLabel,
  onRatioChange,
  topRight,
}: AppLayoutProps) {
  const { pathname } = useLocation()
  const navigate = useNavigate()
  const { projectId } = useParams()
  const { theme, toggleTheme, activeTaskCount, setTaskDrawerOpen } = useStudio()
  const [showUpdateModal, setShowUpdateModal] = useState(false)
  const pid = projectId || project?.id
  const inProject = Boolean(pid && pathname.startsWith('/projects/'))

  const stepItems = pid
    ? [
        { key: 'script', label: '剧本大纲', step: '01', to: `/projects/${pid}/script`, icon: FileText },
        { key: 'assets', label: '资产库', step: '02', to: `/projects/${pid}/assets`, icon: Layers },
        { key: 'episodes', label: '分集视频', step: '03', to: `/projects/${pid}/episodes`, icon: Film },
      ]
    : []

  const showSubHeader = Boolean(project || backTo || topRight)

  return (
    <div className="studio-canvas flex h-screen w-screen flex-col overflow-hidden">
      {/* Row 1: Compact Horizontal Global Navigation Bar */}
      <nav className="glass-bar sticky top-0 z-30 flex h-12 shrink-0 items-center justify-between gap-4 border-b border-[var(--hairline)] px-5">
        {/* Left: Brand Logo */}
        <Link
          to="/"
          className="flex items-center gap-2.5 shrink-0 transition hover:opacity-85"
        >
          <img src="/logo.png?v=2" alt="MK" className="h-7 w-7 object-contain" />
          <div className="flex items-baseline gap-2">
            <span className="text-[14px] font-semibold tracking-wide text-[var(--text-primary)]">
              MK 短剧工坊
            </span>
            <span className="hidden xl:inline text-[11px] text-[var(--text-muted)]">
              AI 漫剧创作台
            </span>
          </div>
        </Link>

        {/* Center: Horizontal Workflow Stepper (in project) OR Global Tabs */}
        <div className="flex items-center justify-center overflow-x-auto">
          {inProject ? (
            <div className="inline-flex items-center gap-1 rounded-xl bg-[var(--bg-subtle)] p-1">
              {stepItems.map((item, idx) => {
                const Icon = item.icon
                const active =
                  pathname === item.to ||
                  (item.key === 'episodes' && pathname.includes('/video'))
                return (
                  <React.Fragment key={item.key}>
                    <Link
                      to={item.to}
                      className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1 text-xs font-medium whitespace-nowrap transition ${
                        active
                          ? 'bg-[var(--bg-surface)] text-[var(--accent-text)] shadow-sm'
                          : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                      }`}
                    >
                      <span
                        className={`font-mono text-[10px] ${
                          active ? 'text-[var(--accent)] font-semibold' : 'text-[var(--text-muted)]'
                        }`}
                      >
                        {item.step}
                      </span>
                      <Icon className="h-3.5 w-3.5" />
                      <span>{item.label}</span>
                    </Link>
                    {idx < stepItems.length - 1 && (
                      <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)] opacity-50" />
                    )}
                  </React.Fragment>
                )
              })}
            </div>
          ) : (
            <div className="inline-flex items-center gap-1 rounded-xl bg-[var(--bg-subtle)] p-1">
              <Link
                to="/"
                className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1 text-xs font-medium whitespace-nowrap transition ${
                  pathname === '/'
                    ? 'bg-[var(--bg-surface)] text-[var(--accent-text)] shadow-sm'
                    : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                }`}
              >
                <Home className="h-3.5 w-3.5" /> 短剧工坊
              </Link>
              <a
                href="/canvas"
                target="_blank"
                rel="noopener noreferrer"
                className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1 text-xs font-medium whitespace-nowrap transition ${
                  pathname === '/canvas'
                    ? 'bg-[var(--bg-surface)] text-[var(--accent-text)] shadow-sm'
                    : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                }`}
                title="在新窗口打开独立无限画布"
              >
                <LayoutGrid className="h-3.5 w-3.5" /> 无限画布
              </a>
              <Link
                to="/providers"
                className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1 text-xs font-medium whitespace-nowrap transition ${
                  pathname === '/providers'
                    ? 'bg-[var(--bg-surface)] text-[var(--accent-text)] shadow-sm'
                    : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                }`}
              >
                <Cpu className="h-3.5 w-3.5" /> 配置
              </Link>
            </div>
          )}
        </div>

        {/* Right: Model API shortcut (in project) + Task Queue + Day/Night Toggle */}
        <div className="flex items-center gap-2 shrink-0">
          {inProject && (
            <>
              <a
                href="/canvas"
                target="_blank"
                rel="noopener noreferrer"
                className="studio-btn px-2.5 py-1 text-xs"
                title="在新窗口打开独立无限画布（跨项目自由生图/生视频/改图）"
              >
                <LayoutGrid className="h-3.5 w-3.5 text-[var(--accent)]" />
                <span className="hidden lg:inline">独立画布</span>
              </a>
              <Link
                to="/providers"
                className="studio-btn px-2.5 py-1 text-xs"
                title="模型渠道、高清增强与系统配置"
              >
                <Cpu className="h-3.5 w-3.5 text-[var(--accent)]" />
                <span className="hidden sm:inline">配置</span>
              </Link>
            </>
          )}

          <button
            onClick={() => setTaskDrawerOpen(true)}
            className="studio-btn px-2.5 py-1 text-xs"
            title="查看异步任务队列"
          >
            <Activity
              className={`h-3.5 w-3.5 ${
                activeTaskCount > 0 ? 'text-[var(--accent)] animate-pulse' : 'text-[var(--text-muted)]'
              }`}
            />
            <span className="hidden md:inline">任务队列</span>
            <span
              className={`rounded-full px-1.5 py-0.5 text-[10px] font-semibold leading-none ${
                activeTaskCount > 0
                  ? 'bg-[var(--accent)] text-white'
                  : 'text-[var(--text-muted)]'
              }`}
            >
              {activeTaskCount > 0 ? activeTaskCount : '空闲'}
            </span>
          </button>

          <button
            onClick={() => setShowUpdateModal(true)}
            className="studio-btn px-2.5 py-1 text-xs"
            title="手动检查并拉取仓库最新版本"
          >
            <ArrowUpCircle className="h-3.5 w-3.5 text-[var(--accent)]" />
            <span className="hidden lg:inline">检查更新</span>
          </button>

          <button
            onClick={toggleTheme}
            className="studio-icon-btn h-8 w-8 shrink-0 bg-[var(--bg-subtle)]"
            title={theme === 'dark' ? '切换白天模式' : '切换黑夜模式'}
            aria-label={theme === 'dark' ? '切换白天模式' : '切换黑夜模式'}
          >
            {theme === 'dark' ? (
              <Sun className="h-3.5 w-3.5 text-[var(--warning)]" />
            ) : (
              <Moon className="h-3.5 w-3.5 text-[var(--accent)]" />
            )}
          </button>
        </div>
      </nav>

      {/* Row 2: Contextual Project & Page Action Bar (only shown when needed) */}
      {showSubHeader && (
        <header className="glass-bar z-20 flex h-12 shrink-0 items-center justify-between gap-4 border-b border-[var(--hairline)] px-5">
          <div className="flex items-center gap-2.5 min-w-0">
            {backTo && (
              <button
                onClick={() => navigate(backTo)}
                className="studio-btn px-2.5 py-1 text-xs shrink-0"
                title={backLabel || '返回上一级'}
              >
                <ArrowLeft className="h-3.5 w-3.5" />
                {backLabel && <span>{backLabel}</span>}
              </button>
            )}

            {project ? (
              <>
                <span className="truncate text-[14px] font-semibold text-[var(--text-primary)]">
                  {project.name}
                </span>
                <span className="pill-badge pill-accent shrink-0">
                  {project.style_type} · {project.style_name}
                </span>
                {onRatioChange && (
                  <select
                    value={project.video_ratio}
                    onChange={(e) => onRatioChange(e.target.value)}
                    className="rounded-xl bg-[var(--bg-subtle)] px-2.5 py-1 text-xs font-medium text-[var(--text-secondary)] focus:outline-none focus:ring-2 focus:ring-[var(--accent-soft)]"
                    title="全局画面比例"
                  >
                    {RATIOS.map((r) => (
                      <option key={r} value={r}>
                        {r}
                      </option>
                    ))}
                  </select>
                )}
              </>
            ) : (
              <span className="text-[14px] font-semibold text-[var(--text-primary)]">
                {pathname === '/providers' ? '配置' : '短剧工坊'}
              </span>
            )}
          </div>

          <div className="flex items-center gap-2 shrink-0">{topRight}</div>
        </header>
      )}

      {/* Full-Width Main Workspace */}
      <main className="flex-1 min-h-0 overflow-hidden">{children}</main>

      <UpdateCheckModal open={showUpdateModal} onClose={() => setShowUpdateModal(false)} />
    </div>
  )
}
