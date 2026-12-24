import {useEffect, useState} from 'react'
import type {Story} from '../../utils/api'

type Entry = {blob: Blob; tag: string; expires: number}
type Flight = {controller: AbortController; result: Promise<Blob>}
type Pool = {entries: Map<string, Entry>; flights: Map<string, Flight>}

const pools = new WeakMap<EventTarget, Pool>()
const maxBytes = 4 * 1024 * 1024
export const storyMediaUrl = (story: Story) => '/api/user/stories/' + story.id + '/media'
export const canBufferStory = (story: Story) => !!story.bytes && story.bytes <= maxBytes

function poolFor(events: EventTarget) {
  const existing = pools.get(events)
  if (existing) return existing
  const pool: Pool = {entries: new Map(), flights: new Map()}
  for (const hint of ['privacy', 'stories']) events.addEventListener(hint, () => {
    for (const flight of pool.flights.values()) flight.controller.abort()
    pool.flights.clear()
    pool.entries.clear()
  })
  pools.set(events, pool)
  return pool
}

function readMedia(events: EventTarget, story: Story, warm = false) {
  const pool = poolFor(events)
  const url = storyMediaUrl(story)
  const existing = pool.flights.get(url)
  if (existing) return existing.result
  const now = Date.now()
  for (const [key, entry] of pool.entries) if (entry.expires <= now) pool.entries.delete(key)
  const hit = pool.entries.get(url)
  if (warm && hit) return Promise.resolve(hit.blob)
  const controller = new AbortController()
  const result = fetch(url, {
    signal: controller.signal, cache: 'no-store', priority: warm ? 'low' : 'auto',
    headers: hit ? {'If-None-Match': hit.tag} : undefined,
  }).then(async response => {
    const unchanged = !!hit && response.status === 304
    if (!unchanged && !response.ok) {
      pool.entries.delete(url)
      throw new Error('Story media is unavailable')
    }
    const blob = unchanged ? hit.blob : await response.blob()
    controller.signal.throwIfAborted()
    const tag = response.headers.get('etag') ?? hit?.tag
    const expires = Math.min(Date.parse(story.expiresAt), Date.now() + 60_000)
    if (expires <= Date.now()) throw new Error('Story expired')
    pool.entries.delete(url)
    if (tag && blob.size <= maxBytes) {
      if (pool.entries.size >= 4) pool.entries.delete(pool.entries.keys().next().value!)
      pool.entries.set(url, {blob, tag, expires})
    }
    return blob
  }).finally(() => {
    if (pool.flights.get(url)?.controller === controller) pool.flights.delete(url)
  })
  // Keep at most two downloads active even during rapid Story navigation.
  if (pool.flights.size >= 2) {
    const oldest = pool.flights.keys().next().value!
    pool.flights.get(oldest)?.controller.abort()
    pool.flights.delete(oldest)
  }
  pool.flights.set(url, {controller, result})
  return result
}

export function warmStory(events: EventTarget, story: Story) {
  const connection = (navigator as Navigator & {connection?: {saveData?: boolean}}).connection
  if (!document.hidden && !connection?.saveData && canBufferStory(story) &&
      Date.parse(story.expiresAt) > Date.now()) {
    void readMedia(events, story, true).catch(() => {})
  }
}

// Confirm current access before using buffered bytes. Larger Stories stream natively.
export function useStorySource(events: EventTarget, story: Story) {
  const url = storyMediaUrl(story)
  const small = canBufferStory(story)
  const [source, setSource] = useState<string>()
  useEffect(() => {
    if (!small) return
    let canceled = false
    let objectUrl: string | undefined
    void readMedia(events, story).then(blob => {
      if (canceled) return
      objectUrl = URL.createObjectURL(blob)
      setSource(objectUrl)
    }).catch(() => { if (!canceled) setSource(url) })
    return () => {
      canceled = true
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [small, url, events, story.expiresAt])
  return small ? source : url
}
