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

function clipMp3(input: ArrayBuffer, direction: 'head' | 'tail', seconds: number) {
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
