import { expect, test, type Locator, type Page } from '@playwright/test'
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'

const origin = 'http://127.0.0.1:8080'
const headers = {Origin: origin}
test.use({trace:'off'})

async function sample(page:Page, button:Locator, duration:number) {
  const target = await button.elementHandle()
  await target.evaluate((element, length) => {
    const state = window as Window & {reelFrames?:Promise<number[]>}
    state.reelFrames = new Promise(resolve => {
      element.addEventListener('click', () => {
        const intervals:number[] = []
        const start = performance.now()
        let previous = start
        function next(now:number) {
          if (now > previous) intervals.push(now - previous)
          previous = Math.max(previous,now)
          if (now - start < length) requestAnimationFrame(next)
          else resolve(intervals)
        }
        requestAnimationFrame(next)
      }, {once:true})
    })
  },duration)
  try {
    await target.tap()
    return (await page.evaluate(() => (window as Window & {reelFrames?:Promise<number[]>}).reelFrames))!
  } finally { await target.dispose() }
}

function report(label:string, samples:number[]) {
  const frames = [...samples].sort((a,b) => a-b)
  expect(frames.length).toBeGreaterThan(10)
  console.log(label, {
    frames:frames.length,
    median:+frames[Math.ceil(frames.length*.5)-1].toFixed(1),
    p95:+frames[Math.ceil(frames.length*.95)-1].toFixed(1),
    max:+frames.at(-1)!.toFixed(1),
    overBudget:frames.filter(interval => interval > 16.7).length,
  })
}

test('mobile reel animations and playback with multiple feed pages', async ({browser}) => {
  const context = await browser.newContext({
    viewport:{width:390,height:844}, deviceScaleFactor:3, isMobile:true, hasTouch:true,
    reducedMotion:'no-preference',
  })
  let self:string|undefined
  const created:string[] = []
  try {
    const tag = randomUUID().slice(0,8)
    const signup = await context.request.post(origin+'/api/user/accounts', {headers,data:{name:'Reel check',handle:'reel_'+tag}})
    expect(signup.status()).toBe(201)
    self = (await signup.json()).id
    for (let index=0; index<49; index++) {
      const result = await context.request.post(origin+'/api/user/posts', {headers,data:{caption:'Archive '+index+' '+tag}})
      expect(result.status()).toBe(201)
      created.push((await result.json()).id)
    }
    const fixture = process.env.E2E_REEL_VIDEO
    const clip = readFileSync(fixture || new URL('./fixtures/clip.webm',import.meta.url))
    const checksum = createHash('sha256').update(clip).digest('base64')
    for (let index=0; index<3; index++) {
      const ticket = await context.request.post(origin+'/api/user/posts/uploads', {headers,data:{size:clip.length,checksum}})
      expect(ticket.ok()).toBe(true)
      const {id,url,headers:uploadHeaders} = await ticket.json()
      expect((await context.request.put(url,{headers:uploadHeaders,data:clip})).ok()).toBe(true)
      expect((await context.request.post(origin+'/api/user/uploads/'+id+'/finish',{headers})).ok()).toBe(true)
      const result = await context.request.post(origin+'/api/user/posts', {headers,data:{caption:'Reel '+index+' '+tag,videoId:id}})
      expect(result.status()).toBe(201)
      created.push((await result.json()).id)
    }
    const page = await context.newPage()
    const cdp = await context.newCDPSession(page)
    await cdp.send('Emulation.setCPUThrottlingRate',{rate:Number(process.env.E2E_REEL_CPU ?? 1)})
    await page.goto(origin)
    await page.getByRole('navigation',{name:'Sections'}).getByRole('button',{name:'Posts',exact:true}).tap()
    const feed = page.locator('.posts-panel')
    await expect(feed.locator('.post-card')).toHaveCount(24)
    await expect(feed.getByRole('button',{name:'Older posts'})).toBeEnabled()

    const open = feed.locator('.post-card').filter({hasText:'Reel 2 '+tag}).getByRole('button',{name:'Open video'})
    await expect(open).toBeInViewport()
    const viewer = page.getByRole('dialog',{name:'Post by Reel check'})
    const media = viewer.locator('video:visible')
    const keys = viewer.getByRole('group',{name:'Mobile reel controls'})
    const opening:number[] = [], switching:number[] = [], closing:number[] = []
    for (let round=0; round<4; round++) {
      opening.push(...await sample(page,open,560))
      await expect(viewer).toBeVisible()
      await expect.poll(() => media.evaluate(player=>player.readyState)).toBeGreaterThanOrEqual(2)
      await expect(keys.getByRole('button',{name:'Next reel'})).toBeEnabled()
      switching.push(...await sample(page,keys.getByRole('button',{name:'Next reel'}),460))
      await expect(viewer.locator('.focused-post-copy')).toContainText('Reel 1 '+tag)
      await expect.poll(() => media.evaluate(player=>player.readyState)).toBeGreaterThanOrEqual(2)
      expect(await viewer.locator('video').count()).toBeLessThanOrEqual(2)
      closing.push(...await sample(page,viewer.getByRole('button',{name:'Back',exact:true}),350))
      await expect(viewer).toHaveCount(0)
      await expect(open).toBeInViewport()
    }
    report('MOBILE_REEL_OPEN_MS',opening)
    report('MOBILE_REEL_SWITCH_MS',switching)
    report('MOBILE_REEL_CLOSE_MS',closing)
    const card = feed.locator('.post-card').filter({hasText:'Reel 2 '+tag})
    const feedVideo = card.locator('video')
    await expect(feedVideo).toHaveJSProperty('controls', false)
    await card.getByRole('button',{name:'Play video'}).tap()
    await expect(feedVideo).toHaveJSProperty('paused', false)
    await card.getByRole('button',{name:'Pause video'}).tap()
    const bounds = (await feedVideo.boundingBox())!
    await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:bounds.x+bounds.width/2,y:bounds.y+bounds.height/2}]})
    await expect(viewer).toBeVisible()
    await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]})
    await expect(media).toHaveJSProperty('controls', false)
    await expect(viewer.getByRole('slider',{name:'Seek video'})).toBeEnabled()
    const mute = viewer.getByRole('button',{name:'Mute post',exact:true})
    await mute.tap()
    await expect(media).toHaveJSProperty('muted', true)
    await viewer.getByRole('button',{name:'Unmute post',exact:true}).tap()
    await expect(media).toHaveJSProperty('muted', false)
    for (const target of [card, viewer.locator('.reel-media:visible')]) {
      expect(await target.evaluate(element => ['contextmenu','copy','cut','paste','dragstart']
        .every(type => !element.dispatchEvent(new Event(type,{bubbles:true,cancelable:true}))))).toBe(true)
    }
    await viewer.getByRole('button',{name:'Back',exact:true}).tap()
    await expect(viewer).toHaveCount(0)
    await feed.getByRole('button',{name:'Older posts'}).tap()
    await expect(feed.getByText('Archive 0 '+tag,{exact:true})).toHaveCount(0)
    await expect(feed.getByRole('button',{name:'Newer posts'})).toBeEnabled()
    await feed.getByRole('button',{name:'Older posts'}).tap()
    await expect(feed.getByText('Archive 0 '+tag,{exact:true})).toBeAttached()
  } finally {
    if (self) await Promise.allSettled(created.reverse().map(id => context.request.delete(origin+'/api/user/posts/'+id,{headers})))
    await context.close()
  }
})
