import { useEffect, useRef, useState } from 'react'
import { Download, File as FileIcon, Image, Maximize2, Video, Music, Mic, Pause, Play, Send, Square, X } from 'lucide-react'
import { message, mib, type Payload, type WireMessage } from '../../utils/api'
import { openFile, removeFile } from '../../crypto/device'
import { Button, Notice, useBackLayer } from '../../components/ui/ui'
import MediaDialog, { useMediaDismiss } from '../../components/ui/MediaDialog'

const images = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif'])
const videos = new Set(['video/mp4', 'video/webm', 'video/ogg'])
const audios = new Set(['audio/mpeg', 'audio/wav', 'audio/x-wav', 'audio/ogg', 'audio/webm', 'audio/mp4', 'audio/aac', 'audio/flac'])

function clock(seconds: number) {
  return Math.floor(seconds / 60) + ':' + String(Math.floor(seconds % 60)).padStart(2, '0')
}

function VoicePlayer({url, name, estimate = 0, start = false}: {url: string; name: string; estimate?: number; start?: boolean}) {
  const audio = useRef<HTMLAudioElement>(null)
  const player = useRef<HTMLDivElement>(null)
  const [time, setTime] = useState(0)
  const [duration, setDuration] = useState(Number.isFinite(estimate) ? estimate : 0)
  const [playing, setPlaying] = useState(false)
  const [rate, setRate] = useState(1)
  useEffect(() => {
    if (!playing) return
    const stop = () => audio.current?.pause()
    const visibility = () => { if (document.hidden) stop() }
    const observer = new IntersectionObserver(([entry]) => { if (!entry.isIntersecting) stop() })
    if (player.current) observer.observe(player.current)
    document.addEventListener('visibilitychange', visibility)
    return () => { observer.disconnect(); document.removeEventListener('visibilitychange', visibility) }
  }, [playing])
  return <div className="voice-player" ref={player}>
    <audio ref={audio} src={url} preload="metadata" autoPlay={start} aria-label={name}
      onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)} onEnded={() => setPlaying(false)}
      onTimeUpdate={event => setTime(event.currentTarget.currentTime)}
      onDurationChange={event => {
        if (Number.isFinite(event.currentTarget.duration)) setDuration(event.currentTarget.duration)
      }}/>
    <Button type="button" variant="outline" size="icon" aria-label={playing ? 'Pause audio' : 'Play audio'} onClick={() => {
      const player = audio.current!
      if (player.paused) void player.play().catch(() => {})
      else player.pause()
    }}>{playing ? <Pause size={16}/> : <Play size={16}/>}</Button>
    <div className="voice-wave">
      <div className="voice-bars" aria-hidden="true">{[5,9,15,22,12,25,18,10,19,26,16,8,14,22,25,15,9,18,23,12,7,16,11,5].map((height, index, bars) =>
        <i key={index} style={{height}} data-played={duration > 0 && index / bars.length < time / duration}/>)}</div>
      <input type="range" aria-label="Seek audio" min={0} max={duration} step={.01} value={Math.min(time, duration)} disabled={duration <= 0}
        onChange={event => { audio.current!.currentTime = event.target.valueAsNumber; setTime(event.target.valueAsNumber) }}/>
    </div>
    <small>{clock(time)} / {clock(duration)}</small>
    <Button type="button" variant="outline" size="small" aria-label={'Playback speed ' + rate + 'x'} onClick={() => {
      const next = rate === 1 ? 1.5 : rate === 1.5 ? 2 : 1
      audio.current!.playbackRate = next
      setRate(next)
    }}>{rate}x</Button>
  </div>
}

type Capture = {
  recorder: MediaRecorder; stream: MediaStream; chunks: Blob[]; bytes: number
  started?: number; elapsed: number; update: number; deadline: number
}

export function VoiceDraft({limit, close, send}: {
  limit: number; close: () => void; send: (file: File, duration: number) => void
}) {
  const [phase, setPhase] = useState<'idle' | 'requesting' | 'recording' | 'paused' | 'finishing' | 'review'>('idle')
  const [seconds, setSeconds] = useState(0)
  const [note, setNote] = useState<{file: File; duration: number; url: string}>()
  const [error, setError] = useState('')
  const capture = useRef<Capture>(undefined)
  const mounted = useRef(false)
  const limitBytes = Math.min(limit, 2 * 1024 * 1024)

  function stop(current: Capture) {
    clearInterval(current.update)
    clearTimeout(current.deadline)
    if (current.started !== undefined) {
      current.elapsed += performance.now() - current.started
      current.started = undefined
    }
    if (current.recorder.state !== 'inactive') current.recorder.stop()
    current.stream.getTracks().forEach(track => track.stop())
  }
  const finish = () => {
    const current = capture.current
    if (!current || current.recorder.state === 'inactive') return
    setPhase('finishing')
    stop(current)
  }
  useBackLayer(true, close)
  useEffect(() => {
    mounted.current = true
    const visibility = () => { if (document.hidden) finish() }
    document.addEventListener('visibilitychange', visibility)
    return () => {
      mounted.current = false
      document.removeEventListener('visibilitychange', visibility)
      const current = capture.current
      capture.current = undefined
      if (current) stop(current)
    }
  }, [])
  useEffect(() => () => { if (note) URL.revokeObjectURL(note.url) }, [note])

  async function start() {
    if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
      setError('This browser can attach audio files. Voice recording needs microphone support.')
      return
    }
    setPhase('requesting')
    setError('')
    let stream: MediaStream | undefined
    try {
      stream = await navigator.mediaDevices.getUserMedia({audio: {echoCancellation: true}, video: false})
      if (!mounted.current || document.hidden) {
        stream.getTracks().forEach(track => track.stop())
        if (mounted.current) setPhase('idle')
        return
      }
      const mimeType = ['audio/webm;codecs=opus','audio/mp4','audio/ogg;codecs=opus'].find(type => MediaRecorder.isTypeSupported(type))
      const recorder = new MediaRecorder(stream, {mimeType, audioBitsPerSecond: 48_000})
      const current: Capture = {recorder, stream, chunks: [], bytes: 0, started: performance.now(), elapsed: 0, update: 0, deadline: 0}
      capture.current = current
      recorder.ondataavailable = event => {
        if (capture.current !== current || !event.data.size) return
        current.bytes += event.data.size
        if (current.bytes > limitBytes) {
          capture.current = undefined
          stop(current)
          setError('This voice note reached the attachment size limit.')
          setPhase('idle')
        } else current.chunks.push(event.data)
      }
      recorder.onstop = () => {
        if (capture.current !== current) return
        stop(current)
        capture.current = undefined
        const duration = Math.max(.1, current.elapsed / 1000)
        const type = (recorder.mimeType || current.chunks[0]?.type || '').split(';')[0]
        const ext = type === 'audio/mp4' ? 'm4a' : type === 'audio/ogg' ? 'ogg' : 'webm'
        const file = new File(current.chunks, ['Voice note ', new Date().toISOString().slice(11, 19).replaceAll(':','-'), '.', ext].join(''), {type})
        if (!file.size || !audios.has(type)) {
          setError('The microphone did not return playable audio.')
          setPhase('idle')
          return
        }
        setNote({file, duration, url: URL.createObjectURL(file)})
        setPhase('review')
      }
      recorder.onerror = () => {
        if (capture.current !== current) return
        capture.current = undefined
        stop(current)
        setError('Recording stopped. Check the microphone and try again.')
        setPhase('idle')
      }
      recorder.start(500)
      current.update = window.setInterval(() => {
        const elapsed = current.elapsed + (current.started === undefined ? 0 : performance.now() - current.started)
        setSeconds(Math.floor(elapsed / 1000))
      }, 250)
      current.deadline = window.setTimeout(finish, 120_000)
      setSeconds(0)
      setPhase('recording')
    } catch (e) {
      capture.current = undefined
      stream?.getTracks().forEach(track => track.stop())
      if (!mounted.current) return
      setError(e instanceof DOMException && e.name === 'NotAllowedError' ? 'Allow microphone access to record a voice note.' : message(e))
      setPhase('idle')
    }
  }

  function toggleRecording() {
    const current = capture.current
    if (!current) return
    if (current.recorder.state === 'recording' && current.started !== undefined) {
      current.elapsed += performance.now() - current.started
      current.started = undefined
      current.recorder.pause()
      setPhase('paused')
    } else if (current.recorder.state === 'paused') {
      current.started = performance.now()
      current.recorder.resume()
      setPhase('recording')
    }
  }

  return <section className="voice-draft" aria-label="Voice note recorder">
    <div className="voice-draft-head"><strong>Voice note</strong>
      <Button type="button" size="icon" variant="ghost" aria-label="Discard voice note" onClick={close}><X size={17}/></Button></div>
    <Notice>{error}</Notice>
    {phase === 'idle' && <Button type="button" size="small" onClick={() => void start()}><Mic size={16}/> Start recording</Button>}
    {(phase === 'requesting' || phase === 'finishing') && <p role="status">{phase === 'requesting' ? 'Waiting for microphone…' : 'Preparing audio…'}</p>}
    {(phase === 'recording' || phase === 'paused') && <div className="voice-draft-actions">
      <span className="voice-timer" role="timer">{clock(seconds)}</span>
      <Button type="button" size="small" variant="outline" onClick={toggleRecording}>{phase === 'recording' ? 'Pause recording' : 'Resume recording'}</Button>
      <Button type="button" size="small" onClick={finish}><Square size={13}/> Review</Button>
    </div>}
    {note && <div className="voice-draft-actions voice-review">
      <VoicePlayer url={note.url} name="Voice note preview" estimate={note.duration}/>
      <Button type="button" size="icon" aria-label="Send voice note" onClick={() => send(note.file, note.duration)}><Send size={17}/></Button>
    </div>}
  </section>
}

function AttachmentPreview({url, name, video, close}: {
  url: string; name: string; video: boolean; close: () => void
}) {
  const {closing, dismiss} = useMediaDismiss(close)
  const player = useRef<HTMLVideoElement>(null)
  useEffect(() => { if (closing) player.current?.pause() }, [closing])
  return <MediaDialog className="attachment-dialog" title={name} description="Attachment preview"
    closing={closing} dismiss={dismiss}>
    <div className="attachment-stage" data-media-gesture="back">
      {video ? <video ref={player} src={url} controls preload="metadata" playsInline aria-label={name}/>
        : <img src={url} alt={name} draggable={false}/>}
    </div>
  </MediaDialog>
}

export default function Attachment({self, peer, armor, wire, meta}: {
  self: string; peer: string; armor: string; wire: WireMessage; meta: NonNullable<Payload['file']>
}) {
  const [url, setUrl] = useState('')
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [previewing, setPreviewing] = useState(false)
  const inlineVideo = useRef<HTMLVideoElement>(null)
  const expand = useRef<HTMLButtonElement>(null)
  const type = meta.type.split(';')[0].toLowerCase()
  const image = images.has(type)
  const video = videos.has(type)
  const audio = audios.has(type)
  const Icon = image ? Image : video ? Video : audio ? Music : FileIcon
  const attachedMessage = useRef(wire)
  attachedMessage.current = wire

  useEffect(() => {
    if (!attempt) return
    const controller = new AbortController()
    let owned: {name: string; url: string} | undefined
    openFile(self, peer, armor, attachedMessage.current, controller.signal).then(({file, name}) => {
      if (controller.signal.aborted) { void removeFile(name); return }
      if (file.size !== meta.size) {
        void removeFile(name)
        setError('Attachment size did not match the signed message')
        return
      }
      // Blob slicing changes the media type without copying the underlying file.
      owned = {name, url: URL.createObjectURL(file.slice(0, file.size, image || video || audio ? type : 'application/octet-stream'))}
      setUrl(owned.url)
    }).catch(error => { if (!controller.signal.aborted) setError(message(error)) })
    return () => {
      controller.abort()
      if (owned) { URL.revokeObjectURL(owned.url); void removeFile(owned.name) }
    }
  }, [armor, attempt, audio, image, meta.size, peer, self, type, video, wire.attachment, wire.id, wire.sender])

  if (audio) return <div className="attachment chat-audio">
    <Notice>{error}</Notice>
    {url ? <VoicePlayer url={url} name={meta.name} estimate={meta.duration} start/> :
      <div className="chat-audio-start">
        <Button type="button" variant="outline" size="icon" disabled={!!attempt && !error}
          aria-label={error ? 'Retry audio' : 'Play audio'} onClick={() => {setError('');setAttempt(value => value + 1)}}><Play size={16}/></Button>
        <Music size={15} aria-hidden="true"/>
        <span>{attempt && !error ? 'Loading audio…' : meta.name}</span>
      </div>}
    {url && <small className="chat-audio-name">{meta.name}</small>}
  </div>

  return <div className="attachment">
    <div className="attachment-info"><Icon size={19}/><div><strong>{meta.name}</strong><small>{mib(meta.size)}</small></div></div>
    <Notice>{error}</Notice>
    {!url && <Button variant="outline" size="small" disabled={!!attempt && !error} onClick={() => {
      setError(''); setPreviewing(image || video); setAttempt(value => value + 1)
    }}>{error ? 'Retry attachment' : attempt ? 'Decrypting…' : image || video ? 'Open preview' : 'Open attachment'}</Button>}
    {url && <>
      {image && <img src={url} alt={meta.name} loading="lazy"/>}
      {video && <video ref={inlineVideo} src={url} controls preload="metadata" playsInline aria-label={meta.name}/>}
      {(image || video) && <Button ref={expand} variant="outline" size="small" onClick={() => {
        inlineVideo.current?.pause()
        setPreviewing(true)
      }}><Maximize2 size={14}/> Fullscreen preview</Button>}
      {previewing && <AttachmentPreview url={url} name={meta.name} video={video} close={() => {
        setPreviewing(false)
        requestAnimationFrame(() => expand.current?.focus())
      }}/>}
      <Button asChild variant="outline" size="small"><a href={url} download={meta.name}><Download size={14}/> Download</a></Button>
    </>}
  </div>
}
