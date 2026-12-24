import './install'
import { lazy, Suspense } from 'react'
import { createRoot } from 'react-dom/client'
import '../styles/styles.css'

function protectSelection(event: Event) {
  if (!(event.target instanceof Element) || !event.target.closest('[data-chat-clipboard],[data-post-clipboard]')) event.preventDefault()
}
for (const type of ['contextmenu', 'selectstart', 'copy', 'cut', 'paste', 'dragstart']) {
  document.addEventListener(type, protectSelection, {capture:true})
}

const Panel = lazy(() => import('./User'))
createRoot(document.getElementById('root')!).render(<Suspense fallback={<main className="page-loading">Loading Still…</main>}><Panel/></Suspense>)
