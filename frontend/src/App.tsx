import { Navigate, Route, Routes } from 'react-router-dom'
import { TaskDrawer } from './components/TaskDrawer'
import { StudioProvider } from './context/StudioContext'
import { AssetsPage } from './pages/AssetsPage'
import { CanvasPage } from './pages/CanvasPage'
import { EpisodesPage } from './pages/EpisodesPage'
import { HomePage } from './pages/HomePage'
import { ProvidersPage } from './pages/ProvidersPage'
import { ScriptPage } from './pages/ScriptPage'
import { ShotWorkbenchPage } from './pages/ShotWorkbenchPage'

export default function App() {
  return (
    <StudioProvider>
      <Routes>
        <Route path="/" element={<HomePage />} />
        <Route path="/canvas" element={<CanvasPage />} />
        <Route path="/providers" element={<ProvidersPage />} />
        <Route path="/projects/:projectId/script" element={<ScriptPage />} />
        <Route path="/projects/:projectId/assets" element={<AssetsPage />} />
        <Route path="/projects/:projectId/episodes" element={<EpisodesPage />} />
        <Route
          path="/projects/:projectId/episodes/:episodeId/video"
          element={<ShotWorkbenchPage />}
        />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
      <TaskDrawer />
    </StudioProvider>
  )
}
