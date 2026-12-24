import { api } from './api'

type Entry = {value: unknown; until: number}
type Flight = {controller: AbortController; readers: number; result: Promise<unknown>}

// The workspace event target is replaced on account changes.
const caches = new WeakMap<EventTarget, FeedCache>()
export function feedCache(events: EventTarget) {
  let cache = caches.get(events)
  if (!cache) { cache = new FeedCache(); caches.set(events, cache) }
  return cache
}

class FeedCache {
  private entries = new Map<string, Entry>()
  private flights = new Map<string, Flight>()

  peek<T>(path: string): T | undefined {
    const entry = this.entries.get(path)
    if (!entry) return
    this.entries.delete(path)
    if (entry.until <= Date.now()) return
    this.entries.set(path, entry)
    return entry.value as T
  }

  invalidate(prefix = '') {
    for (const key of this.entries.keys()) if (key.startsWith(prefix)) this.entries.delete(key)
    for (const [key, flight] of this.flights) if (key.startsWith(prefix)) {
      this.flights.delete(key)
      flight.controller.abort()
    }
  }

  async read<T>(path: string, signal: AbortSignal, expiry = Infinity): Promise<T> {
    signal.throwIfAborted()
    let flight = this.flights.get(path)
    if (!flight) {
      const controller = new AbortController()
      const result = api<T>(path, 'GET', undefined, controller.signal).then(value => {
        controller.signal.throwIfAborted()
        this.entries.delete(path)
        if (this.entries.size >= 48) this.entries.delete(this.entries.keys().next().value!)
        this.entries.set(path, {value, until: Math.min(Date.now() + 15000, expiry)})
        return value
      }).catch(error => {
        if (!controller.signal.aborted) this.entries.delete(path)
        throw error
      }).finally(() => {
        if (this.flights.get(path)?.controller === controller) this.flights.delete(path)
      })
      flight = {controller, readers:0, result}
      this.flights.set(path, flight)
    }
    const shared = flight
    shared.readers++
    let released = false
    const release = () => {
      if (released) return
      released = true
      if (--shared.readers === 0 && this.flights.get(path) === shared) {
        this.flights.delete(path)
        shared.controller.abort()
      }
    }
    signal.addEventListener('abort',release,{once:true})
    try {
      const value = await shared.result
      signal.throwIfAborted()
      return value as T
    } finally { signal.removeEventListener('abort',release); release() }
  }
}
