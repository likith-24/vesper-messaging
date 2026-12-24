import { lazy, memo, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Clock, Images, Plus, Video, X } from 'lucide-react'
import { api, message, mib, upload, type Account, type Story, type Ticket } from '../../utils/api'
import { checksum } from '../../crypto/device'
import { Avatar, Button, Notice } from '../../components/ui/ui'
import { isTestFixture } from '../../utils/test-fixtures'

import { warmStory } from './useStorySource'

const loadStoryViewer = () => import('./StoryViewer')
const loadStoryComposer = () => import('./StoryComposer')
const StoryViewer = lazy(loadStoryViewer)
const StoryComposer = lazy(loadStoryComposer)
import type { StoryBackground } from './StoryViewer'
import type { StoryEdit } from './StoryComposer'
type Post = {file: File; phase: string; value?: number; error?: string; failed?: boolean; edit: StoryEdit}

function FeaturedStory({story, own, open, reply}: {story: Story; own: boolean; open: () => void; reply: () => void}) {
  const video = useRef<HTMLVideoElement>(null)
  const press = useRef<{id: number; x: number; y: number; timer: number}>(null)
  const held = useRef(false)
  const [previewing, setPreviewing] = useState(false)

  const stop = useCallback(() => {
    clearTimeout(press.current?.timer)
    press.current = null
    video.current?.pause()
    setPreviewing(false)
  }, [])
  useEffect(() => {
    const pauseWhenHidden = () => { if (document.hidden) stop() }
    document.addEventListener('visibilitychange', pauseWhenHidden)
    return () => {
      clearTimeout(press.current?.timer)
      document.removeEventListener('visibilitychange', pauseWhenHidden)
    }
  }, [stop])

  return <div className="featured-story">
    <button className="featured-open" aria-label={'Open story by ' + story.name} data-previewing={previewing}
      onPointerEnter={event => {
        if (event.pointerType === 'mouse' && !document.hidden && matchMedia('(hover: hover) and (prefers-reduced-motion: no-preference)').matches) {
          void video.current?.play().catch(() => {})
        }
      }}
      onPointerDown={event => {
        if (!event.isPrimary || event.button !== 0) return
        held.current = false
        const timer = window.setTimeout(() => {
          held.current = true
          setPreviewing(true)
          void video.current?.play().catch(() => {})
        }, 260)
        press.current = {id: event.pointerId, x: event.clientX, y: event.clientY, timer}
      }}
      onPointerMove={event => {
        const start = press.current
        if (start?.id === event.pointerId && Math.hypot(event.clientX - start.x, event.clientY - start.y) > 12) stop()
      }}
      onPointerUp={event => { if (press.current?.id === event.pointerId) stop() }}
      onPointerCancel={stop}
      onPointerLeave={stop}
      onContextMenu={event => { if (press.current || held.current) event.preventDefault() }}
      onClick={event => {
        if (event.detail && held.current) { held.current = false; return }
        stop()
        open()
      }}>
      {story.mime.startsWith('image/') ? <img loading="lazy" alt="" draggable={false} src={'/api/user/stories/' + story.id + '/media'}/>
        : <video ref={video} muted loop playsInline preload="metadata" src={'/api/user/stories/' + story.id + '/media#t=0.1'}/>}
    </button>
    <div className="featured-caption"><strong>{story.name}</strong><p>Featured story</p>
      {!own && <Button onClick={reply}>Reply Privately</Button>}
    </div>
  </div>
}

export default memo(function Stories({events,self, limit, dm, active, showTestData, focus, target, background}: {
  events: EventTarget; background: StoryBackground; self: Account; limit: number; target?: {id: string}; dm: (account: Account, storyId: string) => void; active: boolean; showTestData: boolean; focus: (opened: boolean) => void
}) {
  const [feed, setStories] = useState<Story[]>([])
  const stories = useMemo(() => feed.filter(story => story.id === target?.id || showTestData || story.author === self.id || !isTestFixture(story)), [feed, self.id, showTestData, target?.id])
  const groups = useMemo(() => {
    const authors = new Map<string, Story[]>()
    for (const story of stories) {
      const group = authors.get(story.author)
      if (group) group.push(story)
      else authors.set(story.author, [story])
    }
    return Array.from(authors.values(), group => group.reverse())
  }, [stories])
  const sequence = useMemo(() => groups.flat(), [groups])
  const [selectedId, setSelected] = useState<string>()
  const index = sequence.findIndex(s => s.id === selectedId)
  const selected = sequence[index]
  const group = selected && groups.find(items => items[0].author === selected.author)!

  const [post, setPost] = useState<Post>()
  const [draft, setDraft] = useState<File>()
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const controller = useRef<AbortController | null>(null)
  const input = useRef<HTMLInputElement>(null)
  const ownStory = groups.find(([story]) => story.author === self.id)?.[0]
  const featured = stories[0]
  const nextStory = index >= 0 ? sequence[index + 1] : undefined
  useEffect(() => {
    if (active || selected) void loadStoryViewer().catch(() => {})
  }, [active, selected?.id])
  const cache = useRef<{at: number; items: Story[]; request?: Promise<Story[]>; controller?: AbortController}>({at: 0, items: []})
  const refresh = useCallback((force = false) => {
    const current = cache.current
    if (!force && current.request) return current.request
    if (!force && Date.now() - current.at < 15_000) return Promise.resolve(current.items)
    current.controller?.abort()
    const controller = new AbortController()
    current.controller = controller
    current.request = api<Story[]>('user/stories', 'GET', undefined, controller.signal).then(items => {
      if (controller.signal.aborted) return []
      current.at = Date.now()
      current.items = items
      setStories(items)
      setError('')
      return items
    }).catch(error => {
      if (controller.signal.aborted && current.controller !== controller && current.request) return current.request
      if (!controller.signal.aborted) { setError(message(error)); setSelected(undefined) }
      return []
    }).finally(() => {
      if (current.controller !== controller) return
      current.request = undefined
      current.controller = undefined
      if (!controller.signal.aborted) setLoading(false)
    })
    return current.request
  }, [])
  useEffect(() => {
    const invalidate = () => { void refresh(true) }
    const reconnect = (e: Event) => { if ((e as CustomEvent).detail === null) invalidate() }
    events.addEventListener('live',reconnect)
    events.addEventListener('stories',invalidate)
    events.addEventListener('privacy',invalidate)
    return () => { events.removeEventListener('privacy',invalidate); events.removeEventListener('stories',invalidate); events.removeEventListener('live',reconnect) }
  }, [events,refresh])
  useEffect(() => { if (active) void refresh() }, [active, refresh])

  useEffect(() => {
    void refresh()
    const refreshVisible = () => { if (!document.hidden) void refresh() }
    const poll = setInterval(refreshVisible, 15_000)
    document.addEventListener('visibilitychange', refreshVisible)
    const current = cache.current
    return () => {
      clearInterval(poll)
      document.removeEventListener('visibilitychange', refreshVisible)
      current.controller?.abort()
      current.request = undefined
      controller.current?.abort()
    }
  }, [refresh])

  useEffect(() => {
    if (!feed.length) return
    const expires = feed.reduce((earliest, story) => Math.min(earliest, Date.parse(story.expiresAt)), Infinity)
    const timer = setTimeout(() => {
      const current = cache.current
      current.items = current.items.filter(story => Date.parse(story.expiresAt) > Date.now())
      setStories(current.items)
    }, Math.max(0, expires - Date.now()))
    return () => clearTimeout(timer)
  }, [feed])

  useEffect(() => {
    if (!target) return
    let stale = false
    async function openTarget(id: string) {
      const cached = Date.now() - cache.current.at < 15_000
      let items = await refresh()
      if (stale) return
      if (cached && !items.some(story => story.id === id)) items = await refresh(true)
      if (stale) return
      if (items.some(story => story.id === id)) setSelected(id)
      else setError('Story unavailable.')
    }
    void openTarget(target.id)
    return () => { stale = true }
  }, [target, refresh])

  function openPicker() {
    void loadStoryComposer().catch(() => {})
    input.current?.click()
  }

  const sharedPost = useRef<string | undefined>(undefined)
  useEffect(() => {
    const share = (event: Event) => {
      const {id,file} = (event as CustomEvent<{id:string;file:File}>).detail
      sharedPost.current = id
      setDraft(file)
    }
    events.addEventListener('story-draft',share)
    return () => events.removeEventListener('story-draft',share)
  },[events])

  function choose(file: File) {
    const cap = Math.min(limit,32*1024*1024)
    if (file.size > cap || !file.size) { setError('Choose media up to ' + mib(cap) + '.'); return }
    if (!['image/png', 'image/jpeg', 'image/webp', 'video/mp4', 'video/webm'].includes(file.type)) {
      setError('Choose a JPEG, PNG, WebP, MP4, or WebM.')
      return
    }
    setError('')
    sharedPost.current = undefined
    setDraft(file)
  }

  async function publish(file: File, edit: StoryEdit) {
    if (controller.current) return
    const running = new AbortController()
    controller.current = running
    const {signal} = running
    setError('')
    setDraft(undefined)
    setPost({file, phase: 'Preparing',edit})
    try {
      const digest = await checksum(file, signal)
      const ticket = await api<Ticket>('user/stories/uploads', 'POST', {size: file.size, checksum: digest,...edit}, signal)
      setPost({file, phase: 'Uploading', value: 0,edit})
      let lastUpdate = 0
      await upload(ticket, file, value => {
        if (value===1 || performance.now()-lastUpdate>100) {
          lastUpdate = performance.now()
          setPost({file, phase:'Uploading', value,edit})
        }
      }, signal)
      setPost({file, phase: 'Publishing',edit})
      await api('user/uploads/' + ticket.id + '/finish', 'POST',undefined,signal)
      setPost(undefined)
      await refresh(true)
    } catch (error) {
      setPost({file, phase: signal.aborted ? 'Canceled' : 'Failed', error: signal.aborted ? undefined : message(error), failed: true,edit})
    } finally { controller.current = null }
  }

  async function remove(story: Story) {
    await api('user/stories/' + story.id, 'DELETE')
    cache.current.items = cache.current.items.filter(item => item.id !== story.id)
    setStories(cache.current.items)
    void refresh(true)
  }

  return <section className="panel stories-panel">
    <div className="stories-header"><h2>Stories</h2><p className="muted"><Clock size={14}/> 24h Updates</p>
      <input type="file" hidden ref={input} aria-label="Choose Story media" accept="image/png,image/jpeg,image/webp,video/mp4,video/webm" onChange={event => {
        const file = event.target.files?.[0]
        if (file) choose(file)
        event.target.value = ''
      }}/>
    </div>
    {draft && <Suspense fallback={null}><StoryComposer file={draft} close={() => setDraft(undefined)}
      publish={edit => { void publish(draft,{...edit,sharedPost:sharedPost.current}) }}/></Suspense>}
    <Notice>{error}</Notice>
    {post && <div className="story-upload"><div><strong>{post.file.name}</strong><p role="status" className="muted">{post.phase}</p>
      {post.value !== undefined && <progress aria-label="Story upload progress" max={1} value={post.value}/>}<Notice>{post.error}</Notice></div>
      {post.failed ? <Button variant="outline" size="small" onClick={() => publish(post.file,post.edit)}>Retry</Button>
        : post.phase !== 'Publishing' && <Button variant="ghost" size="small" onClick={() => controller.current?.abort()}><X size={15}/> Cancel</Button>}
    </div>}
    <div className="story-grid">
      <div className="own-story">
        <button className="story-card" disabled={!ownStory && !!post && !post.failed}
          onPointerDown={() => { if (ownStory) warmStory(events, ownStory) }}
          onClick={() => ownStory ? setSelected(ownStory.id) : openPicker()}>
          <span className="story-author"><span className={ownStory ? 'story-starlight-ring' : 'story-starlight-ring-idle'}>
            <Avatar name={self.name} src={self.avatar} size="small-avatar"/>
          </span><strong>Your Story</strong></span>
        </button>
        <button type="button" className="story-add" aria-label="Add Story" disabled={!!post && !post.failed}
          onClick={openPicker}><Plus size={14}/></button>
      </div>
      {groups.filter(([story]) => story.author !== self.id).map(([story]) => <button key={story.author} className="story-card" onPointerDown={() => warmStory(events, story)} onClick={() => setSelected(story.id)}>
        <span className="story-author"><span className="story-starlight-ring">
          {story.mime.startsWith('image/') ? <img className="story-avatar-photo" loading="lazy" alt="" src={'/api/user/stories/' + story.id + '/media'}/> : <Avatar name={story.name} src={story.avatar} size="small-avatar"/>}
        </span><span><strong>{story.name}</strong><small>{story.author === self.id ? 'Your story' : '@' + story.handle}</small></span></span>
      </button>)}
    </div>
    {loading && <p className="muted" role="status">Loading Stories…</p>}
    {!loading && !stories.length && <div className="stories-empty"><span className="empty-icon"><Images size={28}/></span><h2>No active stories</h2></div>}
    {featured && <FeaturedStory key={featured.id} story={featured} own={featured.author === self.id}
      open={() => setSelected(featured.id)} reply={() => dm({id: featured.author, name: featured.name, handle: featured.handle, avatar: featured.avatar}, featured.id)}/>}
    {selected && <Suspense fallback={<p className="muted" role="status">Opening Story…</p>}>
      <StoryViewer events={events} background={background} story={selected} own={selected.author === self.id} close={() => setSelected(undefined)} remove={() => remove(selected)} focus={focus}
        position={group.findIndex(item => item.id === selected.id)} count={group.length}
        previous={index > 0} next={index + 1 < sequence.length}
        nextStory={nextStory}
        move={delta => { const item = sequence[index + delta]; if (item) setSelected(item.id) }}
        reply={() => { setSelected(undefined); dm({id: selected.author, name: selected.name, handle: selected.handle, avatar: selected.avatar}, selected.id) }}/>
    </Suspense>}
  </section>
})
