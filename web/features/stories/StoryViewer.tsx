import {canBufferStory, storyMediaUrl, useStorySource, warmStory} from './useStorySource'
import { feedCache } from '../../utils/feedCache'
import { useAdjacentMedia } from '../../utils/useAdjacentMedia'
import Audience, {useAudience} from './StoryAudience'
import { useEffect, useRef, useState, type RefObject } from 'react'
import { Ellipsis, Eye, Share2, Heart, Trash2, Volume2, VolumeX } from 'lucide-react'
import { api, message, type Story } from '../../utils/api'
import { Button, Notice } from '../../components/ui/ui'
import MediaDialog, { useMediaDismiss } from '../../components/ui/MediaDialog'

function matchStoryFrame(frame: HTMLDivElement, media: HTMLImageElement | HTMLVideoElement) {
  const sample = document.createElement('canvas')
  sample.width = 24
  sample.height = 48
  const context = sample.getContext('2d', {alpha: false})
  if (!context) return
  const width = media instanceof HTMLVideoElement ? media.videoWidth : media.naturalWidth
  const height = media instanceof HTMLVideoElement ? media.videoHeight : media.naturalHeight
  if (!width || !height) return

  try {
    context.fillStyle = '#141519'
    context.fillRect(0, 0, sample.width, sample.height)
    context.drawImage(media, 0, 0, sample.width, sample.height)
    const {data} = context.getImageData(0, 0, sample.width, sample.height)
    const rowBytes = sample.width * 4
    function whiteBand(fromBottom: boolean) {
      for (let row = 0; row < 17; row++) {
        const offset = (fromBottom ? sample.height - row - 1 : row) * rowBytes
        let bright = 0
        for (let i = offset; i < offset + rowBytes; i += 4) {
          const low = Math.min(data[i], data[i + 1], data[i + 2])
          const high = Math.max(data[i], data[i + 1], data[i + 2])
          if (low >= 236 && high - low <= 10) bright++
        }
        if (bright < sample.width - 1) return row
      }
      return 0
    }
    const topBand = whiteBand(false)
    const bottomBand = whiteBand(true)
    // Match only clear, near-symmetric white bars. Preserve the whole frame otherwise.
    const hasMatte = topBand >= 3 && bottomBand >= 3 && Math.abs(topBand - bottomBand) <= 2
    function edgeColor(row: number) {
      const rgb = [0, 0, 0]
      for (let i = row * rowBytes; i < (row + 2) * rowBytes; i += 4) {
        rgb[0] += data[i]
        rgb[1] += data[i + 1]
        rgb[2] += data[i + 2]
      }
      return 'rgb(' + rgb.map(channel => Math.round(channel / (sample.width * 2) * .84)).join(' ') + ')'
    }
    frame.style.setProperty('--story-top', edgeColor(hasMatte ? topBand : 0))
    frame.style.setProperty('--story-bottom', edgeColor(sample.height - 2 - (hasMatte ? bottomBand : 0)))
    if (hasMatte) {
      frame.style.setProperty('--story-aspect-height', String(height / width))
      frame.style.setProperty('--story-top-visible', String(.5 - topBand / sample.height))
      frame.style.setProperty('--story-bottom-visible', String(.5 - bottomBand / sample.height))
      frame.dataset.cropped = 'true'
    }
    frame.dataset.tinted = 'true'
  } catch {
    // Keep the neutral frame when the media cannot be sampled.
  }
}

export type StoryBackground = 'auto' | 'pure-white'

type StoryViewerProps = {
  events: EventTarget
  background: StoryBackground
  story: Story; own: boolean; close: () => void; remove: () => Promise<void>;
  previous: boolean; next: boolean; position: number; count: number; move: (delta: number) => void;
  reply: () => void; focus: (opened: boolean) => void
  nextStory?: Story
}

export default function StoryViewer({close, reply, focus, ...panel}: StoryViewerProps) {
  const {story, own, move} = panel
  const [held, setHeld] = useState(false)
  const [muted, setMuted] = useState(false)
  const player = useRef<HTMLVideoElement>(null)
  const [optionsFor, setOptionsFor] = useState<string>()
  const actions = own && optionsFor === story.id
  const audience = useAudience(story,panel.events,own)
  const [audienceFor, setAudienceFor] = useState('')
  const [burst, setBurst] = useState(0)
  const [shareNotice, setShareNotice] = useState('')
  const pendingTap = useRef<number>(undefined)
  useEffect(() => { setShareNotice(''); return () => { clearTimeout(pendingTap.current); pendingTap.current = undefined } }, [story.id])
  function tap(direction:number) {
    if (own) { step(direction); return }
    if (pendingTap.current !== undefined) {
      clearTimeout(pendingTap.current)
      pendingTap.current = undefined
      setBurst(n => n+1)
    } else pendingTap.current = window.setTimeout(() => { pendingTap.current = undefined; step(direction) },240)
  }
  function step(delta: number) {
    clearTimeout(pendingTap.current); pendingTap.current = undefined
    setAudienceFor(''); setBurst(0)
    setOptionsFor(undefined)
    move(delta)
  }
  const [largerType, setLargerType] = useState(() => localStorage.getItem('vesper.story-type') === 'large')
  const replyOnClose = useRef(false)
  const {closing, dismiss} = useMediaDismiss(() => { if (replyOnClose.current) reply(); else close() })

  return <MediaDialog className="story-dialog" title={story.name + '’s story'} description="Story viewer"
    closing={closing} dismiss={dismiss} focus={focus} scale={largerType} hold={setHeld} swipe={step} tap={tap} swipeUp={own ? () => setAudienceFor(story.id) : undefined}
    controls={<>
      {story.mime.startsWith('video/') && <button className="media-tool" type="button"
        aria-label={muted ? 'Unmute story' : 'Mute story'} onClick={() => {
          const media = player.current
          if (media) {
            media.muted = !muted
            if (muted && media.paused && !held && !actions && !closing) void media.play().catch(() => {})
          }
          setMuted(!muted)
        }}>{muted ? <VolumeX size={17}/> : <Volume2 size={17}/>}</button>}
      <button className="media-tool" type="button" aria-label="Larger story text" aria-pressed={largerType} onClick={() => {
        localStorage.setItem('vesper.story-type', largerType ? 'normal' : 'large')
        setLargerType(!largerType)
      }}>Aa</button>
      <button className="media-tool" aria-label="Share story" onClick={async () => {
        const url = location.origin + '/?story=' + story.id
        try {
          if (navigator.share) await navigator.share({title:'Vesper Story',url})
          else { await navigator.clipboard.writeText(url); setShareNotice('Link copied') }
        } catch (e) { if (!(e instanceof DOMException && e.name === 'AbortError')) setShareNotice('Could not share this Story') }
      }}><Share2 size={16}/></button>
      {own && <button className="media-tool" aria-label="Story viewers and likes" onClick={() => setAudienceFor(story.id)}><Eye size={16}/>{audience.page?.views ?? "–"}</button>}
      {own && <button className="media-tool" type="button" aria-label="Story options" aria-expanded={actions}
        onClick={() => setOptionsFor(actions ? undefined : story.id)}><Ellipsis size={18}/></button>}
    </>}>
    {shareNotice && <small role="status">{shareNotice}</small>}
    {audienceFor === story.id && <Audience first={audience} story={story} events={panel.events} close={() => setAudienceFor('')}/>}
    <StoryPanel burst={burst} key={story.id} {...panel} move={step} actions={actions} closeOptions={() => setOptionsFor(undefined)}
      close={close} held={held || audienceFor === story.id} closing={closing} dismiss={dismiss} player={player} muted={muted} mute={() => setMuted(true)}
      reply={() => { replyOnClose.current = true; dismiss() }}/>
  </MediaDialog>
}

function StoryPanel({events, burst, background, story, own, remove, position, count, previous, next, move, reply,
  close, actions, closeOptions, held, closing, dismiss, player, muted, mute, nextStory}: Omit<StoryViewerProps, 'focus'> & {
  burst:number; actions: boolean; closeOptions: () => void; held: boolean; closing: boolean; dismiss: () => void
  player: RefObject<HTMLVideoElement | null>; muted: boolean; mute: () => void
}) {
  const [liked, setLiked] = useState<boolean>()
  const likePath = 'user/stories/' + story.id + '/like'
  const writing = useRef(false)
  useEffect(() => {
    if (own) return
    const controller = new AbortController()
    let sequence = 0
    function refresh() {
      const ticket = ++sequence
      feedCache(events).read<{liked:boolean}>(likePath,controller.signal,Date.parse(story.expiresAt))
        .then(result => { if (!writing.current && !controller.signal.aborted && ticket===sequence) setLiked(result.liked) })
        .catch(e => { if (!controller.signal.aborted && e.name !== 'AbortError') setError(message(e)) })
    }
    setLiked(feedCache(events).peek<{liked:boolean}>(likePath)?.liked)
    refresh()
    const reconnect = (e:Event) => { if ((e as CustomEvent).detail === null) refresh() }
    events.addEventListener('story-activity',refresh)
    events.addEventListener('live',reconnect)
    return () => { controller.abort(); events.removeEventListener('story-activity',refresh); events.removeEventListener('live',reconnect) }
  }, [own,likePath,events,story.expiresAt])
  async function changeLike(value:boolean) {
    if (own || writing.current || liked === value) return
    writing.current = true
    setLiked(value)
    try { await api(likePath,'PUT',{liked:value}); feedCache(events).invalidate(likePath) }
    catch(e) { setLiked(liked); setError(message(e)) }
    finally { writing.current = false }
  }
  useEffect(() => { if (burst) void changeLike(true) },[burst])
  const [error, setError] = useState('')
  const [confirm, setConfirm] = useState(false)
  const [busy, setBusy] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const [playing, setPlaying] = useState(false)
  const [keyboardHeld, setKeyboardHeld] = useState(false)
  const [visible, setVisible] = useState(() => !document.hidden)
  const recorded = useRef(false)
  useEffect(() => {
    if (recorded.current || own || !visible || !loaded || closing || (story.mime.startsWith('video/') && !playing)) return
    const controller = new AbortController()
    void api('user/stories/'+story.id+'/view','PUT',undefined,controller.signal).then(() => { recorded.current = true }).catch(() => {})
    return () => controller.abort()
  },[story.id,own,visible,loaded,closing,playing,story.mime])
  const frame = useRef<HTMLDivElement>(null)
  const video = story.mime.startsWith('video/')
  const configured = (story.viewingSeconds ?? (video ? 60 : 10))*1000
  const [total,setTotal] = useState(configured)
  const remaining = useRef(configured)
  const advanced = useRef(false)
  const progress = useRef<HTMLDivElement>(null)
  const fill = useRef<HTMLElement>(null)
  const resume = useRef(false)
  const advance = useRef(() => {})
  advance.current = () => {
    if (advanced.current) return
    advanced.current = true
    if (next) move(1)
    else dismiss()
  }
  const suspended = held || keyboardHeld || !visible || actions || confirm || !!error || closing
  const onClose = useRef(close)
  onClose.current = close

  useEffect(() => {
    if (!actions) setConfirm(false)
  }, [actions])

  useEffect(() => {
    const update = () => setVisible(!document.hidden)
    document.addEventListener('visibilitychange', update)
    return () => document.removeEventListener('visibilitychange', update)
  }, [])
  useEffect(() => {
    const element = player.current
    if (!element) return
    if (suspended) {
      if (!element.paused) resume.current = true
      element.pause()
    } else if (resume.current) {
      resume.current = false
      void element.play().catch(() => {})
    }
  }, [suspended, player])
  useEffect(() => {
    if (!loaded || suspended || (video && !playing)) return
    const start = performance.now()
    const budget = remaining.current
    const track = progress.current
    const bar = fill.current
    const animation = matchMedia('(prefers-reduced-motion: reduce)').matches ? undefined : bar?.animate(
      [{transform: 'scaleX(' + (1 - budget / total) + ')'}, {transform: 'scaleX(1)'}],
      {duration: budget, fill: 'forwards'},
    )
    function announce() {
      const left = Math.max(0, budget - (performance.now() - start))
      track?.setAttribute('aria-valuenow', String(Math.floor((total - left) / 100) * 100))
      if (!animation && bar) bar.style.transform = 'scaleX(' + (1 - left / total) + ')'
      return left
    }
    const updates = setInterval(announce, 200)
    const expiry = setTimeout(() => advance.current(), budget)
    return () => {
      clearInterval(updates)
      clearTimeout(expiry)
      remaining.current = announce()
      animation?.cancel()
      if (bar) bar.style.transform = 'scaleX(' + (1 - remaining.current / total) + ')'
    }
  }, [loaded, suspended, playing, video, dismiss,total])
  const source = useStorySource(events,story)

  const warmNext = loaded && visible && !closing
  useEffect(() => {
    if (warmNext && nextStory && canBufferStory(nextStory)) warmStory(events, nextStory)
  }, [events, nextStory, warmNext])
  useAdjacentMedia(nextStory && !canBufferStory(nextStory) ? storyMediaUrl(nextStory) : undefined,
    !!nextStory?.mime.startsWith('video/'), warmNext)

  const [showLoading, setShowLoading] = useState(false)
  useEffect(() => {
    if (loaded || error) return
    const timer = window.setTimeout(() => setShowLoading(true), 350)
    return () => clearTimeout(timer)
  }, [loaded, error])

  useEffect(() => {
    const timer = setTimeout(() => onClose.current(), Math.max(0, Date.parse(story.expiresAt) - Date.now()))
    return () => clearTimeout(timer)
  }, [story.expiresAt])

  async function destroy() {
    setBusy(true)
    try { await remove(); dismiss() }
    catch (error) { setError(message(error)); setBusy(false) }
  }

  function mediaLoaded(media: HTMLImageElement | HTMLVideoElement) {
    if (frame.current && !frame.current.dataset.tinted) matchStoryFrame(frame.current, media)
    setLoaded(true)
  }

  return <div className="story-viewer">
    <div className="story-segments">
    {Array.from({length: count}, (_, i) => i === position ? <div key={i} ref={progress} className="story-progress" role="progressbar" aria-label="Story viewing time" aria-valuemin={0} aria-valuemax={total} aria-valuenow={0}>
      <i ref={fill} style={{transform: 'scaleX(0)'}}/>
    </div> : <div key={i} className="story-progress" aria-hidden="true"><i style={{transform: i < position ? 'scaleX(1)' : 'scaleX(0)'}}/></div>)}
    </div>
    <Notice>{error}</Notice>
    <div ref={frame} className="story-frame" data-background={background} data-media-gesture="story" tabIndex={0} role="group" aria-label="Story media. Hold Space to pause, use arrow keys to switch."
      onKeyDown={event => {
        if (event.target !== event.currentTarget) return
        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
          event.preventDefault()
          if (!event.repeat) move(event.key === 'ArrowLeft' ? -1 : 1)
        } else if (event.key === ' ') {
          event.preventDefault()
          setKeyboardHeld(true)
        }
      }}
      onKeyUp={event => { if (event.key === ' ') setKeyboardHeld(false) }}
      onBlur={() => setKeyboardHeld(false)}>{!loaded && !error && showLoading && <span role="status" className="story-loading">Loading story…</span>}
      {!error && source && (video ?
      <video ref={player} className="story-media" data-ready={loaded} autoPlay muted={muted} playsInline disablePictureInPicture
        onLoadedMetadata={event => {
          if (loaded) return
          const length = event.currentTarget.duration
          const budget = Number.isFinite(length) && length>0 ? Math.min(configured,Math.round(length*1000)) : configured
          remaining.current = Math.max(1,budget)
          setTotal(remaining.current)
        }}
        onEnded={() => {setPlaying(false);advance.current()}}
        preload="auto" onContextMenu={event => event.preventDefault()} onLoadedData={event => mediaLoaded(event.currentTarget)}
        onCanPlay={event => {
          const media = event.currentTarget
          if (!suspended && !muted && media.paused) void media.play().catch(error => {
            if (error.name !== 'NotAllowedError' || player.current !== media) return
            media.muted = true
            mute()
            if (visible) void media.play().catch(() => {})
          })
        }}
        onPlay={event => {
          if (!suspended) return
          resume.current = true
          event.currentTarget.pause()
        }}
        onPlaying={event => {
          if (!loaded || !frame.current?.dataset.tinted) mediaLoaded(event.currentTarget)
          setPlaying(true)
        }} onPause={() => setPlaying(false)} onWaiting={() => setPlaying(false)}
        src={source} onError={() => setError('Story media is no longer available.')}/> :
      <img className="story-media" data-ready={loaded} draggable={false} alt={'Story shared by ' + story.name} onLoad={event => mediaLoaded(event.currentTarget)} src={source} onError={() => setError('Story media is no longer available.')}/>)}
      {previous && <button className="story-previous" type="button" aria-label="Previous story" onClick={() => move(-1)}/>}
      {next && <button className="story-next" type="button" aria-label="Next story" onClick={() => move(1)}/>}
      {burst > 0 && <Heart key={burst} aria-hidden="true" className="reel-heart story-burst"/>}
      {!own && <div className="story-reply-bar">
        <button type="button" className="story-heart" aria-label="Like story" disabled={busy || liked === undefined} aria-pressed={!!liked} onClick={() => void changeLike(!liked)}>
          <Heart size={21} strokeWidth={1.7} fill={liked ? 'currentColor' : 'none'} aria-hidden="true"/>
        </button>
        <Button onClick={reply}>Send Private Reply</Button>
      </div>}
    </div>
    {story.sharedPost && <a className="story-original-post button" href={'/?post='+story.sharedPost}>View post</a>}
    {actions && <div className="story-action-panel">
      {confirm && <p>Delete this story for everyone?</p>}
      <div className="story-option-actions">
        {confirm ? <><Button variant="ghost" disabled={busy} onClick={() => { setConfirm(false); closeOptions() }}>Keep story</Button>
          <Button variant="danger" disabled={busy} onClick={destroy}>Delete story</Button></>
          : <Button size="small" variant="ghost" onClick={() => setConfirm(true)}><Trash2 size={14}/>Delete story</Button>}
      </div>
    </div>}
  </div>
}
