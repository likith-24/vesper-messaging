import { Slot } from '@radix-ui/react-slot'
import { BadgeCheck, MessagesSquare } from 'lucide-react'
import { cva, type VariantProps } from 'class-variance-authority'
import { forwardRef, useEffect, useRef, type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode } from 'react'
import { initials } from '../../utils/api'

const button = cva('button', {variants: {
  variant: {default: 'primary', outline: 'outline-button', ghost: 'ghost-button', danger: 'danger-button'},
  size: {default: '', icon: 'icon-button', small: 'small-button'},
}, defaultVariants: {variant: 'default', size: 'default'}})

export const Button = forwardRef<HTMLButtonElement, ButtonHTMLAttributes<HTMLButtonElement> & VariantProps<typeof button> & {asChild?: boolean}>(
  ({className, variant, size, asChild, ...props}, ref) => {
    const Component = asChild ? Slot : 'button'
    return <Component ref={ref} className={button({variant, size, className})} {...props} />
  },
)
Button.displayName = 'Button'

export const Input = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement>>(
  ({className = '', ...props}, ref) => <input ref={ref} className={'input ' + className} {...props}/>,
)
Input.displayName = 'Input'

export function Brand() {
  return <a className="brand" href="/" aria-label="Still Messenger home"><span className="brand-mark"><MessagesSquare size={20} strokeWidth={1.8}/></span><span>Still<span className="brand-type"> Messenger</span></span></a>
}

export function Avatar({name, size = '', online, src}: {name: string; size?: string; online?: boolean; src?: string | null}) {
  return <span className={'avatar ' + size} aria-hidden="true">{initials(name)}
    {src && <img className="avatar-photo" key={src} src={src} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer"
      onError={event => { event.currentTarget.hidden = true }}/>}
    {online && <i/>}
  </span>
}

export function VerifiedBadge() {
  return <span className="verified-badge" role="img" aria-label="Vesper verified" title="Vesper verified">
    <BadgeCheck size={15} strokeWidth={2.15} aria-hidden="true"/>
  </span>
}

export function Notice({children}: {children: ReactNode}) {
  return children ? <p className="notice" role="alert">{children}</p> : null
}

const backLayers = new Set<() => void>()

export function useBackLayer(open: boolean, close: () => void) {
  const current = useRef(close)
  current.current = close
  useEffect(() => {
    if (!open) return
    const dismiss = () => current.current()
    backLayers.add(dismiss)
    return () => { backLayers.delete(dismiss) }
  }, [open])
}

export function dismissBackLayer() {
  const top = Array.from(backLayers).at(-1)
  top?.()
  return !!top
}

let sendAudio: AudioContext | undefined
let lastTing = -Infinity
type Sound = 'send' | 'receive'
const tones: Partial<Record<Sound, AudioBuffer>> = {}
let soundAccount: string | undefined
export function setSoundAccount(account?: string) { soundAccount = account }
const soundOn = (kind: Sound) => {
  const key = 'vesper.' + kind + '-sound'
  return ((soundAccount && localStorage.getItem(key + '.' + soundAccount)) ?? localStorage.getItem(key)) !== 'false'
}

export function prepareChatSound() {
  if (!window.AudioContext || (!soundOn('send') && !soundOn('receive'))) return
  try {
    sendAudio ??= new AudioContext()
    if (sendAudio.state === 'suspended') void sendAudio.resume().catch(() => {})
  } catch { /* Sound is optional. */ }
}

export function playChatSound(kind: Sound) {
  const audio = sendAudio
  if (audio?.state !== 'running' || document.hidden || !soundOn(kind)) return
  const now = performance.now()
  if (kind === 'receive' && now - lastTing < 420) return
  if (kind === 'receive') lastTing = now
  try {
    let buffer = tones[kind]
    if (!buffer) {
      const received = kind === 'receive'
      const length = received ? .38 : .09
      buffer = audio.createBuffer(1, Math.ceil(audio.sampleRate * length), audio.sampleRate)
      const samples = buffer.getChannelData(0)
      const notes = received ? [987.77, 1318.51, 1174.66] : [746]
      for (const [note, frequency] of notes.entries()) {
        const offset = Math.round(note * .063 * audio.sampleRate)
        for (let i = offset; i < samples.length; i++) {
          const t = (i - offset) / audio.sampleRate
          const tail = (samples.length - i) / audio.sampleRate
          const envelope = Math.min(1, t / .004, tail / .019) * Math.exp(-t * (received ? 19 : 37))
          const wave = Math.sin(2 * Math.PI * frequency * t)
            + .24 * Math.sin(2 * Math.PI * frequency * 2.47 * t) * Math.exp(-t * 18)
          samples[i] += wave * envelope * (received ? .17 : .1)
        }
      }
      tones[kind] = buffer
    }
    const tone = audio.createBufferSource()
    tone.buffer = buffer
    tone.connect(audio.destination)
    tone.onended = () => tone.disconnect()
    tone.start()
  } catch { /* Sound is optional. */ }
}
