import { feedCache } from '../../utils/feedCache'
import { lazy, memo, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ComponentProps, type PointerEvent, type FormEvent } from 'react'
import { api, ApiError, message, mib, sharedPostId, sharedReviewId, upload, type Account, type Ticket } from '../../utils/api'
import { ArrowDown, ArrowUp, Play, Plus, Repeat2, Upload, X } from 'lucide-react'
import { checksum } from '../../crypto/device'
import { Avatar, Button, Notice, VerifiedBadge } from '../../components/ui/ui'
import Modal from '../../components/ui/Modal'
import PostText from './PostText'
import PostActions, {usePostRefresh, type SocialPost} from './PostActions'
import { FeedVideo, PausePostFeed, postCoverUrl } from './PostVideo'
import type { GalleryItem } from './PostGallery'
import { isTestFixture } from '../../utils/test-fixtures'
import sampleClip from './blue-hour.mp4'

type Post = SocialPost & { id: string; author: string; name: string; handle: string; avatar?: string | null; caption: string; source?: string | null
  has_source: boolean; link_url: string | null; video_id: string | null; image_id: string | null
  post_kind?: string; thread_root_id?: string | null; thread_parts?: string | null
  gallery?: string | null
  repost_only?: boolean; has_quote?: boolean; quote_id?: string | null; quote_caption?: string | null; quote_author?: string | null
  repost_count?: number; viewer_repost_id?: string | null; has_thumbnail?: boolean
  image_width: number | null; image_height: number | null; cursor: string; verified?: boolean; follow_status?: 'PENDING' | 'ACCEPTED' | null }
export type OpenPost = {post?: Post; id: string; author: string; caption: string; video?: string; image?: string; preview?: string; link?: string | null}
type Submission = {key: string; signature: string; file?: File; cover?: File; uploaded?: string; thumbnail?: string; coverChecked?: boolean;
  groups?: Record<number,File[]>; attachments: Map<File,string>}
const suppressBrowserAction = (event: {preventDefault: () => void}) => event.preventDefault()
const path = 'user/posts'
const pageSize = 24
const feedTypes = [['all','All'],['threads','Threads'],['photos','Wall Posts'],['reels','Reels']] as const
type FeedType = typeof feedTypes[number][0]
type ThreadPart = {id: string; caption: string; hasMedia?: boolean; leadImage?: string; link?: string}
const galleryAccept = 'image/jpeg,image/png,image/webp,video/mp4,video/webm'
const isVideo = (file: File) => file.type.startsWith('video/')
const allowPostClipboard = (event: {target: EventTarget; preventDefault: () => void}) => {
  if (!(event.target instanceof Element) || !event.target.closest('[data-post-clipboard]')) event.preventDefault()
}
function fileSize(bytes: number) {
  if (bytes < 1024) return bytes + ' B'
  if (bytes < 1024 * 1024) return Math.ceil(bytes / 1024) + ' KiB'
  return mib(bytes)
}
let viewerModule: Promise<typeof import('./PostViewer')> | undefined
let loadedViewer: typeof import('./PostViewer').default | undefined
function loadPostViewer() {
  return viewerModule ??= import('./PostViewer')
    .then(module => { loadedViewer = module.default; return module })
    .catch(error => { viewerModule = undefined; throw error })
}
const LazyPostViewer = lazy(loadPostViewer)

function PostViewer(props: ComponentProps<typeof LazyPostViewer>) {
  // Bypass first-render suspension when warming finished before the tap.
  const [Viewer] = useState(() => loadedViewer ?? LazyPostViewer)
  return <Viewer {...props}/>
}

function warmPostViewer() {
  if (!document.hidden) void loadPostViewer().catch(() => {})
}

function focusPost(post: Post): OpenPost {
  const media = '/api/' + path + '/' + post.id
  return {post, id: post.id, author: post.name, caption: post.caption, link: post.link_url,
    video: post.video_id ? media + '/video' : undefined, image: post.image_id ? media + '/image' : undefined,
    preview: post.has_source ? media + '/preview' : undefined}
}

function postCover(post: Post) {
  return post.has_thumbnail ? postCoverUrl(post.id,post.cover_version) : undefined
}
function GalleryPreview({post,gallery,open}:{post:Post;gallery:GalleryItem[];open:()=>void}) {
  const [index,setIndex]=useState(0)
  const position=Math.min(index,gallery.length-1)
  const item=gallery[position]
  return <div className="gallery-peek">
    <button type="button" className="post-gallery-preview" onClick={open}>
      {item.video && !item.cover ? <Play size={22}/> : <img className="post-photo"
        src={item.cover ? postCoverUrl(post.id,item.cover,item.id) : '/api/user/posts/'+post.id+'/image?attachment='+item.id}
        loading="lazy" decoding="async" alt=""/>}
      <span>Open gallery · {gallery.length} {gallery.length===1?'item':'items'}</span>
    </button>
    {gallery.length>1 && <div className="gallery-peek-nav">
      <button type="button" aria-label="Previous gallery preview" disabled={!position} onClick={()=>setIndex(position-1)}>‹</button>
      <small>{position+1} / {gallery.length}</small>
      <button type="button" aria-label="Next gallery preview" disabled={position===gallery.length-1} onClick={()=>setIndex(position+1)}>›</button>
    </div>}
  </div>
}

function readGallery(post?: Post): GalleryItem[] {
  return post?.gallery ? JSON.parse(post.gallery) : []
}

function DraftAttachments({index, files, busy, change}: {index:number; files:File[]; busy:boolean; change:(files:File[])=>void}) {
  function move(position:number,direction:number) {
    const next = [...files]
    const [file] = next.splice(position,1)
    next.splice(position+direction,0,file)
    change(next)
  }
  return <fieldset className="post-draft-media"><legend>{index ? 'Part '+(index+1)+' media' : 'Photos and videos'}</legend>
    <small>Up to 4 attachments, including up to 2 videos.</small>
    <input type="file" aria-label={index ? 'Choose media for part '+(index+1) : 'Choose Post media'}
      accept={galleryAccept} multiple disabled={busy || files.length===4} onChange={event => {
        change([...files,...Array.from(event.currentTarget.files ?? [])])
        event.currentTarget.value = ''
      }}/>
    {!!files.length && <ol>{files.map((file,position) => <li key={position}>
      <span>{position+1}. {file.name}</span>
      <button type="button" disabled={busy || position===0} aria-label={'Move '+file.name+' earlier'} onClick={() => move(position,-1)}><ArrowUp size={15}/></button>
      <button type="button" disabled={busy || position===files.length-1} aria-label={'Move '+file.name+' later'} onClick={() => move(position,1)}><ArrowDown size={15}/></button>
      <button type="button" disabled={busy} aria-label={'Remove '+file.name} onClick={() => change(files.filter((_,i)=>i!==position))}><X size={15}/></button>
    </li>)}</ol>}
  </fieldset>
}

function PostContext({post,open,onTag,onMention}: {post: Post; open: (id:string) => void;
  onTag: (value:string) => void; onMention: (value:string) => void}) {
  const parts: ThreadPart[] = post.thread_parts ? JSON.parse(post.thread_parts) : []
  return <>
    {post.has_quote && (post.quote_id ?
      <button type="button" className="post-quote" onClick={() => open(post.quote_id!)}>
        <strong>{post.quote_author}</strong><span>{post.quote_caption || 'Open original post'}</span>
      </button> : <p className="post-quote muted">Original post unavailable</p>)}
    {!!parts.length && <ol className="post-chain" aria-label="Thread">
      {parts.map((part,index) => <li key={part.id}>
        <p><PostText text={part.caption} onTag={onTag} onMention={onMention}/></p>
        {part.link && <a className="post-link" href={part.link} target="_blank" rel="noopener noreferrer">{new URL(part.link).hostname} ↗</a>}
        {part.leadImage && <button type="button" className="post-photo-button" aria-label={'Open photo in part '+(index+2)} onClick={() => open(part.id)}>
          <img className="post-photo thread-part-photo" src={'/api/user/posts/'+part.id+'/image?attachment='+part.leadImage} alt="" loading="lazy" decoding="async"/>
        </button>}
        <button type="button" className="post-token" onClick={() => open(part.id)}>{part.hasMedia ? 'Open media in part' : 'Open part'} {index+2}</button>
      </li>)}
    </ol>}
  </>
}

export default memo(function Posts({autoplay, events, self, dm, showTestData, hideTestData, videoLimit, mediaFocused, target, onMention, onProfile}: {
  events: EventTarget; self: Account; dm: (account: Account) => void; showTestData: boolean; hideTestData: boolean; videoLimit: number
  onMention: (handle: string) => void; onProfile: (id: string) => void
  target?: {id: string; review?: string}
  autoplay: boolean
  mediaFocused: boolean
}) {
  const [posts, setPosts] = useState<Post[]>([])
  const followRequests = useRef(new Set<string>())
  const follow = useCallback(async (author: string) => {
    if (followRequests.current.has(author)) return
    followRequests.current.add(author)
    try {
      await api('user/accounts/' + author + '/follow','POST')
      setPosts(rows => rows.map(post => post.author === author && !post.follow_status ? {...post,follow_status:'PENDING'} : post))
      events.dispatchEvent(new Event('posts'))
    } catch(e) { setError(message(e)) }
    finally { followRequests.current.delete(author) }
  }, [events])
  const [draft, setDraft] = useState(false)
  const [remix, setRemix] = useState<Post>()
  const [source, setSource] = useState<Post>()
  const revision = usePostRefresh(events)
  const openedShared = useRef(false)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [kind, setKind] = useState<'text' | 'video' | 'image' | 'code'>('text')
  const [mediaFile, setMediaFile] = useState<File>()
  const [mediaGroups,setMediaGroups] = useState<Record<number,File[]>>({})
  const [cover,setCover] = useState<File>()
  const [partCount,setPartCount] = useState(0)
  const [draftTarget,setDraftTarget] = useState<{thread?: Post; quote?: Post}>()
  const [feedType,setFeedType] = useState<FeedType>('all')
  const repostAttempts = useRef(new Map<string,string>())
  const repostInFlight = useRef(new Set<string>())
  const submission = useRef<Submission>(undefined)
  const picker = useRef<HTMLInputElement>(null)
  const [uploadStatus, setUploadStatus] = useState('')
  const [viewing, setViewing] = useState<OpenPost>()
  const transfer = useRef<AbortController | null>(null)
  useEffect(() => () => transfer.current?.abort(), [])
  const [tag, setTag] = useState('')
  const [sharedLink, setSharedLink] = useState(sharedPostId)
  const [cursors, setCursors] = useState<string[]>([])
  const [page, setPage] = useState(0)
  const [hasMore, setHasMore] = useState(false)
  const [loading, setLoading] = useState(true)
  const heading = useRef<HTMLHeadingElement>(null)
  const feedPanel = useRef<HTMLElement>(null)

  useEffect(() => {
    const panel = feedPanel.current
    const connection = (navigator as Navigator & {connection?: {saveData?:boolean}}).connection
    if (!panel || viewerModule || connection?.saveData) return
    let idle: number | undefined
    let timer: number | undefined
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting || document.hidden) return
      observer.disconnect()
      if (typeof window.requestIdleCallback === 'function') {
        idle = window.requestIdleCallback(warmPostViewer, {timeout:800})
      } else {
        timer = window.setTimeout(warmPostViewer, 160)
      }
    }, {threshold:.35})
    observer.observe(panel)
    return () => {
      observer.disconnect()
      if (idle !== undefined) window.cancelIdleCallback(idle)
      clearTimeout(timer)
    }
  }, [])

  const shared = tag ? undefined : sharedLink
  const before = cursors[page - 1]
  const feed = path + '?summary=true&limit=' + (pageSize + 1)
    + (tag ? '&tag=' + encodeURIComponent(tag) : shared ? '&post=' + shared : '')
    + (shared || feedType === 'all' ? '' : '&type=' + feedType)
    + (before ? '&before=' + encodeURIComponent(before) : '')
  const visiblePosts = useMemo(() => posts.filter(post => shared || !hideTestData || post.author === self.id || !isTestFixture(post)),
    [posts, shared, hideTestData, self.id])

  useEffect(() => {
    const revoke = () => {
      setPosts([])
      setViewing(undefined)
      setSource(undefined)
      setRemix(undefined)
    }
    events.addEventListener('privacy',revoke)
    return () => events.removeEventListener('privacy',revoke)
  }, [events])

  const hold = useRef<{timer: number; x: number; y: number} | null>(null)
  const pageStep = useRef<1 | -1 | null>(null)
  const cancelHold = useCallback(() => {
    if (hold.current) clearTimeout(hold.current.timer)
    hold.current = null
  }, [])
  useEffect(() => cancelHold, [cancelHold])
  const startHold = useCallback((e: PointerEvent, post: Post) => {
    cancelHold()
    const target = e.target as HTMLElement
    if (!e.isPrimary || e.button !== 0 || target.closest('a,input,textarea,button:not(.post-photo-button),.post-social')) return
    warmPostViewer()
    hold.current = {x:e.clientX, y:e.clientY, timer:window.setTimeout(() => {
      hold.current = null
      setViewing(focusPost(post))
    }, 420)}
  }, [cancelHold])
  const index = visiblePosts.findIndex(post => post.id === viewing?.id)
  function neighbor(direction: 1 | -1) {
    const post = index >= 0 ? visiblePosts[index + direction] : undefined
    return post ? focusPost(post) : undefined
  }
  function step(direction: 1 | -1) {
    if (index < 0 || loading || pageStep.current) return
    const next = neighbor(direction)
    if (next) { setViewing(next); return }
    if (direction === 1 ? !hasMore : page === 0) return
    pageStep.current = direction
    if (direction === 1) setCursors([...cursors.slice(0, page), posts[posts.length - 1].cursor])
    setLoading(true)
    setPage(page + direction)
  }
  const filter = useCallback((value: string) => {
    setTag(value)
    setPage(0)
    setCursors([])
  }, [])
  const startDraft = useCallback((target?: {thread?: Post; quote?: Post}) => {
    submission.current = undefined
    setRemix(undefined)
    setMediaFile(undefined)
    setMediaGroups({})
    setCover(undefined)
    setPartCount(0)
    setDraftTarget(target)
    setKind('text')
    setViewing(undefined)
    setDraft(true)
  }, [])
  function changeMedia(index:number, files:File[]) {
    if (files.length > 4 || files.filter(isVideo).length > 2) {
      setError('Choose up to four attachments, including up to two videos per post or thread part.')
      return
    }
    if (files.some(file => !galleryAccept.split(',').includes(file.type) || !file.size ||
        (isVideo(file) ? file.size > videoLimit : file.size > 24 * 1024 * 1024))) {
      setError('Choose a supported photo or video within the upload limit.')
      return
    }
    setError('')
    setMediaGroups(groups => ({...groups,[index]:files}))
  }
  const openReferenced = useCallback((id: string) => {
    void api<Post[]>(path + '?summary=true&post=' + id).then(([post]) => {
      if (!post) throw new Error('Post unavailable')
      setViewing(focusPost(post))
    }).catch(error => setError(message(error)))
  }, [])
  const toggleRepost = useCallback(async (post: Post) => {
    if (repostInFlight.current.has(post.id)) return
    repostInFlight.current.add(post.id)
    try {
      if (post.viewer_repost_id) await api(path + '/' + post.viewer_repost_id,'DELETE')
      else {
        if (repostAttempts.current.size >= 24) repostAttempts.current.delete(repostAttempts.current.keys().next().value!)
        const key = repostAttempts.current.get(post.id) ?? crypto.randomUUID()
        repostAttempts.current.set(post.id,key)
        await api(path,'POST',{clientId:key,repostOfId:post.id})
      }
      repostAttempts.current.delete(post.id)
      events.dispatchEvent(new Event('posts'))
    } catch (error) { setError(message(error)) }
    finally { repostInFlight.current.delete(post.id) }
  }, [events])
  const pauseFeed = mediaFocused || !!viewing

  useEffect(() => {
    const cache = feedCache(events)
    const cached = cache.peek<Post[]>(feed)
    function display(items: Post[]) {
      const rows = items.slice(0, pageSize)
      setPosts(rows)
      if (pageStep.current) {
        const visible = rows.filter(row => shared || !hideTestData || row.author === self.id || !isTestFixture(row))
        const next = pageStep.current === 1 ? visible[0] : visible.at(-1)
        pageStep.current = null
        setViewing(current => current && next ? focusPost(next) : undefined)
      }
      setHasMore(items.length > pageSize)
    }
    if (cached) display(cached)
    const controller = new AbortController()
    cache.read<Post[]>(feed, controller.signal).then(items => {
      if (controller.signal.aborted) return
      display(items)
      if (shared && items[0]?.id === shared && !openedShared.current) {
        openedShared.current = true
        setViewing(focusPost(items[0]))
      }
    })
      .catch(error => { if (!controller.signal.aborted && error.name !== 'AbortError') { pageStep.current = null; setPosts([]); setViewing(undefined); setError(message(error)) } })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [feed, shared, revision, hideTestData, self.id])

  useEffect(() => {
    if (!target) return
    const controller = new AbortController()
    api<Post[]>(path + '?summary=true&post=' + target.id, 'GET', undefined, controller.signal)
      .then(items => {
        if (controller.signal.aborted) return
        if (!items.length) { setViewing(undefined); setError('Post unavailable.'); return }
        setError('')
        setViewing(focusPost(items[0]))
      }).catch(e => { if (!controller.signal.aborted) setError(message(e)) })
    return () => controller.abort()
  }, [target])

  const change = useCallback(async (action: () => Promise<void>) => {
    if (busy) return
    setBusy(true)
    setError('')
    try { await action() } catch (error) { setError(message(error)) }
    finally { setBusy(false) }
  }, [busy])

  async function publish(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    await change(async () => {
      const controller = new AbortController()
      transfer.current = controller
      const {signal} = controller
      try {
        const caption = String(data.get('caption') ?? '').trim()
        const html = kind === 'code' ? String(data.get('source') ?? '').trim() : undefined
        const url = String(data.get('link') ?? '').trim()
        const link = url ? new URL(url) : undefined
        if (link && (!['http:', 'https:'].includes(link.protocol) || link.username || link.password)) throw new Error('Use a valid HTTP or HTTPS link.')
        const file = kind === 'video' ? mediaFile : undefined
        const tags = String(data.get('tags') ?? '')
        const parts = kind === 'text' && !draftTarget?.quote ? data.getAll('part').map((text,index) =>
          ({text:String(text).trim(), tags:String(data.get('partTags'+index) ?? ''),link:String(data.get('partLink'+index) ?? '')})) : []
        const groups = !draftTarget?.quote && (kind === 'image' || kind === 'text') ? mediaGroups : undefined
        if (kind==='image' && !groups?.[0]?.length) throw new Error('Choose at least one attachment')
        if (kind==='text' && !draftTarget?.quote && (!caption && !tags && !groups?.[0]?.length ||
            parts.some((part,index)=>!part.text && !part.tags && !groups?.[index+1]?.length))) {
          throw new Error('Add text, tags, or media to each thread part')
        }
        const signature = JSON.stringify([kind, caption, html, link?.href, tags, parts, draftTarget?.thread?.id,draftTarget?.quote?.id])
        let attempt = submission.current
        if (!attempt || attempt.signature !== signature || attempt.file !== file || attempt.cover !== cover || attempt.groups !== groups) {
          attempt = {key: crypto.randomUUID(), signature, file, cover,groups,attachments:new Map()}
          submission.current = attempt
        }
        async function stage(asset: File) {
          const video = isVideo(asset)
          setUploadStatus(video ? 'Preparing video…' : 'Optimizing photo…')
          const blob = video ? asset : await (await import('./preparePhoto')).default(asset, signal)
          signal.throwIfAborted()
          const digest = await checksum(blob, signal)
          const endpoint = video ? '/uploads' : '/image-uploads'
          const ticket = await api<Ticket>(path + endpoint, 'POST', {size: blob.size, checksum: digest}, signal)
          await upload(ticket, blob, progress => setUploadStatus('Uploading ' + Math.round(progress * 100) + '%'), signal)
          setUploadStatus(video ? 'Checking video…' : 'Checking photo…')
          await api('user/uploads/' + ticket.id + '/finish', 'POST', undefined, signal)
          return ticket.id
        }
        if (kind==='video' && !attempt.uploaded) {
          if (!file?.size) throw new Error('Choose a reel video')
          if (file.size > videoLimit) throw new Error('Choose a video under '+mib(videoLimit))
          attempt.uploaded = await stage(file)
        }
        const galleries: string[][] = []
        for (let index=0;index<=parts.length;index++) {
          const ids: string[] = []
          for (const asset of groups?.[index] ?? []) {
            let id = attempt.attachments.get(asset)
            if (!id) {
              id = await stage(asset)
              attempt.attachments.set(asset,id)
            }
            ids.push(id)
          }
          galleries.push(ids)
        }
        if (kind === 'video' && file && !attempt.coverChecked) {
          let thumbnail: Blob | undefined
          try { thumbnail = await (await import('./prepareThumbnail')).default(file,cover,signal) }
          catch (error) { if (cover || signal.aborted) throw error }
          if (thumbnail) {
            setUploadStatus('Uploading cover…')
            attempt.thumbnail = await (await import('./prepareThumbnail')).stageThumbnail(thumbnail,signal)
          }
          attempt.coverChecked = true
        }
        try {
          await api<{id: string}>(path, 'POST', {
            caption, source: html, link: link?.href, clientId: attempt.key,
            videoId: kind === 'video' ? attempt.uploaded : undefined,
            thumbnailId: kind === 'video' ? attempt.thumbnail : undefined,
            format: draftTarget?.quote || kind==='code' ? undefined : kind==='text' ? 'thread' : kind==='video' ? 'video' : 'photo',
            media:galleries[0], tags, threadParts:parts.map((part,index) => ({...part,media:galleries[index+1]})),
            threadRootId:draftTarget?.thread?.id, repostOfId:draftTarget?.quote?.id,
          }, signal)
        } catch (error) {
          if (error instanceof ApiError && error.status === 409) {
            attempt.uploaded = undefined
            attempt.thumbnail = undefined
            attempt.coverChecked = false
            attempt.attachments.clear()
          }
          throw error
        }
        submission.current = undefined
        setDraft(false)
        setSharedLink(undefined)
        filter('')
        events.dispatchEvent(new Event('posts'))
      } finally {
        transfer.current = null
        setUploadStatus('')
      }
    })
  }

  const openSource = useCallback((post: Post, edit: boolean) => {
    void change(async () => {
      const full = post.source ? post : (await api<Post[]>(path + '?post=' + post.id))[0]
      if (!full) throw new Error('Post unavailable.')
      if (edit) { startDraft(); setRemix(full); setKind('code') }
      else setSource(full)
    })
  }, [change,startDraft])

  // A profile can open an older post outside the feed's current page/filter.
  const outsideFeed = viewing?.post && !posts.some(row => row.id === viewing.id) ? viewing.id : undefined
  useEffect(() => {
    if (!outsideFeed) return
    const controller = new AbortController()
    api<Post[]>(path + '?summary=true&post=' + outsideFeed, 'GET', undefined, controller.signal)
      .then(rows => {
        if (!controller.signal.aborted) setViewing(current =>
          current?.id === outsideFeed ? (rows[0] ? focusPost(rows[0]) : undefined) : current)
      }).catch(e => { if (!controller.signal.aborted) setError(message(e)) })
    return () => controller.abort()
  }, [outsideFeed, revision])

  const liking = useRef(new Set<string>())
  const focused = viewing?.post && (posts.find(row => row.id === viewing.id) ?? viewing.post)
  const linkedReview = target?.id === focused?.id && target?.review
    ? target.review
    : shared === focused?.id ? sharedReviewId() : undefined
  // Keep the feed subtree stable while a reel opens, switches or returns.
  const cards = useMemo(() => visiblePosts.map(post => {
    const gallery = readGallery(post)
    return <article className="post-card" key={post.id}
      onPointerDown={e => startHold(e, post)} onPointerUp={cancelHold} onPointerCancel={cancelHold} onPointerLeave={cancelHold}
      onPointerMove={e => { if (hold.current && Math.hypot(e.clientX - hold.current.x, e.clientY - hold.current.y) > 8) cancelHold() }}>
      <header className="hub-heading"><button type="button" className="post-author-link" aria-label={'View ' + post.name + ' profile'}
        onClick={() => onProfile(post.author)}><Avatar name={post.name} src={post.avatar}/><strong>{post.name}</strong>{post.verified && <VerifiedBadge/>}</button>
        {(post.author !== self.id || post.video_id) && <div className="post-preview-commands">
          {post.author !== self.id && <div className="post-author-actions">
            {post.follow_status ? <small>{post.follow_status === 'ACCEPTED' ? 'Following' : 'Requested'}</small> :
              <Button size="small" variant="ghost" aria-label={'Follow ' + post.name} onClick={() => void follow(post.author)}><Plus size={14}/>Follow</Button>}
            <Button size="small" variant="outline" onClick={() => dm({id: post.author, name: post.name, handle: post.handle, avatar: post.avatar})}>DM</Button>
          </div>}
          {post.video_id && <Button size="small" className="post-open-video" onPointerDown={warmPostViewer} onClick={() => setViewing(focusPost(post))}><Play size={14}/>Open video</Button>}
        </div>}
      </header>
      <p><PostText text={post.caption} onTag={filter} onMention={onMention}/></p>
      {(post.has_quote || post.thread_parts) && <PostContext post={post} open={openReferenced} onTag={filter} onMention={onMention}/>}
      {post.link_url && <a className="post-link" href={post.link_url} target="_blank" rel="noopener noreferrer">{new URL(post.link_url).hostname} ↗</a>}
      {!!gallery.length && <GalleryPreview post={post} gallery={gallery} open={() => setViewing(focusPost(post))}/>}
      {post.image_id ? <button type="button" className="post-photo-button" aria-label={'Open photo by ' + post.name}
        onClick={() => setViewing(focusPost(post))}>
        <img className="post-photo" src={'/api/' + path + '/' + post.id + '/image'} alt=""
          width={post.image_width ?? 1920} height={post.image_height ?? 1080} loading="lazy" decoding="async"/>
      </button> : post.video_id ? <FeedVideo autoplay={autoplay} src={'/api/' + path + '/' + post.id + '/video'} poster={postCover(post)} label={'Video by ' + post.name}/> :
        post.has_source && <div className="sandbox-shell"><iframe sandbox="allow-scripts" loading="lazy" referrerPolicy="no-referrer"
          title={'Preview by ' + post.name} src={'/api/' + path + '/' + post.id + '/preview'}/></div>}
      {(!post.video_id || post.has_source) && <div className="post-actions">
        {!post.video_id && !gallery.length && <Button variant="ghost" onClick={() => setViewing(focusPost(post))}>{post.image_id ? 'Open photo' : 'Open post'}</Button>}
        {post.has_source && <>
          <Button variant="ghost" disabled={busy} onClick={() => openSource(post, true)}>⚡ Remix</Button>
          <Button variant="ghost" disabled={busy} onClick={() => openSource(post, false)}>&lt;/&gt; Code</Button>
        </>}
      </div>}
      {!post.repost_only && <div className="post-actions post-social-extras">
        <Button size="small" variant="ghost" aria-pressed={!!post.viewer_repost_id}
          onClick={() => void toggleRepost(post)}><Repeat2 size={15}/>{post.viewer_repost_id ? 'Undo repost' : 'Repost'}{post.repost_count ? ' · ' + post.repost_count : ''}</Button>
        <Button size="small" variant="ghost" onClick={() => startDraft({quote:post})}>Quote</Button>
        {post.author === self.id && post.post_kind === 'thread' && !post.has_quote && !post.thread_root_id &&
          <Button size="small" variant="ghost" onClick={() => startDraft({thread:post})}><Plus size={15}/>Add to thread</Button>}
      </div>}
      <PostActions post={post} self={self.id} events={events} revision={revision} onTag={filter} onMention={onMention} onProfile={onProfile}
        remove={() => setPosts(rows => rows.filter(row => row.id !== post.id))}/>
    </article>}),
    [visiblePosts, startHold, cancelHold, self.id, dm, follow, onProfile, filter, onMention, busy, openSource, events, revision,
      openReferenced, startDraft, toggleRepost])
  return <PausePostFeed value={pauseFeed}><section ref={feedPanel} className="panel posts-panel" aria-label="Posts"
    onContextMenu={allowPostClipboard} onCopy={allowPostClipboard} onCut={allowPostClipboard}
    onPaste={allowPostClipboard} onDragStart={suppressBrowserAction}>
    <header className="hub-heading"><h2 ref={heading} tabIndex={-1}>Posts</h2><Button onClick={() => startDraft()}>+ New Post</Button></header>
    {!shared && <div className="post-feed-filter" role="group" aria-label="Filter posts">
      {feedTypes.map(([value,label]) => <button type="button" key={value} aria-pressed={feedType === value} onClick={() => {
        if (feedType === value) return
        pageStep.current = null
        const nextFeed = path + '?summary=true&limit=' + (pageSize+1) + (tag ? '&tag=' + encodeURIComponent(tag) : '')
          + (value === 'all' ? '' : '&type=' + value)
        const cached = feedCache(events).peek<Post[]>(nextFeed)
        setPosts(cached?.slice(0,pageSize) ?? [])
        setHasMore((cached?.length ?? 0) > pageSize)
        setLoading(!cached)
        setPage(0)
        setCursors([])
        setFeedType(value)
      }}>{label}</button>)}
    </div>}
    <Notice>{error}</Notice>
    {tag && <Button size="small" variant="outline" aria-label={'Clear filter #' + tag} onClick={() => filter('')}>#{tag} ×</Button>}
    {shared && <Button size="small" variant="outline" onClick={() => {
      setSharedLink(undefined)
      history.replaceState(null, '', '/')
    }}>All posts</Button>}
    {shared && !loading && !visiblePosts.length && <p className="muted posts-empty">Post unavailable.</p>}
    {cards}
    {!shared && (page > 0 || hasMore) && <nav className="post-actions post-pager" aria-label="Post pages">
      <Button size="small" variant="outline" disabled={loading || page === 0} onClick={() => {
        setLoading(true)
        setPage(page - 1)
        heading.current?.scrollIntoView({block:'nearest'})
      }}>Newer posts</Button>
      <Button size="small" variant="outline" disabled={loading || !hasMore} onClick={() => {
        const cursor = posts.at(-1)?.cursor
        if (!cursor) return
        setLoading(true)
        setCursors([...cursors.slice(0, page), cursor])
        setPage(page + 1)
        heading.current?.scrollIntoView({block:'nearest'})
      }}>Older posts</Button>
    </nav>}
    {showTestData && !shared && !tag && page === 0 && feedType === 'all' && <div className="sample-feed" aria-label="Sample posts">
      <article className="post-card" aria-label="Sample video post">
        <header className="hub-heading"><Avatar name="Vesper Studio"/><span><strong>Vesper Studio</strong><small>Sample video</small></span>
          <div className="post-preview-commands"><Button size="small" className="post-open-video"
            onClick={() => setViewing({id:'blue-hour',author:'Vesper Studio',caption:'Blue hour over an imaginary skyline.',video:sampleClip})}><Play size={14}/>Open video</Button></div>
        </header>
        <FeedVideo src={sampleClip} label="Blue hour sample video"/>
        <p>Blue hour over an imaginary skyline.</p>
      </article>
      <article className="post-card" aria-label="Sample photo post">
        <header className="hub-heading"><Avatar name="Vesper Studio"/><span><strong>Vesper Studio</strong><small>Sample post</small></span></header>
        <div className="vesper-sample-still" role="img" aria-label="A violet moon rising over a dark blue horizon"/>
        <p>Moonrise in indigo.</p>
      </article>
    </div>}
    {!shared && !visiblePosts.length && !loading && (!showTestData || page > 0 || tag || feedType !== 'all') && <p className="muted posts-empty">No posts yet.</p>}
    {draft && <Modal open setOpen={open => { if (!busy) setDraft(open) }} title={draftTarget?.quote ? 'Quote post' : draftTarget?.thread ? 'Add to thread' : 'New Post'} description="Use Thread for connected updates, Wall Post for a gallery, or Reel for a standalone video.">
      <Notice>{error}</Notice>
      <form className="post-draft" onSubmit={publish}>
        {!draftTarget && <div className="post-kind" role="group" aria-label="Post type">
          <Button type="button" variant="outline" disabled={busy} aria-pressed={kind === 'text'} onClick={() => setKind('text')}>Thread</Button>
          <Button type="button" variant="outline" disabled={busy} aria-pressed={kind === 'image'} onClick={() => setKind('image')}>Wall Post</Button>
          <Button type="button" variant="outline" disabled={busy} aria-pressed={kind === 'video'} onClick={() => setKind('video')}>Reel</Button>
          <Button type="button" variant="outline" disabled={busy} aria-pressed={kind === 'code'} onClick={() => setKind('code')}>Interactive</Button>
        </div>}
        {draftTarget?.quote && <p className="post-quote"><strong>{draftTarget.quote.name}</strong>{draftTarget.quote.caption}</p>}
        <label>{kind==='text' && !draftTarget?.quote ? 'Thread text' : 'Caption'}
          <textarea className="input" data-mentions data-post-clipboard name="caption" rows={2} defaultValue={remix?.caption} maxLength={2000} required={!!draftTarget?.quote || kind==='code'}/></label>
        {!draftTarget?.quote && <label><span>Link <small>(optional)</small></span><input className="input" data-post-clipboard type="url" name="link" placeholder="https://…" defaultValue={remix?.link_url ?? undefined} maxLength={2048}/></label>}
        {!draftTarget?.quote && kind!=='code' && <label>Tags (optional)<input data-post-clipboard className="input" name="tags" placeholder="#travel, #music" maxLength={800}/></label>}
        {!draftTarget?.quote && (kind==='text' || kind==='image') &&
          <DraftAttachments index={0} files={mediaGroups[0] ?? []} busy={busy} change={files=>changeMedia(0,files)}/>}
        {kind === 'text' && !draftTarget?.quote && <>
          {Array.from({length:partCount},(_,index) => <section key={index} className="thread-draft-part">
            <label>Part {index+2}<textarea className="input" data-mentions data-post-clipboard name="part" maxLength={2000} rows={2}/></label>
            <label>Part {index+2} tags<input className="input" data-post-clipboard name={'partTags'+index} maxLength={800}/></label>
            <label>Part {index+2} link<input type="url" className="input" data-post-clipboard name={'partLink'+index} maxLength={2048}/></label>
            <DraftAttachments index={index+1} files={mediaGroups[index+1] ?? []} busy={busy} change={files=>changeMedia(index+1,files)}/>
          </section>)}
          <div className="post-actions">
            <Button type="button" size="small" variant="outline" disabled={busy || partCount >= 9}
              onClick={() => setPartCount(count => count+1)}>Add to thread</Button>
            {partCount > 0 && <Button type="button" size="small" variant="ghost" disabled={busy}
              onClick={() => {changeMedia(partCount,[]);setPartCount(count => count-1)}}>Remove last part</Button>}
          </div>
        </>}
        {kind === 'code' && <label>HTML source<textarea className="input" data-post-clipboard name="source" defaultValue={remix?.source ?? undefined} rows={8} maxLength={32000} required placeholder="<button>Try me</button>"/></label>}
        {kind === 'video' && <div className="post-file input">
          <input ref={picker} type="file" hidden aria-label="Reel video" accept="video/mp4,video/webm"
            onChange={event => { const file = event.target.files?.[0]; if (file) setMediaFile(file); event.target.value = '' }}/>
          <Upload aria-hidden="true" size={18}/>
          <div><strong>{mediaFile?.name || 'Reel video'}</strong>
            <small>{mediaFile ? fileSize(mediaFile.size) : 'MP4 or WebM · up to 60 seconds · ' + mib(videoLimit)}</small></div>
          <div className="post-file-actions">
            <Button type="button" variant="outline" size="small" disabled={busy} onClick={() => picker.current?.click()}>{mediaFile ? 'Replace video' : 'Choose reel video'}</Button>
            {mediaFile && <Button type="button" variant="ghost" size="small" disabled={busy} onClick={() => setMediaFile(undefined)}>Remove</Button>}
          </div>
        </div>}
        {kind === 'video' && <label>Cover photo (optional)
          <input type="file" accept="image/jpeg,image/png,image/webp" disabled={busy} onChange={event => setCover(event.currentTarget.files?.[0])}/>
        </label>}
        {uploadStatus && <p role="status">{uploadStatus}</p>}
        <div className="post-draft-actions">
          <Button type="button" variant="ghost" disabled={busy} onClick={() => setDraft(false)}>Cancel</Button>
          <Button disabled={busy || kind==='video' && !mediaFile || kind==='image' && !mediaGroups[0]?.length}>
            {draftTarget?.quote ? 'Publish Quote' : draftTarget?.thread ? 'Publish Thread Update' :
              kind==='text' ? 'Publish Thread' : kind==='video' ? 'Publish Reel' : kind==='image' ? 'Publish Wall Post' : 'Share Post'}
          </Button>
        </div>
      </form>
    </Modal>}
    {source && <Modal open setOpen={open => { if (!open) setSource(undefined) }} title="Post source" description={source.caption}>
      <pre className="post-code">{source.source}</pre>
    </Modal>}
    {viewing && <Suspense fallback={null}><PostViewer neighbor={neighbor} authorVerified={viewing.post?.verified} gallery={readGallery(focused)}
      saveGallery={focused?.author === self.id ? async items => {
        await api(path+'/'+focused.id,'PATCH',{mediaOrder:items.map(item=>item.id)})
        const gallery = JSON.stringify(items)
        setPosts(rows=>rows.map(post=>post.id===focused.id ? {...post,gallery}:post))
        setViewing(current=>current?.id===focused.id && current.post ? {...current,post:{...current.post,gallery}}:current)
        events.dispatchEvent(new Event('posts'))
      } : undefined}
      postContext={focused && (focused.has_quote || focused.thread_parts) ?
        <PostContext post={focused} open={openReferenced} onTag={value => {setViewing(undefined);filter(value)}} onMention={value => {setViewing(undefined);onMention(value)}}/> : undefined}
      openAuthor={viewing.post ? () => {
      setViewing(undefined)
      onProfile(viewing.post!.author)
    } : undefined} onTag={value => { setViewing(undefined); filter(value) }} onMention={value => { setViewing(undefined); onMention(value) }} postId={viewing.id} step={step}
      like={focused ? async () => {
        if (focused.liked || liking.current.has(focused.id)) return
        liking.current.add(focused.id)
        try {
          await api(path + '/' + focused.id + '/like', 'PUT', {liked:true})
          events.dispatchEvent(new Event('posts'))
        } catch (e) { setError(message(e)) }
        finally { liking.current.delete(focused.id) }
      } : undefined}
      previous={!loading && index >= 0 && (index > 0 || page > 0)}
      next={!loading && index >= 0 && (index < visiblePosts.length - 1 || hasMore)} {...viewing} close={() => setViewing(undefined)} caption={focused?.caption ?? viewing.caption}>
      {focused && <PostActions key={linkedReview ?? focused.id} post={focused} self={self.id} events={events} revision={revision}
        linkedReview={linkedReview} inViewer onProfile={id => {setViewing(undefined); onProfile(id)}}
        onTag={value => {setViewing(undefined); filter(value)}} onMention={value => {setViewing(undefined); onMention(value)}}
        remove={() => {setViewing(undefined); setPosts(rows => rows.filter(row => row.id !== focused.id))}}/>}
    </PostViewer></Suspense>}
  </section></PausePostFeed>
})
