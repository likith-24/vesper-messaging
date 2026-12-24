import {useEffect,useState} from 'react'
import Modal from '../../components/ui/Modal'
import {Avatar,Button,Notice} from '../../components/ui/ui'
import {message,type Story} from '../../utils/api'
import {feedCache} from '../../utils/feedCache'

type Row = {id:string; name:string; handle:string; avatar?:string; viewedAt?:string; liked:boolean}
type Page = {people:Row[]; next?:string; views:number; likes:number}
export function useAudience(story:Story, events:EventTarget, enabled:boolean, cursor?:string) {
  const [page,setPage] = useState<Page>()
  const [error,setError] = useState('')
  const path = 'user/stories/'+story.id+'/viewers'+(cursor ? '?after='+cursor : '')
  useEffect(() => {
    if (!enabled) { setPage(undefined); return }
    const controller = new AbortController()
    const cache = feedCache(events)
    const refresh = () => {
      cache.read<Page>(path,controller.signal,Date.parse(story.expiresAt)).then(data => {
        if (!controller.signal.aborted) {setPage(data); setError('')}
      }).catch(e => { if (!controller.signal.aborted && e.name !== 'AbortError') {setPage(undefined);setError(message(e))} })
    }
    setPage(cache.peek<Page>(path))
    refresh()
    const reconnect = (e:Event) => { if ((e as CustomEvent).detail === null) refresh() }
    events.addEventListener('story-activity',refresh)
    events.addEventListener('live',reconnect)
    document.addEventListener('visibilitychange',visible)
    function visible() { if (!document.hidden) refresh() }
    return () => {controller.abort(); events.removeEventListener('story-activity',refresh); events.removeEventListener('live',reconnect); document.removeEventListener('visibilitychange',visible)}
  },[enabled,path,events,story.expiresAt])
  return {page,error}
}

export default function Audience({story,events,close,first}:{story:Story;events:EventTarget;close:()=>void;first:ReturnType<typeof useAudience>}) {
  const [cursors,setCursors] = useState<string[]>([])
  const cursor = cursors.at(-1)
  const later = useAudience(story,events,!!cursor,cursor)
  const {page,error} = cursor ? later : first
  return <Modal open className="story-audience-sheet" title="Story activity" description={page ? page.views+(page.views===1?' view':' views')+' · '+page.likes+(page.likes===1?' like':' likes') : 'Loading viewers'} setOpen={open=>{if(!open)close()}}>
    <Notice>{error}</Notice>
    {!page && !error && <div className="feed-skeleton" role="status" aria-label="Loading viewers"/>}
    <div className="audience-list">{page?.people.map(person=><div className="audience-person" key={person.id}>
      <Avatar name={person.name} src={person.avatar}/><span><strong>{person.name}</strong><small>@{person.handle}</small></span>
      {person.viewedAt && <time dateTime={person.viewedAt}>{new Date(person.viewedAt).toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'})}</time>}
      {person.liked && <span aria-label="Liked">♥</span>}
    </div>)}</div>
    {page?.views===0 && !page.likes && <p>No viewers yet.</p>}
    <div>{cursor && <Button onClick={()=>setCursors(old=>old.slice(0,-1))}>Previous</Button>}
    {page?.next && <Button onClick={()=>setCursors(old=>[...old,page.next!])}>More viewers</Button>}</div>
  </Modal>
}
