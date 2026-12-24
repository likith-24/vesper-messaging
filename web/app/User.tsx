import ReleaseUpdate from './ReleaseUpdate'
import MentionSuggestions from '../components/ui/MentionSuggestions'
import { feedCache } from '../utils/feedCache'
import { lazy, memo, Suspense, type Dispatch, type SetStateAction, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ArrowUpRight, Check, ChevronRight, CircleHelp, Images, LogOut, MessageCircle, Search, ShieldCheck, Sun, UserRound } from 'lucide-react'
import { api, ApiError, message, sharedPostId, sharedReviewId, type Account, type UserPanel } from '../utils/api'
import { getDevice, type Device } from '../crypto/device'
import { Avatar, Button, Input, Notice, VerifiedBadge, dismissBackLayer, setSoundAccount, playChatSound, prepareChatSound } from '../components/ui/ui'
import '../styles/midnight.css'
import '../styles/galaxy.css'
import '../styles/blueprint.css'
import '../styles/polish.css'
import '../styles/chat.css'
import InstallApp from '../features/auth/InstallApp'
import NotificationBell, { type NotificationItem, type UnreadChat } from '../features/notifications/NotificationBell'
import { isTestFixture } from '../utils/test-fixtures'

const Stories = lazy(() => import('../features/stories/Stories'))
const Posts = lazy(() => import('../features/posts/Posts'))
const hubs = ['messages', 'stories', 'posts'] as const
type ChatModule = typeof import('../features/chat/Chat')
let readyChat: ChatModule['default'] | undefined
const loadChat = () => import('../features/chat/Chat').then(module => { readyChat = module.default; return module })
const LazyChat = lazy(loadChat)
type ChatView = ChatModule['default'] | typeof LazyChat
const Modal = lazy(() => import('../components/ui/Modal'))
const PublicProfile = lazy(() => import('../features/auth/PublicProfile'))
const ProfilePhoto = lazy(() => import('../features/auth/ProfilePhoto'))
type Font = 'system' | 'rounded'
const storyBackgrounds = [['auto', 'Auto Color'], ['pure-white', 'Pure White']] as const

const palettes = [
  {id:'midnight-purple',name:'Big Sur Midnight Purple'},
  {id:'obsidian',name:'Obsidian'},
  {id:'pure-white',name:'Pure White'},
  {id:'eye-comfort',name:'Eye Comfort'},
  {id:'blue-hour',name:'Blue Hour'},
] as const

const buttonColors = [
  {id:'red',name:'Deep red',value:'#991f36'},
  {id:'rose',name:'Rose',value:'#ae2c60'},
  {id:'violet',name:'Violet',value:'#6242bd'},
  {id:'blue',name:'Blue',value:'#2459b7'},
  {id:'teal',name:'Teal',value:'#166c64'},
] as const

function FontSettings({font, change}: {font: Font; change: (value: Font) => void}) {
  return <fieldset className="font-settings">
    <legend>Font</legend>
    <div className="font-options">
      <Button variant="outline" type="button" data-font="system" aria-pressed={font === 'system'} onClick={() => change('system')}>System font</Button>
      <Button variant="outline" type="button" data-font="rounded" aria-pressed={font === 'rounded'} onClick={() => change('rounded')}>Rounded font</Button>
    </div>
  </fieldset>
}

const PersonRow = memo(function PersonRow({account,current,online,summary, unread,choose}: {
  account: Account; current: boolean; online: boolean; unread: number; summary?: {text: string; at: string; unread: number}; choose: (a: Account) => void
}) {
  return <button className="person-button" aria-current={current ? 'true' : undefined} onClick={() => choose(account)}>
                <Avatar name={account.name} src={account.avatar} online={online}/><span className="person-name"><strong className="account-name"><span>{account.name}</span>{account.verified && <VerifiedBadge/>}</strong><span>{summary?.text || '@' + account.handle}</span></span>
                {summary && <small>{new Date(summary.at).toLocaleTimeString([], {hour: 'numeric', minute: '2-digit'})}</small>}
                {unread > 0 && <span className="unread-count" aria-label={unread+' unread messages'}>{unread>99 ? '99+' : unread}</span>}
              </button>
})

export default function User() {
  const [panel, setPanel] = useState<UserPanel>()
  const revision = useRef(0)
  const [failure, setFailure] = useState('')
  const refresh = useCallback(async () => {
    const request = ++revision.current
    try {
      const fresh = await api<UserPanel>('user/session')
      if (revision.current !== request) return
      setPanel(old => old && old.account?.id === fresh.account?.id && old.account ? old : fresh)
      setFailure('')
    } catch (e) { if (request === revision.current) setFailure(message(e)) }
  }, [])
  useEffect(() => {
    function switched(e: StorageEvent) { if (e.key === 'vesper.session-change') void refresh() }
    function restored(e: PageTransitionEvent) { if (e.persisted) void refresh() }
    void refresh()
    window.addEventListener('focus', refresh)
    window.addEventListener('vesper-session-expired', refresh)
    window.addEventListener('storage', switched)
    window.addEventListener('pageshow', restored)
    return () => {
      revision.current++
      window.removeEventListener('focus', refresh)
      window.removeEventListener('vesper-session-expired', refresh)
      window.removeEventListener('storage', switched)
      window.removeEventListener('pageshow', restored)
    }
  }, [refresh])
  const changedSession = async () => {
    const url = new URL(location.href)
    if (url.searchParams.has('login')) {
      url.searchParams.delete('login')
      history.replaceState(null, '', url)
    }
    localStorage.setItem('vesper.session-change', crypto.randomUUID())
    setPanel(undefined)
    await refresh()
  }
  return <>{failure && <Notice>{failure} <button onClick={refresh}>Retry</button></Notice>}
    <Workspace key={panel?.account?.id ?? 'guest'} panel={panel} setPanel={setPanel} changedSession={changedSession}/></>
}

function Workspace({panel,setPanel,changedSession}: {panel?: UserPanel; setPanel: Dispatch<SetStateAction<UserPanel | undefined>>; changedSession: () => Promise<void>}) {
  const [active, setActive] = useState<Account>()
  const [chats, setChats] = useState<Account[]>([])
  const [chatView, setChatView] = useState<ChatView>()
  const Chat = chatView ?? LazyChat
  const [sharedPost] = useState(sharedPostId)
  const [sharedReview] = useState(sharedReviewId)
  const [tab, setTab] = useState<(typeof hubs)[number]>(() => sharedPost ? 'posts' : 'messages')
  const pref = (key: string) => panel?.account ? key + '.' + panel.account.id : key
  const saved = (key: string) => localStorage.getItem(pref(key)) ?? localStorage.getItem(key)
  const [theme,setTheme] = useState(() => {
    const savedTheme = saved('vesper.palette')
    return palettes.find(palette => palette.id === savedTheme)?.id ?? 'midnight-purple'
  })
  const [buttonColor,setButtonColor] = useState(() => {
    const value = saved('vesper.button-color') ?? saved('vesper.post-button-color')
    return value && (/^#[0-9a-f]{6}$/i.test(value) || buttonColors.some(color => color.id === value)) ? value : 'red'
  })
  const chosenButton = buttonColors.find(color => color.id === buttonColor)
  const buttonFill = chosenButton?.value ?? buttonColor
  useEffect(() => {
    const root = document.documentElement
    root.dataset.palette = theme
    root.style.setProperty('--vesper-button',buttonFill)
    return () => {
      delete root.dataset.palette
      root.style.removeProperty('--vesper-button')
    }
  }, [theme,buttonFill])
  function chooseButtonColor(value: string) {
    setButtonColor(value)
    localStorage.setItem(pref('vesper.button-color'),value)
  }
  const [appearanceOpen, setAppearanceOpen] = useState(false)
  const [autoplay,setAutoplay] = useState(() => saved('vesper.autoplay') !== 'false')
  const [sendSound, setSendSound] = useState(() => saved('vesper.send-sound') !== 'false')
  const [receiveSound, setReceiveSound] = useState(() => saved('vesper.receive-sound') !== 'false')
  const [mediaFocus, setMediaFocus] = useState(false)
  const [font, setFont] = useState<Font>(() => saved('vesper.font') === 'rounded' ? 'rounded' : 'system')
  const [storyBackground, setStoryBackground] = useState<(typeof storyBackgrounds)[number][0]>(() =>
    saved('vesper.story-background') === 'pure-white' ? 'pure-white' : 'auto')
  const [showTestData, setShowTestData] = useState(() => localStorage.getItem('still.show-test-data') === 'true')
  const [stacked, setStacked] = useState(() => saved('still.layout') === 'stacked')
  const [storyReply, setStoryReply] = useState<{id: string; author: string}>()
  const [storyTarget, setStoryTarget] = useState<{id:string}|undefined>(() => {
    const id = new URLSearchParams(location.search).get('story') ?? sessionStorage.getItem('vesper.shared-story')
    return id && /^[a-f0-9-]{36}$/i.test(id) ? {id} : undefined
  })
  const clearStoryReply = useCallback(() => setStoryReply(undefined), [])
  const [profile, setProfile] = useState<string>()
  const [postTarget, setPostTarget] = useState<{id: string; review?: string}>()
  const [forward, setForward] = useState<string>()
  const [forwardDraft, setForwardDraft] = useState<{peer: string; text: string}>()
  const [unreadChats,setUnreadChats]=useState<Record<string,number>>({})
  const receiveInbox=useCallback((rows:UnreadChat[])=>{
    setUnreadChats(previous=>rows.length===Object.keys(previous).length && rows.every(row=>previous[row.actorId]===row.count)
      ? previous : Object.fromEntries(rows.map(row=>[row.actorId,row.count])))
  },[])
  const [inbox, setInbox] = useState<Record<string, {text: string; at: string; unread: number}>>({})
  const carousel = useRef<HTMLDivElement>(null)
  const messagesHub = useRef<HTMLDivElement>(null)
  const [chatInView, setChatInView] = useState(false)
  const shell = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const viewport = window.visualViewport
    if (!viewport) return
    let frame = 0
    let height = -1
    const syncHeight = () => {
      frame = 0
      const next = Math.floor(viewport.height)
      if (next === height) return
      height = next
      shell.current?.style.setProperty('--still-height', next + 'px')
    }
    const schedule = () => { if (!frame) frame = requestAnimationFrame(syncHeight) }
    syncHeight()
    viewport.addEventListener('resize', schedule)
    return () => { cancelAnimationFrame(frame); viewport.removeEventListener('resize', schedule) }
  }, [])
  const updateInbox = useCallback((id: string, summary: {text: string; at: string; unread: number}) => {
    setInbox(current => {
      const previous = current[id]
      return previous?.at === summary.at && previous.text === summary.text && previous.unread === summary.unread
        ? current : {...current, [id]: summary}
    })
  }, [])

  const navigate = useCallback((hub: (typeof hubs)[number]) => {
    setTab(hub)
    const track = carousel.current
    if (track && innerWidth < 1024) track.scrollTo({left: track.clientWidth * hubs.indexOf(hub)})
    else if (stacked) track?.querySelector('[data-hub="' + hub + '"]')?.scrollIntoView({block: 'start'})
  }, [stacked])
  const [query, setQuery] = useState('')
  const [online, setOnline] = useState<string[]>([])
  const [live, setLive] = useState(false)
  const [device, setDevice] = useState<Device>()
  const [deviceError, setDeviceError] = useState('')
  const [accountOpen, showAccount] = useState(location.hash === '#settings')
  const [settingsClosing, setSettingsClosing] = useState(false)
  const closeTimer = useRef<number>(undefined)
  useEffect(() => () => clearTimeout(closeTimer.current), [])
  const [privacy, setPrivacy] = useState<boolean>()
  function setAccountOpen(open: boolean) {
    clearTimeout(closeTimer.current)
    setSettingsClosing(false)
    if (!open && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
      setSettingsClosing(true)
      closeTimer.current = window.setTimeout(() => { showAccount(false); setSettingsClosing(false) }, 250)
    } else showAccount(open)
    const url = new URL(location.href)
    url.hash = open ? 'settings' : ''
    history.replaceState(history.state, '', url)
  }
  useEffect(() => {
    const sync = () => showAccount(location.hash === '#settings')
    window.addEventListener('hashchange',sync)
    return () => window.removeEventListener('hashchange',sync)
  }, [])
  const [error, setError] = useState(() => new URLSearchParams(location.search).get('login') === 'failed' ? 'Google sign-in could not finish. Try again.' : '')
  const [busy, setBusy] = useState(false)
  const events = useRef(new EventTarget()).current
  const self = panel?.account
  useEffect(() => {
    if (!accountOpen || !self) return
    const controller = new AbortController()
    setPrivacy(undefined)
    api<{relationship:{private_account:boolean}}>('user/accounts/' + self.id + '/profile','GET',undefined,controller.signal)
      .then(result => { if (!controller.signal.aborted) setPrivacy(result.relationship.private_account) })
      .catch(e => { if (!controller.signal.aborted) setError(message(e)) })
    return () => controller.abort()
  }, [accountOpen,self?.id])
  useEffect(() => {
    setSoundAccount(self?.id)
    return () => setSoundAccount(undefined)
  }, [self?.id])
  const signedIn = !!self
  useEffect(() => {
    const hub = messagesHub.current
    if (!hub) return
    const observer = new IntersectionObserver(([entry]) => setChatInView(entry.intersectionRatio >= .08), {threshold: .08})
    observer.observe(hub)
    return () => observer.disconnect()
  }, [signedIn])
  const handle = self?.id
  const testLogin = panel?.testLogin === true
  const testData = testLogin && showTestData
  const profileRevision = useRef(0)

  useEffect(() => {
    if (!handle) return
    const warm = () => { void loadChat().catch(() => {}) }
    if (typeof requestIdleCallback === 'function') {
      const idle = requestIdleCallback(warm, {timeout: 1200})
      return () => cancelIdleCallback(idle)
    }
    const timer = window.setTimeout(warm, 350)
    return () => clearTimeout(timer)
  }, [handle])

  useEffect(() => {
    if (!handle) return
    let disposed = false
    let ws: WebSocket | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    let attempts = 0
    let heartbeat = 0
    let lastPong = 0
    let refreshing = false
    let refreshAgain = false

    function connect() {
      if (disposed || !navigator.onLine || ws?.readyState === WebSocket.OPEN || ws?.readyState === WebSocket.CONNECTING) return
      if (timer) clearTimeout(timer)
      const socket = new WebSocket(location.origin.replace(/^http/, 'ws') + '/api/user/events')
      ws = socket
      socket.onopen = () => {
        feedCache(events).invalidate()
        attempts = 0
        lastPong = Date.now()
        setLive(true)
        syncForeground()
        events.dispatchEvent(new CustomEvent('live', {detail: null}))
      }
      socket.onmessage = ({data}) => {
        if (disposed) return
        if (data === 'pong') lastPong = Date.now()
        else if (data === 'notifications') events.dispatchEvent(new Event('notifications'))
        else if (data === 'incoming-message') playChatSound('receive')
        else if (data === 'stories' || data === 'story-activity') {
          if (data === 'story-activity') feedCache(events).invalidate('user/stories/')
          events.dispatchEvent(new Event(data))
        }
        else if (data === 'privacy') {
          feedCache(events).invalidate()
          events.dispatchEvent(new Event('privacy'))
          events.dispatchEvent(new Event('posts'))
        }
        else if (data === 'posts') events.dispatchEvent(new Event('posts'))
        else if (data === 'presence') refresh()
        else if (/^\d+$/.test(data)) events.dispatchEvent(new CustomEvent('live', {detail: Number(data)}))
        else if (/^typing:\d+$/.test(data)) events.dispatchEvent(new CustomEvent('typing', {detail: Number(data.slice(7))}))
      }
      socket.onclose = () => {
        if (disposed || ws !== socket) return
        setLive(false)
        timer = setTimeout(connect, Math.min(700 * 2 ** attempts++, 8000))
      }
    }

    function refresh() {
      if (disposed || document.hidden) return
      if (refreshing) { refreshAgain = true; return }
      refreshing = true
      const revision = profileRevision.current
      api<{accounts: Account[]; online: string[]}>('user/directory').then(result => {
        if (disposed) return
        setPanel(current => {
          if (!current || revision !== profileRevision.current) return current
          const byId = new Map(current.accounts.map(person => [person.id, person]))
          const people = result.accounts.map(person => {
            const previous = byId.get(person.id)
            return previous?.name === person.name && previous.handle === person.handle && previous.avatar === person.avatar ? previous : person
          })
          const account = people.find(person => person.id === current.account?.id) ?? current.account
          return account === current.account && people.length === current.accounts.length && people.every((person, index) => person === current.accounts[index])
            ? current : {...current, account, accounts: people}
        })
        setOnline(current => current.length === result.online.length && current.every(id => result.online.includes(id)) ? current : result.online)
      }).catch(e => {
        if (!disposed && e instanceof ApiError && e.status === 401) window.dispatchEvent(new Event('vesper-session-expired'))
      }).finally(() => {
        refreshing = false
        if (refreshAgain) { refreshAgain = false; refresh() }
      })
    }

    function goOffline() { ws?.close() }
    function syncForeground() {
      if (ws?.readyState === WebSocket.OPEN) ws.send(document.hidden ? 'background' : 'foreground')
    }
    connect()
    refresh()
    heartbeat = window.setInterval(() => {
      if (ws?.readyState !== WebSocket.OPEN) return
      if (Date.now() - lastPong > 30_000) ws.close()
      else if (document.hidden) ws.send('ping')
      else syncForeground()
    }, 10_000)
    const directory = window.setInterval(refresh, 12_000)
    window.addEventListener('online', connect)
    window.addEventListener('offline', goOffline)
    document.addEventListener('visibilitychange', refresh)
    document.addEventListener('visibilitychange', syncForeground)
    return () => {
      disposed = true
      ws?.close()
      if (timer) clearTimeout(timer)
      clearInterval(heartbeat)
      clearInterval(directory)
      window.removeEventListener('online', connect)
      window.removeEventListener('offline', goOffline)
      document.removeEventListener('visibilitychange', syncForeground)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [handle, events])

  useEffect(() => {
    if (!handle) return
    let alive = true
    setDeviceError('')
    getDevice(handle).then(result => { if (alive) setDevice(result) })
      .catch(error => { if (alive) setDeviceError(message(error)) })
    return () => { alive = false }
  }, [handle])

  async function select(account: Account) {
    setBusy(true); setError('')
    try {
      await api('user/session', 'POST', {id: account.id})
      await changedSession()
    } catch (error) { setError(message(error)) }
    finally { setBusy(false) }
  }

  async function signOut() {
    setBusy(true)
    try {
      await api('user/session', 'DELETE')
      void navigator.clearAppBadge?.().catch(()=>{})
      await navigator.serviceWorker?.getRegistration().then(async registration => {
        if (!registration) return
        const subscription=await registration.pushManager?.getSubscription()
        if (subscription) await subscription.unsubscribe()
        for (const item of await registration.getNotifications({tag:'vesper-inbox'})) item.close()
      }).catch(()=>{})
      await changedSession()
    }
    catch (e) { setBusy(false); setError(message(e)) }
  }

  const choose = useCallback((account: Account) => {
    setStoryReply(undefined)
    setChatView((current: ChatView | undefined) => current ?? readyChat ?? LazyChat)
    setActive(account)
    navigate('messages')
    setChats(previous => previous.some(person => person.id === account.id) ? previous : [...previous, account])
  }, [navigate])
  async function visitNotification(item: NotificationItem) {
    if (item.type === 'message' || item.type === 'story_reply') {
      const person = panel?.accounts.find(account => account.id === item.actorId)
        ?? (await api<{accounts: Account[]}>('user/directory')).accounts.find(account => account.id === item.actorId)
      if (!person) throw new Error('This contact is unavailable.')
      choose(person)
    } else if (item.type === 'story_like') { navigate('stories'); setStoryTarget({id: item.referenceId}) }
    else if (item.type.startsWith('follow_')) { setProfile(item.actorId) }
    else {
      navigate('posts')
      setPostTarget({id: item.referenceId, review: item.reviewId ?? undefined})
    }
  }
  const openMention = useCallback(async (handle: string) => {
    try {
      const account = panel?.accounts.find(a => a.handle === handle)
        ?? (await api<{accounts: Account[]}>('user/directory')).accounts.find(a => a.handle === handle)
      if (!account || account.handle === 'vesper-bot') throw new Error('Profile unavailable.')
      setProfile(account.id)
    } catch (e) { setError(message(e)) }
  }, [panel?.accounts])
  const replyToStory = useCallback((account: Account, id: string) => {
    choose(account)
    setStoryReply({id, author: account.id})
  }, [choose])
  const closeChat = useCallback(() => setActive(undefined), [])
  const mobileBack = useRef<() => boolean>(() => false)
  mobileBack.current = () => {
    if (dismissBackLayer()) return true
    if (tab !== 'messages') { navigate('messages'); return true }
    if (active) { closeChat(); return true }
    return false
  }
  useEffect(() => {
    if (!self) return
    const compact = matchMedia('(max-width: 1023px)')
    const restore = history.scrollRestoration
    history.scrollRestoration = 'manual'
    let armed = history.state?.vesperMobileBack === true
    const arm = () => {
      if (!compact.matches || armed) return
      history.pushState({...history.state, vesperMobileBack: true}, '')
      armed = true
    }
    const back = (event: PopStateEvent) => {
      const wasArmed = armed
      armed = event.state?.vesperMobileBack === true
      if (!wasArmed || armed || !compact.matches) return
      if (mobileBack.current() || !window.confirm('Leave Vesper?')) arm()
      else history.back()
    }
    window.addEventListener('pointerdown', arm, true)
    window.addEventListener('click', arm, true)
    window.addEventListener('keydown', arm, true)
    window.addEventListener('popstate', back)
    return () => {
      history.scrollRestoration = restore
      window.removeEventListener('pointerdown', arm, true)
      window.removeEventListener('click', arm, true)
      window.removeEventListener('keydown', arm, true)
      window.removeEventListener('popstate', back)
    }
  }, [self?.id])
  useEffect(() => {
    if (!self || (!sendSound && !receiveSound)) return
    const unlock = () => prepareChatSound()
    if (navigator.userActivation?.hasBeenActive) unlock()
    window.addEventListener('pointerdown', unlock, {capture: true, once: true})
    window.addEventListener('keydown', unlock, {capture: true, once: true})
    return () => {
      window.removeEventListener('pointerdown', unlock, true)
      window.removeEventListener('keydown', unlock, true)
    }
  }, [receiveSound, self?.id, sendSound])

  const updateProfile = useCallback((account: Account) => {
    profileRevision.current++
    setPanel(current => current?.account?.id === account.id
      ? {...current, account, accounts: current.accounts.map(person => person.id === account.id ? account : person)} : current)
  }, [])
  const accounts = useMemo(() => panel?.accounts.filter(account => !testLogin || testData || account.id === handle || !isTestFixture(account)) ?? [],
    [panel?.accounts, testLogin, testData, handle])
  const directory = useMemo(() => accounts.filter(account => account.id !== handle), [accounts, handle])
  const recipients = useMemo(() => new Map(directory.map(account => [account.id, account])), [directory])
  const results = useMemo(() => {
    const search = query.trim().toLowerCase()
    if (search.startsWith('@')) return directory.filter(account => account.handle.startsWith(search.slice(1)))
    return search ? directory.filter(account => (account.name + ' @' + account.handle).toLowerCase().includes(search)) : directory
  }, [directory, query])

  const unread = Object.values(unreadChats).reduce((total, count) => total + count, 0)
  useEffect(() => { if (self && sharedPost) navigate('posts') }, [self?.id, sharedPost])

  useEffect(() => {
    if (!storyTarget) return
    if (self) { sessionStorage.removeItem('vesper.shared-story'); navigate('stories') }
    else sessionStorage.setItem('vesper.shared-story',storyTarget.id)
  },[self?.id,storyTarget,navigate])
  return <div ref={shell} className={'midnight-user galaxy-user' + (self ? ' signed-in' : '')} data-theme={theme} data-font={font}>
    <header className="topbar float-pill"><div className="topbar-inner">
      <div className="galaxy-brand"><a href="/" className="brand"><span className="brand-mark"><img alt="" width={32} height={32} src="/vesper.svg"/>
        {self && unread > 0 && <span className="vesper-logo-badge" aria-label={unread+' unread messages'}>{unread>99 ? '99+' : unread}</span>}
      </span>Vesper</a></div>
      <div className="header-actions">
        <ReleaseUpdate/>
        <InstallApp/>
        {self && <NotificationBell account={self.id} key={self.id} events={events} visit={visitNotification} onInbox={receiveInbox}/>}
        {self && <Button variant="ghost" className="layout-toggle" onClick={() => { localStorage.setItem(pref('still.layout'), stacked ? 'columns' : 'stacked'); setStacked(!stacked) }}>{stacked ? '◫ Side-by-Side' : '☰ Stacked'}</Button>}
        {!self && <Button variant="ghost" className="appearance-button" onClick={() => setAppearanceOpen(true)}>Appearance</Button>}
        {self ? <Button variant="ghost" className="identity-button" aria-label={self.name + ' account'} onClick={() => setAccountOpen(true)}>
          <Avatar name={self.name} src={self.avatar} size="small-avatar"/><span>{self.name}</span>
        </Button> : null}
      </div>
    </div></header>
    <main className="main-shell">
      {!self && <h1 className="sr-only">Messages</h1>}
      {self && <span className="sr-only" role="status">{live ? 'Live' : 'Reconnecting'}</span>}
      <Notice>{error}</Notice>
      {!self ? <div className="panel workspace signed-out">
        <section className="identity-pane">
          <div className="login-card">
            <span className="empty-icon"><MessageCircle size={28} strokeWidth={1.6}/></span>
            <h2>Welcome to Vesper</h2>
            {panel?.googleLogin && <div className="google-login">
              <p className="muted">Sign in to your private workspace.</p>
              <Button asChild><a href={'/api/user/auth/google/start' + (sharedPost ? '?post=' + sharedPost + (sharedReview ? '&review=' + sharedReview : '') : '')}>
                Continue with Google <ArrowUpRight size={15}/>
              </a></Button>
            </div>}
            {!panel && !error && <p role="status" className="muted">Loading sign-in…</p>}
            {testLogin && <><p className="muted">Choose a local test account to continue.</p>
            <details className="signup"><summary>Create an account</summary>
              <form onSubmit={async event => {
                event.preventDefault()
                const fields = new FormData(event.currentTarget)
                setBusy(true)
                setError('')
                try {
                  await api<Account>('user/accounts', 'POST', {name: fields.get('name'), handle: fields.get('handle')})
                  await changedSession()
                } catch (error) { setError(message(error)) }
                finally { setBusy(false) }
              }}>
                <label>Display name<Input name="name" required maxLength={80}/></label>
                <label>Search ID<Input name="handle" placeholder="your_handle" pattern="[a-zA-Z0-9_]{3,30}" required/></label>
                <Button disabled={busy}>Create account</Button>
              </form>
            </details>
            <div className="identity-list">
              {accounts.map(account => <button className="person-button" key={account.id} disabled={busy} onClick={() => select(account)}>
                <Avatar name={account.name} src={account.avatar}/><span className="person-name"><strong>{account.name}</strong><span>@{account.handle}</span></span><ArrowUpRight size={16}/>
              </button>)}
            </div>
            </>}
          </div>
        </section>
      </div> : <div ref={carousel} className={'hub-track' + (stacked ? ' hub-stacked' : '')} onScroll={event => {
        const track = event.currentTarget
        if (innerWidth < 1024 && track.clientWidth) setTab(hubs[Math.round(track.scrollLeft / track.clientWidth)] ?? 'messages')
      }}>
        <div ref={messagesHub} data-hub="messages" className={'panel float-island workspace ' + (active ? 'show-chat' : '')}>
          <aside className="sidebar"><h2>Messages {unread > 0 && <span className="unread-count">{unread} new</span>}</h2>
            <div className="search"><Search size={17}/><Input aria-label="Find someone" placeholder="Search @username or name" value={query} onChange={event => setQuery(event.target.value)}/></div>
            <div className={query.trim() ? "directory directory-results" : "directory"} aria-label="People">
              {results.map(account => <PersonRow key={account.id} account={account} current={active?.id === account.id}
                online={online.includes(account.id)} summary={inbox[account.id]} unread={unreadChats[account.id] ?? 0} choose={choose}/> )}
              {!results.length && <p className="muted no-results">No matching accounts.</p>}
            </div>
            <div className="sidebar-foot"><ShieldCheck size={16}/> Private conversations</div>
          </aside>
          <section className="chat-area" aria-label="Conversation">
            {!active && <div className="empty-chat"><span className="empty-icon"><MessageCircle size={30} strokeWidth={1.5}/></span><h2>Start a conversation</h2><p className="muted">Choose someone from the list to open a chat.</p></div>}
            <Suspense fallback={<p className="muted no-results" role="status">Opening conversation…</p>}>{chats.map(peer => <Chat key={peer.id} self={self} peer={recipients.get(peer.id) ?? peer} device={device} deviceError={deviceError} fileLimit={panel!.fileLimit}
              visible={active?.id === peer.id && chatInView} selected={active?.id === peer.id}
              storyId={storyReply?.author === peer.id ? storyReply.id : undefined} clearStoryReply={clearStoryReply} onProfile={setProfile} onSummary={updateInbox}
              onMention={openMention} onForward={setForward} forwardDraft={forwardDraft?.peer === peer.id ? forwardDraft : undefined}
              events={events} online={online.includes(peer.id)} onBack={closeChat}/>)}</Suspense>
          </section>
        </div>
        <div data-hub="stories" className="float-island hub-shell"><Suspense fallback={<p role="status">Loading Stories…</p>}><Stories events={events} target={storyTarget} self={self} limit={panel!.storyLimit} dm={replyToStory} active={tab === 'stories'} showTestData={testData} focus={setMediaFocus} background={storyBackground}/></Suspense></div>
        <div data-hub="posts" className="float-island hub-shell"><Suspense fallback={<p role="status">Loading Posts…</p>}><Posts autoplay={autoplay} events={events} onProfile={setProfile} onMention={openMention} target={postTarget} self={self} dm={choose} showTestData={testData} hideTestData={testLogin && !testData} videoLimit={panel!.storyLimit} mediaFocused={mediaFocus}/></Suspense></div>
      </div>}
      {testLogin && <footer className="footer"><span><span className="local-dot"/> Local workspace</span><span><CircleHelp size={14}/> Test identities</span></footer>}
    </main>
    {self && <MentionSuggestions accounts={accounts}/>}
    {self && <nav className="mobile-sections" aria-label="Sections">
      <button aria-pressed={tab === 'messages'} onClick={() => navigate('messages')}><MessageCircle size={20}/>Messages</button>
      <button aria-pressed={tab === 'stories'} onClick={() => navigate('stories')}><Images size={20}/>Stories</button>
      <button aria-pressed={tab === 'posts'} onClick={() => navigate('posts')}><span aria-hidden="true">▦</span>Posts</button>
    </nav>}
    {self && forward && <Suspense fallback={null}><Modal open setOpen={open => { if (!open) setForward(undefined) }} title="Forward message" description="Choose a chat to review and send this text.">
      {directory.map(account => <Button key={account.id} variant="outline" onClick={() => {
        setForwardDraft({peer: account.id, text: forward})
        setForward(undefined)
        choose(account)
      }}>{account.name} @{account.handle}</Button>)}
    </Modal></Suspense>}
    {self && profile && <Suspense fallback={null}><PublicProfile key={profile} id={profile} self={self.id} events={events} openProfile={setProfile}
      close={() => setProfile(undefined)} post={id => { setProfile(undefined); navigate('posts'); setPostTarget({id}) }}/></Suspense>}
    {self && accountOpen && <Suspense fallback={null}><Modal open={accountOpen} setOpen={setAccountOpen} className={settingsClosing ? "account-settings settings-exit" : "account-settings"} title="Account settings" description={'Signed in as @' + self.handle}>
      <section className="settings-group" aria-labelledby="settings-profile">
        <h3 id="settings-profile">Profile</h3>
        <ProfilePhoto account={self} update={updateProfile}/>
        <button type="button" className="settings-row" onClick={() => { setAccountOpen(false); setProfile(self.id) }}>
          <UserRound size={17}/> <span>View profile</span><ChevronRight size={16} aria-hidden="true"/>
        </button>
      </section>
      <section className="settings-group" aria-labelledby="settings-privacy">
      <h3 id="settings-privacy">Privacy</h3>
      <label className="settings-row"><span>Autoplay feed videos</span><input type="checkbox" className="settings-switch" checked={autoplay} onChange={event => {
        setAutoplay(event.target.checked)
        localStorage.setItem(pref('vesper.autoplay'),String(event.target.checked))
      }}/></label>
      <label className="settings-row"><ShieldCheck size={17}/><span>Private account</span>
      <input type="checkbox" className="settings-switch" checked={privacy ?? false} disabled={privacy === undefined || busy}
        onChange={async event => {
          const value = event.target.checked
          setPrivacy(value)
          setBusy(true)
          try {
            await api('user/accounts/' + self.id + '/privacy','PUT',{privateAccount:value})
            events.dispatchEvent(new Event('posts'))
          } catch (e) { setPrivacy(!value); setError(message(e)) } finally { setBusy(false) }
        }}/></label>
      <p className="muted">Only accepted followers can see private Posts and Stories. Your follower and following lists are visible only to you.</p>
      </section>
      <section className="settings-group" aria-labelledby="settings-preferences">
        <h3 id="settings-preferences">Preferences</h3>
        <button type="button" className="settings-row" onClick={() => { setAccountOpen(false); setAppearanceOpen(true) }}>
          <Sun size={17}/> <span>Appearance</span><ChevronRight size={16} aria-hidden="true"/>
        </button>
      </section>
      <button type="button" className="settings-row settings-signout" disabled={busy} onClick={signOut}><LogOut size={17}/> <span>Sign Out</span></button>
    </Modal></Suspense>}
    {appearanceOpen && <Suspense fallback={null}><Modal open setOpen={setAppearanceOpen} className="appearance-sheet" title="Appearance" description="Choose your display and sound settings on this device.">
      <fieldset className="palette-options"><legend>Color palette</legend>
        {palettes.map(palette => <Button key={palette.id} data-preset={palette.id} size="small" variant="outline"
          aria-pressed={theme===palette.id} onClick={()=>{
            setTheme(palette.id)
            localStorage.setItem(pref('vesper.palette'),palette.id)
          }}><span className="swatch-preview" aria-hidden="true"/>{palette.name}</Button>)}
      </fieldset>
      <fieldset className="font-settings">
        <legend>Button color</legend>
        <div className="button-color-options">
          {buttonColors.map(color => <button key={color.id} type="button" className="button-color-swatch"
            title={color.name} aria-label={color.name} aria-pressed={buttonColor === color.id}
            style={{backgroundColor:color.value}} onClick={() => chooseButtonColor(color.id)}>
            {buttonColor === color.id && <Check size={18} aria-hidden="true"/>}
          </button>)}
          <input type="color" className="custom-button-color" aria-label="Custom RGB button color" title="Custom RGB button color"
            value={buttonFill} onChange={event => chooseButtonColor(event.target.value)}/>
        </div>
      </fieldset>
      <fieldset className="font-settings">
        <legend>Story background</legend>
        <div className="font-options">
          {storyBackgrounds.map(([value, label]) => <Button key={value} type="button" variant="outline"
            aria-pressed={storyBackground === value} onClick={() => {
              setStoryBackground(value)
              localStorage.setItem(pref('vesper.story-background'), value)
            }}>{label}</Button>)}
        </div>
      </fieldset>
      <FontSettings font={font} change={value => {
        localStorage.setItem(pref('vesper.font'), value)
        setFont(value)
      }}/>
      <label className="test-data-option"><input type="checkbox" className="settings-switch" checked={sendSound} onChange={event => {
        setSendSound(event.target.checked)
        localStorage.setItem(pref('vesper.send-sound'), String(event.target.checked))
      }}/> Message send sound</label>
      <label className="test-data-option"><input type="checkbox" className="settings-switch" checked={receiveSound} onChange={event => {
        setReceiveSound(event.target.checked)
        localStorage.setItem(pref('vesper.receive-sound'), String(event.target.checked))
      }}/> Message received sound</label>
      {testLogin && <label className="test-data-option"><input type="checkbox" className="settings-switch" checked={showTestData} onChange={event => {
        const enabled = event.target.checked
        localStorage.setItem('still.show-test-data', String(enabled))
        setShowTestData(enabled)
      }}/> Show local test data</label>}
    </Modal></Suspense>}
  </div>
}
