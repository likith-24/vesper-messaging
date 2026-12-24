import { lazy, memo, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { createPortal } from 'react-dom'
import { ArrowDown, ArrowLeft, ArrowUp, Send, Check, CheckCheck, File, Forward, LockKeyhole, Ellipsis, Mic, Paperclip, Pencil, Plus, Reply, RotateCcw, Smile, X } from 'lucide-react'
import { api, ApiError, message, mib, upload, type Account, type Conversation, type Page, type Payload, type ReplyQuote, type Ticket, type WireMessage } from '../../utils/api'
import { checkPin, localBotDevice, localBotReply, open, registered, removeFile, seal, sealFile, type Device, type SealedFile } from '../../crypto/device'
import { Avatar, Button, Notice, VerifiedBadge, dismissBackLayer, useBackLayer, playChatSound, prepareChatSound } from '../../components/ui/ui'
import Modal from '../../components/ui/Modal'
import type { WireReaction } from '../../utils/api'

import {isReaction, quickReactions} from './reactions'
type Reactions = Record<string, string>
type DecodedReaction = {ciphertext: string; emoji?: string}
const estimateRow = () => 80
const messageTime = new Intl.DateTimeFormat(undefined,{hour: 'numeric', minute: '2-digit'})
const messageDate = new Intl.DateTimeFormat(undefined,{dateStyle:'medium'})
const fullTimestamp = new Intl.DateTimeFormat(undefined,{dateStyle:'full',timeStyle:'short'})
const EmojiTray = lazy(() => import('./EmojiTray'))
const Attachment = lazy(() => import('./Attachment'))
const VoiceDraft = lazy(() => import('./Attachment').then(module => ({default: module.VoiceDraft})))
type Progress = {value: number; paint?: (value: number) => void}
type Entry = {id: string; own: boolean; text?: string; wire?: WireMessage; verified?: boolean; file?: Payload['file']; reply?: ReplyQuote; phase?: string; progress?: Progress; failed?: boolean; error?: string}
type Packet = {storyId?: string; id: string; ciphertext: string; attachment?: string; botReply?: {id: string; ciphertext: string}}
type Job = {storyId?: string; id: string; text: string; reply?: ReplyQuote; file?: File; duration?: number; sealed?: SealedFile; ticket?: Ticket; uploaded?: boolean; packet?: Packet;
  controller?: AbortController; auto?: boolean; attempts?: number}

function UploadRing({progress}: {progress: Progress}) {
  const element = useRef<HTMLSpanElement>(null)
  const arc = useRef<SVGCircleElement>(null)
  useLayoutEffect(() => {
    function paint(value: number) {
      element.current?.setAttribute('aria-valuenow',String(Math.round(value * 100)))
      arc.current?.setAttribute('stroke-dashoffset',String((1-value)*100))
    }
    progress.paint = paint
    paint(progress.value)
    return () => { delete progress.paint }
  }, [progress])
  return <span ref={element} className="chat-upload-progress" role="progressbar" aria-label="Upload progress" aria-valuemin={0} aria-valuemax={100}>
    <svg viewBox="0 0 20 20" aria-hidden="true">
      <circle cx="10" cy="10" r="7"/>
      <circle ref={arc} cx="10" cy="10" r="7" pathLength="100" strokeDasharray="100"/>
    </svg>
  </span>
}

import PostText from "../posts/PostText"

const MessageRow = memo(function MessageRow({entry, self, peer, peerName, armor, retry, cancel, onReply, reactions, react, grouped, onForward, onEdit, onJump,onMention}: {
  entry: Entry; self: string; peer: string; armor: string; retry: (id: string) => void; cancel: (id: string) => void; onReply: (entry: Entry) => void
  reactions?: Reactions; react?: (entry: Entry, emoji: string) => void; grouped: boolean
  onMention:(handle:string)=>void; peerName: string; onForward?: (text: string) => void; onEdit?: (entry: Entry) => void; onJump: (id: string, from?: string) => void
}) {
  const pointer = useRef<{x:number; y:number} | undefined>(undefined)
  const row = useRef<HTMLElement>(null)
  const reactionPanel = useRef<HTMLDivElement>(null)
  const touchAt = useRef(-Infinity)
  const [picker, setPicker] = useState<'quick' | 'all'>()
  const [actionsOpen,setActionsOpen] = useState(false)
  const optionsButton = useRef<HTMLButtonElement>(null)
  const moreReactions = useRef<HTMLButtonElement>(null)
  const returnToQuick = useRef(false)
  const press = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const lastTap = useRef(0)
  const interactive = 'button,a,input,audio,video'
  function closeActions(returnFocus = false) {
    setPicker(undefined)
    setActionsOpen(false)
    if (returnFocus) optionsButton.current?.focus({preventScroll:true})
  }
  function back() {
    if (picker === 'all') { returnToQuick.current = true; setPicker('quick') }
    else closeActions(true)
  }
  useBackLayer(actionsOpen, back)
  useEffect(() => {
    if (!actionsOpen) return
    function outside(event: MouseEvent) {
      if (!(event.target instanceof Element) || event.target.closest('.chat-header .mobile-back') ||
          reactionPanel.current?.contains(event.target) ||
          (row.current?.contains(event.target) && (!picker || event.target.closest('.chat-message-actions,.chat-options')))) return
      if (picker) { event.preventDefault(); event.stopPropagation() }
      setPicker(undefined)
      setActionsOpen(false)
    }
    document.addEventListener('click', outside, true)
    return () => document.removeEventListener('click', outside, true)
  }, [actionsOpen, picker])
  useLayoutEffect(() => {
    if (picker === 'quick' && returnToQuick.current) {
      returnToQuick.current = false
      moreReactions.current?.focus({preventScroll:true})
    }
  }, [picker])
  useEffect(() => () => clearTimeout(press.current), [])
  const badges = Object.values(reactions ?? {}).filter(Boolean)
  const reactionHost = picker && row.current?.closest('.chat-scroll-zone')
  return <article ref={row} className={'message-row ' + (entry.own ? 'own' : 'received') + (grouped ? ' grouped' : '')}
    data-message-id={entry.id} data-picker={!!picker}
    onContextMenu={event => {
      if (!react || performance.now() - touchAt.current < 1200 || (event.target as HTMLElement).closest(interactive)) return
      event.preventDefault()
      setActionsOpen(true)
      setPicker('quick')
    }}
    onPointerDown={event => {
      if ((event.target as HTMLElement).closest(interactive) || event.button !== 0) return
      if (event.pointerType === 'touch') touchAt.current = performance.now()
      clearTimeout(press.current)
      pointer.current = {x:event.clientX,y:event.clientY}
      if (react && event.pointerType === 'touch') press.current = setTimeout(() => {
        pointer.current = undefined
        optionsButton.current?.focus({preventScroll:true})
        if (picker) back()
        else { setActionsOpen(true); setPicker('quick') }
      }, 450)
    }}
    onPointerMove={event => {
      const start = pointer.current
      if (start && Math.hypot(event.clientX-start.x,event.clientY-start.y)>12) clearTimeout(press.current)
    }}
    onPointerCancel={() => { clearTimeout(press.current); pointer.current = undefined }}
    onPointerUp={event => {
      clearTimeout(press.current)
      const start = pointer.current
      pointer.current = undefined
      if (!start) return
      const dx = event.clientX-start.x
      const dy = event.clientY-start.y
      if (entry.verified && Math.abs(dx)>54 && Math.abs(dx)>Math.abs(dy)*1.5) onReply(entry)
      else if (react && event.pointerType === 'touch' && Math.hypot(dx,dy)<12) {
        const now = performance.now()
        if (lastTap.current && now-lastTap.current<300) { react(entry,quickReactions[0]); lastTap.current=0 }
        else lastTap.current=now
      }
    }}
    onDoubleClick={event => {
      if (!(event.target as HTMLElement).closest(interactive)) react?.(entry,quickReactions[0])
    }}
    onKeyDown={event => {
      if (event.key === 'Escape' && actionsOpen) { event.stopPropagation(); back() }
    }}>
    <div className="message-bubble">
      {entry.reply && <button className="reply-quote" type="button" onClick={() => onJump(entry.reply!.id,entry.id)}>
        <span>{entry.reply.sender === self ? 'You' : peerName}</span><q>{entry.reply.text}</q>
      </button>}
      {entry.text && <div className="message-text"><PostText text={entry.text} onMention={onMention}/></div>}
      {entry.file && (entry.wire ? <Suspense fallback={<p>Loading attachment…</p>}>
        <Attachment self={self} peer={peer} armor={armor} wire={entry.wire} meta={entry.file}/>
      </Suspense> : <span className="pending-file"><File size={17}/>{entry.file.name}</span>)}
      {entry.progress && <UploadRing progress={entry.progress}/>}
      {badges.length > 0 && <span key={badges.join(' ')} className="reaction-badge" aria-label="Message reactions">{badges.join(' ')}</span>}
    </div>
    <div className="message-meta">
      {entry.phase ? <span>{entry.phase}</span> : entry.wire && <time dateTime={entry.wire.createdAt}
        title={fullTimestamp.format(new Date(entry.wire.createdAt))}>{messageTime.format(new Date(entry.wire.createdAt))}</time>}
      {entry.own && !entry.phase && (entry.wire?.readAt
        ? <span className="read-ticks" title="Read" aria-label="Read"><CheckCheck size={15}/></span>
        : <span title="Sent" aria-label="Sent"><Check size={13}/></span>)}
      {(entry.wire?.editVersion ?? 0) > 0 && <span>Edited</span>}
      {entry.verified && <button ref={optionsButton} type="button" className="chat-message-tool chat-options"
        aria-label="Message options" aria-expanded={actionsOpen}
        onClick={() => actionsOpen ? closeActions() : setActionsOpen(true)}><Ellipsis size={17}/></button>}
      {entry.failed && <Button size="small" variant="ghost" onClick={() => retry(entry.id)}><RotateCcw size={13}/> Retry</Button>}
      {entry.file && entry.phase && !entry.failed && entry.phase !== 'Sending' && <Button size="small" variant="ghost" onClick={() => cancel(entry.id)}><X size={13}/> Cancel</Button>}
    </div>
    {actionsOpen && <div className="chat-message-actions" role="group" aria-label="Message actions">
      {react && <button className="chat-message-tool" type="button" aria-label="React to message" aria-expanded={!!picker}
        onClick={() => setPicker(picker ? undefined : 'quick')}><Smile size={16}/></button>}
      <button className="chat-message-tool" type="button" aria-label="Reply to message" onClick={() => {closeActions(); onReply(entry)}}><Reply size={16}/></button>
      {onForward && entry.text && <button className="chat-message-tool" type="button" aria-label="Forward message"
        onClick={() => {closeActions(); onForward(entry.text!)}}><Forward size={16}/></button>}
      {onEdit && entry.text && <button className="chat-message-tool" type="button" aria-label="Edit message"
        onClick={() => {closeActions(); onEdit(entry)}}><Pencil size={15}/></button>}
    </div>}
    {picker && react && reactionHost && createPortal(<div ref={reactionPanel} className="chat-reaction-popover" role="group"
      aria-label="Quick reactions" data-reaction-for={entry.id}>
      {picker === 'all' ? <Suspense fallback={<span role="status">Loading emojis…</span>}><EmojiTray back={back}
        choose={value => {react(entry,value); closeActions(true)}}/></Suspense> :
        <div className="chat-quick-reactions">
          {quickReactions.map(value => <button type="button" key={value} aria-pressed={reactions?.[self] === value}
            onClick={() => {react(entry,value); closeActions(true)}}>{value}</button>)}
          <button ref={moreReactions} type="button" aria-label="More reactions" onClick={() => setPicker('all')}><Plus size={16}/></button>
          <button type="button" aria-label="Close reactions" onClick={() => closeActions(true)}><X size={15}/></button>
        </div>}
    </div>,reactionHost)}
    {entry.error && <p className="message-error">{entry.error}</p>}
  </article>
})

export default memo(function Chat({self, peer, device, deviceError, fileLimit, visible, selected, events, onBack, online, onSummary, storyId, clearStoryReply, onProfile, onMention, onForward, forwardDraft}: {
  self: Account; peer: Account; device?: Device; deviceError: string; fileLimit: number;
  visible: boolean; selected: boolean; events: EventTarget; onBack: () => void; online: boolean
  onSummary: (id: string, summary: {text: string; at: string; unread: number}) => void
  storyId?: string; clearStoryReply: () => void
  onMention:(handle:string)=>void
  onProfile: (id: string) => void
  onForward: (text: string) => void; forwardDraft?: {text: string}
}) {
  const bot = peer.handle === 'vesper-bot'
  const [conversation, setConversation] = useState<Conversation>()
  const [armor, setArmor] = useState('')
  const [ownVersion, setOwnVersion] = useState('')
  const [pin, setPin] = useState<{fingerprint: string; verified: boolean}>()
  const [verifyError, setVerifyError] = useState('')
  const [error, setError] = useState('')
  const [entries, setEntries] = useState<Entry[]>([])
  const currentEntries = useRef(entries)
  currentEntries.current = entries
  const [more, setMore] = useState(false)
  const [olderBusy, setOlderBusy] = useState(false)
  const loadingHistory = useRef(false)
  const [draft, setDraft] = useState('')
  const [editing,setEditing] = useState<Entry>()
  const savedDraft = useRef('')
  const [savingEdit,setSavingEdit] = useState(false)
  const editInFlight = useRef(false)
  const [emojiOpen,setEmojiOpen] = useState(false)
  const [voiceOpen, setVoiceOpen] = useState(false)
  useBackLayer(visible && emojiOpen, () => { setEmojiOpen(false); composer.current?.focus({preventScroll:true}) })
  const chatVisible = useRef(visible)
  chatVisible.current = visible
  useEffect(() => { if (!visible) { setVoiceOpen(false); setEmojiOpen(false) } }, [visible])
  useEffect(() => { if (forwardDraft) setDraft(forwardDraft.text) }, [forwardDraft])
  const [replying, setReplying] = useState<Entry>()
  const input = useRef<HTMLInputElement>(null)
  const composer = useRef<HTMLTextAreaElement>(null)
  const scroller = useRef<HTMLDivElement>(null)
  const jobs = useRef(new Map<string, Job>()).current
  const bottom = useRef(true)
  const scrollAway = useRef(false)
  const [awayFromLatest, setAwayFromLatest] = useState(false)
  const [quotedMessage, setQuotedMessage] = useState<string>()
  const [returnToReply,setReturnToReply] = useState<string>()
  const scrollAction = useRef<'end' | number | {id:string} | undefined>(undefined)
  const before = useRef<number | undefined>(undefined)
  const alive = useRef(true)
  const base = conversation && 'user/conversations/' + conversation.id
  const ready = !!(device && pin?.verified && armor && conversation)
  const [reactions, setReactions] = useState<Record<number, Reactions>>({})
  const currentReactions = useRef(reactions)
  currentReactions.current = reactions
  const decoded = useRef<{armor: string; rows: Map<string, DecodedReaction>}>(undefined)
  const [typing, setTyping] = useState(false)
  const lastTyping = useRef(0)
  const reactionWrites = useRef(new Set<number>())
  const [firstLoaded, lastLoaded] = useMemo(() => [
    entries.find(entry => entry.wire)?.wire?.sequence,
    entries.reduce((latest, entry) => entry.wire?.sequence ?? latest, 0),
  ], [entries])

  useEffect(() => {
    if (!visible || !conversation) return
    let timer: ReturnType<typeof setTimeout>
    const update = (event: Event) => {
      if ((event as CustomEvent).detail !== conversation.id) return
      setTyping(true)
      clearTimeout(timer)
      timer = setTimeout(() => setTyping(false), 3500)
    }
    events.addEventListener('typing', update)
    return () => { events.removeEventListener('typing', update); clearTimeout(timer); setTyping(false) }
  }, [visible, conversation, events])

  const react = useCallback(async (entry: Entry, emoji: string) => {
    if (!ready || !entry.wire || !conversation) return
    const {sequence} = entry.wire
    if (reactionWrites.current.has(sequence)) return
    reactionWrites.current.add(sequence)
    const chosen = currentReactions.current[sequence]?.[self.id] === emoji ? '' : emoji
    try {
      const ciphertext = await seal(self.id, peer.id, armor, {id: entry.id, chat: conversation.id, text: '', reaction: chosen})
      await api(base + '/reactions', 'POST', {target: sequence, ciphertext})
      setReactions(current => ({...current, [sequence]: {...current[sequence], [self.id]: chosen}}))
    } catch (error) { setError(message(error)) }
    finally { reactionWrites.current.delete(sequence) }
  }, [ready, conversation, self.id, peer.id, armor, base])

  useEffect(() => {
    const controller = new AbortController()
    let generation = 0
    const refresh = () => {
      const ticket = ++generation
      api<Conversation>('user/peers/' + peer.id + '/conversation','POST',undefined,controller.signal)
        .then(value => { if (ticket === generation) { setConversation(value); setError('') } })
        .catch(e => { if (!controller.signal.aborted && ticket === generation) {
          if (e instanceof ApiError && (e.status === 403 || e.status === 404)) {
            setEntries([]); setReactions({}); setMore(false)
          }
          setConversation(undefined); setError(message(e))
        } })
    }
    refresh()
    events.addEventListener('privacy',refresh)
    const reconnect = (e: Event) => { if ((e as CustomEvent).detail === null) refresh() }
    events.addEventListener('live',reconnect)
    return () => { generation++; controller.abort(); events.removeEventListener('privacy',refresh); events.removeEventListener('live',reconnect) }
  }, [peer.id,events])

  useEffect(() => {
    if (!device || !visible) return
    const own = device
    let active = true
    async function readDevice() {
      try {
        const result = bot ? await localBotDevice(self.id, peer.id, own) : await registered(peer.id, self.id)
        if (!active) return
        if (!result.publicKey) { setArmor(''); setPin(undefined); return }
        const status = await checkPin(self.id, peer.id, result.publicKey)
        if (!active) return
        if ('ownVersion' in result && typeof result.ownVersion === 'string') setOwnVersion(result.ownVersion)
        setVerifyError(''); setArmor(result.publicKey)
        setPin(current => current?.fingerprint === status.fingerprint && (current.verified || !status.verified) ? current : status)
      } catch (error) {
        if (active) { setArmor(''); setPin(undefined); setVerifyError(message(error)) }
      }
    }
    void readDevice()
    if (bot) return () => { active = false }
    const timer = window.setInterval(readDevice, 4000)
    return () => { active = false; clearInterval(timer) }
  }, [bot, device, peer.id, self.id, visible])

  useEffect(() => () => {
    alive.current = false
    for (const job of jobs.values()) {
      job.controller?.abort()
      if (job.sealed) void removeFile(job.sealed.name)
    }
  }, [jobs])

  const merge = useCallback((items: Entry[]) => {
    if (!items.length || !alive.current) return
    setEntries(previous => {
      const last = previous.at(-1)
      if (items.length === 1 && !items[0].wire && last?.id === items[0].id && !last.wire) return [...previous.slice(0, -1), items[0]]
      let sequence = last?.wire?.sequence ?? 0
      if ((!last || last.wire) && items.every(item => {
        if (!item.wire || item.wire.sequence <= sequence) return false
        sequence = item.wire.sequence
        return true
      })) return [...previous, ...items]

      const index = new Map(previous.map(item => [item.id, item]))
      let changed = false
      for (const item of items) {
        const existing = index.get(item.id)
        if (existing?.wire && !item.wire) continue
        if (existing?.wire && item.wire) {
          const previousEdit = existing.wire.editVersion ?? 0
          const edit = item.wire.editVersion ?? 0
          if (previousEdit > edit) continue
          if (existing.verified === item.verified && existing.text === item.text && existing.file?.id === item.file?.id &&
              previousEdit === edit && existing.wire.readAt === item.wire.readAt) continue
        }
        index.set(item.id, item)
        changed = true
      }
      return changed ? Array.from(index.values()).sort((a, b) => (a.wire?.sequence ?? Infinity) - (b.wire?.sequence ?? Infinity)) : previous
    })
  }, [])

  const applyReadThrough = useCallback((sequence: number | null) => {
    if (!sequence) return
    setEntries(previous => {
      let changed = false
      const next = previous.map(entry => {
        if (!entry.own || !entry.wire || entry.wire.sequence > sequence || entry.wire.readAt) return entry
        changed = true
        return {...entry, wire: {...entry.wire, readAt: new Date().toISOString()}}
      })
      return changed ? next : previous
    })
  }, [])

  const readable = useCallback(async (wire: WireMessage): Promise<Entry> => {
    const own = wire.sender === self.id
    if (!device || (!own && (!pin?.verified || !armor))) return {id: wire.id, own, wire, text: 'Waiting for chat keys…'}
    try {
      const payload = await open(self.id, peer.id, armor, conversation!.id, wire)
      return {id: wire.id, own, wire, verified: true, text: payload.text, file: payload.file, reply: payload.reply}
    } catch (error) {
      const text = error instanceof Error && error.message === 'This message was encrypted for another browser.'
        ? error.message : 'Message could not be verified on this device.'
      return {id: wire.id, own, wire, text}
    }
  }, [armor, conversation, device, ownVersion, peer.id, pin?.verified, self.id])

  useEffect(() => {
    if (!visible || !ready || !firstLoaded || !lastLoaded || !conversation) return
    const controller = new AbortController()
    let running = false
    let pending = false
    async function refresh() {
      if (document.hidden || controller.signal.aborted) return
      if (running) { pending = true; return }
      running = true
      try {
        const rows = await api<WireReaction[]>(base + '/reactions?from=' + firstLoaded + '&through=' + lastLoaded + '&includeEdits=true', 'GET', undefined, controller.signal)
        const updates = rows.filter(row => row.editVersion)
        if (updates.length) {
          const bySequence = new Map(currentEntries.current.map(entry => [entry.wire?.sequence, entry.wire]))
          const edited = await Promise.all(updates.flatMap(row => {
            const wire = bySequence.get(row.sequence)
            return wire && (wire.editVersion ?? 0) < row.editVersion! ? [readable({...wire, ...row})] : []
          }))
          if (!controller.signal.aborted && edited.length) merge(edited)
        }
        const previous = decoded.current?.armor === armor ? decoded.current.rows : undefined
        const cache = new Map<string, DecodedReaction>()
        const next: Record<number, Reactions> = {}
        await Promise.all(rows.filter(row => !row.editVersion).map(async row => {
          const key = row.sequence + '/' + row.sender
          let entry = previous?.get(key)
          if (entry?.ciphertext !== row.ciphertext) {
            entry = {ciphertext: row.ciphertext}
            try {
              const payload = await open(self.id, peer.id, armor, conversation!.id, {...row, attachment: null, createdAt: '', readAt: null})
              if (payload.reaction && isReaction(payload.reaction)) entry.emoji = payload.reaction
            } catch { /* Ignore reactions that do not authenticate. */ }
          }
          cache.set(key, entry)
          if (entry.emoji) (next[row.sequence] ??= {})[row.sender] = entry.emoji
        }))
        if (controller.signal.aborted) return
        decoded.current = {armor, rows: cache}
        setReactions(current => {
          let changed = Object.keys(current).length !== Object.keys(next).length
          for (const [id, group] of Object.entries(next)) {
            const key = Number(id)
            const earlier = current[key]
            const actors = Object.keys(group)
            if (earlier && actors.length === Object.keys(earlier).length && actors.every(actor => group[actor] === earlier[actor])) next[key] = earlier
            else changed = true
          }
          return changed ? next : current
        })
      } catch { /* Retry on the next update. */ }
      finally {
        running = false
        if (pending) { pending = false; void refresh() }
      }
    }
    const update = (event: Event) => {
      const id = (event as CustomEvent).detail
      if (id === null || id === conversation.id) void refresh()
    }
    void refresh()
    const retry = setInterval(refresh, 10000)
    events.addEventListener('live', update)
    document.addEventListener('visibilitychange', refresh)
    return () => { controller.abort(); clearInterval(retry); events.removeEventListener('live', update); document.removeEventListener('visibilitychange', refresh) }
  }, [visible, ready, firstLoaded, lastLoaded, conversation, base, self.id, peer.id, armor, events, readable, merge])

  useEffect(() => {
    if (!base) return
    const controller = new AbortController()
    let running = false
    let again = false
    let cursor: number | undefined
    async function sync() {
      if (running) { again = true; return }
      running = true
      try {
        do {
          again = false
          const initial = cursor === undefined
          const page: Page = await api(base + '/messages' + (initial ? '' : '?after=' + cursor), 'GET', undefined, controller.signal)
          applyReadThrough(page.readThrough)
          const newItems = await Promise.all(page.messages.map(readable))
          if (controller.signal.aborted) return
          const latest = page.messages.at(-1)?.sequence
          cursor = latest ?? cursor ?? 0
          if (initial) {
            before.current = page.messages[0]?.sequence
            setMore(page.more)
          }
          if (newItems.length && bottom.current) scrollAction.current = 'end'
          merge(newItems)
          if (!initial && page.more) again = true
        } while (again)
      } catch (error) {
        if (!controller.signal.aborted && error instanceof ApiError && error.status === 404) setError(message(error))
      } finally { running = false }
    }
    const update = (event: Event) => {
      const id = (event as CustomEvent).detail
      if (id === null || id === conversation!.id) void sync()
    }
    events.addEventListener('live', update)
    const recovery = setInterval(() => { if (chatVisible.current && !document.hidden) void sync() }, 10_000)
    void sync()
    return () => {
      controller.abort()
      events.removeEventListener('live', update)
      clearInterval(recovery)
    }
  }, [applyReadThrough, base, conversation, events, merge, readable])

  const seenThrough = useRef(0)
  const reportedThrough = useRef(0)
  useEffect(() => {
    function updateSummary() {
      let latest: Entry | undefined
      let newestIncoming = 0
      for (let index = entries.length-1; index >= 0; index--) {
        const entry = entries[index]
        if (!entry.wire) continue
        latest ??= entry
        if (!entry.own) { newestIncoming = entry.wire.sequence; break }
      }
      if (!latest?.wire) return
      if (visible && !document.hidden) {
        seenThrough.current = Math.max(seenThrough.current, newestIncoming)
      }
      const through = seenThrough.current
      onSummary(peer.id, {
        text: (latest.text || latest.file?.name || 'Attachment').slice(0,80),
        at: latest.wire.createdAt,
        unread: entries.filter(entry => !entry.own && entry.wire && !entry.wire.readAt && entry.wire.sequence > through).length,
      })
      if (!base || through <= reportedThrough.current) return
      const previous = reportedThrough.current
      reportedThrough.current = through
      void api(base + '/read','POST',{through}).catch(() => {
        if (reportedThrough.current === through) reportedThrough.current = previous
      })
    }
    updateSummary()
    document.addEventListener('visibilitychange',updateSummary)
    return () => document.removeEventListener('visibilitychange',updateSummary)
  }, [base, entries, onSummary, peer.id, visible])

  // Re-read already paginated history when the peer's pin becomes available.
  useEffect(() => {
    if (!ready) return
    const locked = entries.filter(entry => entry.wire && entry.text === 'Waiting for chat keys…')
    if (!locked.length) return
    let active = true
    void Promise.all(locked.map(entry => readable(entry.wire!))).then(items => { if (active) merge(items) })
    return () => { active = false }
  }, [entries, merge, readable, ready])

  const scrollElement = useCallback(() => scroller.current, [])
  const itemKey = useCallback((index: number) => entries[index].id, [entries])
  const list = useVirtualizer({count: entries.length, getScrollElement: scrollElement, estimateSize: estimateRow, overscan: 8,
    enabled: visible, getItemKey: itemKey, directDomUpdates: true})

  useLayoutEffect(() => {
    if (!visible || scrollAction.current === undefined || !entries.length) return
    const action = scrollAction.current
    scrollAction.current = undefined
    if (action === 'end') list.scrollToIndex(entries.length - 1, {align: 'end'})
    else if (typeof action === 'number') list.scrollToIndex(action, {align: 'start'})
    else {
      const index = entries.findIndex(entry => entry.id === action.id)
      if (index >= 0) list.scrollToIndex(index,{align:'center'})
    }
  }, [entries, list, visible])

  const loadOlder = useCallback(async (target?: string) => {
    if (!before.current || loadingHistory.current) return
    loadingHistory.current = true
    setOlderBusy(true)
    try {
      let found = false
      let remaining = true
      let cursor = before.current
      const items: Entry[] = []
      do {
        const page: Page = await api(base + '/messages?before=' + cursor)
        if (!alive.current) return
        applyReadThrough(page.readThrough)
        remaining = page.more && page.messages.length > 0
        if (!page.messages.length) break
        items.push(...await Promise.all(page.messages.map(readable)))
        cursor = page.messages[0].sequence
        found = !!target && page.messages.some(row => row.id === target)
      } while (target && !found && remaining && alive.current)
      if (items.length) {
        before.current = cursor
        const row = list.getVirtualItems().find(item => item.end > (scroller.current?.scrollTop ?? 0))
        scrollAction.current = found && target ? {id:target} : (row?.index ?? 0) + items.length
        if (found) setQuotedMessage(target)
        merge(items)
      }
      setMore(remaining)
      if (target && !found) setError('The original message is unavailable.')
    } catch (error) { setError(message(error)) }
    finally { loadingHistory.current = false; setOlderBusy(false) }
  }, [base, applyReadThrough, readable, merge, list])

  const run = useCallback(async (id: string) => {
    const job = jobs.get(id)
    if (!job || job.controller || !ready || !device) return
    const controller = new AbortController()
    const {signal} = controller
    job.controller = controller
    job.attempts = (job.attempts ?? 0) + 1
    job.auto = false
    const file = job.file && {name: job.file.name, type: job.file.type, size: job.file.size, id: '', duration: job.duration}
    const show = (phase: string, progress?: Progress, failed = false, detail?: string) =>
      merge([{id, own: true, text: job.text, file, reply: job.reply, phase, progress, failed, error: detail}])
    show(job.file ? 'Encrypting' : 'Sending')

    try {
      if (!job.packet) {
        if (job.file && file) {
          job.sealed ??= await sealFile(self.id, peer.id, armor, job.file, id, signal)
          signal.throwIfAborted()
          if (!job.uploaded) {
            job.ticket = await api<Ticket>(base + '/uploads', 'POST', {size: job.sealed.file.size, checksum: job.sealed.checksum}, signal)
            const progress: Progress = {value:0}
            show('Uploading', progress)
            let last = 0
            await upload(job.ticket, job.sealed.file, value => {
              progress.value = value
              if (value === 1 || performance.now() - last > 90) {
                progress.paint?.(value)
                last = performance.now()
              }
            }, signal)
            job.uploaded = true
          }
          show('Finalizing')
          try { await api('user/uploads/' + job.ticket!.id + '/finish', 'POST', undefined, signal) }
          catch (error) {
            if (error instanceof ApiError && (error.status === 404 || error.status === 409)) job.uploaded = false
            throw error
          }
          file.id = job.ticket!.id
        }
        signal.throwIfAborted()
        const ciphertext = await seal(self.id, peer.id, armor, {id, chat: conversation!.id, text: job.text, file, reply: job.reply})
        signal.throwIfAborted()
        const botReply = bot ? await localBotReply(self.id, peer.id, device, conversation!.id,
          {id, ciphertext, attachment: file?.id ?? null}) : undefined
        signal.throwIfAborted()
        job.packet = {storyId: job.storyId, id, ciphertext, attachment: file?.id, botReply}
      }
      show('Sending')
      const wire = await api<WireMessage>(base + '/messages', 'POST', job.packet, signal)
      merge([await readable(wire)])
      jobs.delete(id)
      if (chatVisible.current) playChatSound('send')
      if (job.sealed) await removeFile(job.sealed.name)
    } catch (error) {
      const canceled = signal.aborted
      job.auto = !canceled && !!job.packet && (error instanceof TypeError || (error instanceof ApiError && error.status >= 500))
      show(canceled ? 'Canceled' : 'Failed', undefined, true, canceled ? undefined : message(error))
    } finally {
      job.controller = undefined
      if (!alive.current && job.sealed) void removeFile(job.sealed.name)
    }
  }, [armor, base, bot, conversation, device, jobs, merge, peer.id, readable, ready, self.id])

  useEffect(() => {
    function recover(event: Event) {
      if ((event as CustomEvent).detail !== null) return
      for (const job of jobs.values()) if (job.auto && (job.attempts ?? 0) < 3) void run(job.id)
    }
    events.addEventListener('live', recover)
    return () => events.removeEventListener('live', recover)
  }, [events, jobs, run])

  const cancel = useCallback((id: string) => jobs.get(id)?.controller?.abort(), [jobs])
  const editingRef = useRef(editing)
  editingRef.current = editing
  const draftRef = useRef(draft)
  draftRef.current = draft
  const cancelEdit = useCallback(() => {
    setDraft(savedDraft.current)
    setEditing(undefined)
  }, [])
  const startEdit = useCallback((entry: Entry) => {
    if (editInFlight.current) return
    if (!editingRef.current) savedDraft.current = draftRef.current
    setEditing(entry)
    setReplying(undefined)
    setVoiceOpen(false)
    setEmojiOpen(false)
    composer.current?.focus()
    setDraft(entry.text ?? '')
  }, [])
  const reply = useCallback((entry: Entry) => {
    if (editInFlight.current) return
    if (editingRef.current) cancelEdit()
    setReplying(entry)
    composer.current?.focus()
  }, [cancelEdit])
  const jump = useCallback((id: string, from?: string) => {
    const index = currentEntries.current.findIndex(entry => entry.id === id)
    if (index < 0) {
      if (more) { setReturnToReply(from); void loadOlder(id) }
      else setError('The original message is unavailable.')
      return
    }
    setReturnToReply(from)
    setQuotedMessage(id)
    list.scrollToIndex(index, {align:'center'})
  }, [list, loadOlder, more])

  async function saveEdit(text: string, entry: Entry) {
    if (!ready || !base || !conversation || !entry.wire || !text || editInFlight.current) return
    if (entry.text === text) { cancelEdit(); return }
    editInFlight.current = true
    setSavingEdit(true)
    setError('')
    try {
      const ciphertext = await seal(self.id, peer.id, armor, {id:entry.id, chat:conversation.id, text, reply:entry.reply})
      const wire = await api<WireMessage>(base + '/messages/' + entry.wire.sequence, 'PATCH',
        {ciphertext, version:entry.wire.editVersion ?? 0})
      merge([await readable(wire)])
      cancelEdit()
    } catch (e) {
      setError(e instanceof ApiError && e.status === 409 ? 'This message changed. Cancel and reopen the editor to try again.' : message(e))
    } finally { editInFlight.current = false; setSavingEdit(false) }
  }

  function addEmoji(value: string) {
    const field = composer.current
    if (!field) return
    const start = field.selectionStart
    const end = field.selectionEnd
    const next = draft.slice(0,start) + value + draft.slice(end)
    if (next.length > 6000) return
    setDraft(next)
    field.focus()
    requestAnimationFrame(() => field.setSelectionRange(start+value.length,start+value.length))
  }

  function enqueue(text: string, file?: File, duration?: number) {
    if (!ready || (!text && !file)) return false
    if (file && (file.size > fileLimit || !file.size)) { setError('Choose a file between 1 byte and ' + mib(fileLimit) + '.'); return false }
    if (jobs.size >= 12 || (file && Array.from(jobs.values()).filter(job => job.file && job.controller).length >= 2)) {
      setError('Finish an upload or retry a pending message first.')
      return false
    }
    setError('')
    const id = crypto.randomUUID()
    prepareChatSound()
    const quotedText = replying?.text || replying?.file?.name
    const quote = replying?.wire && quotedText ? {id: replying.id, sender: replying.wire.sender, text: quotedText.slice(0, 220)} : undefined
    jobs.set(id, {id, storyId, text, file, duration, reply: quote})
    if (storyId) clearStoryReply()
    bottom.current = true
    scrollAction.current = 'end'
    void run(id)
    return true
  }

  function send(event?: FormEvent) {
    event?.preventDefault()
    const text = draft.trim()
    if (editing) { void saveEdit(text, editing); return }
    if (enqueue(text)) { setDraft(''); setReplying(undefined); setEmojiOpen(false) }
  }

  function enter(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === 'Escape' && emojiOpen) { event.stopPropagation(); setEmojiOpen(false); return }
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); send() }
  }

  const virtualItems = list.getVirtualItems()
  const rows = useMemo(() => virtualItems.map(item => {
    const entry = entries[item.index]
    const previous = entries[item.index-1]
    const date = entry.wire && new Date(entry.wire.createdAt)
    const newDay = date && (!previous?.wire || date.toDateString() !== new Date(previous.wire.createdAt).toDateString())
    return <div className="virtual-row" key={item.key} data-index={item.index} ref={list.measureElement}
      data-quote-target={quotedMessage === entry.id || undefined}>
      {newDay && <div className="chat-date-divider">{messageDate.format(date)}</div>}
      <MessageRow onMention={onMention} entry={entry} self={self.id} peer={peer.id} peerName={peer.name} armor={armor} retry={run} cancel={cancel}
        grouped={!newDay && previous?.own === entry.own} reactions={reactions[entry.wire?.sequence ?? 0]}
        react={ready && entry.verified ? react : undefined}
        onForward={ready && entry.verified && !entry.file ? onForward : undefined}
        onEdit={ready && entry.verified && entry.own && !entry.file ? startEdit : undefined}
        onReply={reply} onJump={jump}/>
    </div>
  }), [virtualItems, entries, list, self.id, peer.id, peer.name, armor, run, cancel, reactions, ready, react, onForward, startEdit, reply, jump, quotedMessage])

  return <div className="conversation vesper-chat" hidden={!selected}>
    <header className="chat-header">
      <Button className="mobile-back" variant="ghost" onClick={() => { if (!dismissBackLayer()) onBack() }} aria-label="Back to conversations"><ArrowLeft size={16}/> Chats</Button>
      {bot ? <Avatar name={peer.name} src={peer.avatar}/> : <button className="chat-peer-avatar" type="button"
        aria-label={'View ' + peer.name + ' profile'} onClick={() => onProfile(peer.id)}><Avatar name={peer.name} src={peer.avatar} online={online}/></button>}
      <div className="chat-title"><div className="account-name"><h2>{bot ? peer.name : <button title={'View @' + peer.handle + ' profile'} onClick={() => onProfile(peer.id)}>{peer.name}</button>}</h2>
        {peer.verified && <VerifiedBadge/>}</div>
        <p className="muted">{bot ? 'Vesper Bot' : online ? <span className="active-now">Active now</span> : '@' + peer.handle}</p></div>
      <span className="chat-private" aria-label="End-to-end encrypted" title="End-to-end encrypted"><LockKeyhole size={16}/></span>
    </header>
    <Notice>{error || verifyError || deviceError}</Notice>
    {!conversation && error.includes('follow request') && <Button variant="outline" onClick={() => onProfile(peer.id)}>View follow request options</Button>}
    {more && <div className="history-control"><Button variant="ghost" size="small" disabled={olderBusy} onClick={() => void loadOlder()}>{olderBusy ? 'Loading…' : 'Load older messages'}</Button></div>}
    <div className="chat-scroll-zone"><div ref={scroller} className="message-scroller" tabIndex={0} aria-label="Messages" onScroll={event => {
      const box = event.currentTarget
      const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 100
      bottom.current = atBottom
      if (scrollAway.current !== !atBottom) {
        scrollAway.current = !atBottom
        setAwayFromLatest(!atBottom)
      }
    }}>
      {!entries.length && <div className="conversation-empty"><LockKeyhole size={22}/><p>{ready ? 'This is the start of your conversation.' : 'Connect to this contact to start messaging.'}</p></div>}
      <div className="virtual-list" ref={list.containerRef}>
        {rows}
      </div>
    </div>
    {returnToReply && <button type="button" className="chat-scroll-jump chat-reply-return" aria-label="Return to reply"
      onClick={() => jump(returnToReply)}><Reply size={17}/></button>}
    {entries.length > 1 && <button type="button" className="chat-scroll-jump"
      aria-label={awayFromLatest ? 'Jump to latest message' : 'Jump to oldest loaded message'}
      onClick={() => {
        setQuotedMessage(undefined)
        setReturnToReply(undefined)
        list.scrollToIndex(awayFromLatest ? entries.length - 1 : 0,{align:awayFromLatest ? 'end' : 'start'})
      }}>{awayFromLatest ? <ArrowDown size={17}/> : <ArrowUp size={17}/>}</button>}
    </div>
    {visible && typing && <div className="typing-bubble" role="status" aria-label={peer.name + ' is typing'}><i/><i/><i/></div>}
    {visible && voiceOpen && <Suspense fallback={<p className="voice-draft" role="status">Opening recorder…</p>}>
      <VoiceDraft limit={fileLimit} close={() => setVoiceOpen(false)} send={(file, duration) => {
        if (enqueue('', file, duration)) { setReplying(undefined); setVoiceOpen(false) }
      }}/>
    </Suspense>}
    <form className="composer chat-composer" onSubmit={send}>
      {editing && <div className="composer-reply"><Pencil size={15}/><span><strong>Editing message</strong></span>
        <button className="chat-composer-tool" type="button" disabled={savingEdit} aria-label="Cancel edit" onClick={cancelEdit}><X size={17}/></button></div>}
      {storyId && !editing && <div className="composer-reply">Replying to {peer.name}’s story <button type="button" onClick={clearStoryReply}>Cancel</button></div>}
      {replying && <div className="composer-reply"><Reply size={15}/><span><strong>Replying to {replying.own ? 'yourself' : peer.name}</strong>{replying.text || replying.file?.name}</span>
        <Button type="button" size="icon" variant="ghost" aria-label="Cancel reply" onClick={() => setReplying(undefined)}><X size={15}/></Button></div>}
      <input type="file" ref={input} hidden aria-label="Choose attachment" onChange={event => {
        const file = event.target.files?.[0]
        if (file) enqueue('', file)
        event.target.value = ''
      }}/>
      <div className="chat-composer-bar">
      <button className="chat-composer-tool" type="button" onClick={() => input.current?.click()} aria-label="Attach a file" disabled={!ready || !!editing}><Paperclip size={20}/></button>
      <textarea data-mentions ref={composer} data-chat-clipboard value={draft} onChange={event => {
        setDraft(event.target.value)
        if (ready && event.target.value.trim() && Date.now() - lastTyping.current > 1800) {
          lastTyping.current = Date.now()
          void api(base + '/typing', 'POST').catch(() => {})
        }
      }} onKeyDown={enter} rows={1} maxLength={6000}
        disabled={!ready || savingEdit} aria-label="Message" placeholder={ready ? 'Write a message…' : 'Waiting for chat keys…'}/>
      <div className="chat-composer-actions">
        <button className="chat-composer-tool" type="button" aria-label="Add emoji" aria-expanded={emojiOpen} disabled={!ready || savingEdit}
          onPointerDown={event => {if (event.pointerType === 'mouse') event.preventDefault()}}
          onClick={() => {setEmojiOpen(!emojiOpen); setVoiceOpen(false)}}><Smile size={20}/></button>
        <button className="chat-composer-tool" type="button" disabled={!ready || voiceOpen || !!editing} aria-label="Record a voice note"
          onClick={() => {setVoiceOpen(true);setEmojiOpen(false)}}><Mic size={20}/></button>
        <button className="chat-send" disabled={!ready || !draft.trim() || savingEdit} aria-label={editing ? 'Save edit' : 'Send message'}>
          {editing ? <Check size={19}/> : <Send size={18}/>}
        </button>
      </div>
      </div>
      {emojiOpen && <div className="chat-composer-emoji" role="group" aria-label="Message emojis"
        onKeyDown={event => {if (event.key === 'Escape') {event.stopPropagation();setEmojiOpen(false);composer.current?.focus()}}}>
        <Suspense fallback={<span role="status">Loading emojis…</span>}><EmojiTray choose={addEmoji}
          back={() => {setEmojiOpen(false);composer.current?.focus({preventScroll:true})}}/></Suspense>
      </div>}
    </form>
  </div>
})
