import { test, expect, type Locator, type Page, type WebSocket as TestSocket } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { closeSync, ftruncateSync, mkdirSync, openSync, readFileSync, unlinkSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { readKey, readMessage } from 'openpgp'
import pg from 'pg'

const origin = 'http://127.0.0.1:8080'
const api = origin + '/api/'
const authHeaders = {Origin: origin}
const fixture = (name: string) => fileURLToPath(new URL('./fixtures/' + name, import.meta.url))

async function sql(statement: string): Promise<string> {
  if (!process.env.E2E_DATABASE_URL) {
    return execFileSync('docker', ['compose', 'exec', '-T', 'db', 'psql', '-U', 'messenger', '-d', 'messenger', '-At', '-c', statement], {encoding: 'utf8'}).trim()
  }
  const client = new pg.Client({connectionString: process.env.E2E_DATABASE_URL})
  await client.connect()
  try {
    const result = await client.query(statement)
    return String(Object.values(result.rows[0] ?? {})[0] ?? '')
  } finally { await client.end() }
}

async function openChat(page: Page, name: string) {
  await page.getByRole('textbox', {name: 'Find someone'}).fill(name)
  await page.getByLabel('People').getByRole('button', {name: new RegExp(name)}).click()
  await expect(page.getByRole('heading', {name, exact: true})).toBeVisible()
}

async function fingerprint(page: Page, account: string) {
  let publicKey = ''
  await expect.poll(async () => {
    publicKey = await page.evaluate(async id => {
      if (!(await indexedDB.databases()).some(db => db.name === 'still-devices-v1')) return ''
      return new Promise<string>((resolve,reject) => {
        const request = indexedDB.open('still-devices-v1')
        request.onerror = () => reject(request.error)
        request.onsuccess = () => {
          const db = request.result
          const tx = db.transaction('device')
          const read = tx.objectStore('device').get('key:' + id)
          tx.oncomplete = () => { db.close(); resolve(read.result?.publicKey ?? '') }
          tx.onabort = () => { db.close(); reject(tx.error) }
        }
      })
    },account)
    return publicKey
  }).toMatch(/BEGIN PGP PUBLIC KEY/)
  return (await readKey({armoredKey:publicKey})).getFingerprint()
}

async function send(page: Page, text: string) {
  const input = page.getByRole('textbox', {name: 'Message', exact: true})
  await input.fill(text)
  await input.press('Enter')
}

async function delivery(source: Page, destination: Page, text: string) {
  await destination.evaluate(value => {
    const state = window as Window & {stillArrival?: Promise<number>}
    state.stillArrival = new Promise(resolve => {
      const timeout = setTimeout(() => { observer.disconnect(); resolve(0) }, 10_000)
      const observer = new MutationObserver(() => {
        if (Array.from(document.querySelectorAll('.message-text')).some(node => node.textContent === value)) {
          clearTimeout(timeout)
          observer.disconnect()
          resolve(performance.timeOrigin + performance.now())
        }
      })
      observer.observe(document.querySelector('.message-scroller')!, {childList: true, subtree: true})
    })
  }, text)
  const input = source.getByRole('textbox', {name: 'Message', exact: true})
  await input.fill(text)
  await input.evaluate(node => node.addEventListener('keydown', () => {
    (window as Window & {stillSentAt?: number}).stillSentAt = performance.timeOrigin + performance.now()
  }, {once: true, capture: true}))
  await input.press('Enter')
  const [received, sent] = await Promise.all([
    destination.evaluate(() => (window as Window & {stillArrival?: Promise<number>}).stillArrival),
    source.evaluate(() => (window as Window & {stillSentAt?: number}).stillSentAt),
  ])
  expect(received ?? 0).toBeGreaterThan(sent!)
  await expect(destination.locator('.message-text').getByText(text, {exact: true})).toBeVisible()
  return Math.round((received! - sent!) * 10) / 10
}

function socketInstances(page: Page) {
  const instances: string[] = []
  page.on('websocket', socket => socket.on('framereceived', ({payload}) => {
    if (typeof payload === 'string' && payload.startsWith('instance:')) instances.push(payload.slice(9))
  }))
  return instances
}

function stopBackend(instance: string) {
  const pidFile = process.env.E2E_NATIVE_PID_FILE
  if (!(pidFile ? ['app1', 'app2'] : ['app', 'app2']).includes(instance)) throw new Error('Unexpected backend name ' + instance)
  if (pidFile) {
    const pid = Number(JSON.parse(readFileSync(pidFile, 'utf8'))[instance])
    if (!Number.isSafeInteger(pid) || pid < 1) throw new Error('Invalid native backend PID')
    process.kill(pid, 'SIGTERM')
  } else {
    execFileSync('docker', ['compose', '--profile', 'scale', 'stop', instance], {stdio: 'ignore'})
  }
}

test.use({launchOptions:{args:['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream']}})

test('provision, verify devices, exchange private media, recover, and share Stories', async ({browser}, testInfo) => {
  const tag = randomUUID().slice(0, 6)
  const first = 'Alex ' + tag
  const second = 'River ' + tag
  const observer = 'Observer ' + tag
  const admin = await browser.newContext()
  const alex = await browser.newContext()
  const river = await browser.newContext()
  for (const context of [alex, river]) await context.addInitScript(() => {
    const start = AudioBufferSourceNode.prototype.start
    AudioBufferSourceNode.prototype.start = function (...args) {
      const kind = this.buffer?.duration && this.buffer.duration > .2 ? 'receiveTings' : 'sendTicks'
      const data = document.documentElement.dataset
      data[kind] = String(Number(data[kind] ?? 0) + 1)
      return start.apply(this, args)
    }
  })
  await river.addInitScript(() => {
    class BrowserAlert {
      static permission = 'granted'
      static async requestPermission() { return 'granted' }
      constructor(title: string) {
        const root = document.documentElement
        root.dataset.browserAlertSender = title
        root.dataset.browserAlerts = String(Number(root.dataset.browserAlerts ?? 0) + 1)
      }
      close() {}
    }
    Object.defineProperty(window, 'Notification', {value: BrowserAlert})
    Reflect.deleteProperty(window,'PushManager')
  })
  const third = await browser.newContext({viewport: {width: 390, height: 844}, isMobile: true, deviceScaleFactor: 2, hasTouch: true, reducedMotion: 'reduce'})
  for (const context of [river, third]) {
    await context.addInitScript(() => {
      if (window.top === window && location.origin !== 'null') localStorage.setItem('still.show-test-data', 'true')
    })
  }
  const a = await alex.newPage()
  const b = await river.newPage()
  const c = await third.newPage()
  const aInstances = socketInstances(a)
  const bInstances = socketInstances(b)
  let riverSocket: TestSocket
  b.on('websocket', socket => { if (socket.url().endsWith('/api/user/events')) riverSocket = socket })
  let stopped: string | undefined
  const policyErrors: string[] = []
  for (const page of [a, b, c]) page.on('pageerror', error => policyErrors.push(error.message))

  try {
    await test.step('The admin page is removed and loopback provisioning still enforces unique accounts', async () => {
      expect((await admin.request.get(origin + '/admin')).status()).toBe(404)
      expect((await alex.request.get(api + 'user/auth/google/start', {maxRedirects: 0})).status()).toBe(404)
      expect((await admin.request.get(api + 'admin/accounts')).status()).toBe(401)
      expect((await admin.request.post(api + 'admin/session', {headers: authHeaders})).status()).toBe(204)
      for (const [name, handle] of [[first, 'alex_' + tag], [second, 'river_' + tag]]) {
        expect((await admin.request.post(api + 'admin/accounts', {headers: authHeaders, data: {name, handle}})).status()).toBe(201)
      }
      await sql("update accounts set verified=true where handle='alex_" + tag + "'")
      const duplicate = await admin.request.post(api + 'admin/accounts', {headers: authHeaders, data: {name: 'Duplicate', handle: 'ALEX_' + tag}})
      expect(duplicate.status()).toBe(409)
      const viewer = await third.request.post(api + 'user/accounts', {headers: authHeaders, data: {name: observer, handle: 'observer_' + tag}})
      expect(viewer.status()).toBe(201)
      expect((await admin.request.get(api + 'user/stories')).status()).toBe(401)
      expect((await admin.request.post(api + 'admin/accounts', {data: {name: 'Untrusted', handle: 'untrusted'}})).status()).toBe(403)
    })

    let conversation = 0
    await test.step('Independent sessions enroll and verify the correct devices', async () => {
      await Promise.all([a.goto(origin), b.goto(origin), c.goto(origin)])
      await expect(a.getByRole('heading', {name: 'Welcome to Vesper'})).toBeVisible()
      await expect(a.locator('.workspace.signed-out')).toHaveCSS('backdrop-filter', 'none')
      await expect(a.getByRole('button', {name: /Maya Chen/})).toBeVisible()
      await expect(a.getByRole('button', {name: new RegExp(first)})).toHaveCount(0)
      await a.getByRole('button', {name: 'Appearance'}).click()
      await a.getByRole('checkbox', {name: 'Show local test data'}).check()
      await a.keyboard.press('Escape')
      await Promise.all([
        a.getByRole('button', {name: new RegExp(first)}).click(),
        b.getByRole('button', {name: new RegExp(second)}).click(),
        expect(c.getByRole('button', {name: observer + ' account'})).toBeVisible(),
      ])
      await a.getByRole('button', {name: first + ' account'}).click()
      const settings = a.getByRole('dialog',{name:'Account settings'})
      for (const section of ['Profile','Privacy','Preferences']) {
        await expect(settings.getByRole('region',{name:section,exact:true})).toBeVisible()
      }
      await expect(settings.getByText('Chat security',{exact:true})).toHaveCount(0)
      await expect(settings.getByRole('button',{name:'Sign Out'})).toBeVisible()
      const avatarPng = await a.evaluate(() => {
        const canvas = document.createElement('canvas')
        canvas.width = canvas.height = 64
        const context = canvas.getContext('2d')!
        context.fillStyle = '#5e40a6'
        context.fillRect(0, 0, 64, 64)
        return canvas.toDataURL('image/png').split(',')[1]
      })
      await a.getByLabel('Choose profile photo').setInputFiles({name: 'avatar.png', mimeType: 'image/png', buffer: Buffer.from(avatarPng, 'base64')})
      const savePhoto = a.getByRole('button', {name: 'Save photo'})
      await expect(savePhoto).toBeEnabled()
      await savePhoto.click()
      const photo = a.locator('.identity-button .avatar-photo')
      await expect(photo).toHaveAttribute('src', /\/avatar\?v=/)
      const avatarPath = (await photo.getAttribute('src'))!
      const avatar = await river.request.get(origin + avatarPath)
      expect(avatar.status()).toBe(200)
      expect(avatar.headers()['content-type']).toContain('image/jpeg')
      expect((await fetch(origin + avatarPath)).status).toBe(401)
      await a.reload()
      await expect(a.locator('.identity-button .avatar-photo')).toHaveAttribute('src', avatarPath)
      await a.getByRole('dialog',{name:'Account settings'}).getByRole('button',{name:'Close',exact:true}).click()
      await expect(a.getByRole('dialog')).toHaveCount(0)
      const me = (await (await alex.request.get(api+'user/session')).json()).account.id
      const other = (await (await river.request.get(api+'user/session')).json()).account.id
      const conversationUrl = api+'user/peers/'+other+'/conversation'
      expect((await alex.request.post(conversationUrl,{headers:authHeaders})).status()).toBe(403)
      await alex.request.post(api+'user/accounts/'+other+'/follow',{headers:authHeaders})
      expect((await alex.request.post(conversationUrl,{headers:authHeaders})).status()).toBe(403)
      await river.request.post(api+'user/accounts/'+me+'/follow/accept',{headers:authHeaders})
      await a.locator('.directory').evaluate(list => list.addEventListener('click', () => performance.mark('thread-click'), {once: true}))
      const [openMs] = await Promise.all([
        openChat(a, second).then(() => a.evaluate(() => Math.round(performance.measure('thread-open', 'thread-click').duration))),
        openChat(b, first),
      ])
      await expect(b.locator('.chat-header').getByRole('img',{name:'Vesper verified'})).toBeVisible()
      await expect(a.locator('.chat-header').getByRole('img',{name:'Vesper verified'})).toHaveCount(0)
      await b.getByRole('button',{name:'View '+first+' profile'}).click()
      await expect(b.getByRole('dialog').getByRole('img',{name:'Vesper verified'})).toBeVisible()
      await b.keyboard.press('Escape')
      console.log('THREAD_OPEN_MS', openMs)
      await expect(a.getByRole('textbox',{name:'Message',exact:true})).toBeEnabled()
      expect((await alex.request.get(api + 'admin/accounts')).status()).toBe(401)
      const {accounts} = await (await alex.request.get(api + 'user/session')).json()
      const person = accounts.find((account: {name: string}) => account.name === second)
      const opened = await alex.request.post(api + 'user/peers/' + person.id + '/conversation', {headers: authHeaders})
      conversation = (await opened.json()).id
      expect(conversation).toBeGreaterThan(0)
      expect((await third.request.get(api + 'user/conversations/' + conversation + '/messages')).status()).toBe(404)
    })

    const history = '/api/user/conversations/' + conversation
    const latency: number[] = []
    let attachmentId: string
    const marker = 'private-text-' + tag
    await test.step('Live text and all four encrypted attachment types', async () => {
      await expect.poll(() => aInstances.length && bInstances.length).toBeGreaterThan(0)
      console.log('Concurrent WebSockets', aInstances.at(-1), 'and', bInstances.at(-1))
      for (let index = 0; index < 8; index++) {
        const [source, destination] = index % 2 ? [b, a] : [a, b]
        latency.push(await delivery(source, destination, marker + '-' + index))
      }
      await expect(a.locator('html')).toHaveAttribute('data-send-ticks', '4')
      await expect.poll(() => a.locator('html').getAttribute('data-receive-tings').then(Number)).toBeGreaterThan(0)
      await expect.poll(() => b.locator('html').getAttribute('data-receive-tings').then(Number)).toBeGreaterThan(0)
      const replyTarget = b.locator('article.received').filter({has: b.getByText(marker + '-6', {exact: true})})
      const reactions = b.getByRole('group',{name:'Quick reactions'})
      await replyTarget.dispatchEvent('pointerdown', {clientX: 20})
      await replyTarget.dispatchEvent('pointerup', {clientX: 100})
      await expect(b.getByText('Replying to Alex ' + tag, {exact: true})).toBeVisible()
      await send(b, 'Replying privately ' + tag)
      const replied = a.locator('article').filter({has: a.getByText('Replying privately ' + tag, {exact: true})})
      await expect(replied.getByText(marker + '-6', {exact: true})).toBeVisible()
      const readReceiptRow = a.locator('article.own').filter({has: a.getByText(marker + '-6', {exact: true})})
      await replied.locator('.reply-quote').click()
      await expect(readReceiptRow.locator('..')).toHaveAttribute('data-quote-target','true')
      await a.getByRole('button',{name:'Return to reply'}).click()
      await expect(replied.locator('..')).toHaveAttribute('data-quote-target','true')
      await expect(readReceiptRow.locator('time')).toHaveAttribute('datetime', /T/)
      await expect(readReceiptRow.getByLabel('Read')).toBeVisible()
      await expect(b.getByText('Active now', {exact: true})).toBeVisible({timeout: 15000})
      const targetBubble = replyTarget.locator('.message-text')
      await targetBubble.dblclick()
      await expect(a.locator('.reaction-badge').filter({hasText: '❤️'})).toBeVisible()
      await targetBubble.dblclick()
      await expect(a.locator('.reaction-badge').filter({hasText: '❤️'})).toHaveCount(0)
      await replyTarget.getByRole('button', {name: 'Message options'}).click()
      await replyTarget.getByRole('button', {name: 'React to message'}).click()
      await reactions.getByRole('button', {name: '🔥'}).click()
      await expect(readReceiptRow.locator('.reaction-badge')).toHaveText('🔥')
      const reactionStorage = await sql("select count(*) from reactions where ciphertext not like '-----BEGIN PGP MESSAGE-----%' or ciphertext like '%🔥%'")
      expect(reactionStorage).toBe('0')
      await b.getByRole('textbox', {name: 'Message', exact: true}).fill('Typing preview')
      await expect(a.getByLabel(second + ' is typing')).toBeVisible()
      await b.getByRole('textbox', {name: 'Message', exact: true}).fill('')
      await expect(a.getByLabel(second + ' is typing')).toHaveCount(0)
      await b.getByRole('button',{name:'Add emoji'}).click()
      const tray = b.getByRole('group',{name:'Message emojis'})
      await tray.getByRole('searchbox',{name:'Search emojis'}).fill('chequered flag')
      await expect(tray.getByRole('button',{name:'🏁',exact:true})).toBeVisible()
      await tray.getByRole('searchbox',{name:'Search emojis'}).fill('')
      await tray.getByRole('button',{name:'Hearts',exact:true}).click()
      await tray.getByRole('button',{name:'💜',exact:true}).click()
      await expect(b.getByRole('textbox',{name:'Message',exact:true})).toHaveValue('💜')
      await b.keyboard.press('Escape')
      await b.getByRole('textbox',{name:'Message',exact:true}).fill('')
      await replyTarget.dispatchEvent('pointerdown',{pointerType:'touch',clientX:30,clientY:30})
      await expect(reactions).toBeVisible()
      await replyTarget.dispatchEvent('pointerup',{pointerType:'touch',clientX:30,clientY:30})
      await replyTarget.dispatchEvent('pointerdown',{pointerType:'touch',clientX:30,clientY:30})
      await expect(reactions).toHaveCount(0)
      await replyTarget.dispatchEvent('pointerup',{pointerType:'touch',clientX:30,clientY:30})
      await replyTarget.dispatchEvent('pointerdown',{pointerType:'touch',clientX:30,clientY:30})
      await expect(reactions).toBeVisible()
      await replyTarget.dispatchEvent('pointerup',{pointerType:'touch',clientX:30,clientY:30})
      await targetBubble.click()
      await expect(reactions).toHaveCount(0)
      await replyTarget.getByRole('button',{name:'Message options'}).click()
      await replyTarget.getByRole('button',{name:'React to message'}).click()
      await reactions.getByRole('button',{name:'More reactions'}).click()
      await reactions.getByRole('button',{name:'Back from emojis'}).click()
      await reactions.getByRole('button',{name:'More reactions'}).click()
      await reactions.getByRole('button',{name:'Hearts',exact:true}).click()
      await reactions.getByRole('button',{name:'💜',exact:true}).click()
      await expect(readReceiptRow.locator('.reaction-badge')).toHaveText('💜')
      expect(await replyTarget.evaluate(node => ['copy','paste','selectstart'].every(type =>
        !node.dispatchEvent(new Event(type,{bubbles:true,cancelable:true}))))).toBe(true)
      expect(await b.locator('.message-scroller').evaluate(node =>
        !node.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true})))).toBe(true)
      expect(await b.getByRole('textbox',{name:'Message',exact:true}).evaluate(node => ['copy','paste','selectstart'].every(type =>
        node.dispatchEvent(new Event(type,{bubbles:true,cancelable:true}))))).toBe(true)

      const sequenceRows = (await (await alex.request.get(origin + history + '/messages')).json()).messages
      const id = await readReceiptRow.getAttribute('data-message-id')
      const original = sequenceRows.find((row:{id:string})=>row.id===id)
      const editPath = origin + history + '/messages/' + original.sequence
      expect((await river.request.patch(editPath,{headers:authHeaders,data:{ciphertext:original.ciphertext,version:0}})).status()).toBe(409)
      expect((await third.request.patch(editPath,{headers:authHeaders,data:{ciphertext:original.ciphertext,version:0}})).status()).toBe(404)
      await a.getByRole('textbox',{name:'Message',exact:true}).fill('Unsent draft')
      await readReceiptRow.getByRole('button',{name:'Message options'}).click()
      await readReceiptRow.getByRole('button',{name:'Edit message'}).click()
      await expect(a.getByRole('textbox',{name:'Message',exact:true})).toHaveValue(marker+'-6')
      const changed = 'Encrypted edit ' + tag
      await a.getByRole('textbox',{name:'Message',exact:true}).fill(changed)
      await a.getByRole('button',{name:'Save edit'}).click()
      await expect(a.getByRole('textbox',{name:'Message',exact:true})).toHaveValue('Unsent draft')
      await a.getByRole('textbox',{name:'Message',exact:true}).fill('')
      const edited = b.locator('article.received').filter({has:b.getByText(changed,{exact:true})})
      await expect(edited.getByText('Edited',{exact:true})).toBeVisible()
      expect((await sql("select edited_ciphertext from messages where client_id='" + id + "'")).startsWith('-----BEGIN PGP MESSAGE-----')).toBe(true)
      const retried = await alex.request.post(origin+history+'/messages',{headers:authHeaders,data:{id:original.id,ciphertext:original.ciphertext}})
      expect(retried.status()).toBe(200)
      expect((await retried.json()).editVersion).toBe(1)
      const attachmentInput = a.getByLabel('Choose attachment')
      const archive = Buffer.from('UEsDBBQAAAAAAAAAIQDVq8b+FQAAABUAAAAYAAAAZml4dHVyZS1mb2xkZXIvbm90ZXMudHh0ZW5jcnlwdGVkIFpJUCBmaXh0dXJlUEsBAhQAFAAAAAAAAAAhANWrxv4VAAAAFQAAABgAAAAAAAAAAAAAAIABAAAAAGZpeHR1cmUtZm9sZGVyL25vdGVzLnR4dFBLBQYAAAAAAQABAEYAAABLAAAAAAA=', 'base64')
      const types = [
        {name: 'photo.png', mime: 'image/png', bytes: readFileSync(fixture('photo.png')), selector: 'img'},
        {name: 'clip.webm', mime: 'video/webm', bytes: readFileSync(fixture('clip.webm')), selector: 'video'},
        {name: 'tone.wav', mime: 'audio/wav', bytes: readFileSync(fixture('tone.wav')), selector: 'audio'},
        {name: 'Archive.zip', mime: 'application/zip', bytes: archive, selector: ''},
      ]
      for (const item of types) {
        await attachmentInput.setInputFiles({name: item.name, mimeType: item.mime, buffer: item.bytes})
        const selected = b.locator('article').filter({hasText: item.name})
        await expect(selected).toBeVisible({timeout: 25_000})
        await selected.getByRole('button', {name: item.selector === 'audio' ? 'Play audio' : /Open preview|Open attachment/}).click()
        if (item.selector === 'img' || item.selector === 'video') {
          const preview = b.getByRole('dialog', {name: item.name})
          await expect(preview.locator(item.selector)).toBeVisible({timeout: 25_000})
          await preview.getByRole('button', {name: 'Back', exact: true}).click()
          await expect(preview).toHaveCount(0)
        }
        if (item.selector === 'audio') await expect(selected.getByRole('link', {name: 'Download'})).toHaveCount(0)
        else await expect(selected.getByRole('link', {name: 'Download'})).toBeVisible({timeout: 25_000})
        if (item.selector === 'img') {
          await expect.poll(() => selected.locator('img').evaluate(image => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)
        } else if (item.selector) {
          await expect.poll(() => selected.locator(item.selector).evaluate(media => (media as HTMLMediaElement).readyState)).toBeGreaterThanOrEqual(1)
          if (item.selector === 'audio') {
            await expect(selected.getByRole('slider', {name: 'Seek audio'})).toBeEnabled()
            await selected.getByRole('button', {name: 'Playback speed 1x'}).click()
            await expect.poll(() => selected.locator('audio').evaluate(media => media.playbackRate)).toBe(1.5)
          }
          await selected.locator(item.selector).evaluate(media => (media as HTMLMediaElement).play())
          await expect.poll(() => selected.locator(item.selector).evaluate(media => (media as HTMLMediaElement).currentTime)).toBeGreaterThan(0)
        } else {
          const download = b.waitForEvent('download')
          await selected.getByRole('link', {name: 'Download'}).click()
          expect(readFileSync(await (await download).path())).toEqual(archive)
        }
      }
      const rows = (await (await alex.request.get(origin + history + '/messages')).json()).messages
      attachmentId = rows.at(-1).attachment
      expect((await third.request.get(api + 'user/attachments/' + attachmentId)).status()).toBe(404)
      expect((await admin.request.get(api + 'user/attachments/' + attachmentId)).status()).toBe(401)
      expect((await fetch('http://127.0.0.1:9010/still-media/chat/' + attachmentId)).status).toBe(403)
      const raw = await (await alex.request.get(api + 'user/attachments/' + attachmentId)).body()
      expect(raw.includes(Buffer.from('encrypted ZIP fixture'))).toBe(false)
      expect(await readMessage({binaryMessage: raw})).toBeTruthy()
      const plaintextCount = await sql("select count(*) from messages where ciphertext like '%" + marker + "%'")
      expect(plaintextCount).toBe('0')
      const armored = await sql("select count(*) from messages where conversation_id=" + conversation + " and ciphertext like '-----BEGIN PGP MESSAGE-----%'")
      expect(armored).toBe('13')
    })

    await test.step('Record, pause, preview and send an encrypted voice note', async () => {
      await a.getByRole('button', {name: 'Record a voice note'}).click()
      const recorder = a.getByRole('region', {name: 'Voice note recorder'})
      await recorder.getByRole('button', {name: 'Start recording'}).click()
      await expect(recorder.getByRole('timer')).toHaveText('0:01')
      await recorder.getByRole('button', {name: 'Pause recording'}).click()
      await recorder.getByRole('button', {name: 'Resume recording'}).click()
      await recorder.getByRole('button', {name: 'Review', exact: true}).click()
      await recorder.getByRole('button', {name: 'Play audio'}).click()
      await expect(recorder.getByRole('button', {name: 'Pause audio'})).toBeVisible()
      await recorder.getByRole('button', {name: 'Pause audio'}).click()
      await recorder.getByRole('button', {name: 'Send voice note'}).click()
      const received = b.locator('article.received').filter({hasText: /Voice note \d/})
      await received.getByRole('button', {name: 'Play audio'}).click()
      await expect(received.getByRole('slider', {name: 'Seek audio'})).toBeEnabled()
      if (await received.locator('audio').evaluate(audio => audio.paused)) await received.getByRole('button', {name: 'Play audio'}).click()
      await expect.poll(() => received.locator('audio').evaluate(audio => audio.currentTime)).toBeGreaterThan(0)
      const stored = (await (await alex.request.get(origin + history + '/messages')).json()).messages.at(-1)
      expect(stored.ciphertext).toMatch(/^-----BEGIN PGP MESSAGE-----/)
      expect(stored.ciphertext).not.toContain('Voice note')
    })
    await test.step('Away messages group into one alert and foreground messages stay quiet', async () => {
      const bell = b.getByRole('button', {name: 'Notifications', exact: true})
      await bell.click()
      await b.getByRole('button', {name: 'Enable browser alerts'}).click()
      await expect(b.getByRole('button', {name: 'Turn off browser alerts'})).toBeVisible()
      await b.keyboard.press('Escape')
      const feed = async () => (await (await river.request.get(api + 'user/notifications')).json()).items
      const grouped = async () => (await feed()).filter((item: {type: string; referenceId: string}) =>
        item.type === 'message' && item.referenceId === String(conversation))
      const unreadMessages = async () => (await (await river.request.get(api + 'user/notifications')).json()).unreadMessages
      await expect.poll(unreadMessages).toBe(0)
      async function visibility(hidden: boolean) {
        const acknowledged = riverSocket.waitForEvent('framereceived', {predicate: ({payload}) => payload === 'pong'})
        await b.evaluate(value => {
          Object.defineProperty(document, 'hidden', {configurable: true, value})
          document.dispatchEvent(new Event('visibilitychange'))
        }, hidden)
        await acknowledged
      }
      try {
        await visibility(true)
        await send(a, 'While away 1 ' + tag)
        await expect(b.locator('html')).toHaveAttribute('data-browser-alerts', '1')
        await expect(b.locator('html')).toHaveAttribute('data-browser-alert-sender',first)
        await send(a, 'While away 2 ' + tag)
        await expect.poll(async()=>(await grouped()).filter((item:{read:boolean})=>!item.read)).toMatchObject([{count: 2, read: false}])
        await expect.poll(unreadMessages).toBe(2)
        await expect(b.locator('html')).toHaveAttribute('data-browser-alerts', '1')
      } finally {
        await visibility(false)
        await b.evaluate(() => Reflect.deleteProperty(document, 'hidden'))
      }
      await expect.poll(unreadMessages).toBe(0)
      await expect.poll(async()=>(await grouped()).filter((item:{read:boolean})=>!item.read)).toHaveLength(0)
      await send(a, 'Back online ' + tag)
      await expect(b.locator('.message-text').getByText('Back online ' + tag, {exact: true})).toBeVisible()
      await expect.poll(unreadMessages).toBe(0)
      await expect(b.locator('html')).toHaveAttribute('data-browser-alerts','1')
      await bell.click()
      await expect(b.getByLabel('2 messages', {exact: true})).toBeVisible()
      await b.keyboard.press('Escape')
    })
    await test.step('Retry a committed request without inserting a duplicate', async () => {
      const countMessages = () => sql("select count(*) from messages where conversation_id=" + conversation)
      const before = Number(await countMessages())
      const endpoint = origin + history + '/messages'
      const tagText = 'Retry after response loss ' + tag
      const routeMessages = (url: URL) => url.origin + url.pathname === endpoint
      let interrupted = false
      await a.route(routeMessages, async route => {
        if (route.request().method() !== 'POST') return route.abort()
        if (interrupted) return route.continue()
        interrupted = true
        const committed = await route.fetch()
        expect(committed.ok()).toBe(true)
        await route.abort()
      })
      await send(a, tagText)
      const retryRow = a.locator('article').filter({hasText: tagText})
      await expect(retryRow.getByRole('button', {name: 'Retry'})).toBeVisible()
      await retryRow.getByRole('button', {name: 'Retry'}).click()
      await expect(retryRow.getByLabel(/^(Sent|Read)$/)).toBeVisible()
      await a.unroute(routeMessages)
      await expect(b.locator('.message-text').getByText(tagText, {exact: true})).toHaveCount(1)
      expect(Number(await countMessages())).toBe(before + 1)

    })

    await test.step('Scroll and send text during a throttled upload, then cancel and retry', async () => {
      for (let index = 0; index < 46; index++) {
        const text = 'History ' + index
        await send(a, text)
        await expect(a.locator('article').filter({has: a.getByText(text, {exact: true})}).getByLabel(/^(Sent|Read)$/)).toBeVisible()
      }
      await a.reload()
      await openChat(a, second)
      await expect(a.getByRole('textbox', {name: 'Message', exact:true})).toBeEnabled()
      await a.getByRole('button', {name: 'Load older messages'}).click()
      await expect.poll(() => a.locator('.virtual-list').evaluate(list => list.clientHeight)).toBeGreaterThan(2800)
      mkdirSync(testInfo.outputDir, {recursive: true})
      const filePath = testInfo.outputPath('large.dat')
      const descriptor = openSync(filePath, 'w')
      try { ftruncateSync(descriptor, 24 * 1024 * 1024) } finally { closeSync(descriptor) }
      await a.getByRole('button',{name:first+' account'}).click()
      await a.getByText('Appearance',{exact:true}).click()
      await a.getByRole('group',{name:'Color palette'}).getByRole('button',{name:'Pure White',exact:true}).click()
      await a.keyboard.press('Escape')
      await expect(a.locator('html')).toHaveAttribute('data-palette','pure-white')
      const cdp = await alex.newCDPSession(a)
      await cdp.send('Network.enable')
      await cdp.send('Network.emulateNetworkConditions', {offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: 1572864})
      const samples: {usedSize: number; backingStorageSize?: number}[] = []
      const before = await cdp.send('Runtime.getHeapUsage')
      const sampling = setInterval(() => { void cdp.send('Runtime.getHeapUsage').then(result => samples.push(result)).catch(() => {}) }, 350)
      try {
        await a.getByLabel('Choose attachment').setInputFiles(filePath)
        const row = a.locator('article').filter({hasText: 'large.dat'})
        await expect(row.getByRole('progressbar', {name: 'Upload progress'})).toBeVisible({timeout: 30_000})
        const animation = a.evaluate(async () => {
          const scroll = document.querySelector('.message-scroller')!
          const entries: number[] = []
          const observer = new PerformanceObserver(list => list.getEntries().forEach(entry => entries.push(entry.duration)))
          observer.observe({entryTypes: ['longtask']})
          const frames: number[] = []
          let previous = performance.now()
          for (let index = 0; index < 96; index++) {
            const now = await new Promise<number>(requestAnimationFrame)
            frames.push(now - previous)
            previous = now
            scroll.scrollTop = ((Math.sin(index / 8) + 1) / 2) * scroll.scrollHeight
          }
          scroll.scrollTop = scroll.scrollHeight
          observer.disconnect()
          return {frames: frames.slice(1), longTasks: entries}
        })
        const during = 'Message during upload ' + tag
        const concurrentMs = await delivery(a, b, during)
        const timings = await animation
        await expect(row.getByRole('button', {name: 'Cancel'})).toBeVisible()
        await row.getByRole('button', {name: 'Cancel'}).click()
        await expect(row.getByText('Canceled', {exact: true})).toBeVisible()
        await cdp.send('Network.emulateNetworkConditions', {offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1})
        await row.getByRole('button', {name: 'Retry'}).click()
        await expect(b.locator('article').getByText('large.dat', {exact: true})).toBeVisible({timeout: 30_000})
        function percentile(values: number[], fraction: number) {
          const sorted = [...values].sort((a, b) => a - b)
          return Math.round(sorted[Math.ceil(sorted.length * fraction) - 1] * 10) / 10
        }
        console.log('PERFORMANCE', JSON.stringify({
          sampleCount: latency.length, deliveryMs: latency, deliveryP50Ms: percentile(latency, .5),
          deliveryP95Ms: percentile(latency, .95), concurrentMs, scrollP95FrameMs: percentile(timings.frames, .95),
          longTasksMs: timings.longTasks, before, peak: {usedSize: Math.max(before.usedSize, ...samples.map(s => s.usedSize)),
            backingStorageSize: Math.max(before.backingStorageSize ?? 0, ...samples.map(s => s.backingStorageSize ?? 0))},
          heapSamples: samples.length, uploadMiB: 24, uploadLimitMiBps: 1.5,
        }))
      } finally { clearInterval(sampling); await cdp.detach(); unlinkSync(filePath) }
    })

    await test.step('A third user opens Stories on mobile; expired and deleted media are denied', async () => {
      await openChat(c, first)
      await expect(c.getByRole('button', {name: 'Back to conversations'})).toBeVisible()
      await expect(c.getByRole('textbox', {name: 'Message', exact: true})).toHaveCSS('font-size', '16px')
      const bar = c.locator('.chat-composer-bar')
      expect(await bar.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true)
      expect(await c.evaluate(() => document.documentElement.scrollWidth === innerWidth)).toBe(true)
      await c.evaluate(() => history.back())
      await expect(c.getByRole('textbox', {name: 'Find someone'})).toBeVisible()
      await c.getByRole('button', {name: 'Notifications', exact: true}).click()
      const notifications = c.getByRole('region', {name: 'Notifications'})
      await expect(notifications.getByRole('button', {name: 'Back from notifications'})).toBeVisible()
      await expect(notifications).toHaveCSS('width', '390px')
      await c.evaluate(() => history.back())
      await expect(notifications).toHaveCount(0)
      const leaving = c.waitForEvent('dialog', {timeout: 7_000}).then(async prompt => {
        const text = prompt.message()
        await prompt.dismiss()
        return text
      })
      await Promise.all([c.evaluate(() => history.back()), expect(leaving).resolves.toBe('Leave Vesper?')])
      await expect(c.getByRole('textbox', {name: 'Find someone'})).toBeVisible()
      const storyIds: string[] = []
      const letterboxed = await a.evaluate(() => {
        const canvas = document.createElement('canvas')
        canvas.width = 192; canvas.height = 256
        const context = canvas.getContext('2d')!
        context.fillStyle = '#fff'
        context.fillRect(0, 0, 192, 256)
        context.fillStyle = '#695fc6'
        context.fillRect(0, 64, 192, 128)
        return canvas.toDataURL('image/png').split(',')[1]
      })
      for (const [name, mime] of [['photo.png', 'image/png'], ['story.webm', 'video/webm']]) {
        const buffer = mime === 'image/png' ? Buffer.from(letterboxed, 'base64') : readFileSync(fixture(name))
        await a.getByLabel('Choose Story media').setInputFiles({name, mimeType: mime, buffer})
        if (mime === 'video/webm') await a.getByLabel('Clip end').fill('10000')
        await a.getByRole('button',{name:'Add to Story'}).click()
        const publishedMime = mime === 'video/webm' ? 'video/mp4' : mime
        await expect.poll(async () => {
          const response = await alex.request.get(api + 'user/stories')
          const rows = await response.json()
          const story = rows.find((row: {name: string; mime: string}) => row.name === first && row.mime === publishedMime)
          return story?.id ?? ''
        }, {timeout: 25_000}).not.toBe('')
        const rows = await (await alex.request.get(api + 'user/stories')).json()
        storyIds.push(rows.find((row: {name: string; mime: string}) => row.name === first && row.mime === publishedMime).id)
        const strip = a.locator('.story-grid')
        await expect(strip.getByRole('button', {name: 'Your Story', exact: true})).toHaveCount(1)
        await expect(strip.getByRole('button', {name: new RegExp(first)})).toHaveCount(0)
        await expect(strip.getByRole('button', {name: 'Add Story'})).toBeEnabled()
      }
      const desktopStory = a.getByRole('button', {name: 'Open story by ' + first})
      await desktopStory.hover()
      await expect.poll(() => desktopStory.locator('video').evaluate(video => !video.paused)).toBe(true)
      await a.getByRole('heading', {name: 'Stories', exact: true}).hover()
      await expect.poll(() => desktopStory.locator('video').evaluate(video => video.paused)).toBe(true)
      await expect(c.locator('.galaxy-user')).toHaveAttribute('data-theme', 'midnight-purple')
      await c.getByRole('button',{name:observer+' account'}).click()
      await c.getByRole('button', {name: 'Appearance', exact: true}).click()
      await c.getByRole('button', {name: 'Auto Color', exact: true}).click()
      await c.keyboard.press('Escape')
      await c.getByRole('button', {name: 'Stories', exact: true}).click()
      await expect(c.getByRole('navigation', {name: 'Sections'}).getByRole('button', {name: 'Stories'})).toHaveAttribute('aria-pressed', 'true')
      const touch = await third.newCDPSession(c)
      const press = async (target: Locator) => {
        await target.scrollIntoViewIfNeeded()
        const bounds = (await target.boundingBox())!
        const point = {x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 3}
        await touch.send('Input.dispatchTouchEvent', {type: 'touchStart', touchPoints: [point]})
        return point
      }
      const release = () => touch.send('Input.dispatchTouchEvent', {type: 'touchEnd', touchPoints: []})
      const preview = c.getByRole('button', {name: 'Open story by ' + first})
      await press(preview)
      await expect(preview).toHaveAttribute('data-previewing', 'true')
      await expect.poll(() => preview.locator('video').evaluate(video => video.paused)).toBe(false)
      await release()
      await expect(preview).toHaveAttribute('data-previewing', 'false')
      await expect.poll(() => preview.locator('video').evaluate(video => video.paused)).toBe(true)
      await expect(c.getByRole('dialog')).toHaveCount(0)
      const storiesByAuthor = c.locator('.story-grid').getByRole('button', {name: new RegExp(first)})
      await expect(storiesByAuthor).toHaveCount(1)
      await preview.tap()
      await expect(c.getByRole('dialog').locator('video')).toBeVisible()
      await expect(c.getByRole('dialog')).toHaveCSS('height', '844px')
      await expect(c.getByRole('dialog').locator('video')).toHaveCSS('object-fit', 'contain')
      await expect(c.locator('.media-overlay')).toHaveCSS('backdrop-filter', /blur\(/)
      await expect(c.getByRole('button', {name: 'Previous story'})).toBeVisible()
      const larger = c.getByRole('button', {name: 'Larger story text'})
      await larger.click()
      await expect(larger).toHaveAttribute('aria-pressed', 'true')
      const dragStory = async (dx: number, dy: number) => {
        const point = await press(c.getByRole('dialog').locator('.story-frame'))
        await touch.send('Input.dispatchTouchEvent', {type: 'touchMove', touchPoints: [{x: point.x + dx, y: point.y + dy}]})
        await release()
      }
      await dragStory(90, 0)
      const photoStory = c.getByRole('img', {name: 'Story shared by ' + first})
      await expect(photoStory).toBeVisible()
      await expect(c.getByRole('dialog').locator('.story-frame')).toHaveAttribute('data-cropped', 'true')
      await expect(photoStory).toHaveCSS('clip-path', /^inset\(/)
      await expect(photoStory).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
      await expect(c.getByRole('dialog').locator('.story-frame')).toHaveAttribute('data-background', 'auto')
      await expect(c.getByRole('dialog').locator('.story-frame')).toHaveAttribute('data-tinted', 'true')
      await expect(larger).toHaveAttribute('aria-pressed', 'true')
      await dragStory(0, 130)
      await expect(c.getByRole('dialog')).toHaveCount(0)
      await storiesByAuthor.click()
      const frame = c.getByRole('dialog').locator('.story-frame')
      const bounds = (await frame.boundingBox())!
      await frame.tap({position: {x: bounds.width * .7, y: bounds.height * .28}})
      await expect(c.getByRole('dialog').locator('video')).toBeVisible()
      await c.getByRole('dialog').locator('video').evaluate(video => video.play())
      await expect.poll(() => c.getByRole('dialog').locator('video').evaluate(video => video.currentTime)).toBeGreaterThan(0)
      await expect(c.getByRole('progressbar', {name: 'Story viewing time'})).toBeVisible()
      const storyProgress = c.getByRole('progressbar', {name: 'Story viewing time'})
      const storyVideo = c.getByRole('dialog').locator('video')
      await expect(storyVideo).toHaveJSProperty('muted', false)
      await c.getByRole('button', {name: 'Mute story'}).click()
      await expect(storyVideo).toHaveJSProperty('muted', true)
      await c.getByRole('button', {name: 'Unmute story'}).click()
      await expect(storyVideo).toHaveJSProperty('muted', false)
      await press(c.getByRole('dialog').locator('.story-frame'))
      await expect.poll(() => storyVideo.evaluate(video => video.paused)).toBe(true)
      await expect.poll(() => storyProgress.evaluate(async bar => {
        const before = bar.getAttribute('aria-valuenow')
        await new Promise(resolve => setTimeout(resolve, 200))
        return bar.getAttribute('aria-valuenow') === before
      })).toBe(true)
      await release()
      await expect.poll(() => storyVideo.evaluate(video => video.paused)).toBe(false)
      await storyVideo.evaluate(video => video.pause())
      await press(c.getByRole('dialog').locator('.story-frame'))
      await expect.poll(() => storyProgress.evaluate(async bar => {
        const before = bar.getAttribute('aria-valuenow')
        await new Promise(resolve => setTimeout(resolve, 220))
        return bar.getAttribute('aria-valuenow') === before
      })).toBe(true)
      await release()
      await expect.poll(() => storyVideo.evaluate(video => video.paused)).toBe(true)
      const endingSrc = await storyVideo.getAttribute('src')
      await storyVideo.evaluate(video => video.play())
      await expect.poll(() => c.locator('.story-dialog').evaluateAll(dialogs =>
        dialogs[0]?.querySelector('video')?.getAttribute('src') ?? null), {timeout:12000}).not.toBe(endingSrc)
      if (await c.getByRole('dialog').count()) {
        await c.keyboard.press('Escape')
        await expect(c.getByRole('dialog')).toHaveCount(0)
      }
      await storiesByAuthor.click()
      await expect(c.getByRole('img', {name: 'Story shared by ' + first})).toBeVisible()
      await c.getByRole('button', {name: 'Send Private Reply'}).click()
      await expect(c.getByRole('heading', {name: first, exact: true})).toBeVisible()
      expect((await third.request.delete(api + 'user/stories/' + storyIds[0], {headers: authHeaders})).status()).toBe(404)
      const owner = (await (await alex.request.get(api+'user/session')).json()).account.id
      await a.getByRole('button',{name:first+' account'}).click()
      const settings = a.getByRole('dialog',{name:'Account settings'})
      await expect(settings.getByLabel('Private account')).toBeEnabled()
      await settings.getByLabel('Private account').check()
      await expect.poll(async () => (await third.request.get(api+'user/stories/'+storyIds[1]+'/media')).status()).toBe(404)
      expect((await (await third.request.get(api+'user/stories')).json()).some((s:{id:string})=>s.id===storyIds[1])).toBe(false)
      expect((await third.request.put(api+'user/accounts/'+owner+'/privacy',{headers:authHeaders,data:{privateAccount:false}})).status()).toBe(403)
      const follower = (await (await river.request.get(api+'user/session')).json()).account.id
      const followUrl = api+'user/accounts/'+owner+'/follow'
      await river.request.post(followUrl,{headers:authHeaders})
      expect((await river.request.get(api+'user/stories/'+storyIds[1]+'/media')).status()).toBe(404)
      await alex.request.post(api+'user/accounts/'+follower+'/follow/accept',{headers:authHeaders})
      expect((await river.request.get(api+'user/stories/'+storyIds[1]+'/media',{headers:{Range:'bytes=0-15'}})).status()).toBe(206)
      await river.request.delete(followUrl,{headers:authHeaders})
      expect((await river.request.get(api+'user/stories/'+storyIds[1]+'/media')).status()).toBe(404)
      await settings.getByLabel('Private account').uncheck()
      await expect(settings.getByLabel('Private account')).toBeEnabled()
      await a.keyboard.press('Escape')
      const activityUrl = api+'user/stories/'+storyIds[1]+'/viewers'
      expect((await third.request.get(activityUrl)).status()).toBe(404)
      const audience = await (await alex.request.get(activityUrl)).json()
      expect(audience.people.some((p:{name:string})=>p.name===observer)).toBe(true)
      const active = await third.request.get(api + 'user/stories/' + storyIds[1] + '/media', {headers: {Range: 'bytes=0-15'}})
      expect(active.status()).toBe(206)
      expect(active.headers()['cache-control']).toBe('private, no-cache')
      const validator = {'If-None-Match': active.headers().etag}
      expect(validator['If-None-Match']).toBeTruthy()
      expect((await third.request.get(api + 'user/stories/' + storyIds[1] + '/media', {headers: validator})).status()).toBe(304)
      expect((await fetch(api + 'user/stories/' + storyIds[1] + '/media', {headers: validator})).status).toBe(401)
      expect((await fetch(api + 'user/stories/' + storyIds[0] + '/media')).status).toBe(401)
      await a.locator('.story-grid').getByRole('button', {name: 'Your Story', exact:true}).last().click()
      await a.getByRole('button', {name: 'Story options'}).click()
      await a.getByRole('button', {name: 'Delete story'}).click()
      await a.getByRole('button', {name: 'Delete story'}).click()
      await expect(a.getByRole('dialog')).toHaveCount(0)
      expect((await third.request.get(api + 'user/stories/' + storyIds[0] + '/media')).status()).toBe(404)
      const hours = await sql("select extract(epoch from expires_at-created_at)::int from stories where id='" + storyIds[1] + "'")
      expect(hours).toBe('86400')
      await sql("update stories set expires_at=now()-interval '1 second' where id='" + storyIds[1] + "'")
      expect((await third.request.get(api + 'user/stories/' + storyIds[1] + '/media', {headers: validator})).status()).toBe(404)
      expect((await third.request.get(api + 'user/stories/' + storyIds[1] + '/media')).status()).toBe(404)
      expect((await (await third.request.get(api + 'user/stories')).json()).map((row: {id: string}) => row.id)).not.toContain(storyIds[1])
    })
    await test.step('Check the white layout, forward privately and interact with a sandboxed Post', async () => {
      const shell = a.locator('.galaxy-user')
      const sample = a.getByRole('article', {name: 'Sample video post'})
      await sample.scrollIntoViewIfNeeded()
      await expect(sample.locator('video')).toHaveAttribute('src', /blue-hour/)
      await expect(shell).toHaveAttribute('data-theme', 'pure-white')
      await expect(a.locator('#space-canvas')).toHaveCount(0)
      expect(await a.locator('.hub-track > [data-hub]').evaluateAll(cards => cards.map(card => card.getBoundingClientRect().height))).toEqual([610, 610, 610])
      await expect(a.getByRole('navigation', {name: 'Sections'})).toBeHidden()
      await a.getByRole('button',{name:first+' account'}).click()
      await a.getByText('Appearance', {exact: true}).click()
      await a.getByRole('group', {name: 'Font'}).getByRole('button', {name: 'Rounded font'}).click()
      await expect(shell).toHaveAttribute('data-font', 'rounded')
      await expect(a.getByRole('button', {name: 'Big Sur Midnight Purple', exact: true})).toHaveCount(1)
      await expect(a.getByRole('button', {name: 'Pure White Glass', exact: true})).toHaveCount(0)
      await expect(a.getByRole('checkbox', {name: 'Message received sound'})).toBeChecked()
      await a.keyboard.press('Escape')
      for (const width of [320, 430]) {
        await c.setViewportSize({width, height: 844})
        await c.getByRole('button',{name:observer+' account'}).click()
        await c.getByRole('button', {name: 'Appearance'}).click()
        const sheet = c.getByRole('dialog', {name: 'Appearance'})
        await expect(sheet).toHaveCSS('width', width + 'px')
        expect(await sheet.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true)
        await c.keyboard.press('Escape')
      }
      await c.setViewportSize({width: 390, height: 844})
      await c.getByRole('button',{name:observer+' account'}).click()
      await c.getByRole('button', {name: 'Appearance'}).click()
      await c.getByRole('button', {name: 'Rounded font'}).click()
      await c.keyboard.press('Escape')
      await expect(c.locator('.galaxy-user')).toHaveAttribute('data-theme', 'midnight-purple')
      await c.reload()
      await expect(c.locator('.galaxy-user')).toHaveAttribute('data-theme', 'midnight-purple')
      await expect(c.locator('.galaxy-user')).toHaveAttribute('data-font', 'rounded')
      await a.getByRole('button', {name: /Stacked/}).click()
      await expect(a.locator('.hub-track')).toHaveClass(/hub-stacked/)
      await a.getByRole('button', {name: /Side-by-Side/}).click()
      const original = a.locator('article').filter({has: a.getByText('History 45', {exact: true})})
      await original.hover()
      await original.getByRole('button', {name: 'Message options'}).click()
      await original.getByRole('button', {name: 'Forward message'}).click()
      await a.getByRole('dialog').getByRole('button', {name: new RegExp(second)}).click()
      await expect(a.getByRole('textbox', {name: 'Message', exact: true})).toHaveValue('History 45')
      await a.getByRole('button', {name: 'Send message', exact: true}).click()
      await expect(b.locator('.message-text').getByText('History 45', {exact: true})).toHaveCount(2)

      await a.getByRole('button', {name: '+ New Post', exact: true}).click()
      const caption = 'Interactive preview ' + tag
      await a.getByRole('button', {name: 'Interactive', exact: true}).click()
      await a.getByLabel('Caption').fill(caption)
      await a.getByLabel('Link (optional)').fill('https://example.test/guide')
      await a.getByLabel('HTML source').fill('<button onclick="this.textContent=\'Clicked\'">Try me</button>')
      await a.getByRole('button', {name: 'Share Post'}).click()
      const card = a.locator('.post-card').filter({hasText: caption})
      await expect(card.locator('iframe')).toHaveAttribute('sandbox', 'allow-scripts')
      const previewPath = await card.locator('iframe').getAttribute('src')
      const previewResponse = await alex.request.get(origin + previewPath)
      expect(previewResponse.headers()['content-security-policy']).toContain("sandbox allow-scripts")
      expect((await fetch(origin + previewPath)).status).toBe(401)
      const postPath = previewPath!.replace(/\/preview$/, '')
      expect((await third.request.delete(origin + postPath, {headers: authHeaders})).status()).toBe(404)
      const preview = card.frameLocator('iframe')
      await preview.getByRole('button', {name: 'Try me'}).click({timeout: 10000})
      await expect(preview.getByRole('button', {name: 'Clicked'})).toBeVisible()
      await expect(card.getByRole('link', {name: /example.test/})).toHaveAttribute('href', 'https://example.test/guide')
      await card.getByRole('button', {name: 'Open post'}).click()
      const viewer = a.getByRole('dialog', {name: 'Post by ' + first})
      await expect(viewer).toHaveCSS('animation-name', 'media-pop-in')
      await expect(viewer.getByRole('link', {name: /example.test/})).toHaveAttribute('href', 'https://example.test/guide')
      await viewer.getByRole('button', {name: 'Back', exact: true}).click()
      await expect(viewer).toHaveCount(0)
      expect((await third.request.post(api + 'user/posts', {headers: authHeaders, data: {caption: 'Invalid link', link: 'javascript:void(0)'}})).status()).toBe(400)
      await card.getByRole('button', {name: '⚡ Remix'}).click()
      await expect(a.getByLabel('Caption')).toHaveValue(caption)
      await expect(a.getByLabel('HTML source')).toHaveValue(/onclick/)
      await a.keyboard.press('Escape')
      await card.getByRole('button', {name: 'Like post, 0'}).click()
      await expect(card.getByRole('button', {name: 'Like post, 1'})).toBeVisible()
      await card.getByRole('button', {name: 'Reviews'}).click()
      await card.getByRole('textbox', {name: 'Write a review'}).fill('Works in the preview')
      await card.getByRole('button', {name: 'Add review'}).click()
      const review = card.locator('.review-row')
      await expect(review.getByText('Works in the preview')).toBeVisible()
      await review.getByRole('button', {name: 'Like comment, 0'}).click()
      await expect(review.getByRole('button', {name: 'Like comment, 1'})).toHaveAttribute('aria-pressed', 'true')
      await review.getByRole('button', {name: 'Edit', exact: true}).click()
      await review.getByLabel('Edit comment').fill('Updated #preview @alex_' + tag)
      await review.getByRole('button', {name: 'Save'}).click()
      await expect(review.getByText('(edited)')).toBeVisible()
      await expect(review.getByRole('button', {name: '#preview'})).toBeVisible()

      const recipientCard = b.locator('.post-card').filter({hasText: caption})
      await expect(recipientCard.getByRole('button',{name:'View '+first+' profile'}).locator('.verified-badge')).toBeVisible()
      await recipientCard.getByRole('button',{name:'Follow '+first}).click()
      await expect(recipientCard.getByText('Requested',{exact:true})).toBeVisible()
      await expect(b.getByRole('dialog')).toHaveCount(0)
      await recipientCard.getByRole('button',{name:'View '+first+' profile'}).click()
      await expect(b.getByRole('dialog',{name:first,exact:true})).toBeVisible()
      await b.keyboard.press('Escape')
      await recipientCard.getByRole('button', {name: 'Reviews'}).click()
      const firstComment = recipientCard.locator('.review-row').first()
      await expect(firstComment.locator('.verified-badge')).toBeVisible()
      await firstComment.getByRole('button',{name:'View '+first+' profile'}).click()
      await expect(b.getByRole('dialog',{name:first,exact:true})).toBeVisible()
      await b.keyboard.press('Escape')
      await firstComment.getByRole('button',{name:'@alex_'+tag,exact:true}).click()
      await expect(b.getByRole('dialog',{name:first,exact:true})).toBeVisible()
      await b.keyboard.press('Escape')
      await firstComment.getByRole('button',{name:'Mention @alex_'+tag}).click()
      await expect(recipientCard.getByRole('textbox',{name:'Write a review'})).toHaveValue('@alex_'+tag+' ')
      await recipientCard.getByRole('textbox',{name:'Write a review'}).clear()
      await recipientCard.locator('.review-row').getByRole('button', {name: 'Reply', exact: true}).click()
      await recipientCard.getByRole('textbox', {name: 'Write a reply'}).fill('Thanks for the preview')
      await recipientCard.getByRole('button', {name: 'Send reply'}).click()
      await expect(recipientCard.locator('.review-row[data-reply=true]')).toContainText('Thanks for the preview')
      await recipientCard.getByRole('button',{name:'Hide replies'}).click()
      await expect(recipientCard.locator('.review-row[data-reply=true]')).toHaveCount(0)
      await recipientCard.getByRole('button',{name:'Show replies'}).click()
      await expect(recipientCard.locator('.review-row[data-reply=true]')).toContainText('Thanks for the preview')

      await a.getByRole('button', {name: 'Notifications', exact: true}).click()
      const alert = a.locator('.notification-row').filter({hasText: 'replied to your comment'})
      await expect(alert.locator('.avatar')).toBeVisible()
      await alert.getByRole('button', {name: 'Like comment'}).click()
      await expect(alert.getByRole('button', {name: 'Unlike comment'})).toHaveAttribute('aria-pressed', 'true')
      await alert.getByRole('button', {name: /replied to your comment/}).click()
      await expect(viewer.locator('.review-row[data-linked=true]')).toContainText('Thanks for the preview')
      await viewer.getByRole('button', {name: 'Back', exact: true}).click()
      await expect(viewer).toHaveCount(0)
      for (let index = 0; index < 22; index++) {
        const body = 'Mobile comment ' + (index + 1) + '. ' + 'A longer sample review for the scrolling check. '.repeat(5)
        expect((await third.request.post(origin + postPath + '/reviews', {headers: authHeaders, data: {body}})).status()).toBe(204)
      }
      const id = postPath.split('/').at(-1)
      await c.goto(origin + '/?post=' + id)
      const mobilePost = c.getByRole('dialog', {name: 'Post by ' + first})
      await mobilePost.getByRole('button', {name: 'Reviews', exact: true}).click()
      await expect(mobilePost.locator('.review-row')).toHaveCount(5)
      await mobilePost.getByRole('button', {name: 'Show more comments'}).click()
      await expect(mobilePost.locator('.review-row')).toHaveCount(20)
      const scroller = mobilePost.getByRole('region', {name:'Comment thread'})
      await expect(scroller).toHaveCSS('overflow-y','auto')
      await expect(scroller).toHaveCSS('scrollbar-width','none')
      const previewPosition = await mobilePost.locator('iframe').boundingBox()
      await scroller.evaluate(el=>{el.scrollTop=0})
      const comment = mobilePost.locator('.review-row p').first()
      await comment.scrollIntoViewIfNeeded()
      const start = await scroller.evaluate(el => el.scrollTop)
      const bounds = (await scroller.boundingBox())!
      const textBounds = (await comment.boundingBox())!
      const point = {x: textBounds.x + 20, y: Math.min(bounds.y + bounds.height - 120, textBounds.y + textBounds.height - 16)}
      const scrollInput = await third.newCDPSession(c)
      await scrollInput.send('Input.dispatchTouchEvent', {type: 'touchStart', touchPoints: [point]})
      for (let distance = 12; distance <= 204; distance += 12) {
        await scrollInput.send('Input.dispatchTouchEvent', {type: 'touchMove', touchPoints: [{x: point.x, y: point.y - distance}]})
      }
      await scrollInput.send('Input.dispatchTouchEvent', {type: 'touchEnd', touchPoints: []})
      await expect.poll(() => scroller.evaluate(el => el.scrollTop)).toBeGreaterThan(start + 50)
      await scrollInput.detach()
      expect(await mobilePost.locator('iframe').boundingBox()).toEqual(previewPosition)
      await mobilePost.getByRole('button', {name: 'Show less', exact: true}).click()
      await expect(mobilePost.locator('.review-row')).toHaveCount(5)
      expect(await mobilePost.locator('iframe').boundingBox()).toEqual(previewPosition)
      await mobilePost.getByRole('button', {name: 'Back', exact: true}).click()
      const inline = recipientCard.getByRole('region',{name:'Comment thread'})
      await expect(inline).toHaveCSS('scrollbar-width','none')
      await expect(inline.locator('.review-row')).toHaveCount(20)
      await expect(inline.getByRole('button',{name:'Show more comments'})).toHaveCount(0)
      await inline.evaluate(list=>{list.scrollTop=list.scrollHeight})
      await expect(inline.locator('.review-row')).toHaveCount(24)


      await card.getByRole('button', {name: /Code/}).click()
      await expect(a.getByRole('dialog').locator('pre')).toContainText('onclick')
      await a.keyboard.press('Escape')
      a.once('dialog', dialog => dialog.accept())
      await card.getByRole('button', {name: 'Delete Post'}).click()
      await expect(card).toHaveCount(0)
    })
    await test.step('Upload, preview, navigate and delete a video Post', async () => {
      const neighbor = 'Neighbor Post ' + tag
      await a.getByRole('button', {name: '+ New Post', exact: true}).click()
      await a.getByRole('group', {name: 'Post type'}).getByRole('button', {name: 'Reel', exact: true}).click()
      await a.getByLabel('Caption').fill(neighbor)
      await a.getByLabel('Reel video',{exact:true}).setInputFiles(fixture('clip.webm'))
      await a.getByRole('button', {name: 'Publish Reel'}).click()
      await expect(a.locator('.post-card').filter({hasText: neighbor})).toBeVisible()
      await a.getByRole('button', {name: '+ New Post', exact: true}).click()
      await a.getByRole('group', {name: 'Post type'}).getByRole('button', {name: 'Reel', exact: true}).click()
      const caption = 'Video fixture ' + tag
      await a.getByLabel('Caption').fill(caption)
      await a.getByLabel('Reel video',{exact:true}).setInputFiles(fixture('clip.webm'))
      await a.getByRole('button', {name: 'Publish Reel'}).click()
      const card = a.locator('.post-card').filter({hasText: caption})
      await card.scrollIntoViewIfNeeded()
      await expect(card.locator('header').getByRole('button',{name:'Open video'})).toBeVisible()
      const video = card.getByLabel('Video by ' + first)
      await expect(video).toHaveAttribute('src', /\/video$/)
      await video.evaluate(element => {
        const player = element as HTMLVideoElement
        player.loop = true
        return player.play()
      })
      await expect.poll(() => video.evaluate(element => (element as HTMLVideoElement).currentTime)).toBeGreaterThan(0)
      const scrollBox = a.locator('.posts-panel')
      await scrollBox.evaluate(panel => { panel.scrollTop = panel.scrollHeight })
      await expect(video).toHaveJSProperty('paused', true)
      await expect(video).toHaveJSProperty('muted', true)
      // The previous 12-second release reset the browser's buffered media.
      await video.evaluate(element => {element.addEventListener('loadstart', () => {element.dataset.reloaded = 'true'})})
      await a.waitForTimeout(12_200)
      await expect(video).toHaveAttribute('src', /\/video$/)
      await video.scrollIntoViewIfNeeded()
      await expect(video).toHaveJSProperty('paused', false)
      await expect(video).toHaveJSProperty('muted', false)
      expect(await video.getAttribute('data-reloaded')).toBeNull()
      const feedFrames = await a.evaluate(async () => {
        const panel = document.querySelector('.posts-panel')!
        const start = panel.scrollTop
        const frames: number[] = []
        let previous = await new Promise<number>(requestAnimationFrame)
        for (let index=0; index<75; index++) {
          panel.scrollTop = panel.scrollHeight * (index<=37 ? index/37 : (74-index)/37)
          const now = await new Promise<number>(requestAnimationFrame)
          frames.push(now-previous)
          previous = now
        }
        panel.scrollTop = start
        return frames.sort((a,b) => a-b)
      })
      console.log('POST_FEED_FRAMES_MS', {p95:feedFrames[71],worst:feedFrames.at(-1)})
      await a.evaluate(() => {
        Object.defineProperty(document, 'hidden', {configurable: true, value: true})
        document.dispatchEvent(new Event('visibilitychange'))
      })
      await expect(video).toHaveJSProperty('paused', true)
      await a.evaluate(() => {
        Reflect.deleteProperty(document, 'hidden')
        document.dispatchEvent(new Event('visibilitychange'))
      })
      await expect(video).toHaveJSProperty('paused', false)
      await card.locator('p').first().hover()
      await a.mouse.down()
      await expect(a.getByRole('dialog').locator('.focused-post-copy')).toContainText(caption)
      await a.mouse.up()
      const reel = a.getByRole('dialog')
      const focusedVideo = reel.locator('video:visible')
      const reviewPath = origin + (await focusedVideo.getAttribute('src'))!.replace(/\/video$/, '/reviews')
      for (let index=0; index<8; index++) {
        const body = 'Video review '+index+' '+('A little more detail. '.repeat(5))
        expect((await alex.request.post(reviewPath,{headers:authHeaders,data:{body}})).status()).toBe(204)
      }
      const rootReview = (await (await alex.request.get(reviewPath)).json())[0].id
      expect((await alex.request.post(reviewPath,{headers:authHeaders,data:{body:'Nested review',replyTo:rootReview}})).status()).toBe(204)
      await reel.evaluate(el=>Promise.all(el.getAnimations().map(animation=>animation.finished.catch(()=>{}))))
      const centered = (await focusedVideo.boundingBox())!
      const closedActions = (await reel.locator('.post-social-controls').boundingBox())!
      expect(closedActions.y-centered.y-centered.height).toBeLessThan(90)
      await reel.getByRole('button',{name:'Reviews',exact:true}).click()
      await reel.locator('.focused-post-stage').evaluate(el=>Promise.all(el.getAnimations().map(animation=>animation.finished.catch(()=>{}))))
      const beside = (await focusedVideo.boundingBox())!
      expect(beside.x).toBeLessThan(centered.x-40)
      expect(beside.y).toBeCloseTo(centered.y,0)
      expect(beside.height).toBeCloseTo(centered.height,0)
      const thread = reel.getByRole('region',{name:'Comment thread'})
      await expect(thread.getByText('Nested review',{exact:true})).toBeVisible()
      const commentTools = thread.locator('[data-comment-actions=true]').first()
      expect(await commentTools.evaluate(el=>new Set(Array.from(el.children,button=>Math.round(button.getBoundingClientRect().top))).size)).toBe(1)
      const pinned = await focusedVideo.boundingBox()
      await thread.getByRole('button',{name:'Hide replies'}).click()
      await expect(thread.getByText('Nested review',{exact:true})).toHaveCount(0)
      await thread.getByRole('button',{name:'Show replies'}).click()
      await expect(thread.getByText('Nested review',{exact:true})).toBeVisible()
      await thread.getByRole('button',{name:'Show more comments'}).click()
      const frames = await thread.evaluate(async scroll=>{
        const intervals:number[] = []
        const travel = scroll.scrollHeight-scroll.clientHeight
        let previous = await new Promise<number>(requestAnimationFrame)
        for(let index=0; index<72; index++){
          scroll.scrollTop = travel*(.5+.5*Math.sin(index/9))
          const now = await new Promise<number>(requestAnimationFrame)
          intervals.push(now-previous)
          previous = now
        }
        return {travel, intervals:intervals.sort((a,b)=>a-b)}
      })
      expect(frames.travel).toBeGreaterThan(50)
      expect(await focusedVideo.boundingBox()).toEqual(pinned)
      console.log('COMMENT_SCROLL_MS', {p95:frames.intervals[68],max:frames.intervals.at(-1)})
      const field = reel.getByRole('textbox',{name:'Write a review'})
      await field.fill('Review while video stays pinned')
      await reel.getByRole('button',{name:'Add review',exact:true}).click()
      await expect(thread.getByText('Review while video stays pinned',{exact:true})).toBeVisible()
      expect(await focusedVideo.boundingBox()).toEqual(pinned)
      await reel.getByRole('button',{name:'Close comments'}).click()
      await expect(thread).toHaveCount(0)
      await reel.locator('.focused-post-stage').evaluate(el=>Promise.all(el.getAnimations().map(animation=>animation.finished.catch(()=>{}))))
      expect(await focusedVideo.boundingBox()).toEqual(centered)
      await reel.locator('video:visible').dblclick()
      await expect(reel.locator('.reel-heart')).toBeAttached()
      const liked = reel.getByRole('button', {name:/^Like post,/})
      await expect(liked).toHaveAttribute('aria-pressed','true')
      await reel.locator('video:visible').dblclick()
      await expect(liked).toHaveAttribute('aria-pressed','true')
      await expect(reel.locator('.media-title')).toHaveCSS('opacity','0')
      await expect(reel.locator('.focused-post-copy')).toHaveCSS('opacity','0')
      await reel.locator('video:visible').evaluate(video => { video.muted = true })
      await a.getByRole('dialog').locator('video:visible').hover()
      await reel.locator('video:visible').evaluate(video=>{video.dataset.retained='true'})
      const activeSource = await reel.locator('video:visible').getAttribute('src')
      let unblock: () => void = () => {}
      const gate = new Promise<void>(resolve=>{unblock=resolve})
      const delayNext = async (route: import('@playwright/test').Route) => {
        if (!route.request().url().endsWith(activeSource!)) await gate
        await route.continue()
      }
      await a.route('**/api/user/posts/*/video', delayNext)
      const reelFrames = a.evaluate(async () => {
        const frames: number[] = []
        let previous = await new Promise<number>(requestAnimationFrame)
        for (let index=0; index<60; index++) {
          const now = await new Promise<number>(requestAnimationFrame)
          frames.push(now-previous)
          previous = now
        }
        return frames.sort((a,b) => a-b)
      })
      await a.mouse.wheel(0, 150)
      try {
        await expect(reel.locator('.focused-post-stage')).toHaveAttribute('aria-busy','true')
        await expect(reel.locator('.focused-post-copy')).toContainText(caption)
      } finally {unblock()}
      await expect(reel.locator('.focused-post-copy')).toContainText(neighbor)
      await expect.poll(()=>reel.locator('video:visible').evaluate(video=>video.readyState)).toBeGreaterThanOrEqual(2)
      await a.unroute('**/api/user/posts/*/video', delayNext)
      await a.getByRole('button', {name: 'Previous post'}).click()
      await expect(reel.locator('.focused-post-copy')).toContainText(caption)
      const media = reel.locator('video:visible')
      const reelTimes = await reelFrames
      console.log('POST_REEL_FRAMES_MS', {p95:reelTimes[56],worst:reelTimes.at(-1)})
      await expect(media).toHaveAttribute('data-retained','true')
      await expect(media).toHaveJSProperty('muted',true)
      const bounds = (await media.boundingBox())!
      const input = await alex.newCDPSession(a)
      const x = bounds.x + bounds.width / 2
      const y = bounds.y + bounds.height / 2
      await input.send('Input.dispatchTouchEvent', {type:'touchStart', touchPoints:[{x,y}]})
      await input.send('Input.dispatchTouchEvent', {type:'touchMove', touchPoints:[{x,y:y - 65}]})
      await input.send('Input.dispatchTouchEvent', {type:'touchEnd', touchPoints:[]})
      await input.detach()
      await expect(a.getByRole('dialog').locator('.focused-post-copy')).toContainText(neighbor)
      await a.getByRole('button', {name: 'Back', exact: true}).click()
      await expect(a.getByRole('dialog')).toHaveCount(0)
      await card.getByRole('button', {name: 'Open video'}).click()
      const viewer = a.getByRole('dialog', {name: 'Post by ' + first})
      const focused = viewer.locator('video:visible')
      await expect(focused).toHaveJSProperty('muted', false)
      await expect.poll(() => focused.evaluate(player => player.currentTime)).toBeGreaterThan(0)
      await expect(card.locator('video')).toHaveJSProperty('paused', true)
      const fullVideo = await viewer.locator('video:visible').boundingBox()
      expect(fullVideo).toBeTruthy()
      await viewer.getByRole('button',{name:'Full view',exact:true}).click()
      await expect(viewer).toHaveClass(/post-full-view/)
      const fullSize = await focused.evaluate(video => {
        const bounds = video.getBoundingClientRect()
        return {width:bounds.width / innerWidth, height:bounds.height / innerHeight}
      })
      expect(fullSize.width).toBeGreaterThan(.95)
      expect(fullSize.height).toBeGreaterThan(.90)
      await viewer.getByRole('button',{name:'Reviews',exact:true}).click()
      await expect(viewer.getByRole('region',{name:'Comment thread'})).toBeVisible()
      await expect.poll(() => focused.evaluate(video => video.getBoundingClientRect().width / innerWidth)).toBeGreaterThan(.95)
      await viewer.getByRole('button',{name:'Close comments'}).click()
      await expect(viewer.getByRole('region',{name:'Comment thread'})).toHaveCount(0)
      await viewer.getByRole('button',{name:'Exit full view'}).click()
      await expect(viewer).not.toHaveClass(/post-full-view/)
      await a.evaluate(() => {
        const clock = window as Window & {exitFrames?: Promise<number[]>}
        clock.exitFrames = new Promise(resolve => {
          const times:number[] = []
          let previous = 0
          function sample(now:number) {
            if (previous) times.push(now - previous)
            previous = now
            if (times.length === 46) resolve(times.sort((a,b) => a-b))
            else requestAnimationFrame(sample)
          }
          requestAnimationFrame(sample)
        })
      })
      await viewer.getByRole('button', {name: 'Back', exact: true}).click()
      await expect(viewer).toHaveCSS('animation-name', 'media-pop-out')
      await expect(viewer).toHaveCount(0)
      const closeFrames = await a.evaluate(() => (window as Window & {exitFrames?:Promise<number[]>}).exitFrames)!
      console.log('POST_CLOSE_FRAMES_MS', {p95:closeFrames![43],worst:closeFrames!.at(-1)})
      await expect(card.locator('video')).toHaveJSProperty('paused', false)
      const videoPath = (await video.getAttribute('src'))!
      const range = await third.request.get(origin + videoPath, {headers: {Range: 'bytes=0-15'}})
      expect(range.status()).toBe(206)
      expect(range.headers()['content-type']).toContain('video/webm')
      expect((await fetch(origin + videoPath)).status).toBe(401)
      const postId = videoPath.split('/').at(-2)
      for (const width of [320,430]) {
        await c.setViewportSize({width, height: 844})
        await c.goto(origin + '/?post=' + postId)
        const phoneViewer = c.getByRole('dialog', {name: 'Post by ' + first})
        const toolbar = phoneViewer.locator('.social-actions').first()
        await expect(toolbar).toHaveCSS('display', 'grid')
        expect(await toolbar.evaluate(row => row.scrollWidth <= row.clientWidth)).toBe(true)
        expect(await toolbar.getByRole('button').evaluateAll(buttons => new Set(buttons.map(b => b.getBoundingClientRect().height)).size)).toBe(1)
        const phoneVideo = phoneViewer.locator('video:visible')
        const resting = await phoneVideo.boundingBox()
        await phoneViewer.getByRole('button',{name:'Reviews',exact:true}).click()
        await expect(phoneViewer.getByRole('region',{name:'Comment thread'})).toHaveCSS('overflow-y','auto')
        await phoneViewer.getByRole('textbox',{name:'Write a review'}).focus()
        expect(await phoneVideo.boundingBox()).toEqual(resting)
        await c.evaluate(()=>{
          const viewport = window.visualViewport!
          Object.defineProperty(viewport,'height',{configurable:true,value:viewport.height-275})
          viewport.dispatchEvent(new Event('resize'))
        })
        await expect.poll(async () => {
          const sheet = (await phoneViewer.getByRole('region',{name:'Reviews',exact:true}).boundingBox())!
          const bottom = await c.evaluate(()=>visualViewport!.offsetTop+visualViewport!.height)
          return Math.round(sheet.y+sheet.height-bottom)
        }).toBeLessThanOrEqual(1)
        expect(await phoneVideo.boundingBox()).toEqual(resting)
        await c.evaluate(()=>{
          const viewport = window.visualViewport!
          Reflect.deleteProperty(viewport,'height')
          viewport.dispatchEvent(new Event('resize'))
        })
        await phoneViewer.getByRole('button',{name:'Close comments'}).click()
        await expect(phoneViewer.getByRole('button',{name:'View '+first+' profile'})).toBeVisible()
        await c.goBack()
        await expect(phoneViewer).toHaveCount(0)
        await expect(c.locator('.posts-panel')).toBeInViewport()
      }
      await c.setViewportSize({width: 390, height: 844})
      await c.getByRole('button', {name:'All posts', exact:true}).click()
      const mobileCard = c.locator('.post-card').filter({hasText:caption})
      await mobileCard.getByRole('button', {name:'Open video', exact:true}).tap()
      const mobileReel = c.getByRole('dialog', {name:'Post by ' + first})
      const reelKeys = mobileReel.getByRole('group', {name:'Mobile reel controls'})
      const reelVideo = mobileReel.locator('video:visible')
      await expect(reelKeys.getByRole('button', {name:'Next reel'})).toBeEnabled()
      await reelKeys.getByRole('button', {name:'Next reel'}).tap()
      await expect(mobileReel.locator('.focused-post-copy')).toContainText(neighbor)
      await reelKeys.getByRole('button', {name:'Previous reel'}).tap()
      await expect(mobileReel.locator('.focused-post-copy')).toContainText(caption)
      await reelVideo.evaluate(player => { player.loop = true; player.muted = true; return player.play() })

      const touchReel = await third.newCDPSession(c)
      const keysBounds = (await reelKeys.boundingBox())!
      const lowerPoint = {x:keysBounds.x + 12, y:keysBounds.y + 12}
      await touchReel.send('Input.dispatchTouchEvent', {type:'touchStart', touchPoints:[lowerPoint]})
      await expect(reelVideo).toHaveJSProperty('paused',true)
      await touchReel.send('Input.dispatchTouchEvent', {type:'touchEnd', touchPoints:[]})
      await expect(reelVideo).toHaveJSProperty('paused',false)
      await expect(reelVideo).toHaveJSProperty('disablePictureInPicture',true)
      await expect(reelVideo).toHaveAttribute('controlslist', /nodownload/)
      expect(await reelVideo.evaluate(player => !player.dispatchEvent(new MouseEvent('contextmenu',{cancelable:true,bubbles:true})))).toBe(true)

      await mobileReel.getByRole('button', {name:'Full view', exact:true}).tap()
      await expect(mobileReel.getByRole('button', {name:'Exit full view'})).toHaveAttribute('aria-pressed','true')
      await c.keyboard.press('Shift')
      await c.keyboard.press('Shift')
      await expect(mobileReel.getByRole('button', {name:'Full view', exact:true})).toHaveAttribute('aria-pressed','false')

      const mediaBounds = (await reelVideo.boundingBox())!
      const mediaPoint = {x:mediaBounds.x + mediaBounds.width / 2, y:mediaBounds.y + mediaBounds.height / 3}
      await touchReel.send('Input.dispatchTouchEvent', {type:'touchStart', touchPoints:[mediaPoint]})
      await expect(reelVideo).toHaveJSProperty('paused',true)
      await touchReel.send('Input.dispatchTouchEvent', {type:'touchEnd', touchPoints:[]})
      await expect(reelVideo).toHaveJSProperty('paused',false)
      await touchReel.send('Input.dispatchTouchEvent', {type:'touchStart', touchPoints:[mediaPoint]})
      await touchReel.send('Input.dispatchTouchEvent', {type:'touchMove', touchPoints:[{x:mediaPoint.x, y:mediaPoint.y+108}]})
      await touchReel.send('Input.dispatchTouchEvent', {type:'touchEnd', touchPoints:[]})
      await expect(mobileReel).toHaveCount(0)
      await touchReel.detach()
      await c.goto(origin)
      const postPath = videoPath.replace(/\/video$/, '')
      expect((await third.request.delete(origin + postPath, {headers: authHeaders})).status()).toBe(404)
      a.once('dialog', dialog => dialog.accept())
      await card.getByRole('button', {name: 'Delete Post'}).click()
      await expect(card).toHaveCount(0)
      expect((await third.request.get(origin + videoPath)).status()).toBe(404)
    })
    await test.step('Publish, share and page through optimized photo Posts', async () => {
      const earlier = await alex.request.post(api + 'user/posts', {data: {caption: 'Earlier ' + tag}, headers: authHeaders})
      expect(earlier.status()).toBe(201)
      const earlierId = (await earlier.json()).id
      const png = await a.evaluate(() => {
        const canvas = document.createElement('canvas')
        canvas.width = 2400
        canvas.height = 1350
        const context = canvas.getContext('2d')!
        const gradient = context.createLinearGradient(0, 0, canvas.width, canvas.height)
        gradient.addColorStop(0, '#4727a1')
        gradient.addColorStop(1, '#173877')
        context.fillStyle = gradient
        context.fillRect(0, 0, canvas.width, canvas.height)
        return canvas.toDataURL('image/png').split(',')[1]
      })
      await a.getByRole('button', {name: '+ New Post', exact: true}).click()
      await a.getByRole('group', {name: 'Post type'}).getByRole('button', {name: 'Wall Post', exact: true}).click()
      const caption = 'Photo fixture ' + tag
      await a.getByLabel('Caption').fill(caption)
      await a.getByLabel('Choose Post media', {exact: true}).setInputFiles({
        name: 'landscape.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64'),
      })
      const published = a.waitForResponse(response => response.url() === api + 'user/posts' && response.request().method() === 'POST')
      await a.getByRole('button', {name: 'Publish Wall Post'}).click()
      const response = await published
      const {id} = await response.json()
      expect(response.status()).toBe(201)
      const draft = response.request().postDataJSON()
      const repeat = await alex.request.post(api + 'user/posts', {data: draft, headers: authHeaders})
      expect(repeat.status()).toBe(201)
      expect(await repeat.json()).toEqual({id})
      const claim = await third.request.post(api + 'user/posts', {data: {...draft, clientId: randomUUID()}, headers: authHeaders})
      expect(claim.status()).toBe(409)

      const firstPage = await (await third.request.get(api + 'user/posts?limit=1')).json()
      expect(firstPage.map((post: {id: string}) => post.id)).toEqual([id])
      expect(JSON.parse(firstPage[0].gallery)).toMatchObject([{width:1920,height:1080}])
      const secondPage = await (await third.request.get(api + 'user/posts?limit=1&before=' + encodeURIComponent(firstPage[0].cursor))).json()
      expect(secondPage.map((post: {id: string}) => post.id)).toEqual([earlierId])
      const photoUrl = api + 'user/posts/' + id + '/image?attachment=' + draft.media[0]
      const ownerId = (await (await alex.request.get(api+'user/session')).json()).account.id
      const privacyUrl = api+'user/accounts/'+ownerId+'/privacy'
      await alex.request.put(privacyUrl,{headers:authHeaders,data:{privateAccount:true}})
      expect((await third.request.get(photoUrl)).status()).toBe(404)
      expect((await (await third.request.get(api+'user/posts?post='+id)).json()).length).toBe(0)
      await alex.request.put(privacyUrl,{headers:authHeaders,data:{privateAccount:false}})
      const photo = await third.request.get(photoUrl)
      expect(photo.status()).toBe(200)
      expect(photo.headers()['content-type']).toContain('image/jpeg')
      expect((await photo.body()).length).toBeLessThanOrEqual(1024 * 1024)
      expect((await fetch(photoUrl)).status).toBe(401)

      const card = a.locator('.post-card').filter({hasText: caption})
      await card.getByRole('button', {name: 'Open gallery · 1 item', exact:true}).click()
      const viewer = a.getByRole('dialog', {name: 'Post by ' + first})
      await expect.poll(() => viewer.locator('img').evaluate(image => image.naturalWidth)).toBe(1920)
      await a.evaluate(() => {
        Object.defineProperty(navigator, 'share', {configurable: true, value: async (data: ShareData) => {
          document.body.dataset.sharedPost = data.url
        }})
      })
      await viewer.getByRole('button', {name: 'Share', exact: true}).click()
      await viewer.getByRole('button', {name: 'Share link', exact: true}).click()
      const shareURL = origin + '/?post=' + id
      await expect(a.locator('body')).toHaveAttribute('data-shared-post', shareURL)
      const linked = await third.newPage()
      await linked.goto(shareURL)
      await expect(linked.getByRole('dialog', {name: 'Post by ' + first})).toContainText(caption)
      await linked.close()
      await viewer.getByRole('button', {name: 'Back', exact: true}).click()
      a.once('dialog', dialog => dialog.accept())
      await card.getByRole('button', {name: 'Delete Post'}).click()
      await expect(card).toHaveCount(0)
      expect((await third.request.get(photoUrl)).status()).toBe(404)
      expect((await alex.request.delete(api + 'user/posts/' + earlierId, {headers: authHeaders})).status()).toBe(204)
    })
    await test.step('Profile lists expose approved followers and keep requests private', async () => {
      const actor = (await (await alex.request.get(api + 'user/session')).json()).account
      const peer = (await (await river.request.get(api + 'user/session')).json()).account
      const base = api + 'user/accounts/'
      await alex.request.delete(base+peer.id+'/follow',{headers:authHeaders})
      const peerConnections = base + peer.id + '/profile/connections?list='
      expect((await alex.request.post(base + peer.id + '/follow', {headers: authHeaders})).status()).toBe(204)
      expect((await alex.request.get(peerConnections + 'REQUESTS')).status()).toBe(404)
      const pending = await (await river.request.get(peerConnections + 'REQUESTS')).json()
      expect(pending.people.map((person: {id: string}) => person.id)).toContain(actor.id)

      await b.getByRole('button', {name: second + ' account'}).click()
      await b.getByRole('button', {name: 'View profile', exact: true}).click()
      const profile = b.getByRole('dialog', {name: second})
      await profile.getByRole('button', {name: 'Requests', exact: true}).click()
      await profile.getByRole('button', {name: 'Accept', exact: true}).click()
      await profile.getByRole('button', {name: '1 Followers', exact: true}).click()
      await expect(profile.getByRole('button', {name: new RegExp(first)})).toBeVisible()
      await b.keyboard.press('Escape')
      const following = await (await alex.request.get(base + actor.id + '/profile/connections?list=FOLLOWING')).json()
      expect(following.people.map((person: {id: string}) => person.id)).toContain(peer.id)
      try {
        expect((await river.request.put(base + peer.id + '/privacy',{headers:authHeaders,data:{privateAccount:true}})).status()).toBe(200)
        for (const list of ['FOLLOWERS','FOLLOWING']) {
          expect((await alex.request.get(peerConnections + list)).status()).toBe(404)
          expect((await river.request.get(peerConnections + list)).status()).toBe(200)
        }
        const privateProfile = await (await alex.request.get(base + peer.id + '/profile')).json()
        expect(privateProfile.relationship).toMatchObject({private_account:true,followers:null,following:null})
      } finally {
        await river.request.put(base + peer.id + '/privacy',{headers:authHeaders,data:{privateAccount:false}})
      }
    })
    await test.step('A missed message recovers after the receiver switches backend instances', async () => {
      const initial = bInstances.at(-1)!
      const priorConnections = bInstances.length
      await river.setOffline(true)
      await expect(b.getByText('Reconnecting', {exact: true})).toBeVisible()
      stopBackend(initial)
      stopped = initial
      const missed = 'Durable recovery ' + tag
      await send(a, missed)
      const outbound = a.locator('article').filter({hasText: missed})
      const sent = outbound.getByLabel('Sent')
      const gatewayError = outbound.getByText('Request failed (502)', {exact: true})
      await expect(sent.or(gatewayError)).toBeVisible({timeout: 20_000})
      if (await gatewayError.isVisible()) await outbound.getByRole('button', {name: 'Retry'}).click()
      await expect(sent).toBeVisible({timeout: 20_000})
      await river.setOffline(false)
      await expect.poll(() => bInstances.length, {timeout: 20_000}).toBeGreaterThan(priorConnections)
      expect(bInstances.at(-1)).not.toBe(initial)
      await expect(b.locator('.message-text').getByText(missed, {exact: true})).toBeVisible({timeout: 20_000})
      await expect(b.locator('.message-text').getByText(missed, {exact: true})).toHaveCount(1)
      console.log('WebSocket failover', initial, '→', bInstances.at(-1))
    })
    await test.step('One account exchanges encrypted messages from two browser profiles', async () => {
      const extra = await browser.newContext()
      try {
        const session = await (await alex.request.get(api + 'user/session')).json()
        expect((await extra.request.post(api + 'user/session', {data:{id:session.account.id},headers:authHeaders})).ok()).toBe(true)
        await extra.addInitScript(() => localStorage.setItem('still.show-test-data', 'true'))
        const tab = await extra.newPage()
        await tab.goto(origin)
        const account = (await (await alex.request.get(api + 'user/session')).json()).account.id
        const primary = await fingerprint(a, account)
        const secondary = await fingerprint(tab, account)
        expect(primary).not.toBe(secondary)
        await openChat(tab, second)
        const outgoing = 'Second browser encrypted ' + tag
        await send(tab, outgoing)
        for (const page of [a,b]) await expect(page.locator('.message-text').getByText(outgoing,{exact:true})).toBeVisible()
        const incoming = 'Both browsers receive ' + tag
        await send(b, incoming)
        for (const page of [tab,a]) await expect(page.locator('.message-text').getByText(incoming,{exact:true})).toBeVisible()
        const wire = await (await extra.request.get(origin + history + '/messages')).json()
        expect(wire.messages.at(-1).ciphertext).toContain('BEGIN PGP MESSAGE')
        expect(wire.messages.at(-1).ciphertext).not.toContain(incoming)
        await b.getByLabel('Choose attachment').setInputFiles({name:'linked-browsers.wav',mimeType:'audio/wav',buffer:readFileSync(fixture('tone.wav'))})
        for (const page of [tab,a]) {
          const attachment = page.locator('article').filter({hasText:'linked-browsers.wav'})
          await attachment.getByRole('button',{name:'Play audio'}).click()
          await expect(attachment.getByRole('slider',{name:'Seek audio'})).toBeEnabled()
        }
        await tab.reload()
        expect(await fingerprint(tab, account)).toBe(secondary)
        await openChat(tab, second)
        await expect(tab.locator('.message-text').getByText(incoming,{exact:true})).toBeVisible()
      } finally { await extra.close() }
    })
    await test.step('The notification queue displays the ten most recent activities', async () => {
      const recipient = (await (await alex.request.get(api + 'user/session')).json()).account.id
      const actor = (await (await river.request.get(api + 'user/session')).json()).account.id
      await sql(`insert into notifications(recipient_id,actor_id,type,reference_id,message)
        select '${recipient}','${actor}','message',i::text,'Queue item ' || i from generate_series(1,12) as fixture(i) order by fixture.i`)
      await a.getByRole('button', {name:'Notifications', exact:true}).click()
      const queue = a.getByRole('region', {name:'Notifications'})
      const rows = queue.locator('.notification-row')
      await expect(rows.first()).toContainText('Queue item 12')
      await expect(rows).toHaveCount(10)
      await expect(rows.last()).toContainText('Queue item 3')
      await expect(a.locator('.bell-count')).toHaveText('10')
      await a.keyboard.press('Escape')
    })
    await test.step('Sign out revokes the browser session', async () => {
      await a.getByRole('button', {name: first + ' account'}).click()
      await a.getByRole('button', {name: 'Sign Out', exact: true}).click()
      await expect(a.getByRole('heading', {name: 'Welcome to Vesper'})).toBeVisible()
      expect((await alex.request.get(api + 'user/directory')).status()).toBe(401)
    })
    expect(policyErrors).toEqual([])
  } finally {
    await Promise.all([admin.close(), alex.close(), river.close(), third.close()])
    if (stopped && !process.env.E2E_NATIVE_PID_FILE) {
      execFileSync('docker', ['compose', '--profile', 'scale', 'start', stopped], {stdio: 'ignore'})
    }
  }
})
