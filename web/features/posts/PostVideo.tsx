import { createContext, memo, useContext, useCallback, useEffect, useRef, useState } from 'react'
import { Pause, Play, Volume2, VolumeX } from 'lucide-react'

const listeners = new Map<HTMLVideoElement, (visible: boolean) => void>()
let activeFeed: HTMLVideoElement | undefined
let observer: IntersectionObserver | undefined
const parked = new Map<HTMLVideoElement, () => void>()
const parkedLimit = 3
const nearbyVideos = new Map<HTMLVideoElement, (near: boolean) => void>()
let preloadObserver: IntersectionObserver | undefined

function observeNearby(video: HTMLVideoElement, update: (near: boolean) => void) {
  const connection = (navigator as Navigator & {connection?: {saveData?: boolean}}).connection
  if (connection?.saveData) return
  preloadObserver ??= new IntersectionObserver(entries => {
    for (const entry of entries) nearbyVideos.get(entry.target as HTMLVideoElement)?.(entry.isIntersecting)
  }, {rootMargin: '640px 0px'})
  nearbyVideos.set(video, update)
  preloadObserver.observe(video)
  return () => { preloadObserver?.unobserve(video); nearbyVideos.delete(video) }
}

function park(element: HTMLVideoElement, release: () => void) {
  parked.delete(element)
  parked.set(element, release)
  if (parked.size <= parkedLimit) return
  const oldest = parked.keys().next().value!
  const evict = parked.get(oldest)!
  parked.delete(oldest)
  evict()
}

function observeVideo(video: HTMLVideoElement, update: (visible: boolean) => void) {
  observer ??= new IntersectionObserver(entries => {
    for (const entry of entries) listeners.get(entry.target as HTMLVideoElement)?.(
      entry.isIntersecting && entry.intersectionRatio >= .5,
    )
  }, {threshold: .5})
  listeners.set(video, update)
  observer.observe(video)
  return () => { observer?.unobserve(video); listeners.delete(video) }
}

const feedPaused = createContext(false)
export const PausePostFeed = feedPaused.Provider

export function postCoverUrl(post: string, version?: string | null, attachment?: string) {
  return '/api/user/posts/' + post + '/image?thumbnail=true' +
    (attachment ? '&attachment=' + attachment : '') + (version ? '&v=' + version : '')
}

export function FeedVideo({autoplay = false, src, label, poster, inViewer, closing}: {
  autoplay?: boolean; src: string; label: string; poster?: string; inViewer?: boolean; closing?: boolean
}) {
  const paused = useContext(feedPaused)
  const blocked = inViewer ? !!closing : paused
  const player = useRef<HTMLVideoElement>(null)
  const [playing, setPlaying] = useState(false)
  const [muted, setMuted] = useState(false)
  return <div onPlayCapture={() => setPlaying(true)} onPauseCapture={() => setPlaying(false)}
    onEndedCapture={() => setPlaying(false)} onVolumeChangeCapture={() => setMuted(!!player.current?.muted)}>
    {poster ? <div className="post-video-cover">
      <img src={poster} alt="" loading="lazy" decoding="async"/>
      <PostVideo src={src} label={label} autoplay={autoplay} blocked={blocked} playerRef={player} showCover/>
    </div> : <PostVideo autoplay={autoplay} src={src} label={label} blocked={blocked} playerRef={player}/>}
    <div className="post-feed-playback">
      <button type="button" className="button small" aria-label={playing ? 'Pause video' : 'Play video'} onClick={() => {
        const video = player.current
        if (video?.paused) void video.play().catch(() => {})
        else video?.pause()
      }}>{playing ? <Pause size={16}/> : <Play size={16}/>}</button>
      <button type="button" className="button small" aria-label={muted ? 'Unmute video' : 'Mute video'} onClick={() => {
        if (player.current) player.current.muted = !player.current.muted
      }}>{muted ? <VolumeX size={16}/> : <Volume2 size={16}/>}</button>
    </div>
  </div>
}

const PostVideo = memo(function PostVideo({autoplay = false, src, label, focused = false, active = true, warming = false, blocked = false, muted = false, onMute, playerRef, showCover}: {
  autoplay?: boolean; src: string; label: string; focused?: boolean; active?: boolean; warming?: boolean; blocked?: boolean; muted?: boolean; onMute?: (value: boolean) => void
  playerRef?: React.RefObject<HTMLVideoElement | null>
  showCover?: boolean
}) {
  const localPlayer = useRef<HTMLVideoElement>(null)
  const video = playerRef ?? localPlayer
  const [ready, setReady] = useState(focused)
  const [started,setStarted] = useState(false)
  const feedWasBlocked = useRef(blocked)
  const visibility = useRef({inView: focused, blocked: blocked || !active, resume: false, wasMuted: muted})
  const sync = useCallback(() => {
    const element = video.current
    if (!element) return
    const state = visibility.current
    if (state.blocked || !state.inView || document.hidden) {
      if (!element.paused && !element.ended) {
        state.resume = true
        state.wasMuted = element.muted
        if (!focused) element.muted = true
      }
      element.pause()
    } else if (state.resume && element.readyState >= 2) {
      element.muted = state.wasMuted
      state.resume = false
      void element.play().catch(() => { state.resume = true })
    }
  }, [focused, video])
  useEffect(() => {
    const state = visibility.current
    const resumingFeed = !focused && feedWasBlocked.current && !blocked
    feedWasBlocked.current = blocked
    state.blocked = blocked || !active
    if (!resumingFeed || !state.inView || !state.resume) {
      sync()
      return
    }
    // Give the browser a paint after the dialog unmounts before decoding the feed again.
    let second = 0
    const first = requestAnimationFrame(() => { second = requestAnimationFrame(sync) })
    return () => {
      cancelAnimationFrame(first)
      cancelAnimationFrame(second)
    }
  }, [active, blocked, focused, sync])
  useEffect(() => {
    if (!focused || !active || document.hidden || visibility.current.blocked || !video.current?.paused) return
    const element = video.current!
    let canceled = false
    void element.play().catch(error => {
      if (canceled || error.name !== 'NotAllowedError' || document.hidden || visibility.current.blocked) return
      element.muted = true
      void element.play().catch(() => {})
    })
    return () => { canceled = true }
  }, [focused, active, video])
  useEffect(() => {
    const element = video.current!
    let position = 0
    function restore() { if (position && Number.isFinite(element.duration)) element.currentTime = Math.min(position,element.duration) }
    element.addEventListener('loadedmetadata',restore)
    function startVisible() {
      if (!autoplay || focused || !element.paused || !visibility.current.inView || visibility.current.blocked || document.hidden) return
      void element.play().catch(error => {
        if (error.name !== 'NotAllowedError' || !visibility.current.inView || visibility.current.blocked || document.hidden) return
        element.muted = true
        void element.play().catch(() => {})
      })
    }
    function exclusive() {
      if (!focused) {
        if (activeFeed !== element) activeFeed?.pause()
        activeFeed = element
      }
      sync()
    }
    element.addEventListener('loadedmetadata',startVisible)
    let nearby = false
    function retainRecentlyViewed() {
      if (nearby || visibility.current.inView || !element.hasAttribute('src')) return
      park(element, () => {
        position = element.currentTime
        setReady(false)
      })
    }
    const stopPreloading = focused ? undefined : observeNearby(element, near => {
      nearby = near
      if (near && !visibility.current.blocked && !document.hidden) {
        parked.delete(element)
        setReady(true)
      } else retainRecentlyViewed()
    })
    const unobserve = focused ? undefined : observeVideo(element, visible => {
      visibility.current.inView = visible
      if (visible) {
        parked.delete(element)
        setReady(true)
        if (element.readyState >= 1) startVisible()
      } else retainRecentlyViewed()
      sync()
    })
    element.addEventListener('play', exclusive)
    document.addEventListener('visibilitychange', sync)
    return () => {
      parked.delete(element)
      element.removeEventListener('loadedmetadata',restore)
      stopPreloading?.()
      unobserve?.()
      element.pause()
      element.removeEventListener('play', exclusive)
      element.removeEventListener('loadedmetadata',startVisible)
      if (activeFeed === element) activeFeed = undefined
      document.removeEventListener('visibilitychange', sync)
    }
  }, [autoplay, focused, sync, video])
  return <video ref={video} className="feed-video" data-covered={showCover && (!started || !ready) || undefined}
    aria-label={label} src={ready ? src : undefined} onPlaying={showCover ? () => setStarted(true) : undefined}
    onLoadedData={sync} preload={(focused ? active || warming : ready) ? 'auto' : 'metadata'} muted={muted} onVolumeChange={active && onMute ? e => onMute(e.currentTarget.muted) : undefined} playsInline
    controlsList="nodownload nofullscreen noremoteplayback" disablePictureInPicture disableRemotePlayback
    onContextMenu={event => event.preventDefault()}/>
})

export default PostVideo
