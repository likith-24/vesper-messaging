import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ArrowLeft, Bell, Heart } from 'lucide-react'
import { Avatar, Button, Notice, useBackLayer } from '../../components/ui/ui'
import { api, ApiError, message } from '../../utils/api'

export type NotificationItem = {
  id: string; actorId: string; actorName: string; type: string; referenceId: string
  message: string; read: boolean; createdAt: string; avatar?: string | null; reviewId?: string | null; liked?: boolean; count?: number
}
export type UnreadChat = {actorId: string; actorName: string; count: number}
type Feed = {items: NotificationItem[]; unread: number; unreadMessages: number; chats: UnreadChat[]}
const path = 'user/notifications'
function saveSubscription(sub: PushSubscription,signal?:AbortSignal) {
  const keys=sub.toJSON().keys
  return api(path+'/push','PUT',{endpoint:sub.endpoint,p256dh:keys?.p256dh,auth:keys?.auth},signal)
}

export default function NotificationBell({account,events, visit, onInbox}: {
  account:string; events: EventTarget; onInbox: (chats: UnreadChat[]) => void; visit: (item: NotificationItem) => Promise<void>
}) {
  const [feed, setFeed] = useState<Feed>()
  const [open, setOpen] = useState(false)
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const bell = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLElement>(null)
  const browserSupported = window.isSecureContext && 'Notification' in window
  const [permission, setPermission] = useState<NotificationPermission>(() => browserSupported ? Notification.permission : 'denied')
  const supportsPush=browserSupported && 'serviceWorker' in navigator && 'PushManager' in window
  const preference='vesper.push.'+account
  const introPreference=preference+'.intro-dismissed'
  const [introDismissed,setIntroDismissed]=useState(()=>localStorage.getItem(introPreference)==='true')
  const [browserAlerts, setBrowserAlerts] = useState(() => localStorage.getItem(preference) === 'true')
  const browserEnabled = useRef(false)
  browserEnabled.current = permission === 'granted' && browserAlerts
  const [pushActive,setPushActive]=useState(false)
  const [pushReady,setPushReady]=useState(false)
  const [changingAlerts,setChangingAlerts]=useState(false)
  const [alertError,setAlertError]=useState('')
  const [testStatus,setTestStatus]=useState('')
  const [testing,setTesting]=useState(false)
  const [repairing,setRepairing]=useState(false)
  const [prepareVersion,setPrepareVersion]=useState(0)
  const pushContext=useRef<{registration:ServiceWorkerRegistration; key:Uint8Array<ArrayBuffer>; sub:PushSubscription|null} | null>(null)
  const pushEnabled = useRef(false)
  pushEnabled.current = pushActive
  const visitLatest = useRef(visit)
  visitLatest.current = visit
  function closePanel() {
    setOpen(false)
    bell.current?.focus()
  }
  useBackLayer(open, closePanel)

  useEffect(() => {
    const controller = new AbortController()
    let running = false
    let pending = false
    let timer: number | undefined
    let previous: Feed | undefined
    const popups = new Map<string, Notification>()
    function clearPopups() {
      for (const popup of popups.values()) popup.close()
      popups.clear()
    }
    async function load() {
      timer = undefined
      if ((document.hidden && !browserEnabled.current) || controller.signal.aborted) return
      if (running) { pending = true; return }
      running = true
      try {
        const result = await api<Feed>(path, 'GET', undefined, controller.signal)
        if (controller.signal.aborted) return
        if (previous && !pushEnabled.current && document.hidden && browserEnabled.current && Notification.permission === 'granted') {
          const known = new Map(previous.items.map(item => [item.id, item.count ?? 1]))
          for (const item of result.items) {
            if (item.type !== 'message' || item.read || popups.has(item.referenceId) ||
                (item.count ?? 1) <= (known.get(item.id) ?? 0)) continue
            try {
              const popup = new Notification(item.actorName, {
                body:(item.count ?? 1) > 1 ? 'Sent you '+item.count+' messages' : 'Sent you a message', icon:'/icons/vesper-192.png',
                tag:'vesper-message-' + item.id})
              popups.set(item.referenceId, popup)
              popup.onclick = () => {
                window.focus()
                popup.close()
                void visitLatest.current(item).catch(e => setError(message(e)))
              }
            } catch {
              // Some mobile browsers support notifications only through a service worker.
              break
            }
          }
        }
        const locationUrl=new URL(location.href)
        onInbox(result.chats ?? [])
        const total=result.unreadMessages ?? 0
        if (total) void navigator.setAppBadge?.(total).catch(()=>{})
        else void navigator.clearAppBadge?.().catch(()=>{})
        navigator.serviceWorker?.getRegistration().then(registration => {
          if (!registration) return
          return registration.getNotifications({tag:'vesper-inbox'}).then(notices=>{
            for(const notice of notices) {
              if (!total || notice.data?.actorId && !result.chats?.some(chat=>chat.actorId===notice.data.actorId)) notice.close()
            }
          })
        }).catch(()=>{})
        const chat=locationUrl.searchParams.get('chat')
        const recipient=locationUrl.searchParams.get('recipient')
        if (chat && recipient === account && /^[0-9a-f-]{36}$/i.test(chat)) {
          locationUrl.searchParams.delete('chat')
          locationUrl.searchParams.delete('recipient')
          history.replaceState(history.state,'',locationUrl)
          void visitLatest.current({id:'',actorId:chat,actorName:'',type:'message',referenceId:'',message:'',read:false,createdAt:''})
            .catch(e => setError(message(e)))
        }
        const clicked=locationUrl.searchParams.get('notification')
        if (clicked) {
          locationUrl.searchParams.delete('notification')
          history.replaceState(history.state,'',locationUrl)
          const item=result.items.find(row=>row.id===clicked)
          if(item) void visitLatest.current(item).catch(e=>setError(message(e)))
        }
        previous = result
        setFeed(result)
        setError('')
      } catch (e) { if (!controller.signal.aborted) setError(message(e)) }
      finally {
        running = false
        if (pending) { pending = false; schedule() }
      }
    }
    function schedule() {
      if (timer === undefined && !controller.signal.aborted) timer = window.setTimeout(load, document.hidden ? 750 : 100)
    }
    function connected(event: Event) { if ((event as CustomEvent).detail === null) schedule() }
    function visibility() {
      if (document.hidden) return
      clearPopups()
      if (browserSupported) setPermission(Notification.permission)
      schedule()
    }
    schedule()
    events.addEventListener('live', connected)
    events.addEventListener('notifications', schedule)
    document.addEventListener('visibilitychange', visibility)
    window.addEventListener('focus',visibility)
    const poll = window.setInterval(schedule, 60000)
    return () => {
      controller.abort()
      clearTimeout(timer); clearInterval(poll)
      clearPopups()
      events.removeEventListener('live', connected)
      events.removeEventListener('notifications', schedule)
      document.removeEventListener('visibilitychange', visibility)
      window.removeEventListener('focus',visibility)
    }
  }, [account, browserSupported, events, onInbox])

  useEffect(() => {
    if (!supportsPush) return
    const controller=new AbortController()
    async function prepare() {
      const [, {key}]=await Promise.all([
        navigator.serviceWorker.register('/push-worker.js'),
        api<{key:string}>(path+'/push','GET',undefined,controller.signal),
      ])
      const registration=await navigator.serviceWorker.ready
      let sub=await registration.pushManager.getSubscription()
      if(controller.signal.aborted) return
      const bytes=Uint8Array.from(atob(key.replace(/-/g,'+').replace(/_/g,'/')),c=>c.charCodeAt(0))
      const savedKey=sub?.options.applicationServerKey
      const staleKey=savedKey && (savedKey.byteLength!==bytes.length ||
        !new Uint8Array(savedKey).every((value,index)=>value===bytes[index]))
      if (sub && staleKey) {
        await sub.unsubscribe()
        sub=null
      }
      if(controller.signal.aborted) return
      pushContext.current={registration,key:bytes,sub}
      if (localStorage.getItem(preference)==='true' && Notification.permission==='granted') {
        if (sub) {
          await saveSubscription(sub,controller.signal)
          if(controller.signal.aborted) return
          setPushActive(true)
        } else {
          setRepairing(true)
          setPushActive(false)
        }
      }
      setPushReady(true)
    }
    void prepare().catch(e=>{
      if (!controller.signal.aborted) {
        setPushReady(!!pushContext.current)
        setAlertError(message(e))
      }
    })
    return ()=>controller.abort()
  },[supportsPush,preference,prepareVersion])

  async function toggleBrowserAlerts() {
    if(changingAlerts) return
    setChangingAlerts(true)
    setAlertError('')
    const next=!(supportsPush ? pushActive : browserAlerts)
    try {
      if (supportsPush) {
        const context=pushContext.current
        if (!context) return
        if (next) {
          // Subscribe directly from the tap. Safari requires transient user activation.
          const sub=context.sub ?? await context.registration.pushManager.subscribe({
            userVisibleOnly:true,applicationServerKey:context.key,
          })
          context.sub=sub
          setPermission(Notification.permission)
          await saveSubscription(sub)
        } else if (context.sub) {
          await api(path+'/push','DELETE',{endpoint:context.sub.endpoint})
          await context.sub.unsubscribe()
          context.sub=null
        }
        setPushActive(next)
      } else if (next) {
        const result=await Notification.requestPermission()
        setPermission(result)
        if (result!=='granted') return
      }
      localStorage.setItem(preference,String(next))
      setBrowserAlerts(next)
      setRepairing(false)
      setTestStatus('')
      events.dispatchEvent(new Event('notifications'))
    } catch(e) {
      setAlertError(message(e))
      setPermission(Notification.permission)
    } finally { setChangingAlerts(false) }
  }

  async function sendTest() {
    const context=pushContext.current
    if (!context?.sub || testing) return
    setTesting(true)
    setAlertError('')
    setTestStatus('')
    try {
      await api(path+'/push/test','POST',{endpoint:context.sub.endpoint})
      setTestStatus('Test accepted by the notification provider.')
    } catch(e) {
      if (e instanceof ApiError && e.status===410) {
        await context.sub.unsubscribe().catch(()=>{})
        context.sub=null
        setPushActive(false)
        setRepairing(true)
      }
      setAlertError(message(e))
    } finally { setTesting(false) }
  }

  useEffect(() => {
    if (!open) return
    events.dispatchEvent(new Event('notifications'))
    panel.current?.focus()
    function outside(e: PointerEvent) {
      if (e.target instanceof Node && !panel.current?.contains(e.target) && !bell.current?.contains(e.target)) setOpen(false)
    }
    function escape(e: KeyboardEvent) {
      if (e.key === 'Escape') { setOpen(false); bell.current?.focus() }
    }
    document.addEventListener('pointerdown', outside)
    document.addEventListener('keydown', escape)
    return () => { document.removeEventListener('pointerdown', outside); document.removeEventListener('keydown', escape) }
  }, [open, events])

  async function read(item?: NotificationItem) {
    setSaving(true)
    try {
      if (!item?.read && item?.type !== 'message') await api(path + '/read', 'POST', item ? {id: item.id} : {all: true})
      events.dispatchEvent(new Event('notifications'))
      if (item) { await visit(item); setOpen(false) }
    } catch (e) { setError(message(e)) }
    finally { setSaving(false) }
  }

  async function resolve(actor: string, accept: boolean) {
    setSaving(true)
    try {
      await api('user/accounts/' + actor + '/follow' + (accept ? '/accept' : '?incoming=true'), accept ? 'POST' : 'DELETE')
      events.dispatchEvent(new Event('notifications'))
    } catch (e) { setError(message(e)) } finally { setSaving(false) }
  }
  async function like(item: NotificationItem) {
    setSaving(true)
    setError('')
    try {
      await api('user/posts/' + item.referenceId + '/reviews/' + item.reviewId + '/like', item.liked ? 'DELETE' : 'PUT')
      setFeed(current => current && {...current, items: current.items.map(row =>
        row.reviewId === item.reviewId ? {...row, liked: !item.liked} : row)})
      events.dispatchEvent(new Event('posts'))
    } catch (e) { setError(message(e)) }
    finally { setSaving(false) }
  }

  const host = bell.current?.closest('.galaxy-user')
  return <>
    <Button ref={bell} size="icon" variant="ghost" className="bell-button" aria-label="Notifications"
      aria-description={feed ? feed.unread + ' unread' : undefined} aria-expanded={open} aria-controls={open ? 'notification-list' : undefined}
      onClick={() => setOpen(!open)}><Bell size={17}/>{!!feed?.unread && <span className="bell-count" aria-hidden="true">{Math.min(10, feed.unread)}</span>}</Button>
    {!open && supportsPush && pushReady && !pushActive && (permission === 'default' || permission==='granted' && repairing) && !introDismissed &&
      <section className="notification-optin" aria-label="Notification permission">
        <strong>Get message alerts</strong>
        <p>Allow notifications and show unread counts on the installed app icon.</p>
        <div>
          <Button size="small" disabled={changingAlerts} onClick={() => void toggleBrowserAlerts()}>
            {changingAlerts ? 'Turning on…' : repairing ? 'Reconnect alerts' : 'Allow notifications'}
          </Button>
          <Button size="small" variant="ghost" onClick={() => {
            setIntroDismissed(true)
            localStorage.setItem(introPreference,'true')
          }}>Later</Button>
        </div>
        <Notice>{alertError}</Notice>
      </section>}
    {open && host && createPortal(<section id="notification-list" ref={panel} tabIndex={-1}
      className="notification-toast notification-list" aria-label="Notifications">
      <header><Button type="button" size="icon" variant="ghost" className="notification-back"
        aria-label="Back from notifications" onClick={closePanel}><ArrowLeft size={21}/></Button>
        <h2>Notifications</h2><Button size="small" variant="ghost" disabled={saving || !feed?.unread}
          onClick={() => void read()}>Mark all as read</Button></header>
      {browserSupported && permission !== 'denied' && <Button size="small" variant="outline"
        disabled={changingAlerts || (supportsPush && !pushReady)}
        aria-pressed={(supportsPush ? pushActive : browserAlerts) && permission === 'granted'}
        onClick={() => void toggleBrowserAlerts()}>
        {changingAlerts ? 'Updating browser alerts…' : supportsPush && !pushReady ? 'Preparing browser alerts…' :
          (supportsPush ? pushActive : browserAlerts) && permission === 'granted' ? 'Turn off browser alerts' : repairing ? 'Reconnect alerts' : 'Enable browser alerts'}
      </Button>}
      {browserSupported && permission === 'denied' && <p className="muted">Allow notifications for Vesper in your browser or phone settings.</p>}
      {pushActive && permission === 'granted' &&
        <Button size="small" variant="outline" disabled={testing} onClick={()=>void sendTest()}>
          {testing ? 'Sending test…' : 'Send test notification'}
        </Button>}
      {supportsPush && !pushReady && alertError && <Button size="small" variant="ghost" onClick={()=>{
        setAlertError('')
        setPrepareVersion(previous=>previous+1)
      }}>Retry alert setup</Button>}
      {!supportsPush && /iPhone|iPad|iPod/.test(navigator.userAgent) && <p className="muted">Open Vesper from its Home Screen icon to enable phone alerts.</p>}
      {testStatus && <p className="muted" role="status">{testStatus}</p>}
      <Notice>{alertError}</Notice>
      <Notice>{error}</Notice>
      {!feed && !error && <p role="status">Loading…</p>}
      {feed && !feed.items.length && <p>You’re all caught up</p>}
      {feed?.items.map(item => <div key={item.id} className="notification-row" data-unread={!item.read}>
        <button type="button" disabled={saving} className="notification-item" onClick={() => void read(item)}>
          <Avatar name={item.actorName} src={item.avatar} size="small-avatar"/>
          <span className="notification-copy">
            <span>{!item.read && <span className="sr-only">Unread. </span>}<strong>{item.actorName}</strong> {item.message}
              {(item.count ?? 1) > 1 && <span aria-label={item.count + ' messages'}> ×{item.count}</span>}</span>
            <time dateTime={item.createdAt}>{new Date(item.createdAt).toLocaleString()}</time>
          </span>
          {!item.read && <i className="notification-unread" aria-hidden="true"/>}
        </button>
        {item.reviewId && <Button size="icon" variant="ghost" className="notification-heart"
          aria-label={item.liked ? 'Unlike comment' : 'Like comment'} aria-pressed={!!item.liked}
          disabled={saving} onClick={() => void like(item)}><Heart size={17} fill={item.liked ? 'currentColor' : 'none'}/></Button>}
        {item.type === 'follow_request' && <div className="request-actions">
          <Button size="small" disabled={saving} onClick={() => resolve(item.actorId,true)}>Accept</Button>
          <Button size="small" variant="ghost" disabled={saving} onClick={() => resolve(item.actorId,false)}>Decline</Button>
        </div>}
      </div>)}
    </section>, host)}
  </>
}
