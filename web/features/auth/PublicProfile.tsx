import { Film, Image, MessagesSquare } from "lucide-react"
import { useEffect, useState } from 'react'
import Modal from '../../components/ui/Modal'
import { Avatar, Button, Notice, VerifiedBadge } from '../../components/ui/ui'
import { api, message, type Account } from '../../utils/api'

type Profile = {account: Account; relationship: {private_account:boolean; followers: number | null; following: number | null; outgoing: string | null; incoming: string | null}; posts: ProfilePost[]}
type ProfilePost = {
  id: string; caption: string; feed_format?: string; thread_root_id?: string;
  image_id?: string; video_id?: string; cover_version?: string; lead_id?: string;
  lead_video?: boolean; lead_cover?: string
}

function ProfilePostTile({entry,open}:{entry:ProfilePost; open:(id:string)=>void}) {
  const base='/api/user/posts/'+entry.id+'/image'
  const video=!!(entry.video_id || entry.lead_video)
  const thread=entry.feed_format==='thread' || !!entry.thread_root_id
  const thumbnail=entry.cover_version ? base+'?thumbnail=true&v='+entry.cover_version
    : entry.lead_cover ? base+'?thumbnail=true&attachment='+entry.lead_id+'&v='+entry.lead_cover
    : entry.image_id ? base
    : entry.lead_id && !entry.lead_video ? base+'?attachment='+entry.lead_id : undefined
  const [failed,setFailed]=useState<string>()
  const preview=thumbnail && thumbnail!==failed
  const kind=thread ? 'Thread' : video ? 'Video' : 'Post'
  const caption=entry.caption.trim()
  return <button type="button" className="profile-post-tile" data-preview={!!preview}
    aria-label={kind+(caption ? ': '+caption : '')} onClick={()=>open(entry.id)}>
    {preview && <img src={thumbnail} alt="" loading="lazy" decoding="async" onError={()=>setFailed(thumbnail)}/>}
    <span className="profile-post-type" aria-hidden="true">{thread ? <MessagesSquare size={15}/> : video ? <Film size={15}/> : <Image size={15}/>}</span>
    {(!preview || caption) && <span className="profile-post-caption" dir="auto">{caption || kind}</span>}
  </button>
}

const lists = [
  ['FOLLOWERS', 'Followers'], ['FOLLOWING', 'Following'],
  ['REQUESTS', 'Requests'], ['REQUESTED', 'Requested'],
] as const
type ConnectionList = (typeof lists)[number][0]
type ConnectionPage = {people: Account[]; next: string | null}

function Connections({id, list, openProfile, events}: {
  id: string; list: ConnectionList; openProfile: (id: string) => void; events: EventTarget
}) {
  const [people, setPeople] = useState<Account[]>([])
  const [cursor, setCursor] = useState<string>()
  const [next, setNext] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState<string>()
  const [error, setError] = useState('')
  useEffect(() => {
    const controller = new AbortController()
    const url = 'user/accounts/' + id + '/profile/connections?list=' + list + (cursor ? '&after=' + cursor : '')
    api<ConnectionPage>(url, 'GET', undefined, controller.signal)
      .then(page => {
        if (controller.signal.aborted) return
        setPeople(rows => cursor ? [...rows, ...page.people] : page.people)
        setNext(page.next)
        setError('')
      })
      .catch(e => { if (!controller.signal.aborted) setError(message(e)) })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [id, list, cursor])

  async function decide(person: Account, accept: boolean) {
    setSaving(person.id)
    setError('')
    const suffix = list === 'REQUESTED' ? '' : accept ? '/accept' : '?incoming=true'
    try {
      await api('user/accounts/' + person.id + '/follow' + suffix, accept ? 'POST' : 'DELETE')
      setPeople(rows => rows.filter(row => row.id !== person.id))
      events.dispatchEvent(new Event('notifications'))
    } catch (e) { setError(message(e)) }
    finally { setSaving(undefined) }
  }

  return <section className="connections-list" aria-label={lists.find(([key]) => key === list)?.[1]}>
    <Notice>{error}</Notice>
    {people.map(person => <div className="connection-row" key={person.id}>
      <button type="button" className="person-button" onClick={() => openProfile(person.id)}>
        <Avatar name={person.name} src={person.avatar} size="small-avatar"/>
        <span className="person-name"><strong className="account-name"><span>{person.name}</span>{person.verified && <VerifiedBadge/>}</strong><span>@{person.handle}</span></span>
      </button>
      {list === 'REQUESTS' && <div className="connection-actions">
        <Button size="small" disabled={!!saving} onClick={() => decide(person, true)}>Accept</Button>
        <Button size="small" variant="ghost" disabled={!!saving} onClick={() => decide(person, false)}>Decline</Button>
      </div>}
      {list === 'REQUESTED' && <Button size="small" variant="outline" disabled={!!saving} onClick={() => decide(person, false)}>Cancel request</Button>}
    </div>)}
    {loading && <p role="status" className="muted">Loading…</p>}
    {!loading && !people.length && !error && <p className="muted">No accounts in this list.</p>}
    {next && <Button size="small" variant="ghost" disabled={loading} onClick={() => {
      setLoading(true)
      setCursor(next)
    }}>Show more</Button>}
  </section>
}

export default function PublicProfile({id, self, close, post, events, openProfile}: {
  id: string; self: string; close: () => void; post: (id: string) => void; events: EventTarget; openProfile: (id: string) => void
}) {
  const [data, setData] = useState<Profile>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [list, setList] = useState<ConnectionList>()
  const base = 'user/accounts/' + id
  useEffect(() => {
    let request: AbortController | undefined
    const load = () => {
      request?.abort()
      const controller = request = new AbortController()
      api<Profile>(base + '/profile', 'GET', undefined, controller.signal)
        .then(p => { if (!controller.signal.aborted) { setData(p); setError('') } })
        .catch(e => { if (!controller.signal.aborted) setError(message(e)) })
    }
    load()
    events.addEventListener('notifications', load)
    events.addEventListener('privacy', load)
    return () => { request?.abort(); events.removeEventListener('notifications', load); events.removeEventListener('privacy', load) }
  }, [base, events])
  async function change(suffix: string, method: string) {
    setBusy(true)
    try { await api(base + '/follow' + suffix, method); events.dispatchEvent(new Event('notifications')) }
    catch (e) { setError(message(e)) }
    finally { setBusy(false) }
  }
  const r = data?.relationship
  const showConnections = !!r && (id === self || !r.private_account)
  return <Modal open className="public-profile" setOpen={open => { if (!open) close() }} title={data?.account.name ?? 'Profile'} description={data ? '@' + data.account.handle : 'Loading profile…'}>
    <Notice>{error}</Notice>
    {data && r && <>
      <div className="chat-profile-avatar"><Avatar name={data.account.name} src={data.account.avatar}/>
        {data.account.verified && <VerifiedBadge/>}</div>
      {showConnections && <div className="connection-tabs">
        {lists.slice(0, id === self ? lists.length : 2).map(([value, label]) => <Button
          key={value} variant="outline" size="small" aria-pressed={list === value}
          onClick={() => setList(list === value ? undefined : value)}>
          {value === 'FOLLOWERS' ? r.followers + ' ' : value === 'FOLLOWING' ? r.following + ' ' : ''}{label}
        </Button>)}
      </div>}
      {id !== self && <Button disabled={busy} title={r.outgoing === 'ACCEPTED' ? 'Unfollow' : r.outgoing ? 'Cancel request' : 'Request to follow'}
        onClick={() => change('', r.outgoing ? 'DELETE' : 'POST')}>{r.outgoing === 'ACCEPTED' ? 'Following' : r.outgoing ? 'Requested' : 'Follow'}</Button>}
      {r.incoming === 'PENDING' && <div><Button disabled={busy} onClick={() => change('/accept', 'POST')}>Accept</Button>
        <Button variant="ghost" disabled={busy} onClick={() => change('?incoming=true', 'DELETE')}>Decline</Button></div>}
      {list && showConnections ? <Connections key={list} id={id} list={list} openProfile={openProfile} events={events}/> : <>
        <h3>{r.private_account && id !== self && r.outgoing !== 'ACCEPTED' ? 'Private account' : 'Posts'}</h3>
        <div className="profile-posts">{data.posts.map(entry => <ProfilePostTile key={entry.id} entry={entry} open={post}/>)}</div>
        {!data.posts.length && (!r.private_account || id === self || r.outgoing === 'ACCEPTED') && <p>No posts yet.</p>}
      </>}
    </>}
  </Modal>
}
