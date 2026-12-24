const maxBytes = 768 * 1024

export default async function preparePhoto(file: File, signal: AbortSignal) {
  if (!file.size || file.size > 24 * 1024 * 1024 || !['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) {
    throw new Error('Choose a JPEG, PNG or WebP photo up to 24 MB.')
  }
  const bitmap = await createImageBitmap(file, {imageOrientation: 'from-image'})
  const canvas = document.createElement('canvas')
  try {
    signal.throwIfAborted()
    const landscape = bitmap.width >= bitmap.height
    const ratio = Math.min(1, (landscape ? 1920 : 1080) / bitmap.width, (landscape ? 1080 : 1920) / bitmap.height)
    const context = canvas.getContext('2d', {alpha: false})
    if (!context) throw new Error('This browser could not prepare the photo.')
    for (const scale of [ratio, ratio * .75]) {
      canvas.width = Math.max(1, Math.round(bitmap.width * scale))
      canvas.height = Math.max(1, Math.round(bitmap.height * scale))
      context.fillStyle = '#fff'
      context.fillRect(0, 0, canvas.width, canvas.height)
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
      for (const quality of [.83, .68, .55]) {
        signal.throwIfAborted()
        const image = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', quality))
        if (image?.type === 'image/jpeg' && image.size <= maxBytes) return new File([image], 'post-photo.jpg', {type: image.type})
      }
    }
    throw new Error('This photo could not be compressed. Try a smaller image.')
  } finally {
    bitmap.close()
    canvas.width = canvas.height = 0
  }
}
