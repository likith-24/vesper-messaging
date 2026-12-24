import { feedCache } from '../../utils/feedCache'
import { memo, useLayoutEffect, useEffect, useMemo, useRef, useState } from 'react'
import { Heart, Link2, Pencil, Reply, Trash2, MessageCircle, Share2, X } from 'lucide-react'
import { Avatar, Button, Notice, VerifiedBadge, useBackLayer } from '../../components/ui/ui'
import { api, message } from '../../utils/api'
import PostText, { type TextLinks } from './PostText'
import type { GalleryItem } from './PostGallery'

export type SocialPost = {id: string; author: string; caption: string; edited_at?: string; liked: boolean; likes: number
  image_id?: string | null; video_id?: string | null; gallery?: string | null; has_thumbnail?: boolean; cover_version?: string | null}
type Review = {id: string; author: string; name: string; body: string; edited_at?: string; liked: boolean; likes: number
  reply_to?: string | null; reply_name?: string | null; handle?: string; avatar?: string | null; verified?: boolean}

function orderReviews(rows: Review[]) {
  const known = new Set(rows.map(row => row.id))
  const children = new Map<string, Review[]>()
  const roots: Review[] = []
  for (const row of rows) {
    if (!row.reply_to || !known.has(row.reply_to)) { roots.push(row); continue }
    const replies = children.get(row.reply_to)
    if (replies) replies.push(row)
    else children.set(row.reply_to, [row])
  }
  const ordered: (Review & {depth:number;hasReplies:boolean})[] = []
  function append(row: Review, depth: number) {
    ordered.push({...row,depth,hasReplies:children.has(row.id)})
    children.get(row.id)?.slice().reverse().forEach(child => append(child,depth+1))
  }
  roots.forEach(row => append(row,0))
  return ordered
}

// Coalesce Redis hints. Refresh the latest snapshot on reconnect or foreground.
export function usePostRefresh(events: EventTarget) {
  const [revision, refresh] = useState(0)
  useEffect(() => {
    let timer: number | undefined
    function schedule(event: Event) {
      if (event.type === 'live' && (event as CustomEvent).detail !== null) return
      feedCache(events).invalidate('user/posts')
      if (document.hidden || timer !== undefined) return
      timer = window.setTimeout(() => { timer = undefined; refresh(n => n + 1) }, 150)
    }
    events.addEventListener('posts', schedule)
    events.addEventListener('live', schedule)
    document.addEventListener('visibilitychange', schedule)
    return () => {
      clearTimeout(timer)
      events.removeEventListener('posts', schedule)
      events.removeEventListener('live', schedule)
      document.removeEventListener('visibilitychange', schedule)
    }
  }, [events])
  return revision
}

export default memo(function PostActions({post, self, events, revision, onTag, onMention, onProfile, remove, linkedReview, inViewer = false}: TextLinks & {
  post: SocialPost; self: string; events: EventTarget; revision: number; onProfile: (id: string) => void; remove: () => void; linkedReview?: string; inViewer?: boolean
}) {
  const [expanded, setExpanded] = useState(!!linkedReview)
  const [leaving,setLeaving] = useState(false)
  const closeTimer = useRef<number>(undefined)
  const social = useRef<HTMLDivElement>(null)
  const move = useRef<Animation | undefined>(undefined)
  const previousLeft = useRef<number>(undefined)
  const sheet = useRef<HTMLElement>(null)
  const reviewList = useRef<HTMLDivElement>(null)
  const reviewsToggle = useRef<HTMLButtonElement>(null)
  function toggleSheet(value: boolean) {
    const stage = social.current?.closest('.focused-post')?.querySelector('.focused-post-stage')
    if (stage && matchMedia('(min-width:800px) and (prefers-reduced-motion:no-preference)').matches) {
      previousLeft.current = stage.getBoundingClientRect().left
    }
    setExpanded(value)
  }
  useLayoutEffect(() => {
    const before = previousLeft.current
    previousLeft.current = undefined
    const stage = social.current?.closest('.focused-post')?.querySelector('.focused-post-stage')
    if (before === undefined || !stage) return
    const offset = before - stage.getBoundingClientRect().left
    move.current = stage.animate([
      {transform:'translate3d('+offset+'px,0,0)'},
      {transform:'none'},
    ], {duration:300,easing:'cubic-bezier(.2,.8,.2,1)'})
    return () => move.current?.cancel()
  }, [expanded])

  useLayoutEffect(() => {
    const viewport = window.visualViewport
    const panel = sheet.current
    const viewer = panel?.closest('.focused-post')
    if (!inViewer || !expanded || !viewport || !panel || !viewer) return
    const mobile = matchMedia('(max-width:799px)')
    let frame = 0
    function sync() {
      frame = 0
      if (!mobile.matches) return
      const bounds = viewer!.getBoundingClientRect()
      const visibleBottom = viewport!.offsetTop + viewport!.height
      const offset = Math.max(0, bounds.bottom - visibleBottom)
      const available = Math.max(0, Math.min(bounds.bottom, visibleBottom) - Math.max(bounds.top,viewport!.offsetTop))
      panel!.style.setProperty('--review-sheet-offset', Math.round(offset)+'px')
      panel!.style.setProperty('--review-sheet-available', Math.round(available)+'px')
    }
    function schedule() { if (!frame) frame = requestAnimationFrame(sync) }
    sync()
    viewport.addEventListener('resize',schedule)
    viewport.addEventListener('scroll',schedule)
    return () => {
      cancelAnimationFrame(frame)
      viewport.removeEventListener('resize',schedule)
      viewport.removeEventListener('scroll',schedule)
    }
  }, [expanded,inViewer])

  function revealReview(element: HTMLElement | null) {
    if (!element) return
    const list = reviewList.current
    if (!list) return
    const item = element.getBoundingClientRect()
    const view = list.getBoundingClientRect()
    if (item.top < view.top) list.scrollTop += item.top - view.top
    else if (item.bottom > view.bottom) list.scrollTop += item.bottom - view.bottom
  }
  const expand = (value:boolean) => {
    clearTimeout(closeTimer.current)
    setLeaving(false)
    if (value || matchMedia('(prefers-reduced-motion:reduce)').matches) toggleSheet(value)
    else {
      setLeaving(true)
      closeTimer.current = window.setTimeout(()=>{toggleSheet(false);setLeaving(false)},180)
    }
  }
  useEffect(()=>()=>clearTimeout(closeTimer.current),[])
  const lastPath = useRef('')
  const [loading,setLoading] = useState(false)
  const [pendingComment,setPendingComment] = useState('')
  const [optimistic,setOptimistic] = useState<{id:string;liked:boolean;likes:number}>()
  useBackLayer(inViewer && expanded, () => expand(false))
  const [allReviews, setAllReviews] = useState(!!linkedReview)
  const [reviews, setReviews] = useState<Review[]>([])
  const [editing, edit] = useState<string>()
  const [replying, setReplying] = useState<Review>()
  const input = useRef<HTMLInputElement>(null)
  const linked = useRef<HTMLElement>(null)
  const moreButton = useRef<HTMLButtonElement>(null)
  const nextBatch = useRef<HTMLDivElement>(null)
  const revealed = useRef(false)
  const ordered = useMemo(() => orderReviews(reviews), [reviews])
  const [collapsed,setCollapsed] = useState<Set<string>>(() => new Set())
  const visibleRows = useMemo(() => {
    let hiddenBelow = Infinity
    return ordered.filter(row => {
      if (row.depth > hiddenBelow) return false
      hiddenBelow = collapsed.has(row.id) ? row.depth : Infinity
      return true
    })
  }, [ordered,collapsed])
  function toggleReplies(id:string) {
    setCollapsed(current => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }
  const previewCount = 5
  const [limit,setLimit] = useState(20)
  const displayed = visibleRows.slice(0, !inViewer || allReviews ? Math.max(limit, linkedReview ? ordered.findIndex(row=>row.id===linkedReview)+1 : 0) : previewCount)
  const hasInlineMore = expanded && !inViewer && displayed.length < visibleRows.length
  useEffect(() => {
    const list = reviewList.current
    const target = nextBatch.current
    if (!hasInlineMore || !list || !target) return
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) {
        observer.disconnect()
        setLimit(count => count + 20)
      }
    }, {root:list,rootMargin:'0px 0px 64px'})
    observer.observe(target)
    return () => observer.disconnect()
  }, [hasInlineMore,limit])
  useEffect(() => {
    if (linked.current && !revealed.current) {
      revealReview(linked.current)
      revealed.current = true
    }
  }, [reviews])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [toast, setToast] = useState('')
  const base = 'user/posts/' + post.id
  useEffect(() => {
    if (!expanded) return
    const controller = new AbortController()
    const path = base + '/reviews' + (linkedReview ? '?focus=' + linkedReview : '')
    const cache = feedCache(events)
    const cached = cache.peek<Review[]>(path)
    if (cached || lastPath.current !== path) {
      setLoading(!cached)
      setReviews(cached ?? [])
    }
    lastPath.current = path
    cache.read<Review[]>(path, controller.signal)
      .then(rows => { if (!controller.signal.aborted) {setReviews(rows);setLoading(false);setOptimistic(undefined)} })
      .catch(e => { if (!controller.signal.aborted && e.name !== 'AbortError') { setLoading(false);setReviews([]); setError(message(e)) } })
    return () => controller.abort()
  }, [base, expanded, revision, linkedReview])
  useEffect(() => {
    if (!toast) return
    const timer = setTimeout(() => setToast(''), 2400)
    return () => clearTimeout(timer)
  }, [toast])
  async function change(action: () => Promise<void>) {
    if (busy) return
    setBusy(true); setError('')
    try { await action(); events.dispatchEvent(new Event('posts')) }
    catch (e) { setError(message(e)) }
    finally { setBusy(false) }
  }
  const [sharing,setSharing] = useState(false)
  async function shareStory() {
    const lead:GalleryItem|undefined=post.gallery ? JSON.parse(post.gallery)[0] : undefined
    const kind=post.video_id || lead?.video ? 'video' : post.image_id || lead ? 'image' : undefined
    if (kind) {
      setSharing(false)
      try {
        const response=await fetch('/api/user/posts/'+post.id+'/'+kind+(lead?'?attachment='+lead.id:''))
        if (!response.ok) throw new Error('Post media unavailable')
        const blob=await response.blob()
        if (blob.size>32*1024*1024) throw new Error('This media exceeds the 32 MiB Story limit')
        events.dispatchEvent(new CustomEvent('story-draft',{detail:{id:post.id,file:new File([blob],'post-media',{type:blob.type})}}))
      } catch (failure) { setError(message(failure)) }
      return
    }
    const canvas = document.createElement('canvas')
    canvas.width=540; canvas.height=960
    const ctx=canvas.getContext('2d')
    if (!ctx) return
    const gradient=ctx.createLinearGradient(0,0,540,960)
    gradient.addColorStop(0,'#242039'); gradient.addColorStop(1,'#443557')
    ctx.fillStyle=gradient; ctx.fillRect(0,0,540,960)
    ctx.textAlign='center'; ctx.fillStyle='white'; ctx.font='500 38px system-ui'
    ctx.fillText('Shared post',270,480)
    const blob=await new Promise<Blob|null>(resolve=>canvas.toBlob(resolve,'image/png'))
    if (!blob) { setError('Could not prepare Story'); return }
    setSharing(false)
    events.dispatchEvent(new CustomEvent('story-draft',{detail:{id:post.id,file:new File([blob],'shared-post.png',{type:'image/png'})}}))
  }
  async function share(id?: string, native = false) {
    const url = location.origin + '/?post=' + post.id + (id ? '#review-' + id : '')
    setError('')
    try {
      if (native && typeof navigator.share === 'function') {
        await navigator.share({title: id ? 'Comment on Vesper' : 'Post on Vesper', url})
      } else {
        await navigator.clipboard.writeText(url)
        setToast(id ? 'Comment link copied' : 'Post link copied')
      }
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'AbortError')) setError(message(error))
    }
  }
  useEffect(()=>setOptimistic(undefined),[post.liked,post.likes])
  function actions(review?: Review) {
    const original = review ?? post
    const item = optimistic?.id === original.id ? {...original,...optimistic} : original
    const url = review ? base + '/reviews/' + review.id : base
    return <div className="post-actions social-actions" data-comment-actions={!!review}>
      <Button variant="ghost" data-post-action="like" disabled={busy} aria-label={'Like ' + (review ? 'comment' : 'post') + ', ' + item.likes}
        aria-pressed={item.liked} onClick={() => {
          setOptimistic({id:item.id,liked:!item.liked,likes:item.likes+(item.liked?-1:1)})
          void change(async () => {
            try { await api(url+'/like',review && item.liked ? 'DELETE':'PUT',review ? undefined : {liked:!item.liked}) }
            catch(e) {setOptimistic(undefined);throw e}
          })
        }}><Heart size={15} fill={item.liked ? 'currentColor' : 'none'}/>{item.likes}</Button>
      {!review && <Button variant="ghost" data-post-action="reviews" ref={reviewsToggle} aria-expanded={expanded} onClick={() => expand(!expanded)}><MessageCircle size={14}/><span>{expanded ? "Hide comments" : "Reviews"}</span></Button>}
      {review && <Button variant="ghost" aria-label="Reply" title="Reply" onClick={() => { setReplying(review); input.current?.focus({preventScroll:true}) }}><Reply size={15}/></Button>}
      <Button variant="ghost" aria-label="Share" title="Share" onClick={() => review ? void share(review.id,true) : setSharing(open=>!open)}><Share2 size={15}/>{!review && <span>Share</span>}</Button>
      {!review && sharing && <><Button onClick={() => void shareStory()}>Add to Story</Button>
        <Button variant="ghost" onClick={() => {setSharing(false);void share(undefined,true)}}>Share link</Button></>}
      <Button variant="ghost" aria-label="Copy Link" title="Copy Link" onClick={() => share(review?.id)}><Link2 size={15}/>{!review && <span>Copy Link</span>}</Button>
      {self === item.author && <Button variant="ghost" aria-label="Edit" title="Edit" onClick={() => edit(item.id)}><Pencil size={15}/>{!review && <span>Edit</span>}</Button>}
      {(self === post.author || self === item.author) && <Button variant="ghost" data-post-action="delete" title={review ? 'Delete comment' : 'Delete Post'}
        aria-label={review ? 'Delete comment' : 'Delete Post'} disabled={busy} onClick={() => {
        if (window.confirm(review ? 'Delete this comment?' : 'Delete this post?')) void change(async () => {
          await api(url, 'DELETE')
          if (review && replying?.id === review.id) setReplying(undefined)
          if (review) setReviews(rows => rows.filter(r => r.id !== review.id))
          else remove()
        })
      }}><Trash2 size={15}/>{!review && <span>Delete Post</span>}</Button>}
    </div>
  }
  function editor(review?: Review) {
    if (editing !== (review ?? post).id) return null
    const gallery = !review && !post.video_id && post.gallery ? (JSON.parse(post.gallery) as GalleryItem[]) : []
    const videos = gallery.filter(item => item.video)
    const hasVideo = !review && (!!post.video_id || videos.length > 0)
    return <form className="inline-edit" onSubmit={event => {
      event.preventDefault()
      const fields = new FormData(event.currentTarget)
      const value = String(fields.get('value')).trim()
      const cover = fields.get('cover')
      const removeThumbnail = fields.has('removeCover')
      const thumbnailFor = fields.get('coverTarget') || undefined
      void change(async () => {
        let thumbnailId: string | undefined
        if (cover instanceof File && cover.size) {
          if (removeThumbnail) throw new Error('Choose a new cover or remove the current cover.')
          const {default: prepare, stageThumbnail} = await import('./prepareThumbnail')
          const signal = new AbortController().signal
          thumbnailId = await stageThumbnail(await prepare(cover,cover,signal),signal)
        }
        await api(review ? base + '/reviews/' + review.id : base, 'PATCH',
          review ? {body:value} : {caption:value,thumbnailFor,thumbnailId,removeThumbnail})
        edit(undefined)
      })
    }}>
      <textarea data-mentions autoFocus className="input" data-post-clipboard aria-label={review ? 'Edit comment' : 'Edit caption'} name="value"
        defaultValue={review?.body ?? post.caption} required={!!review} maxLength={review ? 1000 : 2000} disabled={busy}/>
      {hasVideo && <fieldset className="post-cover-edit" disabled={busy}>
        <legend>Video cover</legend>
        {videos.length > 0 && <label>Video <select className="input" name="coverTarget" aria-label="Video">
          {videos.map(item => <option key={item.id} value={item.id}>Attachment {gallery.indexOf(item) + 1}</option>)}
        </select></label>}
        <label>Choose cover image <input type="file" name="cover" accept="image/jpeg,image/png,image/webp"/></label>
        {(post.has_thumbnail || videos.some(item => item.cover)) &&
          <label className="post-remove-cover"><input type="checkbox" className="settings-switch" name="removeCover"/> Remove current cover</label>}
      </fieldset>}
      <div><Button disabled={busy}>{busy ? 'Saving…' : 'Save'}</Button> <Button type="button" variant="outline" disabled={busy} onClick={() => edit(undefined)}>Cancel</Button></div>
    </form>
  }
  return <div ref={social} className="post-social">
    <div className="post-social-controls">
    {post.edited_at && <small>(edited)</small>}
    {editor()}{actions()}
    <Notice>{error}</Notice>
    {toast && <span className="copy-toast" role="status">{toast}</span>}
    </div>
    {expanded && <section ref={sheet} className="post-reviews" data-leaving={leaving} aria-label="Reviews">
      <header className="review-sheet-header">
        <h3>Comments</h3>
        <Button type="button" variant="ghost" size="icon" aria-label="Close comments" onClick={() => {
          reviewsToggle.current?.focus({preventScroll:true})
          expand(false)
        }}><X size={18}/></Button>
      </header>
      <div ref={reviewList} className="review-list" tabIndex={0} aria-label="Comment thread" role="region">
      {loading && <div className="feed-skeleton" role="status" aria-label="Loading comments"/>}
      {displayed.map(r => <article className="review-row" key={r.id} data-reply={!!r.reply_to} style={r.depth ? {marginInlineStart:Math.min(r.depth,3)*8} : undefined}
        data-linked={linkedReview === r.id} ref={linkedReview === r.id ? linked : undefined}>
        <button type="button" className="post-author-link" aria-label={'View ' + r.name + ' profile'} onClick={() => onProfile(r.author)}>
          <Avatar name={r.name} src={r.avatar} size="small-avatar"/>
          <span className="review-author-name"><strong>{r.name}</strong>{r.handle && <small>@{r.handle}</small>}</span>
          {r.verified && <VerifiedBadge/>}
        </button>
        {r.handle && <button type="button" className="post-token review-handle" aria-label={'Mention @' + r.handle} onClick={() => {
          const field = input.current
          if (!field) return
          const prefix = field.value.trimEnd()
          field.value = (prefix ? prefix + ' ' : '') + '@' + r.handle + ' '
          field.focus({preventScroll:true})
          field.setSelectionRange(field.value.length,field.value.length)
        }}>@</button>}
        {r.edited_at && <small> (edited)</small>}
        {r.reply_name && <small className="review-reply-label"> Reply to {r.reply_name}</small>}
        <p><PostText text={r.body} onTag={onTag} onMention={onMention}/></p>
        {editor(r)}{actions(r)}
        {r.hasReplies && <Button size="small" variant="ghost" className="review-reply-toggle" aria-expanded={!collapsed.has(r.id)}
          onClick={() => toggleReplies(r.id)}>{collapsed.has(r.id) ? 'Show replies' : 'Hide replies'}</Button>}
      </article>)}
      {inViewer && allReviews && displayed.length < visibleRows.length && <Button size="small" variant="ghost" onClick={()=>setLimit(displayed.length+20)}>More replies</Button>}
      {inViewer && visibleRows.length > previewCount && <Button ref={moreButton} size="small" variant="ghost" className="review-more"
        aria-expanded={allReviews} onClick={() => {
          setAllReviews(!allReviews)
          if (allReviews) requestAnimationFrame(() => revealReview(moreButton.current))
        }}>{allReviews ? 'Show less' : 'Show more comments'}</Button>}
      {hasInlineMore && <div ref={nextBatch} aria-hidden="true"/>}
      {pendingComment && <p role="status">{pendingComment} · Sending…</p>}
      </div>
      <form className="review-composer" onSubmit={event => {
        event.preventDefault()
        const form = event.currentTarget
        const body = new FormData(form).get('review')
        void change(async () => {
          setPendingComment(String(body))
          try { await api(base + '/reviews', 'POST', {body, replyTo: replying?.id}) }
          finally {setPendingComment('')}
          form.reset()
          setReplying(undefined)
        })
      }}>
        {replying && <div className="review-composer-context">
          <span>Replying to {replying.name}</span>
          <Button type="button" variant="ghost" size="small" onClick={() => setReplying(undefined)}>Cancel</Button>
        </div>}
        <input data-mentions ref={input} className="input" name="review" aria-label={replying ? 'Write a reply' : 'Write a review'} required maxLength={1000}/>
        <Button disabled={busy}>{replying ? 'Send reply' : 'Add review'}</Button>
      </form>
    </section>}
  </div>
})
