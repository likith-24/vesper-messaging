import { useEffect, useState } from 'react'
import { RefreshCw } from 'lucide-react'
import { Button } from '../components/ui/ui'

export default function ReleaseUpdate() {
  const [available,setAvailable]=useState(false)
  useEffect(()=>{
    if (import.meta.env.DEV) return
    const selector='script[type="module"][src]'
    const loaded=document.querySelector(selector)?.getAttribute('src')
    if (!loaded) return
    const controller=new AbortController()
    let activeRelease:string|null=null
    let running=false
    let last=0
    async function check() {
      if (running || document.hidden || !navigator.onLine || Date.now()-last<5000) return
      running=true
      last=Date.now()
      try {
        const response=await fetch('/',{cache:'no-store',signal:controller.signal})
        if (!response.ok) return
        const release=response.headers.get('X-Vesper-Release')
        const html=new DOMParser().parseFromString(await response.text(),'text/html')
        const published=html.querySelector(selector)?.getAttribute('src')
        if (controller.signal.aborted || !published?.startsWith('/assets/')) return
        if (published!==loaded || release && activeRelease && release!==activeRelease) setAvailable(true)
        activeRelease ??= release
      } catch { /* Retry on the next foreground check. */ }
      finally { running=false }
    }
    const timer=window.setInterval(check,180000)
    document.addEventListener('visibilitychange',check)
    window.addEventListener('focus',check)
    void check()
    return ()=>{
      clearInterval(timer)
      controller.abort()
      document.removeEventListener('visibilitychange',check)
      window.removeEventListener('focus',check)
    }
  },[])
  if (!available) return null
  return <Button className="install-app-button" size="small" variant="outline" aria-label="Update app" onClick={()=>{
    void navigator.serviceWorker?.getRegistration().then(registration=>registration?.update()).catch(()=>{})
    location.reload()
  }}><RefreshCw size={15}/><span>Update app</span></Button>
}
