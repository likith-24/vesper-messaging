type InstallPrompt = Event & {
  prompt: () => Promise<void>
  userChoice: Promise<{outcome:'accepted'|'dismissed'}>
}

let promptEvent: InstallPrompt | undefined
let installed = matchMedia('(display-mode: standalone)').matches ||
  (navigator as Navigator & {standalone?: boolean}).standalone === true
export const installState = new EventTarget()
export const appInstalled = () => installed
export const canPrompt = () => !!promptEvent

window.addEventListener('beforeinstallprompt',event=>{
  event.preventDefault()
  promptEvent = event as InstallPrompt
  installState.dispatchEvent(new Event('change'))
})
window.addEventListener('appinstalled',()=>{
  promptEvent = undefined
  installed = true
  installState.dispatchEvent(new Event('change'))
})

export async function promptInstall() {
  const pending = promptEvent
  if (!pending) return false
  promptEvent = undefined
  await pending.prompt()
  installed = (await pending.userChoice).outcome === 'accepted'
  installState.dispatchEvent(new Event('change'))
  return true
}

if (window.isSecureContext && 'serviceWorker' in navigator) {
  window.addEventListener('load',()=>{
    void navigator.serviceWorker.register('/push-worker.js').catch(()=>{})
  },{once:true})
}
