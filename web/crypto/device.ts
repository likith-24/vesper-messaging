import { api, type Payload, type WireMessage } from '../utils/api'

let worker: Worker | undefined
let counter = 0
const pending = new Map<number, { resolve: (data: unknown) => void; reject: (error: Error) => void }>()

function run<T>(method: string, args: unknown[], signal?: AbortSignal): Promise<T> {
  if (!worker) {
    worker = new Worker(new URL('./crypto.worker.ts', import.meta.url), {type: 'module'})
    worker.onmessage = ({data}) => {
      const job = pending.get(data.id)
      if (data.error) job?.reject(new Error(data.error))
      else job?.resolve(data.value)
    }
    worker.onerror = () => {
      for (const job of pending.values()) job.reject(new Error('The encryption worker stopped'))
      worker?.terminate()
      worker = undefined
    }
  }
  return new Promise<T>((resolve, reject) => {
    signal?.throwIfAborted()
    const id = ++counter
    const abort = () => worker?.postMessage({id, method: 'abort'})
    const finish = () => {
      pending.delete(id)
      signal?.removeEventListener('abort', abort)
    }
    pending.set(id, {
      resolve: data => { finish(); resolve(data as T) },
      reject: error => { finish(); reject(signal?.aborted ? new DOMException('Canceled', 'AbortError') : error) },
    })
    signal?.addEventListener('abort', abort, {once: true})
    worker!.postMessage({id, method, args})
  })
}

export type Device = {publicKey: string; fingerprint: string}
export type SealedFile = {name: string; file: File; checksum: string}
type Directory = {publicKey: string | null; publicKeys?: string[]}
const directory = (id: string) => api<Directory>('user/devices/' + id)
const keysOf = (entry: Directory) => entry.publicKeys ?? (entry.publicKey ? [entry.publicKey] : [])
export async function registered(id: string, self?: string) {
  const [entry, ownVersion] = await Promise.all([directory(id), self && refreshOwn(self)])
  const keys = keysOf(entry)
  return {ownVersion, publicKey: keys.length > 1 ? JSON.stringify(keys) : keys[0] ?? null}
}
async function refreshOwn(id: string) {
  const members = keysOf(await directory(id))
  return run<string>('syncOwn', [id, members])
}
export async function getDevice(id: string): Promise<Device> {
  return await navigator.locks.request('still-device:' + id, async () => {
    const current = await directory(id)
    const device = await run<Device>('enroll', [id])
    if (!keysOf(current).includes(device.publicKey)) await api('user/device', 'PUT', {account: id, publicKey: device.publicKey})
    await refreshOwn(id)
    return device
  })
}
export const checkPin = (self: string, peer: string, armor: string, answer?: string) =>
  run<{fingerprint: string; verified: boolean}>('pin', [self, peer, armor, answer])
export const seal = (self: string, peer: string, armor: string, payload: Payload) => run<string>('seal', [self, peer, armor, payload])
export const open = (self: string, peer: string, armor: string, chat: number, wire: WireMessage) =>
  run<Payload>('open', [self, peer, armor, chat, wire])
// The test peer has a separate local key for each enrolled user device.
const botKey = (self: string, peer: string) => 'vesper-bot:' + self + ':' + peer

export function localBotDevice(self: string, peer: string, own: Device) {
  const key = botKey(self, peer)
  return navigator.locks.request(key, async () => {
    const bot = await run<Device>('enroll', [key])
    await checkPin(self, peer, bot.publicKey, bot.fingerprint)
    await checkPin(key, self, own.publicKey, own.fingerprint)
    return bot
  })
}

export async function localBotReply(self: string, peer: string, own: Device, chat: number,
    sent: Pick<WireMessage, 'id' | 'ciphertext' | 'attachment'>) {
  const key = botKey(self, peer)
  const received = await run<Payload>('open', [key, self, own.publicKey, chat, {...sent, sender: self}])
  const id = crypto.randomUUID()
  const text = received.file ? 'I received your attachment.' : 'I received your message.'
  return {id, ciphertext: await seal(key, self, own.publicKey, {id, chat, text})}
}

export const sealFile = (self: string, peer: string, armor: string, file: File, id: string, signal: AbortSignal) =>
  run<SealedFile>('sealFile', [self, peer, armor, file, id], signal)
export const openFile = (self: string, peer: string, armor: string, wire: WireMessage, signal: AbortSignal) =>
  run<{name: string; file: File}>('openFile', [self, peer, armor, wire], signal)
export const removeFile = (name: string) => run('remove', [name]).catch(() => {})
export const checksum = (file: File, signal: AbortSignal) => run<string>('digest', [file], signal)
