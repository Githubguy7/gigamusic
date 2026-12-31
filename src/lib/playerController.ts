import type { Song } from '@/types'
import { AudioPreloadCache, RollingMp3, bufferedAhead, canUseContinuous, isAndroid } from './androidPlayback.ts'
import type { PlaybackLog } from './androidPlayback.ts'

export type PlayerState = {
  playingId: string | null; currentSong: Song | null; progress: number; currentTime: number; duration: number
  autoplay: boolean; volume: number; hasPrevious: boolean; hasNext: boolean; playbackError: string | null
}
export const initialPlayerState: PlayerState = {
  playingId: null, currentSong: null, progress: 0, currentTime: 0, duration: 0,
  autoplay: true, volume: 0.7, hasPrevious: false, hasNext: false, playbackError: null,
}
const DEBUG_KEY = 'gigamusic.playback.debug.v1'
const EVENTS = ['playing', 'pause', 'waiting', 'stalled', 'ended', 'error', 'timeupdate', 'loadedmetadata', 'durationchange', 'seeked', 'play']
const LIFECYCLE = ['visibilitychange', 'freeze', 'resume']
const WINDOW_EVENTS = ['pagehide', 'pageshow', 'blur']
const COUNT_AFTER_MS = 3000
const RECOUNT_COOLDOWN_MS = 60000

export function playbackDebugEnabled() {
  return new URLSearchParams(location.search).get('debug') === '1'
}
function readLog(): unknown[] {
  try { const lines = JSON.parse(localStorage.getItem(DEBUG_KEY) || '[]'); return Array.isArray(lines) ? lines.slice(-250) : [] } catch { return [] }
}
export function debugReport() { return ['GigaMusic playback diagnostics — v6 integrated player', ...readLog().map(row => JSON.stringify(row))].join('\n') }
export function clearDebugReport() { try { localStorage.removeItem(DEBUG_KEY) } catch { /* Storage disabled */ } }

type Options = {
  audio: HTMLAudioElement; url: (song: Song) => string; notify: (state: PlayerState) => void; count: (id: string) => Promise<unknown>
}

export class PlayerController {
  private options: Options
  private audio: HTMLAudioElement
  private state: PlayerState = { ...initialPlayerState }
  private queue: Song[] = []
  private selection: Song[] = []
  private cache: AudioPreloadCache
  private rolling: RollingMp3 | null = null
  private android: boolean
  private debug: boolean
  private request = 0
  private disposed = false
  private intent = false
  private counted = new Map<string, number>()
  private countTimer: ReturnType<typeof setTimeout> | undefined
  private countSong: string | null = null
  private log: PlaybackLog
  private mode: 'native' | 'blob' | 'continuous' = 'native'
  private temporarySeek: { request: number; time: number } | null = null
  constructor(options: Options) {
    this.options = options
    this.audio = options.audio
    this.android = isAndroid()
    this.debug = playbackDebugEnabled()
    this.log = (event, detail = {}) => {
      if (!this.debug) return
      try {
        const current = this.state.currentSong
        const row = { time: new Date().toISOString(), event, song: current?.title, songId: current?.id,
          currentTime: Math.round(this.audio.currentTime * 100) / 100, trackTime: this.state.currentTime,
          bufferedSeconds: Math.round(bufferedAhead(this.audio) * 100) / 100, sourceIsBlob: this.audio.src.startsWith('blob:'),
          sourceMode: this.mode, visibility: document.visibilityState, audioContextState: 'not-used',
          readyState: this.audio.readyState, networkState: this.audio.networkState, paused: this.audio.paused, ended: this.audio.ended,
          muted: this.audio.muted, volume: this.audio.volume, mediaError: this.audio.error?.code, ...detail }
        const rows = readLog(); rows.push(row)
        localStorage.setItem(DEBUG_KEY, JSON.stringify(rows.slice(-250)))
      } catch { /* Diagnostics must never affect playback. */ }
    }
    this.cache = new AudioPreloadCache(options.url, this.log)
    this.audio.volume = this.state.volume
    for (const event of EVENTS) this.audio.addEventListener(event, this.onAudioEvent)
    for (const event of LIFECYCLE) document.addEventListener(event, this.onLifecycle)
    for (const event of WINDOW_EVENTS) window.addEventListener(event, this.onLifecycle)
    this.registerMediaSession()
    this.log('player installed', { android: this.android, continuousSupported: canUseContinuous() })
  }
  private publish(update: Partial<PlayerState>) {
    this.state = { ...this.state, ...update }
    this.options.notify(this.state)
  }
  private nextOf(song: Song, direction = 1) {
    if (this.queue.length < 2) return null
    const index = this.queue.findIndex(s => s.id === song.id)
    if (index < 0) return this.queue[0]
    return this.queue[(index + direction + this.queue.length) % this.queue.length]
  }
  private upcoming(song: Song) {
    if (!this.state.autoplay) return [song]
    const first = this.nextOf(song)
    const second = first ? this.nextOf(first) : null
    return [song, first, second].filter((s): s is Song => Boolean(s))
  }
  private warm(song: Song) {
    if (!this.android) return
    this.cache.warm(this.upcoming(song))
  }
  setPlaylist = (songs: Song[]) => {
    this.selection = songs
    // A selected queue remains stable across route navigation. A new track
    // selection establishes the new queue.
    if (!this.state.currentSong) this.queue = songs
    else if (this.queue.length < 2 && songs.length > 1 && songs.some(s => s.id === this.state.currentSong?.id)) {
      this.queue = [...songs]
      this.publish({ hasPrevious: true, hasNext: true })
      if (this.state.currentSong) this.warm(this.state.currentSong)
      void this.rolling?.pump()
    }
  }
  private selectQueue(song: Song) {
    this.queue = this.selection.some(s => s.id === song.id) ? [...this.selection] : [song]
  }
  private setMediaState(state: MediaSessionPlaybackState) {
    try { if ('mediaSession' in navigator) navigator.mediaSession.playbackState = state } catch { /* unsupported */ }
  }
  private metadata(song: Song) {
    try {
      if ('mediaSession' in navigator && typeof MediaMetadata !== 'undefined') {
        navigator.mediaSession.metadata = new MediaMetadata({ title: song.title, artist: song.artist_name || 'GigaMusic', album: 'GigaMusic' })
      }
    } catch { /* unsupported */ }
  }
  private updatePosition() {
    const { duration, currentTime } = this.state
    if (!Number.isFinite(duration) || duration <= 0) return
    try {
      if ('mediaSession' in navigator && navigator.mediaSession.setPositionState) navigator.mediaSession.setPositionState({
        duration, position: Math.max(0, Math.min(duration, currentTime)), playbackRate: this.audio.playbackRate,
      })
    } catch { /* unsupported */ }
  }
  private clearCount() {
    if (this.countTimer !== undefined) clearTimeout(this.countTimer)
    this.countTimer = undefined; this.countSong = null
  }
  private scheduleCount(song: Song) {
    if (this.countSong === song.id) return
    this.clearCount()
    if (Date.now() - (this.counted.get(song.id) ?? 0) < RECOUNT_COOLDOWN_MS) return
    this.countSong = song.id
    this.countTimer = setTimeout(() => {
      this.countTimer = undefined; this.countSong = null
      if (this.disposed || this.audio.paused || this.audio.ended || this.state.currentSong?.id !== song.id) return
      this.counted.set(song.id, Date.now())
      void this.options.count(song.id).catch(() => {})
    }, COUNT_AFTER_MS)
  }
  private trackChanged(song: Song, position: number, duration: number) {
    this.clearCount()
    this.publish({ currentSong: song, currentTime: position, duration, progress: duration > 0 ? position / duration : 0,
      hasPrevious: this.queue.length > 1, hasNext: this.queue.length > 1, playbackError: null,
      playingId: !this.audio.paused && !this.audio.ended ? song.id : null })
    this.metadata(song)
    this.updatePosition()
  }
  private sync() {
    const p = this.rolling?.position
    const song = p?.song ?? this.state.currentSong
    if (!song) return
    const time = p?.position ?? (Number.isFinite(this.audio.currentTime) ? this.audio.currentTime : 0)
    const duration = p?.duration ?? (Number.isFinite(this.audio.duration) && this.audio.duration > 0 ? this.audio.duration : song.duration_seconds || 0)
    if (song.id !== this.state.currentSong?.id) {
      this.trackChanged(song, time, duration)
      this.log('natural song boundary crossed')
      this.warm(song)
      if (!this.audio.paused) this.scheduleCount(song)
    } else {
      this.publish({ currentTime: time, duration, progress: duration > 0 ? Math.max(0, Math.min(1, time / duration)) : 0 })
      this.updatePosition()
    }
  }
  private playNow() {
    const request = ++this.request
    this.intent = true
    this.log('play requested')
    // Called synchronously from the gesture or ended handler; no async work
    // occurs before this invocation of audio.play().
    void this.audio.play().then(() => {
      if (this.disposed || request !== this.request || this.audio.paused) return
      this.publish({ playingId: this.state.currentSong?.id ?? null, playbackError: null })
      this.setMediaState('playing')
    }).catch(error => {
      if (this.disposed || request !== this.request) return
      this.log('play rejected', { errorName: error instanceof Error ? error.name : 'Unknown' })
      this.publish({ playingId: null, playbackError: 'Playback was interrupted. Tap Play to resume.' })
      this.setMediaState('paused')
    })
  }
  private begin(song: Song, offset = 0, play = true, preferContinuous = true) {
    if (this.disposed) return
    ++this.request; this.clearCount(); this.intent = play
    const previous = this.rolling
    this.rolling = null
    previous?.dispose()
    this.temporarySeek = null
    this.trackChanged(song, offset, song.duration_seconds ?? 0)
    this.publish({ playingId: null })
    const useContinuous = preferContinuous && this.state.autoplay && new URLSearchParams(location.search).get('audioMode') !== 'blob' && canUseContinuous() && /\.mp3$/i.test(song.audio_storage_path)
    if (useContinuous) {
      try {
      this.mode = 'continuous'
      const engine = new RollingMp3({
        audio: this.audio, cache: this.cache,
        next: current => this.state.autoplay ? this.nextOf(current) : null,
        log: this.log,
        onError: () => { if (this.rolling === engine && !this.disposed) this.recoverContinuous() },
      }, song, offset)
      this.rolling = engine
      this.cache.retain(this.upcoming(song))
      engine.start()
      } catch (error) {
        this.log('continuous initialization failed', { errorName: error instanceof Error ? error.name : 'Unknown' })
        this.begin(song, offset, play, false)
        return
      }
    } else {
      const blob = this.android ? this.cache.blob(song) : null
      this.mode = blob ? 'blob' : 'native'
      // A fully downloaded next blob is assigned and played in this same
      // call stack. If unavailable, use the original URL immediately.
      this.audio.src = blob || this.options.url(song)
      if (!this.android) this.audio.load()
      if (offset > 0) {
        try { this.audio.currentTime = offset } catch { /* metadata pending */ }
        this.temporarySeek = { request: this.request + (play ? 1 : 0), time: offset }
      }
      this.cache.retain(this.upcoming(song))
    }
    if (play) this.playNow()
    else { this.audio.pause(); this.setMediaState('paused') }
    this.log('source selected', { readyBlob: this.mode === 'blob' })
  }
  private recoverContinuous() {
    if (!this.rolling) return
    const { song, position } = this.rolling.position
    this.log('falling back to direct audio', { trackPosition: position })
    this.begin(song, position, this.intent, false)
  }
  toggle = (song: Song) => {
    if (this.state.currentSong?.id === song.id) {
      if (!this.audio.paused && !this.audio.ended) { this.pause(); return }
      if (this.audio.src && !this.audio.ended && !this.audio.error) { this.playNow(); return }
      this.begin(song, this.audio.ended ? 0 : this.state.currentTime)
      return
    }
    this.selectQueue(song)
    this.begin(song)
  }
  private pause = () => {
    ++this.request; this.intent = false; this.clearCount()
    this.audio.pause()
    this.publish({ playingId: null })
    this.setMediaState('paused')
  }
  private resume = () => {
    const song = this.state.currentSong
    if (!song) return
    if (this.audio.ended || this.audio.error) this.begin(song, this.audio.ended ? 0 : this.state.currentTime)
    else this.playNow()
  }
  playNext = () => {
    const current = this.state.currentSong
    const next = current ? this.nextOf(current) : this.queue[0]
    if (next) this.begin(next)
  }
  playPrevious = () => {
    const current = this.state.currentSong
    if (!current) return
    if (this.state.currentTime > 5) { this.seek(0); return }
    const previous = this.nextOf(current, -1)
    if (previous) this.begin(previous)
  }
  seek = (seconds: number) => {
    const song = this.state.currentSong
    if (!song || !Number.isFinite(seconds)) return
    const duration = this.state.duration
    if (!duration) return
    const target = Math.max(0, Math.min(Math.max(0, duration - 0.05), seconds))
    if (this.rolling && !this.rolling.seek(target)) {
      // Explicit user seek outside the retained rolling buffer: rebuild the
      // same persistent element from the nearest MP3 frame to the target.
      this.begin(song, target, !this.audio.paused)
    } else if (!this.rolling) {
      try { this.audio.currentTime = target } catch { return }
    }
    this.publish({ currentTime: target, progress: target / duration })
    this.updatePosition()
  }
  seekToProgress = (value: number) => this.seek(Math.max(0, Math.min(1, value)) * this.state.duration)
  setAutoplay = (enabled: boolean) => {
    this.publish({ autoplay: enabled })
    if (enabled) this.rolling?.resumeAutoplay()
    else this.rolling?.stopAfterCurrent()
    if (this.state.currentSong) this.warm(this.state.currentSong)
  }
  setVolume = (value: number) => {
    const volume = Math.max(0, Math.min(1, value))
    this.audio.volume = volume
    this.publish({ volume })
  }
  private onAudioEvent = (event: Event) => {
    if (this.disposed) return
    if (event.type === 'loadedmetadata' && this.temporarySeek?.request === this.request) {
      try { this.audio.currentTime = this.temporarySeek.time } catch { /* unsupported */ }
      this.temporarySeek = null
    }
    if (['timeupdate', 'durationchange', 'loadedmetadata', 'seeked', 'ended'].includes(event.type)) this.sync()
    if (event.type !== 'timeupdate' && event.type !== 'durationchange' && event.type !== 'loadedmetadata' && event.type !== 'seeked') this.log(event.type)
    if (event.type === 'playing') {
      if (this.audio.paused || this.audio.ended) return
      const song = this.state.currentSong
      if (song) { this.publish({ playingId: song.id, playbackError: null }); this.scheduleCount(song); this.warm(song) }
      this.setMediaState('playing')
    } else if (event.type === 'pause' && this.audio.paused && !this.audio.ended) {
      this.clearCount(); this.intent = false; this.publish({ playingId: null }); this.setMediaState('paused')
    } else if (event.type === 'ended' && this.audio.ended) {
      this.clearCount()
      const current = this.state.currentSong
      const next = current && this.state.autoplay ? this.nextOf(current) : null
      if (next && this.intent) this.begin(next, 0, true, false)
      else { this.publish({ playingId: null }); this.setMediaState('paused') }
    } else if (event.type === 'error' && this.audio.error) {
      if (this.rolling) this.recoverContinuous()
      else { this.clearCount(); this.publish({ playingId: null, playbackError: 'Could not load this song. Tap Play to retry.' }); this.setMediaState('paused') }
    }
    if (event.type === 'timeupdate' || event.type === 'playing' || event.type === 'waiting') void this.rolling?.pump()
  }
  // All lifecycle handlers are observational only. No pause, reload, source
  // replacement, Web Audio routing or resume operation occurs on visibility.
  private onLifecycle = (event: Event) => this.log(event.type)
  private registerMediaSession() {
    if (!('mediaSession' in navigator)) return
    const handlers: Array<[MediaSessionAction, MediaSessionActionHandler]> = [
      ['play', this.resume], ['pause', this.pause], ['nexttrack', this.playNext], ['previoustrack', this.playPrevious],
      ['seekbackward', d => this.seek(this.state.currentTime - (d.seekOffset || 10))],
      ['seekforward', d => this.seek(this.state.currentTime + (d.seekOffset || 10))],
      ['seekto', d => { if (d.seekTime != null) this.seek(d.seekTime) }],
    ]
    for (const [action, handler] of handlers) try { navigator.mediaSession.setActionHandler(action, handler) } catch { /* unsupported */ }
  }
  dispose() {
    this.disposed = true; ++this.request; this.clearCount()
    for (const event of EVENTS) this.audio.removeEventListener(event, this.onAudioEvent)
    for (const event of LIFECYCLE) document.removeEventListener(event, this.onLifecycle)
    for (const event of WINDOW_EVENTS) window.removeEventListener(event, this.onLifecycle)
    this.rolling?.dispose(); this.rolling = null
    this.cache.clear()
    if ('mediaSession' in navigator) for (const action of ['play', 'pause', 'nexttrack', 'previoustrack', 'seekbackward', 'seekforward', 'seekto'] as MediaSessionAction[]) {
      try { navigator.mediaSession.setActionHandler(action, null) } catch { /* unsupported */ }
    }
    // Provider is mounted at app root; no route or visibility changes dispose
    // the controller. The actual audio DOM element is owned by React.
    this.audio.pause()
  }
}
