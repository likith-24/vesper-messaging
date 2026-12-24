export type Account = {id: string; name: string; handle: string; avatar?: string | null; verified?: boolean}
export type UserPanel = {account: Account | null; accounts: Account[]; fileLimit: number; storyLimit: number; testLogin: boolean; googleLogin: boolean}
export type Conversation = {id: number}
export type WireMessage = {sequence: number; id: string; sender: string; attachment: string | null; ciphertext: string; createdAt: string; readAt: string | null; editVersion?: number}
export type WireReaction = Pick<WireMessage, 'sequence' | 'id' | 'sender' | 'ciphertext' | 'editVersion'>
export type Page = {messages: WireMessage[]; more: boolean; readThrough: number | null}
export type ReplyQuote = {id: string; sender: string; text: string}
export type Payload = {id: string; chat: number; text: string; reaction?: string; file?: {name: string; type: string; size: number; id: string; duration?: number}; reply?: ReplyQuote}
export type Story = {sharedPost?: string | null; bytes?: number; id: string; author: string; name: string; handle: string; mime: string; createdAt: string; expiresAt: string; avatar?: string | null; viewingSeconds?: number | null}
export type Ticket = {id: string; url: string; headers: Record<string, string>}

export class ApiError extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}

export async function api<T>(path: string, method = 'GET', body?: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch('/api/' + path, {
    method, signal, credentials: 'same-origin',
    ...(body instanceof Blob ? {headers: {'Content-Type': body.type}, body}
      : body !== undefined ? {headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)} : {}),
  })
  if (!response.ok) {
    const data = await response.json().catch(() => null)
    throw new ApiError(response.status, data?.detail ?? 'Request failed (' + response.status + ')')
  }
  return response.status === 204 ? undefined as T : response.json()
}

export function upload(ticket: Ticket, file: Blob, progress: (value: number) => void, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted()
    const xhr = new XMLHttpRequest()
    xhr.open('PUT', ticket.url)
    xhr.timeout = 7 * 60_000
    for (const [name, value] of Object.entries(ticket.headers)) xhr.setRequestHeader(name, value)
    xhr.upload.onprogress = event => { if (event.lengthComputable) progress(event.loaded / event.total) }
    xhr.onload = () => xhr.status >= 200 && xhr.status < 300 ? resolve() : reject(new Error('Object storage rejected the upload'))
    xhr.onerror = xhr.ontimeout = () => reject(new Error('Upload interrupted'))
    xhr.onabort = () => reject(new DOMException('Upload canceled', 'AbortError'))
    const abort = () => xhr.abort()
    signal.addEventListener('abort', abort, {once: true})
    xhr.onloadend = () => signal.removeEventListener('abort', abort)
    xhr.send(file)
  })
}

export const message = (error: unknown) => error instanceof Error ? error.message : 'Something went wrong'
export function sharedPostId() {
  const id = new URLSearchParams(location.search).get('post')?.toLowerCase()
  return id && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id) ? id : undefined
}
export function sharedReviewId() {
  return /^#review-([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.exec(location.hash)?.[1]?.toLowerCase()
}
export const initials = (name: string) => name.trim().split(/\s+/).slice(0, 2).map(s => Array.from(s)[0]).join('').toUpperCase()
export const mib = (bytes: number) => (bytes / 1024 / 1024).toLocaleString(undefined, {maximumFractionDigits: 1}) + ' MB'
