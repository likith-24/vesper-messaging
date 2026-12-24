import * as Dialog from '@radix-ui/react-dialog'
import { X } from 'lucide-react'
import { useRef, type ReactNode } from 'react'
import { Button, useBackLayer } from './ui'

export default function Modal({title, description, open, setOpen, children, wide = false, className = '', overlayClassName = '', closeButton = true}: {
  title: string; description: string; open: boolean; setOpen: (value: boolean) => void; children: ReactNode; wide?: boolean
  className?: string; overlayClassName?: string; closeButton?: boolean
}) {
  const trigger = useRef<HTMLElement | null>(null)
  useBackLayer(open, () => setOpen(false))
  return <Dialog.Root open={open} onOpenChange={setOpen}><Dialog.Portal>
    <Dialog.Overlay className={'dialog-overlay ' + overlayClassName}/>
    <Dialog.Content className={['dialog-content', wide ? 'wide-dialog' : '', className].join(' ')} onOpenAutoFocus={() => {
      trigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    }} onCloseAutoFocus={event => {
      if (trigger.current?.isConnected) {
        event.preventDefault()
        trigger.current.focus({preventScroll:true})
      }
    }}>
      <Dialog.Title className="dialog-title">{title}</Dialog.Title>
      <Dialog.Description className="muted">{description}</Dialog.Description>
      {children}
      {closeButton && <Dialog.Close asChild><Button className="dialog-close" variant="ghost" size="icon" aria-label="Close"><X size={18}/></Button></Dialog.Close>}
    </Dialog.Content>
  </Dialog.Portal></Dialog.Root>
}
