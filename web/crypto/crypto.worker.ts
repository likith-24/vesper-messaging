import { createMessage, decrypt, encrypt, generateKey, readKey, readMessage, readPrivateKey } from 'openpgp'
import { sha256 } from '@noble/hashes/sha2.js'
import type { Payload, WireMessage } from '../utils/api'

const encoder = new TextEncoder()
const decoder = new TextDecoder()
const jobs = new Map<number, AbortController>()
const keyCache = new Map<string, Promise<Awaited<ReturnType<typeof readKey>>>>()
const privateKeys = new Map<string, Awaited<ReturnType<typeof readPrivateKey>>>()
const database = new Promise<IDBDatabase>((resolve, reject) => {
  const request = indexedDB.open('still-devices-v1', 1)
  request.onupgradeneeded = () => request.result.createObjectStore('device')
  request.onsuccess = () => resolve(request.result)
  request.onerror = () => reject(request.error)
})

async function local(key: string, value?: unknown): Promise<unknown> {
  const db = await database
  return new Promise((resolve, reject) => {
    const tx = db.transaction('device', value === undefined ? 'readonly' : 'readwrite')
    const store = tx.objectStore('device')
    const request = value === undefined ? store.get(key) : store.put(value, key)
    tx.oncomplete = () => resolve(request.result)
    tx.onerror = tx.onabort = () => reject(tx.error)
  })
}

async function publicKey(armoredKey: string) {
  if (!keyCache.has(armoredKey)) keyCache.set(armoredKey, readKey({armoredKey}))
  return keyCache.get(armoredKey)!
}

async function signingKey(id: string) {
  const key = privateKeys.get(id)
  if (!key) throw new Error('Unlock this browser’s device first')
  return key
}

// Bundles contain public keys only. A legacy single-key pin remains valid.
async function bundle(armor: string) {
  const members: string[] = armor.startsWith('[') ? JSON.parse(armor) : [armor]
  return Promise.all(members.map(publicKey))
}

async function peerKeys(self: string, peer: string, armor: string) {
  const keys = await bundle(armor)
  const known = await local('pin:' + self + ':' + peer)
  if (known !== keys.map(key => key.getFingerprint()).sort().join(' ')) {
    throw new Error('Verify the new browser fingerprints before messaging')
  }
  return keys
}

async function ownKeys(self: string) {
  const own = await signingKey(self)
  const trusted = accountKeys.get(self) ?? []
  return [own.toPublic(), ...await Promise.all(trusted.map(publicKey))]
}

const accountKeys = new Map<string, string[]>()
async function syncOwn(self: string, members: string[]) {
  const own = await signingKey(self)
  const keys = await Promise.all(members.map(publicKey))
  if (!keys.some(key => key.getFingerprint() === own.getFingerprint())) throw new Error('Account key unavailable')
  accountKeys.set(self, members.filter((_, i) => keys[i].getFingerprint() !== own.getFingerprint()))
  return keys.map(key => key.getFingerprint()).join(' ')
}

async function prepareKeys(self: string, peer: string, armored: string) {
  const own = await signingKey(self)
  return {own, keys: [...await ownKeys(self), ...await peerKeys(self, peer, armored)]}
}

async function enroll(self: string) {
  let stored = await local('key:' + self) as {publicKey: string; privateKey: string} | undefined
  if (!stored) {
    stored = await generateKey({type: 'ecc', curve: 'curve25519Legacy', userIDs: [{name: self}], format: 'armored'})
    await local('key:' + self, stored)
  }
  const key = await readPrivateKey({armoredKey: stored.privateKey})
  privateKeys.set(self, key)
  return {publicKey: stored.publicKey, fingerprint: key.getFingerprint()}
}

async function pin(self: string, peer: string, armored: string, answer?: string) {
  const prints = (await bundle(armored)).map(key => key.getFingerprint()).sort()
  const fingerprint = prints.join(' ')
  const key = 'pin:' + self + ':' + peer
  const known = await local(key) as string | undefined
  if (known && !known.split(' ').every(pin => prints.includes(pin))) throw new Error('A previously verified device is missing')
  if (known !== fingerprint || answer !== undefined) {
    if (answer !== undefined && answer.replace(/\s/g, '').toLowerCase() !== prints.join('')) throw new Error('The fingerprint does not match')
    await local(key, fingerprint)
  }
  return {fingerprint, verified: true}
}

async function seal(self: string, peer: string, armored: string, payload: Payload) {
  const {own, keys} = await prepareKeys(self, peer, armored)
  return encrypt({message: await createMessage({text: JSON.stringify(payload)}), signingKeys: own,
    encryptionKeys: keys, format: 'armored', config: {aeadProtect: true}})
}

async function open(self: string, peer: string, armored: string, chat: number, wire: WireMessage): Promise<Payload> {
  if (wire.sender !== self && wire.sender !== peer) throw new Error('Unexpected sender')
  const own = await signingKey(self)
  const signer = wire.sender === self ? await ownKeys(self) : await peerKeys(self, peer, armored)
  const message = await readMessage({armoredMessage: wire.ciphertext})
  const recipients = message.getEncryptionKeyIDs()
  if (!own.getKeyIDs().some(id => recipients.some(recipient => recipient.equals(id)))) {
    throw new Error('This message was encrypted for another browser.')
  }
  const result = await decrypt({message,
    decryptionKeys: own, verificationKeys: signer, expectSigned: true})
  await result.signatures[0].verified
  const payload = JSON.parse(result.data) as Payload
  if (payload.id !== wire.id || payload.chat !== chat || payload.file?.id !== (wire.attachment ?? undefined)) {
    throw new Error('Message binding failed')
  }
  return payload
}

async function opfs() { return navigator.storage.getDirectory() }

async function remove(name: string) {
  const root = await opfs()
  await root.removeEntry(name).catch(() => {})
}

async function save(stream: ReadableStream<Uint8Array>, signal: AbortSignal, hash?: ReturnType<typeof sha256.create>) {
  const name = 'still-' + crypto.randomUUID()
  const dir = await opfs()
  const dest = await dir.getFileHandle(name, {create: true})
  const sink = await dest.createWritable()
  try {
    const output = hash ? stream.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) { hash.update(chunk); controller.enqueue(chunk) },
    })) : stream
    await output.pipeTo(sink, {signal})
    return {name, file: await dest.getFile()}
  } catch (error) {
    await remove(name)
    throw error
  }
}

async function sealFile(self: string, peer: string, armored: string, file: File, id: string, signal: AbortSignal) {
  const {own, keys} = await prepareKeys(self, peer, armored)
  const stream = new Blob([encoder.encode(id), file]).stream()
  const ciphertext = await encrypt({message: await createMessage({binary: stream}), signingKeys: own,
    encryptionKeys: keys, format: 'binary', config: {aeadProtect: true}})
  const hash = sha256.create()
  const output = await save(ciphertext, signal, hash)
  return {...output, checksum: btoa(String.fromCharCode(...hash.digest()))}
}

async function openFile(self: string, peer: string, armored: string, wire: WireMessage, signal: AbortSignal) {
  const own = await signingKey(self)
  if (wire.sender !== self && wire.sender !== peer) throw new Error('Unexpected sender')
  const signer = wire.sender === self ? await ownKeys(self) : await peerKeys(self, peer, armored)
  const response = await fetch('/api/user/attachments/' + wire.attachment, {signal})
  if (!response.ok || !response.body) throw new Error('Attachment is unavailable')
  const result = await decrypt({message: await readMessage({binaryMessage: response.body}),
    decryptionKeys: own, verificationKeys: signer, format: 'binary', expectSigned: true})
  const signature = result.signatures[0].verified.then(() => true, () => false)
  const binding = new Uint8Array(36)
  let length = 0
  const content = result.data.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      const take = Math.min(chunk.length, binding.length - length)
      binding.set(chunk.subarray(0, take), length)
      length += take
      if (chunk.length > take) controller.enqueue(chunk.subarray(take))
    },
  }))
  const output = await save(content, signal)
  if (!(await signature) || decoder.decode(binding) !== wire.id) {
    await remove(output.name)
    throw new Error('Attachment signature or message binding failed')
  }
  return output
}

async function digest(file: File, signal: AbortSignal) {
  const hash = sha256.create()
  await file.stream().pipeTo(new WritableStream({write(chunk) { hash.update(chunk) }}), {signal})
  return btoa(String.fromCharCode(...hash.digest()))
}

type Method = 'syncOwn' | 'enroll' | 'pin' | 'seal' | 'open' | 'sealFile' | 'openFile' | 'remove' | 'digest'
const methods = {syncOwn, enroll, pin, seal, open, sealFile, openFile, remove, digest}
const abortable = new Set<Method>(['sealFile', 'openFile', 'digest'])
self.onmessage = async (event: MessageEvent<{id: number; method: Method | 'abort'; args: unknown[]}>) => {
  const {id, method, args} = event.data
  if (method === 'abort') {
    jobs.get(id)?.abort()
    return
  }
  const controller = new AbortController()
  jobs.set(id, controller)
  try {
    const call = methods[method] as (...params: unknown[]) => Promise<unknown>
    const value = await call(...args, ...(abortable.has(method) ? [controller.signal] : []))
    self.postMessage({id, value})
  } catch (error) {
    self.postMessage({id, error: error instanceof Error ? error.message : 'Encryption operation failed'})
  } finally {
    jobs.delete(id)
  }
}
