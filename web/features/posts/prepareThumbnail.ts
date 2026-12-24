import { checksum } from '../../crypto/device'
import { api, upload, type Ticket } from '../../utils/api'

const maxBytes = 120 * 1024

export async function stageThumbnail(blob: Blob, signal: AbortSignal) {
  const digest = await checksum(new File([blob], 'cover.jpg', {type: 'image/jpeg'}), signal)
  const ticket = await api<Ticket>('user/posts/uploads?thumbnail=true', 'POST', {size: blob.size, checksum: digest}, signal)
  await upload(ticket, blob, () => {}, signal)
  await api('user/uploads/' + ticket.id + '/finish', 'POST', undefined, signal)
  return ticket.id
}

function firstFrame(video: HTMLVideoElement, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const timer = window.setTimeout(() => fail(new Error('First frame unavailable')), 4500)
    const cleanup = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      video.removeEventListener('loadeddata', ready)
      video.removeEventListener('error', error)
    }
    const ready = () => { cleanup(); resolve() }
    const fail = (reason: unknown) => { cleanup(); reject(reason) }
    const abort = () => fail(signal.reason)
    const error = () => fail(new Error('First frame unavailable'))
    video.addEventListener('loadeddata',ready)
    video.addEventListener('error',error)
    signal.addEventListener('abort',abort)
    if (signal.aborted) abort()
  })
}

export default async function prepareThumbnail(file: File, custom: File | undefined, signal: AbortSignal) {
  signal.throwIfAborted()
  const video = document.createElement('video')
  const canvas = document.createElement('canvas')
  const url = custom ? undefined : URL.createObjectURL(file)
  let image: ImageBitmap | undefined
  try {
    if (custom) {
      if (custom.size > 12 * 1024 * 1024 || !['image/jpeg','image/png','image/webp'].includes(custom.type))
        throw new Error('Choose a JPEG, PNG or WebP cover under 12 MiB')
      image = await createImageBitmap(custom,{resizeWidth:640,resizeQuality:'high'})
    } else {
      video.preload = 'auto'
      video.muted = true
      video.playsInline = true
      const ready = firstFrame(video,signal)
      video.src = url!
      await ready
    }
    signal.throwIfAborted()
    const width = image?.width ?? video.videoWidth
    const height = image?.height ?? video.videoHeight
    if (!width || !height) throw new Error('Cover image unavailable')
    const scale = Math.min(1,640 / Math.max(width,height))
    canvas.width = Math.max(1,Math.round(width*scale))
    canvas.height = Math.max(1,Math.round(height*scale))
    canvas.getContext('2d',{alpha:false})!.drawImage(image ?? video,0,0,canvas.width,canvas.height)
    for (const quality of [.78,.57,.38]) {
      const blob = await new Promise<Blob|null>(resolve => canvas.toBlob(resolve,'image/jpeg',quality))
      signal.throwIfAborted()
      if (blob && blob.size <= maxBytes) return blob
    }
    throw new Error('Cover image could not be reduced to 120 KiB')
  } finally {
    image?.close()
    if (url) { video.removeAttribute('src'); video.load(); URL.revokeObjectURL(url) }
    canvas.width = canvas.height = 0
  }
}
