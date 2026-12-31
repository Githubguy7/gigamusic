import type { Song } from '@/types'

export type PlaybackLog = (event: string, detail?: Record<string, unknown>) => void
const MAX_FILE_BYTES = 16 * 1024 * 1024
const MIME = 'audio/mpeg'
const CHUNK_SECONDS = 8
const AHEAD_SECONDS = 48
const HISTORY_SECONDS = 12

export function isAndroid() { return /Android/i.test(navigator.userAgent) }
export function canUseContinuous() {
  return isAndroid() && typeof MediaSource !== 'undefined' && MediaSource.isTypeSupported(MIME)
}
export function bufferedAhead(audio: HTMLMediaElement) {
  for (let i = 0; i < audio.buffered.length; i++) {
    if (audio.currentTime >= audio.buffered.start(i) - 0.1 && audio.currentTime <= audio.buffered.end(i) + 0.1) {
      return Math.max(0, audio.buffered.end(i) - audio.currentTime)
    }
  }
  return 0
}
function errorName(error: unknown) { return error instanceof Error ? error.name : 'Unknown' }

type Cached = { blob: Blob; blobUrl: string }
type Download = { abort: AbortController; promise: Promise<Cached> }

// Only the active song and two upcoming songs are retained. Failed CORS/fetch
// requests never prevent the native URL fallback from being attempted.
export class AudioPreloadCache {
  private ready = new Map<string, Cached>()
  private pending = new Map<string, Download>()
  private blocked = new Map<string, number>()
  private url: (song: Song) => string
  private log: PlaybackLog
  constructor(url: (song: Song) => string, log: PlaybackLog) { this.url = url; this.log = log }
  key(song: Song) { return song.audio_storage_path }
  retain(songs: Song[]) {
    const keep = new Set(songs.slice(0, 3).map(s => this.key(s)))
    for (const [key, entry] of this.ready) if (!keep.has(key)) {
      if (entry.blobUrl) URL.revokeObjectURL(entry.blobUrl)
      this.ready.delete(key)
    }
    for (const [key, entry] of this.pending) if (!keep.has(key)) {
      entry.abort.abort()
      this.pending.delete(key)
    }
    for (const key of this.blocked.keys()) if (!keep.has(key)) this.blocked.delete(key)
  }
  get(song: Song): Promise<Cached> {
    const key = this.key(song)
    const cached = this.ready.get(key)
    if (cached) return Promise.resolve(cached)
    const inflight = this.pending.get(key)
    if (inflight) return inflight.promise
    if ((this.blocked.get(key) ?? 0) > Date.now()) return Promise.reject(new Error('Preload retry deferred'))
    const abort = new AbortController()
    const promise = this.download(song, abort.signal).then(blob => {
      if (abort.signal.aborted) throw new DOMException('Preload cancelled', 'AbortError')
      const entry = { blob, blobUrl: URL.createObjectURL(blob) }
      this.ready.set(key, entry)
      return entry
    }).catch(error => {
      if (!abort.signal.aborted) {
        this.blocked.set(key, Date.now() + 30000)
        this.log('preload failed', { preloadSong: song.title, preloadSongId: song.id, errorName: errorName(error), reason: error instanceof RangeError ? 'Audio exceeds memory limit' : error instanceof TypeError ? 'Network or CORS request failed' : error instanceof Error && error.message.startsWith('HTTP ') ? error.message : 'Audio download failed' })
      }
      throw error
    }).finally(() => { if (this.pending.get(key)?.abort === abort) this.pending.delete(key) })
    this.pending.set(key, { abort, promise })
    return promise
  }
  private async download(song: Song, signal: AbortSignal): Promise<Blob> {
    this.log('preload requested', { preloadSong: song.title, preloadSongId: song.id })
    const response = await fetch(this.url(song), { signal, mode: 'cors', credentials: 'omit' })
    if (!response.ok) throw new Error('HTTP ' + response.status)
    if (!response.body) throw new Error('Unreadable audio response')
    const length = Number(response.headers.get('content-length') ?? 0)
    if (length > MAX_FILE_BYTES) { await response.body.cancel(); throw new RangeError('Preload exceeds per-file memory limit') }
    const reader = response.body.getReader()
    const parts: Uint8Array[] = []
    let total = 0
    try {
      while (true) {
        const chunk = await reader.read()
        if (chunk.done) break
        total += chunk.value.byteLength
        if (total > MAX_FILE_BYTES) throw new RangeError('Preload exceeds per-file memory limit')
        parts.push(chunk.value)
      }
    } catch (error) { try { await reader.cancel() } catch { /* aborted */ } throw error }
    finally { reader.releaseLock() }
    if (!total) throw new Error('Empty audio response')
    const bytes = new Uint8Array(total)
    let offset = 0
    for (const part of parts) { bytes.set(part, offset); offset += part.byteLength }
    this.log('preload complete', { preloadSong: song.title, preloadSongId: song.id, bytes: total, responseType: response.type, origin: location.origin, corsReadable: response.type === 'cors' || response.type === 'basic' })
    return new Blob([bytes], { type: response.headers.get('content-type')?.split(';')[0] || (/\.mp3$/i.test(song.audio_storage_path) ? MIME : 'application/octet-stream') })
  }
  warm(songs: Song[]) {
    this.retain(songs)
    for (const song of songs.slice(1, 3)) void this.get(song).catch(() => {})
  }
  blob(song: Song) {
    const data = this.ready.get(this.key(song))
    if (!data) return null
    return data.blobUrl
  }
  clear() { this.retain([]) }
}

type Mp3Frame = { offset: number; length: number; seconds: number; sampleRate: number; channels: number; version: number }
const MPEG1_L3_KBPS = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0]
const MPEG2_L3_KBPS = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0]
const BASE_RATES = [44100, 48000, 32000]

function parseMp3Frame(bytes: Uint8Array, offset: number): Mp3Frame | null {
  if (offset < 0 || offset + 4 > bytes.length || bytes[offset] !== 0xff || (bytes[offset + 1] & 0xe0) !== 0xe0) return null
  const version = (bytes[offset + 1] >> 3) & 3
  const layer = (bytes[offset + 1] >> 1) & 3
  const bitrateIndex = bytes[offset + 2] >> 4
  const rateIndex = (bytes[offset + 2] >> 2) & 3
  if (version === 1 || layer !== 1 || bitrateIndex === 0 || bitrateIndex === 15 || rateIndex === 3) return null
  const mpeg1 = version === 3
  const kbps = (mpeg1 ? MPEG1_L3_KBPS : MPEG2_L3_KBPS)[bitrateIndex]
  const sampleRate = BASE_RATES[rateIndex] / (mpeg1 ? 1 : version === 2 ? 2 : 4)
  const samples = mpeg1 ? 1152 : 576
  const length = Math.floor((mpeg1 ? 144 : 72) * kbps * 1000 / sampleRate) + ((bytes[offset + 2] >> 1) & 1)
  if (length < 4 || offset + length > bytes.length) return null
  return { offset, length, seconds: samples / sampleRate, sampleRate, channels: (bytes[offset + 3] >> 6) === 3 ? 1 : 2, version }
}

function sameMp3Config(a: Mp3Frame, b: Mp3Frame) {
  return a.sampleRate === b.sampleRate && a.channels === b.channels && a.version === b.version
}

function id3End(bytes: Uint8Array) {
  if (bytes.length < 10 || bytes[0] !== 0x49 || bytes[1] !== 0x44 || bytes[2] !== 0x33) return 0
  const sizeBytes = bytes.subarray(6, 10)
  if (sizeBytes.some(value => value > 127)) throw new Error('Invalid MP3 metadata size')
  const size = (sizeBytes[0] << 21) | (sizeBytes[1] << 14) | (sizeBytes[2] << 7) | sizeBytes[3]
  const footer = bytes[3] === 4 && (bytes[5] & 0x10) !== 0 ? 10 : 0
  const end = 10 + size + footer
  if (end >= bytes.length) throw new Error('MP3 metadata exceeds the file')
  return end
}

function scanMp3(input: ArrayBuffer) {
  const bytes = new Uint8Array(input)
  const minimum = id3End(bytes)
  let begin = -1
  // Require two consecutive compatible frames before trusting the first sync word.
  for (let pos = minimum; pos < Math.min(bytes.length - 4, minimum + 4096); pos++) {
    const first = parseMp3Frame(bytes, pos)
    if (!first) continue
    const next = parseMp3Frame(bytes, pos + first.length)
    if (next && sameMp3Config(first, next)) { begin = pos; break }
  }
  if (begin < 0) throw new Error('MP3 frame format not supported by the clip test')
  const frames: Mp3Frame[] = []
  let offset = begin
  let duration = 0
  while (offset < bytes.length) {
    const frame = parseMp3Frame(bytes, offset)
    if (!frame) {
      const marker = String.fromCharCode(...bytes.subarray(offset, offset + 8))
      const trailing = bytes.subarray(offset)
      if (marker.startsWith('TAG') || marker.startsWith('APETAGEX') || trailing.every(value => value === 0)) break
      throw new Error('Unexpected non-audio data inside MP3 frames')
    }
    if (frames.length && !sameMp3Config(frames[0], frame)) throw new Error('MP3 changes audio format mid-track')
    frames.push(frame)
    offset += frame.length
    duration += frame.seconds
  }
  return { bytes, frames, duration }
}


function waitForEvent(target: EventTarget, success: string, failures: string[], signal: AbortSignal, action?: () => void): Promise<void> {
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    function cleanup() {
      if (timer !== undefined) clearTimeout(timer)
      target.removeEventListener(success, done)
      for (const event of failures) target.removeEventListener(event, failed)
      signal.removeEventListener('abort', aborted)
    }
    function done() { cleanup(); resolve() }
    function failed(event: Event) { cleanup(); reject(new Error('Media preparation failed: ' + event.type)) }
    function aborted() { cleanup(); reject(new DOMException('Preparation cancelled', 'AbortError')) }
    if (signal.aborted) { aborted(); return }
    target.addEventListener(success, done, { once: true })
    for (const event of failures) target.addEventListener(event, failed, { once: true })
    signal.addEventListener('abort', aborted, { once: true })
    timer = setTimeout(() => { cleanup(); reject(new Error('Media preparation timed out')) }, 30000)
    try { action?.() } catch (error) { cleanup(); reject(error) }
  })
}


type Chunk = { offset: number; length: number; seconds: number }
type Track = { data: ArrayBuffer; chunks: Chunk[]; format: Mp3Frame; duration: number }
export function indexMp3(data: ArrayBuffer): Track {
  const { frames, duration } = scanMp3(data)
  if (!frames.length || duration < 0.1) throw new Error('MP3 has no complete audio frames')
  const chunks: Chunk[] = []
  let start = 0, seconds = 0
  for (let i = 0; i < frames.length; i++) {
    seconds += frames[i].seconds
    if (seconds >= CHUNK_SECONDS || i === frames.length - 1) {
      chunks.push({ offset: frames[start].offset, length: frames[i].offset + frames[i].length - frames[start].offset, seconds })
      start = i + 1; seconds = 0
    }
  }
  return { data, chunks, duration, format: frames[0] }
}

export type TrackPosition = { song: Song; position: number; duration: number; start: number; offset: number }
type Entry = { song: Song; start: number; end: number; offset: number; duration: number }
type Input = { song: Song; track: Track; chunk: number; entry: Entry }
type RollingOptions = {
  audio: HTMLAudioElement
  cache: AudioPreloadCache
  next: (song: Song) => Song | null
  log: PlaybackLog
  onError: (error: unknown) => void
}

// The v5 verified sequence-mode algorithm, now serving the actual queue.
// Source changes only on explicit track selection/seeks or an error fallback,
// never on a natural compatible MP3 boundary.
export class RollingMp3 {
  private options: RollingOptions
  private source: MediaSource
  private sb: SourceBuffer | null = null
  private abort = new AbortController()
  private url: string
  private entries: Entry[] = []
  private input: Input | null = null
  private format: Mp3Frame | null = null
  private running = false
  private complete = false
  private failed = false
  private lastEnd = 0
  private lastSong: Song
  private initialOffset: number
  private initialSong: Song
  private initialSeek = false
  private stopAfter: Entry | null = null
  private retryAt = 0
  constructor(options: RollingOptions, song: Song, offset: number) {
    this.options = options; this.lastSong = song; this.initialSong = song; this.initialOffset = offset
    this.source = new MediaSource()
    this.url = URL.createObjectURL(this.source)
  }
  start() {
    const { audio } = this.options
    const signal = this.abort.signal
    // Set src synchronously during the user's gesture. The provider calls play
    // immediately, while this async preparation supplies initial media frames.
    void waitForEvent(this.source, 'sourceopen', ['sourceclose'], signal, () => { audio.src = this.url }).then(async () => {
      if (signal.aborted) return
      this.sb = this.source.addSourceBuffer(MIME)
      this.sb.mode = 'sequence'
      await this.pump()
    }).catch(error => this.fail(error))
  }
  get position(): TrackPosition {
    const time = this.options.audio.currentTime
    const entry = [...this.entries].reverse().find(e => time >= e.start - 0.001)
    if (!entry) return { song: this.initialSong, position: this.initialOffset, duration: this.initialSong.duration_seconds || 0, start: 0, offset: this.initialOffset }
    return { song: entry.song, position: Math.max(entry.offset, Math.min(entry.duration, entry.offset + time - entry.start)), duration: entry.duration, start: entry.start, offset: entry.offset }
  }
  seek(seconds: number) {
    const { audio } = this.options
    const p = this.position
    if (!this.entries.length) return false
    const timeline = p.start + seconds - p.offset
    for (let i = 0; i < audio.buffered.length; i++) {
      if (timeline >= audio.buffered.start(i) && timeline < audio.buffered.end(i)) {
        audio.currentTime = timeline; return true
      }
    }
    return false
  }
  stopAfterCurrent() {
    const time = this.options.audio.currentTime
    this.stopAfter = [...this.entries].reverse().find(e => time >= e.start - 0.001) ?? null
    void this.pump()
  }
  resumeAutoplay() { this.stopAfter = null; void this.pump() }
  async pump() {
    if (this.running || this.complete || this.failed || this.abort.signal.aborted || !this.sb) return
    this.running = true
    const { audio, cache, next, log } = this.options
    const sb = this.sb
    const signal = this.abort.signal
    const update = (action: () => void) => waitForEvent(sb, 'updateend', ['error', 'abort'], signal, action)
    const prune = async (history: number) => {
      const cutoff = Math.max(0, audio.currentTime - history)
      if (sb.buffered.length && cutoff > sb.buffered.start(0) + 4) {
        await update(() => sb.remove(0, cutoff)); return true
      }
      return false
    }
    const finish = () => {
      if (this.source.readyState === 'open') this.source.endOfStream()
      this.complete = true
    }
    try {
      await prune(HISTORY_SECONDS)
      while (!signal.aborted) {
        // When Autoplay is switched off, discard already queued audio beyond
        // the current song, and let that song end normally.
        if (this.stopAfter && this.lastEnd >= this.stopAfter.end - 0.01) {
          const end = this.stopAfter.end
          if (this.lastEnd > end + 0.01) await update(() => sb.remove(end, this.lastEnd + 1))
          this.entries = this.entries.filter(e => e.start < end - 0.001)
          this.lastEnd = end
          this.source.duration = end
          finish(); break
        }
        if (this.lastEnd - audio.currentTime >= AHEAD_SECONDS || (audio.currentTime < this.retryAt && this.lastEnd - audio.currentTime >= 10)) break
        if (!this.input) {
          const song = this.entries.length ? (this.stopAfter ? null : next(this.lastSong)) : this.initialSong
          if (!song) { finish(); break }
          let track: Track
          try {
            if (!/\.mp3$/i.test(song.audio_storage_path)) throw new Error('Non-MP3 track')
            track = indexMp3(await (await cache.get(song)).blob.arrayBuffer())
            if (this.format && !sameMp3Config(this.format, track.format)) throw new Error('Incompatible MP3 format')
          } catch (error) {
            if (signal.aborted) return
            if (!this.entries.length) throw error
            log('continuous handoff unavailable', { nextSong: song.title, errorName: errorName(error) })
            finish(); break
          }
          if (signal.aborted) return
          if (this.stopAfter && this.entries.length) continue
          this.format ??= track.format
          let chunk = 0, offset = 0
          if (!this.entries.length && this.initialOffset > 0) {
            const target = Math.min(this.initialOffset, Math.max(0, track.duration - 0.05))
            while (chunk + 1 < track.chunks.length && offset + track.chunks[chunk].seconds <= target) offset += track.chunks[chunk++].seconds
          }
          const entry = { song, start: this.lastEnd, end: this.lastEnd + track.duration - offset, offset, duration: track.duration }
          this.entries.push(entry)
          this.input = { song, track, chunk, entry }
          this.lastSong = song
        }
        const { track, chunk, entry } = this.input
        const part = track.chunks[chunk]
        const append = () => update(() => sb.appendBuffer(new Uint8Array(track.data, part.offset, part.length)))
        try { await append() }
        catch (error) {
          if (errorName(error) !== 'QuotaExceededError') throw error
          log('buffer quota reached', { ahead: Math.round(this.lastEnd - audio.currentTime) })
          if (await prune(4)) {
            try { await append() }
            catch (retryError) {
              if (errorName(retryError) !== 'QuotaExceededError' || this.lastEnd - audio.currentTime < 10) throw retryError
              this.retryAt = audio.currentTime + 4; break
            }
          } else if (this.lastEnd - audio.currentTime >= 10) { this.retryAt = audio.currentTime + 4; break }
          else throw error
        }
        if (!sb.buffered.length) throw new Error('No audio buffered')
        const end = sb.buffered.end(sb.buffered.length - 1)
        if (end <= this.lastEnd) throw new Error('Continuous buffer did not advance')
        const contiguous = Array.from({ length: sb.buffered.length }, (_, i) => i).some(i => sb.buffered.start(i) <= audio.currentTime + 0.12 && sb.buffered.end(i) >= end - 0.12)
        if (!contiguous) throw new Error('Gap in continuous audio timeline')
        this.lastEnd = end
        if (!this.initialSeek && this.initialOffset > 0) {
          this.initialSeek = true
          audio.currentTime = Math.max(0, Math.min(end - 0.05, this.initialOffset - entry.offset))
        }
        if (++this.input.chunk === track.chunks.length) {
          entry.end = end; entry.duration = entry.offset + end - entry.start
          log('full track appended', { bufferedSong: entry.song.title, boundary: end })
          this.input = null
        }
        // Only current/future metadata is needed; retain a preceding boundary
        // for a short backward seek inside the rolling window.
        while (this.entries.length > 2 && this.entries[1].end < audio.currentTime - HISTORY_SECONDS) this.entries.shift()
      }
    } catch (error) { this.fail(error) }
    finally { this.running = false }
  }
  private fail(error: unknown) {
    if (this.abort.signal.aborted || this.failed) return
    this.failed = true
    this.options.log('continuous stream failed', { errorName: errorName(error) })
    this.options.onError(error)
  }
  dispose() { this.abort.abort(); URL.revokeObjectURL(this.url) }
}
