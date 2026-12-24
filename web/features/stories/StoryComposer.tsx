import { Maximize, Minimize, RotateCw } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import Modal from '../../components/ui/Modal'
import { Button } from '../../components/ui/ui'

export type StoryEdit = {trimStartMs?: number; trimEndMs?: number; offsetX:number; offsetY:number; degrees: number; zoom: number; sharedPost?: string}
const cap = 60_000
const time = (ms: number) => Math.floor(ms / 60000) + ':' + (Math.floor(ms % 60000 / 100) / 10).toFixed(1).padStart(4, '0')

function previewTint(media: HTMLImageElement | HTMLVideoElement) {
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = 12
  const context = canvas.getContext('2d', {alpha: false})
  if (!context) return
  try {
    context.drawImage(media, 0, 0, 12, 12)
    const {data} = context.getImageData(0, 0, 12, 12)
    const edge = (first: number) => {
      const rgb = [0, 0, 0]
      for (let i = first; i < first + 192; i += 4) {
        for (let channel = 0; channel < 3; channel++) rgb[channel] += data[i + channel]
      }
      return 'rgb(' + rgb.map(value => Math.round(15 + value / 48 * .29)).join(' ') + ')'
    }
    const surface = media.closest<HTMLElement>('.story-composer')
    surface?.style.setProperty('--preview-top', edge(0))
    surface?.style.setProperty('--preview-bottom', edge(384))
  } catch { /* Keep the default canvas color if sampling is unavailable. */ }
}
export default function StoryComposer({file, close, publish}: {
  file: File; close: () => void; publish: (edit: StoryEdit) => void
}) {
  const video = file.type.startsWith('video/')
  const [expanded, setExpanded] = useState(false)
  const stage = useRef<HTMLDivElement>(null)
  const player = useRef<HTMLVideoElement>(null)
  const [src, setSrc] = useState('')
  const [size, setSize] = useState({width: 540, height: 960})
  const [duration, setDuration] = useState(0)
  const [start, setStart] = useState(0)
  const [end, setEnd] = useState(0)
  const [angle, setAngle] = useState(0)
  const [zoom, setZoom] = useState(100)
  const [playing, setPlaying] = useState(false)
  const [unavailable, setUnavailable] = useState(false)
  const [offset,setOffset]=useState({x:0,y:0})
  const drag=useRef<{x:number;y:number;left:number;top:number;width:number;height:number}|null>(null)
  const points = useRef(new Map<number,{x:number;y:number}>())
  const gesture = useRef<{angle:number;zoom:number;direction:number;distance:number} | null>(null)
  const [held,setHeld] = useState(false)
  function fingers() {
    const [a,b] = points.current.values()
    if (!a || !b) return null
    return {direction:Math.atan2(b.y-a.y,b.x-a.x)*180/Math.PI,distance:Math.max(1,Math.hypot(b.x-a.x,b.y-a.y))}
  }
  const frame = useRef(0)
  function renderGesture() {
    frame.current = 0
    const pair = fingers(), initial = gesture.current
    const origin=drag.current
    if (!pair && origin) {
      const point=points.current.values().next().value
      if (point) setOffset({
        x:Math.round(Math.max(-100,Math.min(100,origin.left+100*(point.x-origin.x)/origin.width))),
        y:Math.round(Math.max(-100,Math.min(100,origin.top+100*(point.y-origin.y)/origin.height))),
      })
      return
    }
    if (!pair || !initial) return
    setAngle(Math.round(initial.angle + pair.direction - initial.direction))
    setZoom(Math.round(Math.max(100, Math.min(300, initial.zoom * pair.distance / initial.distance))))
  }
  function release(id:number) {
    if (frame.current) {
      cancelAnimationFrame(frame.current)
      renderGesture()
    }
    points.current.delete(id)
    drag.current=null
    gesture.current=null
    setHeld(false)
  }
  const radians=angle*Math.PI/180
  const cos=Math.abs(Math.cos(radians)), sin=Math.abs(Math.sin(radians))
  const fit=Math.min(540/(size.width*cos+size.height*sin),960/(size.height*cos+size.width*sin))
  const baseFit = 540 / Math.max(size.width,size.height)
  const mediaStyle = {
    width: size.width * baseFit / 540 * 100 + '%',
    height: size.height * baseFit / 960 * 100 + '%',
    transform: `translate3d(-50%, -50%, 0) rotate(${angle}deg) scale(${fit / baseFit * zoom / 100})`,
  }
  useEffect(() => {
    const url = URL.createObjectURL(file)
    setSrc(url)
    function pauseWhenHidden() { if (document.hidden) player.current?.pause() }
    document.addEventListener('visibilitychange', pauseWhenHidden)
    return () => {
      document.removeEventListener('visibilitychange', pauseWhenHidden)
      cancelAnimationFrame(frame.current)
      URL.revokeObjectURL(url)
    }
  }, [file])

  useEffect(() => {
    function syncFullscreen() {
      if (!document.fullscreenElement) setExpanded(false)
    }
    document.addEventListener('fullscreenchange', syncFullscreen)
    return () => document.removeEventListener('fullscreenchange', syncFullscreen)
  }, [])
  async function toggleFullscreen() {
    const surface = stage.current?.closest<HTMLElement>('.story-composer')
    if (expanded) {
      if (document.fullscreenElement === surface) await document.exitFullscreen().catch(() => {})
      setExpanded(false)
      return
    }
    setExpanded(true)
    await surface?.requestFullscreen?.().catch(() => {})
  }
  function seek(ms: number) {
    const element = player.current
    if (!element || !duration) return
    element.pause()
    element.currentTime = Math.min(ms / 1000, (duration - 1) / 1000)
  }

  function changeStart(ms: number) {
    setStart(ms)
    setEnd(Math.min(Math.max(end, ms + Math.min(200, duration)), ms + cap, duration))
    seek(ms)
  }

  function changeEnd(ms: number) {
    setEnd(ms)
    setStart(Math.max(0, Math.min(Math.max(start, ms - cap), ms - Math.min(200, duration))))
    seek(ms)
  }

  return <Modal title="Preview Story" description="Frame your Story before sharing it." open
    setOpen={open => { if (!open) close() }} overlayClassName="story-editor-overlay"
    className={'story-composer' + (expanded ? ' story-composer-full' : '')}>
    <Button className="story-expand" variant="ghost" size="icon" aria-label={expanded ? 'Exit fullscreen' : 'Fullscreen preview'}
      aria-pressed={expanded} onClick={() => void toggleFullscreen()}>{expanded ? <Minimize size={17}/> : <Maximize size={17}/>}</Button>
    <Button className="story-rotate" variant="ghost" size="icon" aria-label="Rotate" onClick={() => setAngle(value => value + 90)}><RotateCw size={17}/></Button>
    <div className="story-editor-stage" ref={stage}>
      <div className="story-composer-frame" data-held={held} onPointerDown={event=>{
        if (points.current.size>=2) return
        event.currentTarget.setPointerCapture(event.pointerId)
        points.current.set(event.pointerId,{x:event.clientX,y:event.clientY})
        const pair=fingers()
        if (!pair) {
          const bounds=event.currentTarget.getBoundingClientRect()
          drag.current={x:event.clientX,y:event.clientY,left:offset.x,top:offset.y,width:bounds.width,height:bounds.height}
          setHeld(true)
        }
        if (pair) { gesture.current={...pair,angle,zoom};setHeld(true) }
      }} onPointerMove={event=>{
        if (!points.current.has(event.pointerId)) return
        points.current.set(event.pointerId,{x:event.clientX,y:event.clientY})
        if ((drag.current || gesture.current) && !frame.current) frame.current = requestAnimationFrame(renderGesture)
      }} onLostPointerCapture={event=>release(event.pointerId)} onPointerUp={event=>release(event.pointerId)}
        onPointerCancel={event=>release(event.pointerId)}>
        <div className="story-pan-layer" style={{transform:`translate3d(${offset.x}%,${offset.y}%,0)`}}>
          {src && (video ? <video ref={player} src={src} style={mediaStyle} preload="metadata" playsInline aria-label="Story preview"
            onLoadedMetadata={event => {
              const {videoWidth, videoHeight, duration: length} = event.currentTarget
              if (videoWidth && videoHeight) setSize({width: videoWidth, height: videoHeight})
              if (Number.isFinite(length) && length > 0) {
                const ms = Math.round(length * 1000)
                setDuration(ms)
                setEnd(Math.min(cap, ms))
              }
            }}
            onLoadedData={event => previewTint(event.currentTarget)}
            onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)} onEnded={() => setPlaying(false)}
            onTimeUpdate={event => { if (end && event.currentTarget.currentTime >= end / 1000) event.currentTarget.pause() }}
            onError={() => setUnavailable(true)}/> : <img src={src} alt="Story preview" style={mediaStyle}
              onLoad={event => {
                const media = event.currentTarget
                setSize({width: media.naturalWidth, height: media.naturalHeight})
                previewTint(media)
              }}
              onError={() => setUnavailable(true)}/>)}
        </div>
      </div>
    </div>
    <div className="story-editor-controls">
      {unavailable && <small className="muted">Preview unavailable for this file. Videos are limited to the first 60 seconds by default.</small>}
      {duration > 0 && <>
        <div className="story-cut-label"><strong>Trim clip</strong><output>{time(start)} &ndash; {time(end)}</output></div>
        <div className="story-cut-track">
          <span style={{left:start/duration*100+'%',right:(1-end/duration)*100+'%'}}/>
          <input aria-label="Clip start" aria-valuetext={time(start)} type="range" min={0} max={duration} step="1"
            value={start} onChange={event=>changeStart(Math.min(event.currentTarget.valueAsNumber,Math.max(0,duration-200)))}/>
          <input aria-label="Clip end" aria-valuetext={time(end)} type="range" min={0} max={duration} step="1"
            value={end} onChange={event=>changeEnd(Math.max(event.currentTarget.valueAsNumber,Math.min(200,duration)))}/>
        </div>
      </>}
      <div className="story-composer-tools">
        {duration > 0 && <Button variant="outline" size="small" onClick={() => {
          const element = player.current
          if (!element) return
          if (!element.paused) { element.pause(); return }
          if (element.currentTime < start / 1000 || element.currentTime >= end / 1000) element.currentTime = start / 1000
          void element.play().catch(() => {})
        }}>{playing ? 'Pause' : 'Play clip'}</Button>}

        <label>Zoom <input aria-label="Story zoom" type="range" min={100} max={300} value={zoom}
          onChange={event => setZoom(event.currentTarget.valueAsNumber)}/></label>
      </div>
      <Button className="story-publish" onClick={() => publish({
        trimStartMs: duration && (start || end < duration) ? start : undefined,
        trimEndMs: duration && (start || end < duration) ? end : undefined,
        offsetX:offset.x, offsetY:offset.y, degrees: ((angle % 360)+360)%360, zoom,
      })}>Add to Story</Button>
    </div>
  </Modal>
}
