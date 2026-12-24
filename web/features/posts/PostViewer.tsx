import { useEffect, useRef, useState } from 'react'
import { ChevronDown, ChevronUp, Heart, Maximize, Minimize, Pause, Play, Volume2, VolumeX } from 'lucide-react'
import MediaDialog, { useMediaDismiss } from '../../components/ui/MediaDialog'
import PostText, {type TextLinks} from './PostText'
import type { OpenPost } from './Posts'
import PostVideo from './PostVideo'
import { VerifiedBadge } from '../../components/ui/ui'
import PostGallery, { type GalleryItem } from './PostGallery'

export default function PostViewer({neighbor, openAuthor, authorVerified, postContext, gallery, saveGallery, like, postId, previous, next, step, children, author, caption, video, image, preview, link, close, onTag, onMention}: TextLinks & {
  authorVerified?: boolean
  postContext?: import('react').ReactNode
  gallery?: GalleryItem[]
  saveGallery?: (items:GalleryItem[])=>Promise<void>
  openAuthor?: () => void; neighbor: (direction: 1 | -1) => OpenPost | undefined; like?: () => Promise<void>; postId: string; previous: boolean; next: boolean; step: (direction: 1 | -1) => void
  children?: import('react').ReactNode; author: string; caption: string; video?: string; image?: string; preview?: string; link?: string | null
  close: () => void
}) {
  const {closing, dismiss} = useMediaDismiss(close, 300)
  const [element, setStage] = useState<HTMLDivElement | null>(null)
  const [muted, setMuted] = useState(false)
  const [fullView, setFullView] = useState(false)

  async function toggleFullView() {
    const dialog = element?.closest<HTMLElement>('.post-view-dialog')
    if (fullView) {
      setFullView(false)
      if (dialog && document.fullscreenElement === dialog) await document.exitFullscreen().catch(() => {})
      return
    }
    setFullView(true)
    if (dialog && document.fullscreenEnabled) await dialog.requestFullscreen().catch(() => {})
  }

  useEffect(() => {
    if (!fullView) return
    let shiftAt = -Infinity
    const fullscreenChanged = () => { if (!document.fullscreenElement) setFullView(false) }
    function keyboard(event: KeyboardEvent) {
      if (event.key !== 'Shift' || event.repeat) return
      if (event.timeStamp - shiftAt < 420) {
        setFullView(false)
        if (document.fullscreenElement === element?.closest('.post-view-dialog')) {
          void document.exitFullscreen().catch(() => {})
        }
      }
      shiftAt = event.timeStamp
    }
    document.addEventListener('keydown', keyboard)
    document.addEventListener('fullscreenchange', fullscreenChanged)
    return () => {
      document.removeEventListener('keydown', keyboard)
      document.removeEventListener('fullscreenchange', fullscreenChanged)
    }
  }, [element, fullView])
  const [request, setRequest] = useState<{from: string; direction: 1 | -1; post?: OpenPost}>()
  const [retained, setRetained] = useState<OpenPost>()
  const current = {id: postId, author, caption, video, image, preview, link}
  const currentRef = useRef(current)
  currentRef.current = current
  const pending = request?.from === postId ? request : undefined
  const standby = pending?.post ?? retained
  const latestStep = useRef(step)
  latestStep.current = step

  function advance(direction: 1 | -1) {
    if (closing || pending || !(direction > 0 ? next : previous)) return
    setRequest({from:postId, direction, post:neighbor(direction)})
  }

  useEffect(() => {
    if (!element || !pending || closing) return
    const {direction, post} = pending
    const frame = element.querySelector('.post-reel-frame:not(.reel-standby)')
    const media = post && element.querySelector<HTMLVideoElement | HTMLImageElement>('.reel-standby :is(video,img)')
    let exit: Animation | undefined
    let timeout: number | undefined
    let started = false
    function commit() {
      setRetained(currentRef.current)
      setRequest(undefined)
      latestStep.current(direction)
    }
    function reveal() {
      if (started) return
      started = true
      clearTimeout(timeout)
      if (!frame || matchMedia('(prefers-reduced-motion: reduce)').matches) {
        commit()
        return
      }
      exit = frame.animate([
        {opacity:1, transform:'none'},
        {opacity:.5, transform:'translate3d(0,'+(-10*direction)+'px,0) scale(.99)'},
      ], {duration:160, easing:'ease-in', fill:'forwards'})
      exit.onfinish = commit
    }
    const ready = media instanceof HTMLVideoElement ? media.readyState >= 2 : !media || media.complete
    if (ready || (media instanceof HTMLVideoElement && media.error)) reveal()
    else if (media) {
      media.addEventListener('loadeddata',reveal,{once:true})
      media.addEventListener('canplay',reveal,{once:true})
      media.addEventListener('load',reveal,{once:true})
      media.addEventListener('error',reveal,{once:true})
      // Some mobile browsers defer decoding until playback begins.
      timeout = window.setTimeout(reveal, 3000)
    }
    return () => {
      clearTimeout(timeout)
      exit?.cancel()
      media?.removeEventListener('loadeddata',reveal)
      media?.removeEventListener('canplay',reveal)
      media?.removeEventListener('load',reveal)
      media?.removeEventListener('error',reveal)
    }
  }, [element, pending, closing])
  const [hiddenPost, setHiddenPost] = useState('')
  useEffect(() => {
    setHiddenPost('')
    if (!video) return
    const timer = window.setTimeout(() => setHiddenPost(postId), 2000)
    return () => clearTimeout(timer)
  }, [postId, video])
  const touch = useRef<{id: number; x: number; y: number; at: number; mobileReel: boolean} | null>(null)
  const lowerTouch = useRef<{id: number; x: number; y: number} | null>(null)
  const holdTimer = useRef<number>(undefined)
  const [heldPost, setHeldPost] = useState('')
  const [playingPost, setPlayingPost] = useState('')
  const activePlayer = () => element?.querySelector<HTMLVideoElement>('.post-reel-frame:not(.reel-standby) video')
  const seek = useRef<HTMLInputElement>(null)
  function updateSeek(player: HTMLVideoElement | null | undefined) {
    if (!seek.current) return
    const duration = player?.duration ?? 0
    seek.current.disabled = !Number.isFinite(duration) || duration <= 0
    seek.current.value = !seek.current.disabled && player ? String(player.currentTime / duration * 1000) : '0'
  }
  useEffect(() => {
    updateSeek(element?.querySelector<HTMLVideoElement>('.post-reel-frame:not(.reel-standby) video'))
  }, [element, postId])
  function togglePlayback() {
    const player = activePlayer()
    if (player?.paused) void player.play().catch(() => {})
    else player?.pause()
  }
  const playbackLabel = playingPost === postId ? 'Pause reel' : 'Play reel'
  const playbackIcon = playingPost === postId ? <Pause size={18}/> : <Play size={18}/>
  function releaseHold() {
    clearTimeout(holdTimer.current)
    setHeldPost('')
  }

  useEffect(() => () => {
    clearTimeout(holdTimer.current)
    touch.current = null
    lowerTouch.current = null
  }, [postId, closing])
  const lastTap = useRef<{id:string; at:number; x:number; y:number} | null>(null)
  const [pulse, setPulse] = useState<{id:string; at:number}>()
  const navigation = useRef({previous, next, step, closing})
  navigation.current = {previous, next, step:advance, closing}
  useEffect(() => {
    if (!element || !video) return
    let last = -Infinity
    let moved = false
    let distance = 0
    function wheel(e: WheelEvent) {
      const nav = navigation.current
      if (nav.closing || e.ctrlKey || Math.abs(e.deltaY) <= Math.abs(e.deltaX) ||
        (e.target as Element).closest('a,button,input')) return
      if (e.timeStamp - last > 230) { moved = false; distance = 0 }
      last = e.timeStamp
      if (!moved && !(e.deltaY > 0 ? nav.next : nav.previous)) return
      e.preventDefault()
      distance += e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? innerHeight : 1)
      if (!moved && Math.abs(distance) >= 56) {
        moved = true
        nav.step(distance > 0 ? 1 : -1)
      }
    }
    element.addEventListener('wheel', wheel, {passive:false, capture:true})
    return () => element.removeEventListener('wheel', wheel, true)
  }, [element, video])
  return <MediaDialog title={'Post by ' + author} description="Post viewer"
    titleAction={openAuthor ? {label:'View ' + author + ' profile', run:openAuthor, badge:authorVerified ? <VerifiedBadge/> : undefined} : undefined} className={'post-view-dialog' + (fullView ? ' post-full-view' : '') + (video && hiddenPost === postId ? ' reel-quiet' : '')}
    controls={<>
      {video && <button type="button" className="media-tool" aria-label={fullView ? 'Exit full view' : 'Full view'}
        aria-pressed={fullView} onClick={() => void toggleFullView()}>
        {fullView ? <Minimize size={17}/> : <Maximize size={17}/>}
      </button>}
      {video && <button type="button" className="media-tool reel-desktop-play" aria-label={playbackLabel}
        onClick={togglePlayback}>{playbackIcon}</button>}
      {video && <button className="media-tool reel-volume" aria-label={muted?'Unmute post':'Mute post'} onClick={()=>{
        const player=activePlayer()
        if(player){player.muted=!muted;setMuted(player.muted)}
      }}>{muted?<VolumeX size={17}/>:<Volume2 size={17}/>}</button>}
      <button className="media-tool" aria-label="Previous post" disabled={!previous || closing || !!pending} onClick={() => advance(-1)}><ChevronUp size={18}/></button>
      <button className="media-tool" aria-label="Next post" disabled={!next || closing || !!pending} onClick={() => advance(1)}><ChevronDown size={18}/></button>
    </>} closing={closing} dismiss={dismiss}>
    <div className="focused-post" data-video={!!video}>
      <div ref={setStage} className="focused-post-stage" aria-busy={!!pending}
        onPlayCapture={event => { if (event.target === activePlayer()) setPlayingPost(postId) }}
        onPauseCapture={event => { if (event.target === activePlayer()) setPlayingPost('') }}
        onEndedCapture={event => { if (event.target === activePlayer()) setPlayingPost('') }}
        onTimeUpdateCapture={event => { const player = activePlayer(); if (event.target === player) updateSeek(player) }}
        onLoadedMetadataCapture={event => { const player = activePlayer(); if (event.target === player) updateSeek(player) }}
        onPointerDown={e => {
          const target = e.target as HTMLElement
          if (!e.isPrimary || e.button !== 0 || closing || target.closest('a,button,input,iframe')) return
          const mobileReel = e.pointerType === 'touch' && !!target.closest('[data-media-gesture=reel]') &&
            matchMedia('(max-width:799px)').matches
          touch.current = {id:e.pointerId, x:e.clientX, y:e.clientY, at:e.timeStamp, mobileReel}
          if (mobileReel) {
            clearTimeout(holdTimer.current)
            holdTimer.current = window.setTimeout(() => setHeldPost(postId), 220)
          }
        }}
        onPointerMove={e => {
          const start = touch.current
          if (start?.mobileReel && start.id === e.pointerId &&
              Math.hypot(e.clientX - start.x, e.clientY - start.y) > 10) clearTimeout(holdTimer.current)
        }}
        onPointerCancel={() => { touch.current = null; releaseHold() }}
        onLostPointerCapture={() => { touch.current = null; releaseHold() }}
        onPointerUp={e => {
          const start = touch.current
          touch.current = null
          if (start?.id !== e.pointerId) return
          releaseHold()
          const dy = e.clientY - start.y
          const dx = e.clientX - start.x
          if (like && Math.hypot(dx,dy) < 10 && e.timeStamp - start.at < 280) {
            const previous = lastTap.current
            if (previous?.id === postId && e.timeStamp - previous.at < 330 &&
                Math.hypot(previous.x - e.clientX, previous.y - e.clientY) < 30) {
              lastTap.current = null
              setPulse({id:postId, at:e.timeStamp})
              void like()
            } else lastTap.current = {id:postId, at:e.timeStamp, x:e.clientX, y:e.clientY}
          } else lastTap.current = null
          // MediaDialog owns downward pulls on mobile video.
          if (video && Math.abs(dy) > 48 && Math.abs(dy) > Math.abs(dx) * 1.3 && !(start.mobileReel && dy > 0)) {
            advance(dy < 0 ? 1 : -1)
          }
        }}>
        {[current, ...(standby && standby.id !== postId ? [standby] : [])].map(post => {
          const active = post.id === postId
          return <div key={post.id} className={'post-reel-frame' + (active ? '' : ' reel-standby')} aria-hidden={!active}>
            {active && <div className="focused-post-copy">
              <p><PostText text={caption} onTag={onTag} onMention={onMention}/></p>
              {link && <a className="post-link" href={link} target="_blank" rel="noopener noreferrer">{new URL(link).hostname} ↗</a>}
              {postContext}
            </div>}
            <div className="reel-media" data-media-gesture={active && post.video ? "reel" : undefined}>
              {active && !!gallery?.length && <PostGallery key={post.id} post={post.id} items={gallery} closing={closing} save={saveGallery}/>}
              {active && pulse?.id === postId && <Heart key={pulse.at} aria-hidden="true" className="reel-heart" onAnimationEnd={() => setPulse(undefined)}/>}
              {post.image && <img className="post-photo" src={post.image} alt={'Photo by ' + post.author} fetchPriority={active ? "high" : "low"} decoding="async"/>}
              {post.video && <PostVideo src={post.video} label={'Video by ' + post.author} focused active={active} warming={pending?.post?.id === post.id} blocked={closing || heldPost === postId} muted={muted} onMute={setMuted}/>}
              {active && post.preview && <iframe title={'Preview by ' + author} sandbox="allow-scripts" referrerPolicy="no-referrer" src={preview}/>}
            </div>
          </div>
        })}
        {video && <input className="reel-seek" ref={seek} type="range" aria-label="Seek video" min={0} max={1000}
          defaultValue={0} onChange={event => {
            const player = activePlayer()
            if (player && Number.isFinite(player.duration)) player.currentTime = Number(event.currentTarget.value) / 1000 * player.duration
          }}/>}
        {pending && <span className="reel-loading" role="status">Loading post…</span>}
      </div>
      {children && <div className="focused-post-details">
        {children}
      </div>}
      {video && <div className="reel-touch-controls" role="group" aria-label="Mobile reel controls"
        onPointerDown={event => {
          if (!event.isPrimary || event.button !== 0 || (event.target as Element).closest('button') || closing) return
          lowerTouch.current = {id:event.pointerId, x:event.clientX, y:event.clientY}
          event.currentTarget.setPointerCapture(event.pointerId)
          setHeldPost(postId)
        }}
        onPointerUp={event => {
          const start = lowerTouch.current
          if (start?.id !== event.pointerId) return
          lowerTouch.current = null
          releaseHold()
          const dy = event.clientY - start.y
          if (Math.abs(dy) > 48 && Math.abs(dy) > Math.abs(event.clientX - start.x) * 1.3) advance(dy < 0 ? 1 : -1)
        }}
        onPointerCancel={() => { lowerTouch.current = null; releaseHold() }}
        onLostPointerCapture={() => { lowerTouch.current = null; releaseHold() }}>
        <button type="button" className="media-tool" aria-label="Previous reel" disabled={!previous || closing || !!pending}
          onClick={() => advance(-1)}><ChevronUp size={20}/></button>
        <button type="button" className="media-tool" aria-label={playbackLabel} onClick={togglePlayback}>{playbackIcon}</button>
        <button type="button" className="media-tool" aria-label="Next reel" disabled={!next || closing || !!pending}
          onClick={() => advance(1)}><ChevronDown size={20}/></button>
      </div>}
    </div>
  </MediaDialog>
}
