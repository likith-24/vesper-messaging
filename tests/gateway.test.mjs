import assert from 'node:assert/strict'
import {test} from 'node:test'
import gateway from '../infra/edge-gateway/worker.mjs'

const env = {
  PUBLIC_ORIGIN: 'https://chat.example.test', RENDER_ORIGIN: 'https://api.example.test',
  VERCEL_ORIGIN: 'https://static.example.test', S3_UPLOAD_ORIGIN: 'https://objects.example.test',
  PRIVATE_PROXY_TOKEN: 'gateway-test-fixture-only',
}
const request = (path, options) => new Request(env.PUBLIC_ORIGIN + path, options)

test('forwards session cookies, origin and OAuth redirects only to Render', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(String(url), env.RENDER_ORIGIN + '/api/user/auth/google/callback?state=test')
    assert.equal(options.redirect, 'manual')
    assert.equal(options.headers.get('cookie'), 'still_oauth=test')
    assert.equal(options.headers.get('x-still-gateway'), env.PRIVATE_PROXY_TOKEN)
    assert.equal(options.headers.get('x-still-public-host'), 'chat.example.test')
    return new Response(null, {status: 303, headers:{Location:'/', 'Set-Cookie':'session=opaque; Secure; HttpOnly'}})
  })
  const response = await gateway.fetch(request('/api/user/auth/google/callback?state=test',
    {headers:{Cookie:'still_oauth=test', 'X-Still-Gateway':'untrusted'}}), env)
  assert.equal(fetch.mock.callCount(), 1)
  assert.equal(response.status, 303)
  assert.match(response.headers.get('set-cookie'), /HttpOnly/)
})

test('forwards WebSocket upgrades to Render without replacing the upstream response', async t => {
  const upgrade = {status:101, webSocket:{}}
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(String(url), env.RENDER_ORIGIN + '/api/user/events')
    assert.equal(options.headers.get('upgrade'), 'websocket')
    assert.equal(options.headers.get('origin'), env.PUBLIC_ORIGIN)
    return upgrade
  })
  assert.equal(await gateway.fetch(request('/api/user/events',
    {headers:{Upgrade:'websocket', Origin:env.PUBLIC_ORIGIN}}), env), upgrade)
})

test('keeps Vercel asset requests anonymous and applies a same-origin CSP to HTML', async t => {
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(String(url), env.VERCEL_ORIGIN + '/')
    assert.equal(Object.keys(options.headers).join(), 'Accept')
    return new Response('<title>Vesper</title>', {headers:{'Set-Cookie':'ignored=true'}})
  })
  const response = await gateway.fetch(request('/?post=example', {headers:{Cookie:'session=test'}}), env)
  assert.equal(response.headers.get('set-cookie'), null)
  assert.match(response.headers.get('content-security-policy'), /wss:\/\/chat\.example\.test/)
  assert.equal(response.headers.get('cache-control'), 'private, no-store')
})

test('rejects admin paths, foreign hosts and oversized bodies before contacting origins', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => assert.fail('Should not contact an origin'))
  assert.equal((await gateway.fetch(request('/admin'), env)).status, 404)
  assert.equal((await gateway.fetch(request('/api/admin/session'), env)).status, 404)
  assert.equal((await gateway.fetch(new Request('https://foreign.example.test/'), env)).status, 404)
  assert.equal((await gateway.fetch(request('/api/user/posts', {method:'POST', body:'x'.repeat(131_073)}), env)).status, 413)
  assert.equal(fetch.mock.callCount(), 0)
})
