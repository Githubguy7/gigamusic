import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom'
import { AuthProvider } from '@/contexts/AuthContext'
import { AudioPlayerProvider } from '@/contexts/AudioPlayerContext'
import { Layout } from '@/components/Layout'
import { ProtectedRoute } from '@/components/ProtectedRoute'
import { Home } from '@/pages/Home'
import { Album } from '@/pages/Album'
import { Song } from '@/pages/Song'
import { Login } from '@/pages/Login'
import { ResetPassword } from '@/pages/ResetPassword'
import { Upload } from '@/pages/Upload'
import { Admin } from '@/pages/Admin'
import { ContinuousPlaybackTest, ContinuousFullPlaybackTest } from '@/pages/ContinuousPlaybackTest'

function App() {
  // Explicit opt-in test only; normal site/player remains unchanged.
  if (new URLSearchParams(window.location.search).get('audioMode') === 'continuous-full') return <ContinuousFullPlaybackTest />
  if (new URLSearchParams(window.location.search).get('audioMode') === 'continuous') return <ContinuousPlaybackTest />
  return (
    <AuthProvider>
      <AudioPlayerProvider>
        <BrowserRouter>
          <Layout>
            <Routes>
              <Route path="/" element={<Home />} />
              <Route path="/album/:id" element={<Album />} />
              <Route path="/song" element={<Navigate to="/" replace />} />
              <Route path="/song/" element={<Navigate to="/" replace />} />
              <Route path="/song/:id" element={<Song />} />
              <Route path="/login" element={<Login />} />
              <Route path="/reset-password" element={<ResetPassword />} />
              <Route
                path="/upload"
                element={
                  <ProtectedRoute>
                    <Upload />
                  </ProtectedRoute>
                }
              />
              <Route
                path="/admin"
                element={
                  <ProtectedRoute>
                    <Admin />
                  </ProtectedRoute>
                }
              />
              <Route path="*" element={<Navigate to="/" replace />} />
            </Routes>
          </Layout>
        </BrowserRouter>
      </AudioPlayerProvider>
    </AuthProvider>
  )
}

export default App
