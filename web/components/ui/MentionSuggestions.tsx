import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import type { Account } from '../../utils/api'

type Field = HTMLInputElement | HTMLTextAreaElement
export default function MentionSuggestions({accounts}:{accounts:Account[]}) {
  const [active,setActive]=useState<{field:Field; query:string; start:number; end:number} | null>(null)
  useEffect(()=>{
    function update() {
      const field=document.activeElement
      if (!(field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) || !field.hasAttribute('data-mentions')) {setActive(null);return}
      const end=field.selectionStart ?? 0
      const match=field.value.slice(0,end).match(/(?:^|[^\w@])@([\w-]{0,30})$/)
      setActive(match ? {field,query:match[1].toLowerCase(),start:end-match[1].length-1,end} : null)
    }
    function dismiss(){setActive(null)}
    function key(e:KeyboardEvent){if(e.key==='Escape') dismiss()}
    document.addEventListener('input',update)
    document.addEventListener('focusout',dismiss)
    document.addEventListener('keydown',key)
    return ()=>{document.removeEventListener('input',update);document.removeEventListener('focusout',dismiss);document.removeEventListener('keydown',key)}
  },[])
  if (!active || !active.field.isConnected) return null
  const {field,start,end,query}=active
  const matches=accounts.filter(a=>a.handle && a.handle.toLowerCase().startsWith(query)).slice(0,6)
  if (!matches.length || !field.parentElement) return null
  return createPortal(<span className="mention-suggestions" aria-label="Suggested accounts">
    {matches.map(account=><button type="button" key={account.id} onPointerDown={e=>e.preventDefault()} onClick={()=>{
      const replacement='@'+account.handle+' '
      field.setRangeText(replacement,start,end,'end')
      field.dispatchEvent(new Event('input',{bubbles:true}))
      field.focus()
      setActive(null)
    }}>@{account.handle}</button>)}
  </span>,field.parentElement)
}
