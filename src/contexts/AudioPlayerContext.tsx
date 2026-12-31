import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { supabase, getPublicAudioUrl } from '@/lib/supabase'
import { PlayerController, initialPlayerState, playbackDebugEnabled, debugReport, clearDebugReport } from '@/lib/playerController'
import type { PlayerState } from '@/lib/playerController'
import type { Song } from '@/types'

interface AudioPlayerContextValue extends PlayerState {
  toggle: (song: Song) => void
  seek: (seconds: number) => void
  seekToProgress: (progress: number) => void
  setPlaylist: (songs: Song[]) => void
  playPrevious: () => void
  playNext: () => void
  setAutoplay: (enabled: boolean) => void
  setVolume: (volume: number) => void
  isPlaying: (songId: string) => boolean
}
const AudioPlayerContext = createContext<AudioPlayerContextValue | null>(null)

function PlaybackDebug() {
  const [report, setReport] = useState('')
  const [message, setMessage] = useState('')
  if (!playbackDebugEnabled()) return null
  const refresh = () => setReport(debugReport())
  const copy = async () => {
    const text = debugReport()
    setReport(text)
    try { await navigator.clipboard.writeText(text); setMessage('Copied playback report.') }
    catch { setMessage('Copy the report from the text box.') }
  }
  return <details className="mx-auto my-4 max-w-3xl rounded-xl border border-nebula-violet/30 p-4 text-sm">
    <summary className="cursor-pointer font-semibold">Playback diagnostics</summary>
    <p className="my-2">Local-only diagnostics. Copy the report after testing.</p>
    <div className="flex flex-wrap gap-3">
      <button type="button" onClick={refresh}>Refresh report</button>
      <button type="button" onClick={() => void copy()}>Copy playback report</button>
      <button type="button" onClick={() => { clearDebugReport(); refresh(); setMessage('Log cleared.') }}>Clear log</button>
    </div>
    {message && <p role="status">{message}</p>}
    {report && <textarea aria-label="Playback diagnostics report" className="mt-3 w-full rounded bg-white p-2 text-xs text-black" readOnly value={report} rows={8}/>}
  </details>
}

export function AudioPlayerProvider({ children }: { children: ReactNode }) {
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const controllerRef = useRef<PlayerController | null>(null)
  const playlistRef = useRef<Song[]>([])
  const [state, setState] = useState<PlayerState>(initialPlayerState)
  useEffect(() => {
    const audio = audioRef.current
    if (!audio) return
    const controller = new PlayerController({
      audio, url: song => getPublicAudioUrl(song.audio_storage_path), notify: setState,
      count: async id => { await supabase.rpc('increment_play_count', { song_id: id }) },
    })
    controllerRef.current = controller
    controller.setPlaylist(playlistRef.current)
    return () => { controllerRef.current = null; controller.dispose() }
  }, [])
  const toggle = useCallback((song: Song) => controllerRef.current?.toggle(song), [])
  const seek = useCallback((seconds: number) => controllerRef.current?.seek(seconds), [])
  const seekToProgress = useCallback((progress: number) => controllerRef.current?.seekToProgress(progress), [])
  const setPlaylist = useCallback((songs: Song[]) => { playlistRef.current = songs; controllerRef.current?.setPlaylist(songs) }, [])
  const playPrevious = useCallback(() => controllerRef.current?.playPrevious(), [])
  const playNext = useCallback(() => controllerRef.current?.playNext(), [])
  const setAutoplay = useCallback((enabled: boolean) => controllerRef.current?.setAutoplay(enabled), [])
  const setVolume = useCallback((volume: number) => controllerRef.current?.setVolume(volume), [])
  const isPlaying = useCallback((id: string) => state.playingId === id, [state.playingId])
  const value = useMemo(() => ({ ...state, toggle, seek, seekToProgress, setPlaylist, playPrevious, playNext, setAutoplay, setVolume, isPlaying }),
    [state, toggle, seek, seekToProgress, setPlaylist, playPrevious, playNext, setAutoplay, setVolume, isPlaying])
  return <AudioPlayerContext.Provider value={value}>
    <audio ref={audioRef} data-gigamusic-player="true" preload="auto" playsInline hidden />
    <PlaybackDebug />
    {children}
    {state.playbackError && <p role="alert" className="mx-auto max-w-xl px-4 pb-4 text-sm text-stardust-pink">{state.playbackError}</p>}
  </AudioPlayerContext.Provider>
}
export function useAudioPlayer() {
  const ctx = useContext(AudioPlayerContext)
  if (!ctx) throw new Error('useAudioPlayer must be used within an AudioPlayerProvider')
  return ctx
}
