import { useEffect, useState } from 'react'
import { Download } from 'lucide-react'
import Modal from '../../components/ui/Modal'
import { Button } from '../../components/ui/ui'
import { appInstalled, canPrompt, installState, promptInstall } from '../../app/install'

export default function InstallApp() {
  const [installed,setInstalled]=useState(appInstalled)
  const [instructions,showInstructions]=useState(false)
  useEffect(()=>{
    const sync=()=>setInstalled(appInstalled())
    installState.addEventListener('change',sync)
    return ()=>installState.removeEventListener('change',sync)
  },[])
  if (installed) return null
  const appleMobile=/iPhone|iPad|iPod/.test(navigator.userAgent) ||
    (navigator.platform==='MacIntel' && navigator.maxTouchPoints>1)
  return <>
    <Button variant="ghost" size="small" className="install-app-button" aria-label="Install app" onClick={()=>{
      if (!canPrompt()) { showInstructions(true); return }
      void promptInstall().catch(()=>showInstructions(true))
    }}><Download size={15}/><span>Install app</span></Button>
    <Modal open={instructions} setOpen={showInstructions} title="Install Vesper"
      description={appleMobile ? 'Open the browser Share menu, then choose Add to Home Screen.' :
        'Open your browser menu and look for Install Vesper or Add to Home screen.'}>
      <Button onClick={()=>showInstructions(false)}>Done</Button>
    </Modal>
  </>
}
