import { useEffect, useRef, useState } from 'react'
import { Camera } from 'lucide-react'
import { api, message, type Account } from '../../utils/api'
import { Avatar, Button, Notice } from '../../components/ui/ui'

const limit = 96 * 1024

async function cropPhoto(file: File) {
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type) || !file.size || file.size > 12 * 1024 * 1024) {
    throw new Error('Choose a JPEG, PNG, or WebP under 12 MB.')
  }
  const photo = await createImageBitmap(file)
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = 320
  try {
    const size = Math.min(photo.width, photo.height)
    const context = canvas.getContext('2d', {alpha: false})!
    context.fillStyle = '#141023'
    context.fillRect(0, 0, 320, 320)
    context.drawImage(photo, (photo.width - size) / 2, (photo.height - size) / 2, size, size, 0, 0, 320, 320)
    const encode = (quality: number) => new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', quality))
    const first = await encode(.84)
    const result = first && first.size <= limit ? first : await encode(.64)
    if (!result || result.size > limit) throw new Error('This photo could not be resized.')
    return result
  } finally { photo.close() }
}

export default function ProfilePhoto({account, update}: {account: Account; update: (account: Account) => void}) {
  const [preview, setPreview] = useState<{blob: Blob; url: string}>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const mounted = useRef(true)
  const picker = useRef<HTMLInputElement>(null)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  useEffect(() => () => { if (preview) URL.revokeObjectURL(preview.url) }, [preview])

  async function change(file: File) {
    setBusy(true); setError('')
    try {
      const blob = await cropPhoto(file)
      if (mounted.current) setPreview({blob, url: URL.createObjectURL(blob)})
    } catch (error) { if (mounted.current) setError(message(error)) }
    finally { if (mounted.current) setBusy(false) }
  }

  async function save(remove = false) {
    setBusy(true); setError('')
    try {
      const next = await api<Account>('user/profile/avatar?account=' + account.id, remove ? 'DELETE' : 'PUT', preview?.blob)
      update(next)
      if (mounted.current) setPreview(undefined)
    } catch (error) { if (mounted.current) setError(message(error)) }
    finally { if (mounted.current) setBusy(false) }
  }

  return <section className="avatar-editor" aria-label="Profile photo">
    <Avatar name={account.name} src={preview?.url ?? account.avatar} size="profile-avatar"/>
    <input ref={picker} type="file" hidden accept="image/jpeg,image/png,image/webp" aria-label="Choose profile photo" onChange={event => {
      const file = event.currentTarget.files?.[0]
      event.currentTarget.value = ''
      if (file) void change(file)
    }}/>
    <div className="avatar-editor-actions">
      <Button type="button" variant="outline" disabled={busy} onClick={() => picker.current?.click()}><Camera size={15}/>Change photo</Button>
      {preview ? <>
        <Button type="button" disabled={busy} onClick={() => void save()}>Save photo</Button>
        <Button type="button" variant="ghost" disabled={busy} onClick={() => setPreview(undefined)}>Cancel</Button>
      </> : account.avatar?.startsWith('/api/user/accounts/') &&
        <Button type="button" variant="ghost" disabled={busy} onClick={() => void save(true)}>Remove photo</Button>}
    </div>
    {busy && <small role="status">Updating photo…</small>}
    <Notice>{error}</Notice>
  </section>
}
