import { useCallback, useEffect, useRef, useState, type PointerEvent, type ReactNode } from 'react'
import { ChevronLeft, UserRound } from 'lucide-react'
import Modal from './Modal'

export function useMediaDismiss(close: () => void, duration = 420) {
  const [closing, setClosing] = useState(false)
  const timer = useRef<number>(undefined)
  const onClose = useRef(close)
  onClose.current = close
  useEffect(() => () => clearTimeout(timer.current), [])
  const dismiss = useCallback(() => {
    if (timer.current !== undefined) return
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) { onClose.current(); return }
    setClosing(true)
    timer.current = window.setTimeout(() => onClose.current(), duration)
  }, [duration])
  return {closing, dismiss}
}

export default function MediaDialog({title, description, className, closing, dismiss, focus, controls, titleAction, scale, hold, swipe, swipeUp, tap, children}: {
  title: string; description: string; className: string; closing: boolean; dismiss: () => void
  focus?: (value: boolean) => void; controls?: ReactNode; titleAction?: {label: string; run: () => void; badge?: ReactNode}; scale?: boolean; hold?: (value: boolean) => void
  swipeUp?: () => void; tap?: (delta:number) => void; swipe?: (delta: number) => void; children: ReactNode
}) {
  const surface = useRef<HTMLDivElement>(null)
  const dragFrame = useRef(0)
  useEffect(() => () => cancelAnimationFrame(dragFrame.current), [])
  const gesture = useRef<{id: number; x: number; y: number; held: boolean; started: number; tap: -1 | 1}>(null)
  useEffect(() => { focus?.(true); return () => focus?.(false) }, [focus])

  function press(event: PointerEvent<HTMLDivElement>) {
    const target = event.target as Element
    const area = target.closest<HTMLElement>('[data-media-gesture]')
    if (closing || !event.isPrimary || event.button !== 0 || !area || target.closest('button,a,input,textarea,select,iframe')) return
    if (area.dataset.mediaGesture === 'reel' &&
        (event.pointerType !== 'touch' || !matchMedia('(max-width:799px)').matches)) return
    if (target instanceof HTMLVideoElement && target.controls && event.clientY >= area.getBoundingClientRect().bottom - 48) return
    const held = area.dataset.mediaGesture === 'story'
    const bounds = held ? area.getBoundingClientRect() : undefined
    const tap = bounds && event.clientX < bounds.left + bounds.width / 2 ? -1 : 1
    gesture.current = {id: event.pointerId, x: event.clientX, y: event.clientY, held, started: event.timeStamp, tap}
    if (held) {
      event.currentTarget.setPointerCapture(event.pointerId)
      hold?.(true)
    }
  }

  function drag(event: PointerEvent<HTMLDivElement>) {
    const start = gesture.current
    const element = surface.current
    if (!element || start?.id !== event.pointerId) return
    const dy = event.clientY - start.y
    const pulling = dy > 8 && dy >= Math.abs(event.clientX - start.x) * 1.3
    if (pulling && event.pointerType === 'mouse' && !element.hasPointerCapture(start.id)) {
      element.setPointerCapture(start.id)
    }
    cancelAnimationFrame(dragFrame.current)
    dragFrame.current = requestAnimationFrame(() => {
      if (pulling) {
        element.dataset.dragging = 'true'
        element.style.setProperty('--media-drag-y', Math.min(130, dy * .55) + 'px')
        element.style.setProperty('--media-drag-scale', String(1 - Math.min(.12, dy / 1250)))
      } else if (element.dataset.dragging) {
        delete element.dataset.dragging
        element.style.removeProperty('--media-drag-y')
        element.style.removeProperty('--media-drag-scale')
      }
    })
  }

  function release(event: PointerEvent<HTMLDivElement>, canceled = false) {
    const start = gesture.current
    if (start?.id !== event.pointerId) return
    gesture.current = null
    cancelAnimationFrame(dragFrame.current)
    if (start.held) hold?.(false)
    const dx = event.clientX - start.x
    const dy = event.clientY - start.y
    const shouldClose = !canceled && dy > 82 && dy > Math.abs(dx) * 1.35
    const element = surface.current
    if (element) {
      delete element.dataset.dragging
      if (!shouldClose) {
        element.style.removeProperty('--media-drag-y')
        element.style.removeProperty('--media-drag-scale')
      }
    }
    if (shouldClose) dismiss()
    else if (!canceled && start.held) {
      if (dy < -70 && -dy > Math.abs(dx)*1.35) swipeUp?.()
      else if (Math.abs(dx) > 45 && Math.abs(dx) > Math.abs(dy) * 1.35) swipe?.(dx < 0 ? 1 : -1)
      else if (Math.abs(dx) < 8 && Math.abs(dy) < 8 && event.timeStamp - start.started < 200) (tap ?? swipe)?.(start.tap)
    }
  }

  return <Modal wide open title={title} description={description} closeButton={false}
    className={['media-dialog', className, closing ? 'media-dialog-exiting' : ''].join(' ')}
    overlayClassName={['media-overlay', className.includes('post-view-dialog') ? 'post-media-overlay' : '', closing ? 'media-overlay-exiting' : ''].join(' ')}
    setOpen={value => { if (!value) dismiss() }}>
    <div ref={surface} className="media-surface" data-large-type={scale}
      onPointerDown={press} onPointerMove={drag} onPointerUp={event => release(event)}
      onPointerCancel={event => release(event, true)}
      onLostPointerCapture={event => release(event, true)}
      onPointerLeave={event => release(event, true)}
      onContextMenu={event => { if (gesture.current) event.preventDefault() }}>
      <header className="media-toolbar" data-media-gesture="back">
        <button type="button" className="media-back" onClick={dismiss}><ChevronLeft size={19}/>Back</button>
        {titleAction ? <button type="button" className="post-title-profile" aria-label={titleAction.label} onClick={titleAction.run}>
        <UserRound size={16}/><span className="media-title" aria-hidden="true">{title}</span>{titleAction.badge}
      </button> : <span className="media-title" aria-hidden="true">{title}</span>}
        <div className="media-tools">{controls}</div>
      </header>
      {children}
    </div>
  </Modal>
}
