// Optional same-origin entry point for Vercel assets and a Render backend.
const MAX_JSON_BYTES = 131_072

function origin(value) {
  const url = new URL(value)
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('Configure an HTTPS origin without a path')
  }
  return url
}

async function requestBody(request) {
  if (!request.body) return null
  if (Number(request.headers.get('content-length')) > MAX_JSON_BYTES) return undefined
  const reader = request.body.getReader()
  const chunks = []
  let length = 0
  try {
    while (true) {
      const {value, done} = await reader.read()
      if (done) break
      length += value.byteLength
      if (length > MAX_JSON_BYTES) {
        await reader.cancel()
        return undefined
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const body = new Uint8Array(length)
  let offset = 0
  for (const chunk of chunks) {
    body.set(chunk, offset)
    offset += chunk.byteLength
  }
  return body
}

function reply(status, message) {
  return new Response(message, {status, headers: {'Cache-Control': 'private, no-store'}})
}

export default {
  async fetch(request, env) {
    const current = new URL(request.url)
    const publicOrigin = origin(env.PUBLIC_ORIGIN)
    if (current.origin !== publicOrigin.origin) return reply(404, 'Not found')
    const path = current.pathname
    if (path.startsWith('/api/user/') || path === '/healthz') {
      if (!env.PRIVATE_PROXY_TOKEN || env.PRIVATE_PROXY_TOKEN.length < 20) return reply(503, 'Gateway unavailable')
      const backend = origin(env.RENDER_ORIGIN)
      if (backend.origin === current.origin) return reply(503, 'Gateway unavailable')
      const upstream = new URL(path + current.search, backend.origin)
      const headers = new Headers(request.headers)
      headers.delete('host')
      headers.delete('content-length')
      headers.delete('transfer-encoding')
      headers.set('X-Still-Gateway', env.PRIVATE_PROXY_TOKEN)
      headers.set('X-Still-Public-Host', publicOrigin.host)
      const body = await requestBody(request)
      if (body === undefined) return reply(413, 'Request too large')
      // Return the original upstream response so 101, Set-Cookie and byte ranges pass through.
      // Manual redirects keep the gateway credential on the configured upstream.
      return fetch(upstream, {method: request.method, headers, body, redirect: 'manual'})
    }

    if (!['GET','HEAD'].includes(request.method) || !(path === '/' || path === '/vesper.svg' || path.startsWith('/assets/'))) {
      return reply(404, 'Not found')
    }
    const frontend = origin(env.VERCEL_ORIGIN)
    if (frontend.origin === current.origin) return reply(503, 'Gateway unavailable')
    const response = await fetch(new URL(path, frontend.origin), {
      method: request.method,
      headers: {Accept: request.headers.get('accept') || '*/*'},
      redirect: 'manual',
    })
    const headers = new Headers(response.headers)
    headers.delete('set-cookie')
    headers.set('X-Content-Type-Options', 'nosniff')
    headers.set('Referrer-Policy', 'no-referrer')
    if (path === '/') {
      const upload = origin(env.S3_UPLOAD_ORIGIN)
      headers.set('Cache-Control', 'private, no-store')
      headers.set('Content-Security-Policy',
        "default-src 'self'; script-src 'self'; worker-src 'self'; style-src 'self' 'unsafe-inline'; "
        + "img-src 'self' blob: data: https://lh3.googleusercontent.com; media-src 'self' blob:; "
        + "object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; connect-src 'self' "
        + publicOrigin.origin.replace(/^https:/, 'wss:') + ' ' + upload.origin)
    }
    return new Response(response.body, {headers, status: response.status, statusText: response.statusText})
  },
}
