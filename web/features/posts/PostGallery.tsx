import { useState } from 'react'
import { ArrowDown, ArrowUp, ChevronLeft, ChevronRight } from 'lucide-react'
import { Button, Notice } from '../../components/ui/ui'
import { message } from '../../utils/api'
import { FeedVideo, postCoverUrl } from './PostVideo'

export type GalleryItem = {id: string; video: boolean; width?: number; height?: number; cover?: string | null}

export default function PostGallery({post, items, closing, save}: {
  post: string; items: GalleryItem[]; closing: boolean; save?: (items: GalleryItem[]) => Promise<void>
}) {
  const [index,setIndex] = useState(0)
  const [order,setOrder] = useState<GalleryItem[]>()
  const [busy,setBusy] = useState(false)
  const [error,setError] = useState('')
  const position = Math.min(index,items.length-1)
  const item = items[position]
  const url = '/api/user/posts/'+post+'/'+(item.video ? 'video' : 'image')+'?attachment='+item.id
  function move(position:number,direction:number) {
    if (!order) return
    const next = [...order]
    const [asset] = next.splice(position,1)
    next.splice(position+direction,0,asset)
    setOrder(next)
  }
  async function apply() {
    if (!save || !order) return
    setBusy(true)
    setError('')
    try { await save(order);setOrder(undefined);setIndex(0) }
    catch (failure) { setError(message(failure)) }
    finally { setBusy(false) }
  }

  return <section className="post-gallery" aria-label="Post gallery">
    {item.video ? <FeedVideo key={item.id} src={url} poster={item.cover ? postCoverUrl(post,item.cover,item.id) : undefined}
      label={'Video '+(position+1)} inViewer closing={closing}/> :
      <img className="post-photo" src={url} width={item.width ?? 1920} height={item.height ?? 1080}
        alt={'Photo '+(position+1)+' of '+items.length} decoding="async"/>}
    {items.length>1 && <div className="post-gallery-controls" aria-label="Gallery navigation">
      <Button size="small" variant="ghost" aria-label="Previous attachment" disabled={position===0} onClick={()=>setIndex(position-1)}><ChevronLeft size={17}/></Button>
      <span aria-live="polite">{position+1} of {items.length}</span>
      <Button size="small" variant="ghost" aria-label="Next attachment" disabled={position===items.length-1} onClick={()=>setIndex(position+1)}><ChevronRight size={17}/></Button>
      {save && !order && <Button size="small" variant="outline" onClick={()=>setOrder(items)}>Reorder media</Button>}
    </div>}
    {order && <div className="post-draft-media">
      <Notice>{error}</Notice>
      <ol>{order.map((asset,position)=><li key={asset.id}>
        <span>{position+1}. {asset.video?'Video':'Photo'} {items.findIndex(value=>value.id===asset.id)+1}</span>
        <button type="button" aria-label={'Move attachment '+(position+1)+' earlier'} disabled={busy||position===0} onClick={()=>move(position,-1)}><ArrowUp size={15}/></button>
        <button type="button" aria-label={'Move attachment '+(position+1)+' later'} disabled={busy||position===order.length-1} onClick={()=>move(position,1)}><ArrowDown size={15}/></button>
      </li>)}</ol>
      <div className="post-actions"><Button size="small" disabled={busy} onClick={()=>void apply()}>Save order</Button>
        <Button size="small" variant="ghost" disabled={busy} onClick={()=>{setOrder(undefined);setError('')}}>Cancel</Button></div>
    </div>}
  </section>
}
