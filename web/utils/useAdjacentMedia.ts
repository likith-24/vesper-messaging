import { useEffect } from 'react'

// Warm at most one adjacent item, after the foreground media is ready.
export function useAdjacentMedia(url: string | undefined, video: boolean, enabled: boolean) {
  useEffect(() => {
    if (!url || !enabled || (navigator as Navigator & {connection?: {saveData?:boolean}}).connection?.saveData) return
    let controller: AbortController | undefined
    let photo: HTMLImageElement | undefined
    function sync() {
      controller?.abort()
      photo?.removeAttribute('src')
      if (document.hidden || !url) return
      if (video) {
        controller = new AbortController()
        void fetch(url, {headers:{Range:'bytes=0-65535'}, signal:controller.signal, priority:'low'})
          .then(response => response.status === 206 ? response.arrayBuffer().then(()=>{}) : response.body?.cancel())
          .catch(()=>{})
      } else {
        photo = new Image()
        photo.fetchPriority = 'low'
        photo.src = url
      }
    }
    sync()
    document.addEventListener('visibilitychange',sync)
    return () => { document.removeEventListener('visibilitychange',sync); controller?.abort(); photo?.removeAttribute('src') }
  }, [url,video,enabled])
}
