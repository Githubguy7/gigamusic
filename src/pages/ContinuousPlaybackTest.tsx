import { useEffect, useRef, useState } from 'react'
import { fetchSong } from '@/lib/queries'
import { getPublicAudioUrl } from '@/lib/supabase'

const TEST_IDS = ['a8730256-7d92-499d-8899-c5284681918e', '9d1c0dbc-2bde-4ed7-9fce-0075b656e901']
const MAX_TRACK_BYTES = 18 * 1024 * 1024
const MIME = 'audio/mpeg'
const round = (value: number) => Number.isFinite(value) ? Math.round(value * 10) / 10 : null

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

async function readMp3(url: string, signal: AbortSignal): Promise<ArrayBuffer> {
  const result = await fetch(url, { signal, credentials: 'omit' })
  if (!result.ok) throw new Error('Could not download a test track (HTTP ' + result.status + ')')
  const length = Number(result.headers.get('content-length') ?? 0)
  if (length > MAX_TRACK_BYTES) { await result.body?.cancel(); throw new Error('Track exceeds the test download limit') }
  if (!result.body) throw new Error('Audio response cannot be read')
  const reader = result.body.getReader()
  const blocks: Uint8Array[] = []
  let bytes = 0
  try {
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) break
      bytes += chunk.value.byteLength
      if (bytes > MAX_TRACK_BYTES) throw new Error('Track exceeds the test download limit')
      blocks.push(chunk.value)
    }
  } catch (error) {
    try { await reader.cancel() } catch { /* aborted */ }
    throw error
  } finally { reader.releaseLock() }
  if (bytes < 4) throw new Error('Audio file is empty or incomplete')
  const joined = new Uint8Array(bytes)
  let offset = 0
  for (const block of blocks) { joined.set(block, offset); offset += block.byteLength }
  const hasId3 = joined[0] === 0x49 && joined[1] === 0x44 && joined[2] === 0x33
  const hasMpegSync = joined[0] === 0xff && (joined[1] & 0xe0) === 0xe0
  if (!hasId3 && !hasMpegSync) throw new Error('Test file does not appear to be MP3 audio')
  return joined.buffer
}

// Frame-aligned test excerpts keep the MSE buffer well under the full-track
// quota observed on Android. Supports ordinary MPEG-1/2/2.5 Layer III (including
// VBR); rejects unsupported/free-format or broken streams rather than guessing.
type Mp3Frame = { offset: number; length: number; seconds: number; sampleRate: number; channels: number; version: number }
const MPEG1_L3_KBPS = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0]
const MPEG2_L3_KBPS = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0]
const BASE_RATES = [44100, 48000, 32000]
const MAX_CLIP_BYTES = 2 * 1024 * 1024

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

function clipMp3(input: ArrayBuffer, direction: 'head' | 'tail', seconds: number) {
  const { bytes, frames, duration } = scanMp3(input)
  if (duration < seconds) throw new Error('MP3 is too short for the requested test clip')
  let start = 0
  let finish = frames.length
  let clipSeconds = 0
  if (direction === 'tail') {
    start = finish
    while (start > 0 && clipSeconds < seconds) clipSeconds += frames[--start].seconds
  } else {
    finish = 0
    while (finish < frames.length && clipSeconds < seconds) clipSeconds += frames[finish++].seconds
  }
  const first = frames[start]
  const last = frames[finish - 1]
  const data = bytes.slice(first.offset, last.offset + last.length).buffer
  if (data.byteLength > MAX_CLIP_BYTES) throw new Error('MP3 clip exceeds the browser test buffer budget')
  return { data, seconds: clipSeconds, format: first, fullSeconds: duration }
}

function bufferedEnd(ranges: TimeRanges) {
  if (!ranges.length) throw new Error('No audio data was buffered')
  return ranges.end(ranges.length - 1)
}

function spansBoundary(ranges: TimeRanges, boundary: number) {
  for (let i = 0; i < ranges.length; i++) {
    if (ranges.start(i) <= Math.max(0, boundary - 25) + 0.1 && ranges.end(i) >= boundary + 20) return true
  }
  return false
}

export function ContinuousPlaybackTest() {
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const abortRef = useRef<AbortController | null>(null)
  const urlRef = useRef<string | null>(null)
  const sourceRef = useRef<MediaSource | null>(null)
  const boundaryRef = useRef(0)
  const reportRef = useRef<Array<Record<string, unknown>>>([])
  const startRef = useRef(Date.now())
  const [busy, setBusy] = useState(false)
  const [ready, setReady] = useState(false)
  const [message, setMessage] = useState('Prepare the same two songs from the previous Android test.')
  const [tracks, setTracks] = useState<string[]>([])
  const [boundary, setBoundary] = useState(0)
  const [report, setReport] = useState('')
  const fullReport = () => ['GigaMusic Android diagnostics v4 — short continuous MP3 clips', ...reportRef.current.map(entry => JSON.stringify(entry))].join('\n')

  function record(event: string, extra: Record<string, unknown> = {}) {
    const audio = audioRef.current
    if (!audio) return
    const buffered: Array<[number | null, number | null]> = []
    try {
      for (let i = 0; i < Math.min(8, audio.buffered.length); i++) buffered.push([round(audio.buffered.start(i)), round(audio.buffered.end(i))])
    } catch { /* media range changed */ }
    reportRef.current.push({ secondsSincePageStart: round((Date.now() - startRef.current) / 1000), event,
      visibility: document.visibilityState, position: round(audio.currentTime), boundary: round(boundaryRef.current),
      readyState: audio.readyState, networkState: audio.networkState, paused: audio.paused, ended: audio.ended,
      muted: audio.muted, volume: audio.volume, mediaErrorCode: audio.error?.code, buffered,
      sourceState: sourceRef.current?.readyState ?? 'none', ...extra })
    if (reportRef.current.length > 120) reportRef.current.shift()
  }

  useEffect(() => {
    const audio = audioRef.current
    if (!audio) return
    record('continuous test opened')
    let lastSample = -Infinity
    let crossedBoundary = false
    const onEvent = (event: Event) => record(event.type)
    const onTime = () => {
      const position = audio.currentTime
      if (boundaryRef.current > 0 && position >= boundaryRef.current && !crossedBoundary) {
        crossedBoundary = true
        record('first song boundary crossed')
      }
      if (position < boundaryRef.current) crossedBoundary = false
      const now = Date.now()
      if (now - lastSample >= 2000) { lastSample = now; record('time sample') }
    }
    const events = ['loadstart', 'loadedmetadata', 'canplay', 'play', 'playing', 'pause', 'waiting', 'stalled', 'ended', 'error', 'seeking', 'seeked', 'emptied', 'volumechange']
    for (const event of events) audio.addEventListener(event, onEvent)
    for (const event of ['visibilitychange', 'freeze', 'resume']) document.addEventListener(event, onEvent)
    audio.addEventListener('timeupdate', onTime)
    return () => {
      abortRef.current?.abort()
      for (const event of events) audio.removeEventListener(event, onEvent)
      for (const event of ['visibilitychange', 'freeze', 'resume']) document.removeEventListener(event, onEvent)
      audio.removeEventListener('timeupdate', onTime)
      audio.pause()
      audio.removeAttribute('src')
      audio.load()
      if (urlRef.current) URL.revokeObjectURL(urlRef.current)
      urlRef.current = null
      sourceRef.current = null
    }
    // All diagnostic functions use refs and are scoped to this mounted test page.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const prepare = async () => {
    const audio = audioRef.current
    if (!audio || busy) return
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller
    const signal = controller.signal
    setBusy(true); setReady(false); setReport(''); setTracks([]); setBoundary(0)
    boundaryRef.current = 0
    audio.pause(); audio.removeAttribute('src'); audio.load()
    if (urlRef.current) URL.revokeObjectURL(urlRef.current)
    urlRef.current = null; sourceRef.current = null
    reportRef.current = []; startRef.current = Date.now()
    try {
      if (typeof MediaSource === 'undefined' || !MediaSource.isTypeSupported(MIME)) throw new Error('This browser does not support continuous MP3 streaming')
      setMessage('Checking the two test recordings…')
      const songs = await Promise.all(TEST_IDS.map(id => fetchSong(id)))
      if (signal.aborted) return
      if (songs.some(song => !song || !/\.mp3$/i.test(song.audio_storage_path))) throw new Error('The two original test recordings must be available as MP3 files')
      const first = songs[0]!
      const second = songs[1]!
      setTracks([first.title, second.title])
      const source = new MediaSource()
      sourceRef.current = source
      urlRef.current = URL.createObjectURL(source)
      await waitForEvent(source, 'sourceopen', ['sourceclose'], signal, () => { audio.src = urlRef.current!; audio.load() })
      const sb = source.addSourceBuffer(MIME)
      sb.mode = 'sequence'
      setMessage('Preparing the end of the first song…')
      const firstBytes = await readMp3(getPublicAudioUrl(first.audio_storage_path), signal)
      const firstClip = clipMp3(firstBytes, 'tail', 40)
      await waitForEvent(sb, 'updateend', ['error', 'abort'], signal, () => sb.appendBuffer(firstClip.data))
      const firstEnd = bufferedEnd(sb.buffered)
      if (firstEnd < 30) throw new Error('First song is too short for this test')
      boundaryRef.current = firstEnd
      setBoundary(firstEnd)
      record('first song tail clip appended', { songId: first.id, bytes: firstClip.data.byteLength, originalBytes: firstBytes.byteLength, firstEnd: round(firstEnd), clipSeconds: round(firstClip.seconds) })
      setMessage('Preparing the beginning of the second song in the same stream…')
      const secondBytes = await readMp3(getPublicAudioUrl(second.audio_storage_path), signal)
      const secondClip = clipMp3(secondBytes, 'head', 45)
      if (!sameMp3Config(firstClip.format, secondClip.format)) throw new Error('The two test MP3 recordings use different audio formats')
      await waitForEvent(sb, 'updateend', ['error', 'abort'], signal, () => sb.appendBuffer(secondClip.data))
      const total = bufferedEnd(sb.buffered)
      if (total < firstEnd + 20 || !spansBoundary(sb.buffered, firstEnd)) throw new Error('The audio timeline is not continuous across the test boundary')
      source.endOfStream()
      record('both song clips prepared in single stream', { songId: second.id, bytes: secondClip.data.byteLength, originalBytes: secondBytes.byteLength, combinedBytes: firstClip.data.byteLength + secondClip.data.byteLength, total: round(total) })
      setReady(true)
      setMessage('Ready. Play from 25 seconds before the first song ends, then lock your phone.')
    } catch (error) {
      if (!signal.aborted) {
        const errorName = error instanceof Error ? error.name : 'Unknown'
        setMessage(error instanceof Error ? error.message : 'Could not prepare the continuous test')
        record('preparation failed', { errorName })
        audio.removeAttribute('src'); audio.load()
        if (urlRef.current) URL.revokeObjectURL(urlRef.current)
        urlRef.current = null; sourceRef.current = null
      }
    } finally {
      if (!signal.aborted) setBusy(false)
    }
  }

  const startNearBoundary = () => {
    const audio = audioRef.current
    if (!audio || !ready) return
    audio.currentTime = Math.max(0, boundaryRef.current - 25)
    record('one playback request before boundary')
    audio.play().then(() => record('play resolved')).catch(error => {
      record('play rejected', { errorName: error instanceof Error ? error.name : 'Unknown' })
      setMessage('Playback was blocked. Tap Play on the audio control to try again.')
    })
  }

  const copy = async () => {
    record('report requested')
    const text = fullReport()
    setReport(text)
    try { await navigator.clipboard.writeText(text); setMessage('Report copied. Paste it into the project chat.') }
    catch { setMessage('Copy the report from the text box below.') }
  }

  return (
    <main className="mx-auto max-w-xl p-6 pt-12 text-[#F3F1FF]">
      <p className="font-mono text-sm text-aurora-teal">GigaMusic.org</p>
      <h1 className="my-3 font-display text-3xl font-bold">Continuous audio test</h1>
      <p className="mb-6 text-sm leading-6 text-[#AAA5C9]">Two short excerpts from the same songs, one audio stream. This preview prepares the end of song one and beginning of song two before playback. No player or source switch occurs between them.</p>
      <section className="rounded-2xl border border-nebula-violet/30 p-5">
        <p role="status" className="mb-4 text-sm leading-6">{message}</p>
        {tracks.length > 0 && <ol className="mb-4 list-decimal pl-5 text-sm leading-7">{tracks.map((title, i) => <li key={i}>{title}</li>)}</ol>}
        {!ready && <button type="button" disabled={busy} onClick={() => void prepare()} className="w-full rounded-lg bg-aurora-teal/15 px-4 py-3 font-semibold text-aurora-teal disabled:opacity-50">{busy ? 'Preparing audio…' : 'Prepare two songs'}</button>}
        {ready && <button type="button" onClick={startNearBoundary} className="mb-4 w-full rounded-lg bg-aurora-teal/15 px-4 py-3 font-semibold text-aurora-teal">Play 25 seconds before transition</button>}
        <audio ref={audioRef} controls={ready} preload="auto" className="w-full" aria-label="Continuous test audio" />
        {ready && <p className="mt-2 text-xs text-[#AAA5C9]">Second song begins at {Math.floor(boundary / 60)}:{String(Math.floor(boundary % 60)).padStart(2, '0')} on the combined progress bar. Keep the screen locked through the transition.</p>}
      </section>
      <button type="button" onClick={() => void copy()} className="mt-5 w-full rounded-lg border border-nebula-violet/30 px-4 py-3 text-sm">Copy playback report</button>
      {report && <textarea readOnly value={report} aria-label="Playback report" rows={6} className="mt-3 w-full rounded bg-white p-2 text-xs text-black" />}
    </main>
  )
}


// Full-length, predownloaded queue experiment. Two known-compatible recordings
// are repeated (A, B, A, B) to exercise three natural transitions without a
// network dependency or changing the audio element/source. This is NOT the
// production player; seeks outside the retained range are intentionally absent.
const FULL_CHUNK_SECONDS = 8
const FULL_AHEAD_SECONDS = 48
const FULL_HISTORY_SECONDS = 12
const FULL_DOWNLOAD_LIMIT = 24 * 1024 * 1024

type FullChunk = { offset: number; length: number; seconds: number }
type FullTrack = { data: ArrayBuffer; chunks: FullChunk[]; format: Mp3Frame; duration: number; title: string; id: string }
type FullEntry = { track: FullTrack; start: number; end: number }

function indexFullMp3(input: ArrayBuffer, title: string, id: string): FullTrack {
  const { frames, duration } = scanMp3(input)
  if (!frames.length || duration < 20) throw new Error('Test recording is too short')
  const chunks: FullChunk[] = []
  let start = 0
  let seconds = 0
  for (let i = 0; i < frames.length; i++) {
    seconds += frames[i].seconds
    if (seconds >= FULL_CHUNK_SECONDS || i === frames.length - 1) {
      chunks.push({ offset: frames[start].offset, length: frames[i].offset + frames[i].length - frames[start].offset, seconds })
      start = i + 1
      seconds = 0
    }
  }
  return { data: input, chunks, format: frames[0], duration, title, id }
}

function buildFullQueue(a: FullTrack, b: FullTrack): FullEntry[] {
  if (!sameMp3Config(a.format, b.format)) throw new Error('Test recordings use different MP3 formats')
  if (a.data.byteLength + b.data.byteLength > FULL_DOWNLOAD_LIMIT) throw new Error('Combined downloads exceed the test memory limit')
  let end = 0
  return [a, b, a, b].map(track => {
    const start = end
    end += track.duration
    return { track, start, end }
  })
}

function fullTrackAt(queue: FullEntry[], time: number) {
  const i = queue.findIndex(entry => time < entry.end)
  return i < 0 ? Math.max(0, queue.length - 1) : i
}

type FullSourceState = {
  source: MediaSource
  sb: SourceBuffer
  queue: FullEntry[]
  entry: number
  chunk: number
  end: number
  running: boolean
  finished: boolean
  failed: boolean
  abort: AbortController
}

// A single serial append pump, driven by real media progress rather than
// timers. No fetches, source replacement, or play() at natural boundaries.
async function fillFullBuffer(state: FullSourceState, audio: HTMLAudioElement, log: (event: string, extra?: Record<string, unknown>) => void) {
  if (state.running || state.finished || state.failed || state.abort.signal.aborted) return
  state.running = true
  const { sb, source, queue } = state
  const signal = state.abort.signal
  const update = (action: () => void) => waitForEvent(sb, 'updateend', ['error', 'abort'], signal, action)
  const prune = async (history: number) => {
    const cutoff = Math.max(0, audio.currentTime - history)
    if (sb.buffered.length && cutoff > sb.buffered.start(0) + (history === FULL_HISTORY_SECONDS ? 8 : 4)) {
      await update(() => sb.remove(0, cutoff))
      log('played buffer pruned', { cutoff: round(cutoff) })
      return true
    }
    return false
  }
  try {
    await prune(FULL_HISTORY_SECONDS)
    while (!signal.aborted && state.entry < queue.length) {
      if (state.end - audio.currentTime >= FULL_AHEAD_SECONDS) break
      if (source.readyState !== 'open') throw new Error('Continuous media source closed unexpectedly')
      const entry = queue[state.entry]
      const part = entry.track.chunks[state.chunk]
      try {
        await update(() => sb.appendBuffer(new Uint8Array(entry.track.data, part.offset, part.length)))
      } catch (error) {
        if (!(error instanceof DOMException) || error.name !== 'QuotaExceededError') throw error
        log('buffer quota reached', { ahead: round(state.end - audio.currentTime) })
        if (await prune(4)) {
          try { await update(() => sb.appendBuffer(new Uint8Array(entry.track.data, part.offset, part.length))) }
          catch (retryError) {
            if (!(retryError instanceof DOMException) || retryError.name !== 'QuotaExceededError' || state.end - audio.currentTime < 10) throw retryError
            break // Allow playback to free more space. Next timeupdate retries.
          }
        } else if (state.end - audio.currentTime >= 10) {
          break
        } else throw error
      }
      const oldEnd = state.end
      state.end = bufferedEnd(sb.buffered)
      if (state.end <= oldEnd) throw new Error('MP3 append did not extend the audio timeline')
      let contiguous = false
      for (let i = 0; i < sb.buffered.length; i++) {
        if (sb.buffered.start(i) <= audio.currentTime + 0.12 && sb.buffered.end(i) >= state.end - 0.12) {
          contiguous = true
          break
        }
      }
      if (!contiguous) throw new Error('Gap detected in continuous audio timeline')
      state.chunk++
      if (state.chunk === entry.track.chunks.length) {
        // Use observed decoded boundary, not the catalogue duration.
        const delta = state.end - entry.end
        entry.end = state.end
        for (let j = state.entry + 1; j < queue.length; j++) {
          queue[j].start += delta
          queue[j].end += delta
        }
        log('full song appended', { index: state.entry + 1, songId: entry.track.id, boundary: round(state.end) })
        state.entry++
        state.chunk = 0
      }
    }
    if (!signal.aborted && state.entry === queue.length) {
      source.endOfStream()
      state.finished = true
      log('all four full songs appended')
    }
  } catch (error) {
    if (!signal.aborted) {
      state.failed = true
      throw error
    }
  } finally { state.running = false }
}

export function ContinuousFullPlaybackTest() {
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const sessionRef = useRef<FullSourceState | null>(null)
  const abortRef = useRef<AbortController | null>(null)
  const urlRef = useRef<string | null>(null)
  const logs = useRef<Array<Record<string, unknown>>>([])
  const started = useRef(Date.now())
  const lastIndex = useRef(0)
  const lastSample = useRef(-Infinity)
  const [busy, setBusy] = useState(false)
  const [ready, setReady] = useState(false)
  const [playing, setPlaying] = useState(false)
  const [message, setMessage] = useState('Prepare the four-song test. Both recordings download before playback.')
  const [titles, setTitles] = useState<string[]>([])
  const [index, setIndex] = useState(0)
  const [position, setPosition] = useState(0)
  const [length, setLength] = useState(0)
  const [report, setReport] = useState('')

  function log(event: string, extra: Record<string, unknown> = {}) {
    const audio = audioRef.current
    if (!audio) return
    const state = sessionRef.current
    const buffered: Array<[number | null, number | null]> = []
    try {
      for (let i = 0; i < Math.min(8, audio.buffered.length); i++) buffered.push([round(audio.buffered.start(i)), round(audio.buffered.end(i))])
    } catch { /* media range changed */ }
    logs.current.push({ secondsSincePageStart: round((Date.now() - started.current) / 1000), event,
      visibility: document.visibilityState, position: round(audio.currentTime), readyState: audio.readyState,
      networkState: audio.networkState, paused: audio.paused, ended: audio.ended, muted: audio.muted, volume: audio.volume,
      mediaErrorCode: audio.error?.code, buffered, sourceState: state?.source.readyState ?? 'none', ...extra })
    if (logs.current.length > 300) logs.current.shift()
  }

  function dispose() {
    abortRef.current?.abort()
    abortRef.current = null
    sessionRef.current = null
    const audio = audioRef.current
    if (audio) { audio.pause(); audio.removeAttribute('src'); audio.load() }
    if (urlRef.current) URL.revokeObjectURL(urlRef.current)
    urlRef.current = null
  }

  async function pump() {
    const state = sessionRef.current
    const audio = audioRef.current
    if (!state || !audio) return
    try { await fillFullBuffer(state, audio, log) }
    catch (error) {
      if (state !== sessionRef.current || state.abort.signal.aborted) return
      log('rolling buffer failed', { errorName: error instanceof Error ? error.name : 'Unknown' })
      audio.pause()
      setReady(false)
      setMessage(error instanceof Error ? error.message : 'Continuous playback failed')
    }
  }

  useEffect(() => {
    const audio = audioRef.current
    if (!audio) return
    const onEvent = (event: Event) => {
      log(event.type)
      if (event.type === 'playing') setPlaying(true)
      if (event.type === 'pause' || event.type === 'ended' || event.type === 'error') setPlaying(false)
      if (event.type === 'ended') setMessage('Four full songs completed. Copy the report and tell us which transitions were audible.')
      if (event.type === 'error') { setReady(false); setMessage('Audio error. Copy the report before restarting.') }
      if (event.type === 'waiting') void pump()
    }
    const onTime = () => {
      const state = sessionRef.current
      if (!state) return
      const i = fullTrackAt(state.queue, audio.currentTime)
      const entry = state.queue[i]
      setIndex(i)
      setPosition(Math.max(0, audio.currentTime - entry.start))
      setLength(entry.end - entry.start)
      if (i !== lastIndex.current) {
        log('natural song boundary crossed', { index: i + 1, songId: entry.track.id, boundary: round(entry.start) })
        lastIndex.current = i
      }
      if (Date.now() - lastSample.current >= 15000) { lastSample.current = Date.now(); log('time sample', { index: i + 1 }) }
      if (!audio.paused) void pump()
    }
    const onVisibility = () => { log('visibilitychange'); if (!audio.paused) void pump() }
    const events = ['loadstart', 'loadedmetadata', 'canplay', 'play', 'playing', 'pause', 'waiting', 'stalled', 'ended', 'error', 'seeking', 'seeked', 'emptied', 'volumechange']
    for (const event of events) audio.addEventListener(event, onEvent)
    audio.addEventListener('timeupdate', onTime)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      for (const event of events) audio.removeEventListener(event, onEvent)
      audio.removeEventListener('timeupdate', onTime)
      document.removeEventListener('visibilitychange', onVisibility)
      dispose()
    }
    // All event callbacks read current refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  async function prepare() {
    const audio = audioRef.current
    if (!audio || busy) return
    dispose()
    const controller = new AbortController()
    abortRef.current = controller
    const signal = controller.signal
    setBusy(true); setReady(false); setPlaying(false); setTitles([]); setReport(''); setIndex(0); setPosition(0); setLength(0)
    logs.current = []; started.current = Date.now(); lastIndex.current = 0; lastSample.current = -Infinity
    try {
      if (typeof MediaSource === 'undefined' || !MediaSource.isTypeSupported(MIME)) throw new Error('This browser does not support continuous MP3 streaming')
      setMessage('Downloading both full recordings before playback…')
      const songs = await Promise.all(TEST_IDS.map(id => fetchSong(id)))
      if (signal.aborted) return
      if (songs.some(song => !song || !/\.mp3$/i.test(song.audio_storage_path))) throw new Error('Both test recordings must be available as MP3 files')
      const a = songs[0]!, b = songs[1]!
      const first = indexFullMp3(await readMp3(getPublicAudioUrl(a.audio_storage_path), signal), a.title, a.id)
      if (signal.aborted) return
      const second = indexFullMp3(await readMp3(getPublicAudioUrl(b.audio_storage_path), signal), b.title, b.id)
      if (signal.aborted) return
      const queue = buildFullQueue(first, second)
      log('both recordings fully downloaded', { bytes: first.data.byteLength + second.data.byteLength, seconds: round(queue[3].end) })
      setTitles(queue.map(entry => entry.track.title))
      setLength(first.duration)
      setMessage('Preparing the first playback buffer…')
      const source = new MediaSource()
      const objectUrl = URL.createObjectURL(source)
      urlRef.current = objectUrl
      await waitForEvent(source, 'sourceopen', ['sourceclose'], signal, () => { audio.src = objectUrl; audio.load() })
      const sb = source.addSourceBuffer(MIME)
      sb.mode = 'sequence'
      const state: FullSourceState = { source, sb, queue, entry: 0, chunk: 0, end: 0, running: false, finished: false, failed: false, abort: controller }
      sessionRef.current = state
      await fillFullBuffer(state, audio, log)
      if (signal.aborted) return
      if (state.end < 10) throw new Error('Not enough audio buffered to start the full test')
      setReady(true)
      setMessage('Ready. Tap Play from beginning, lock the phone, and listen through three changes of song.')
      log('full queue ready', { ahead: round(state.end) })
    } catch (error) {
      if (!signal.aborted) {
        log('preparation failed', { errorName: error instanceof Error ? error.name : 'Unknown' })
        setMessage(error instanceof Error ? error.message : 'Preparation failed')
        dispose()
        setBusy(false)
      }
    } finally { if (!signal.aborted) setBusy(false) }
  }

  function toggle() {
    const audio = audioRef.current
    if (!audio || !ready || audio.ended) return
    if (!audio.paused) { audio.pause(); return }
    log('explicit play requested')
    audio.play().then(() => log('explicit play resolved')).catch(error => {
      log('explicit play rejected', { errorName: error instanceof Error ? error.name : 'Unknown' })
      setMessage('Browser blocked playback. Tap Play again.')
    })
  }

  async function copy() {
    log('report requested')
    const text = ['GigaMusic Android diagnostics v5 — full tracks, predownloaded rolling continuous MP3', ...logs.current.map(entry => JSON.stringify(entry))].join('\n')
    setReport(text)
    try { await navigator.clipboard.writeText(text); setMessage('Report copied. Paste it into the project chat.') }
    catch { setMessage('Copy the report from the text box below.') }
  }

  const time = (s: number) => Math.floor(s / 60) + ':' + String(Math.floor(s % 60)).padStart(2, '0')
  return (
    <main className="mx-auto max-w-xl p-6 pt-12 text-[#F3F1FF]">
      <p className="font-mono text-sm text-aurora-teal">GigaMusic.org · v5 test</p>
      <h1 className="my-3 font-display text-3xl font-bold">Full-song continuous audio</h1>
      <p className="mb-6 text-sm leading-6 text-[#AAA5C9]">Two original full recordings repeat in the order A, B, A, B. Both download before play; one audio source remains open across all three transitions. This diagnostic intentionally omits visualizer, track skipping and lock-screen metadata changes.</p>
      <section className="rounded-2xl border border-nebula-violet/30 p-5">
        <p role="status" className="mb-4 text-sm leading-6">{message}</p>
        {titles.length > 0 && <ol className="mb-4 list-decimal pl-5 text-sm leading-7">{titles.map((title, i) => <li key={i} className={i === index && ready ? 'text-aurora-teal font-semibold' : ''}>{title}</li>)}</ol>}
        {!ready && <button type="button" disabled={busy} onClick={() => void prepare()} className="w-full rounded-lg bg-aurora-teal/15 px-4 py-3 font-semibold text-aurora-teal disabled:opacity-50">{busy ? 'Preparing audio…' : 'Prepare four full songs'}</button>}
        {ready && <><p className="mb-3 text-sm">Song {index + 1} of 4 · {time(position)} / {time(length)}</p><progress value={Math.min(position, length || 1)} max={length || 1} className="mb-3 w-full" aria-label="Current song progress"/><button type="button" onClick={toggle} className="mb-3 w-full rounded-lg bg-aurora-teal/15 px-4 py-3 font-semibold text-aurora-teal">{playing ? 'Pause' : position > 0 || index > 0 ? 'Resume' : 'Play from beginning'}</button><button type="button" onClick={() => { dispose(); setReady(false); setPlaying(false); setMessage('Stopped. Copy the report or prepare again.') }} className="w-full rounded-lg border border-nebula-violet/30 px-4 py-2 text-sm">Stop test</button></>}
        <audio ref={audioRef} preload="auto" aria-label="Continuous full-song test audio" />
      </section>
      <button type="button" onClick={() => void copy()} className="mt-5 w-full rounded-lg border border-nebula-violet/30 px-4 py-3 text-sm">Copy playback report</button>
      {report && <textarea readOnly value={report} aria-label="Playback report" rows={6} className="mt-3 w-full rounded bg-white p-2 text-xs text-black" />}
    </main>
  )
}
