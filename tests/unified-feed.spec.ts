import { expect, test } from '@playwright/test'
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'

test('unified Posts publish, filter, revoke access and keep reel covers cacheable', async ({browser}) => {
  const origin = 'http://127.0.0.1:8080'
  const api = origin + '/api/user'
  const headers = {Origin:origin}
  const owner = await browser.newContext({viewport:{width:390,height:844},isMobile:true,hasTouch:true})
  const other = await browser.newContext()
  try {
    const tag = randomUUID().slice(0,8)
    for (const [index,context] of [owner,other].entries()) {
      expect((await context.request.post(api+'/accounts',{headers,data:{name:'Unified feed '+index,handle:'unified_'+tag+'_'+index}})).status()).toBe(201)
    }
    const page = await owner.newPage()
    await page.goto(origin)
    await page.getByRole('navigation',{name:'Sections'}).getByRole('button',{name:'Posts',exact:true}).tap()
    const feed = page.locator('.posts-panel')
    const filters = feed.getByRole('group',{name:'Filter posts'})
    await feed.getByRole('button',{name:'+ New Post',exact:true}).tap()
    const draft = page.getByRole('dialog',{name:'New Post'})
    await draft.getByLabel('Thread text').fill('Chain '+tag)
    await draft.getByRole('button',{name:'Add to thread',exact:true}).tap()
    await draft.getByLabel('Part 2',{exact:true}).fill('Second #unified'+tag)
    await draft.getByRole('button',{name:'Publish Thread',exact:true}).tap()
    const chain = feed.locator('.post-card').filter({has:page.getByRole('list',{name:'Thread'}).filter({hasText:'Second #unified'+tag})})
    await expect(chain.getByRole('list',{name:'Thread'})).toContainText('Second')
    await chain.getByRole('button',{name:'Add to thread',exact:true}).tap()
    const append = page.getByRole('dialog',{name:'Add to thread'})
    await append.getByLabel('Thread text').fill('Third '+tag)
    await append.getByRole('button',{name:'Publish Thread Update'}).tap()
    await expect(chain.getByRole('list',{name:'Thread'})).toContainText('Third '+tag)
    await chain.getByRole('button',{name:'#unified'+tag}).tap()
    await expect(chain).toBeVisible()
    await feed.getByRole('button',{name:'Clear filter #unified'+tag}).tap()

    const find = async (caption:string) => (await (await owner.request.get(api+'/posts')).json()).find((row:{caption:string})=>row.caption===caption)
    const source = await find('Chain '+tag)
    const publish = (context:typeof owner,data:object) => context.request.post(api+'/posts',{headers,data})
    const retry = {caption:'Atomic '+tag,parts:['Atomic second'],clientId:randomUUID()}
    const concurrent = await Promise.all([publish(owner,retry),publish(owner,retry)])
    expect(concurrent.map(response=>response.status())).toEqual([201,201])
    const ids = await Promise.all(concurrent.map(response=>response.json()))
    expect(ids[0]).toEqual(ids[1])
    expect(JSON.parse((await find(retry.caption)).thread_parts)).toHaveLength(1)
    expect((await publish(other,{caption:'Unauthorized',threadRootId:source.id,clientId:randomUUID()})).status()).toBe(404)
    const body = {repostOfId:source.id,clientId:randomUUID()}
    const a = await publish(other,body)
    expect(a.status()).toBe(201)
    const repost = (await a.json()).id
    expect(await (await publish(other,{...body,clientId:randomUUID()})).json()).toEqual({id:repost})
    const reposted = (await (await other.request.get(api+'/posts?post='+source.id)).json())[0]
    expect(reposted).toMatchObject({viewer_reposted:true,repost_count:1})
    expect((await other.request.delete(api+'/posts/'+repost,{headers})).status()).toBe(204)
    const quote = await publish(other,{repostOfId:source.id,clientId:randomUUID(),caption:'Quote '+tag})
    expect(quote.status()).toBe(201)
    const quoteId = (await quote.json()).id
    await expect(feed.locator('.post-card').filter({hasText:'Quote '+tag}).locator('.post-quote')).toContainText('Chain '+tag)
    await filters.getByRole('button',{name:'Reels',exact:true}).tap()
    await expect(chain).toHaveCount(0)
    await filters.getByRole('button',{name:'Threads',exact:true}).tap()
    await expect(chain).toBeVisible()
    await filters.getByRole('button',{name:'Wall Posts',exact:true}).tap()
    await expect(chain).toHaveCount(0)

    await feed.getByRole('button',{name:'+ New Post',exact:true}).tap()
    await draft.getByRole('button',{name:'Reel',exact:true}).tap()
    await draft.getByLabel('Caption').fill('Video '+tag)
    await draft.getByLabel('Tags (optional)').fill('video_'+tag+', reel_'+tag)
    const clip = readFileSync(new URL('./fixtures/clip.webm',import.meta.url))
    await draft.getByLabel('Reel video').setInputFiles({name:'clip.webm',mimeType:'video/webm',buffer:clip})
    await draft.getByRole('button',{name:'Publish Reel'}).tap()
    await expect(draft).toHaveCount(0,{timeout:25000})
    await filters.getByRole('button',{name:'Reels',exact:true}).tap()
    const reel = feed.locator('.post-card').filter({hasText:'Video '+tag})
    const cover = reel.locator('.post-video-cover img')
    await expect(reel.getByRole('button',{name:'#video_'+tag,exact:true})).toBeVisible()
    await expect(reel.getByRole('button',{name:'#reel_'+tag,exact:true})).toBeVisible()
    await expect(cover).toHaveAttribute('src',/image\?thumbnail=true&v=[\w-]+$/)
    const coverPath=origin+await cover.getAttribute('src')
    const image=await other.request.get(coverPath)
    expect(image.status()).toBe(200)
    expect(image.headers()['content-type']).toBe('image/jpeg')
    expect((await other.request.get(coverPath,{headers:{'If-None-Match':image.headers().etag}})).status()).toBe(304)
    await expect.poll(()=>cover.evaluate(node=>(node as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)
    await reel.getByRole('button',{name:'Open video'}).tap()
    const dialog = page.getByRole('dialog',{name:'Post by Unified feed 0'})
    await expect.poll(()=>dialog.locator('video').evaluate(node=>node.readyState)).toBeGreaterThanOrEqual(2)
    await dialog.getByRole('button',{name:'Back',exact:true}).tap()
    await expect(dialog).toHaveCount(0)
    await expect(reel).toBeInViewport()
    const replacement = Buffer.from(await page.evaluate(() => {
      const canvas = document.createElement('canvas')
      canvas.width = 48; canvas.height = 64
      const context = canvas.getContext('2d')!
      context.fillStyle = '#7822aa'
      context.fillRect(0,0,48,64)
      return canvas.toDataURL('image/png').split(',')[1]
    }), 'base64')
    await reel.getByRole('button',{name:'Edit',exact:true}).tap()
    await reel.getByLabel('Edit caption').fill('Video '+tag+' edited')
    await reel.getByLabel('Choose cover image').setInputFiles({name:'replacement.png',mimeType:'image/png',buffer:replacement})
    await reel.getByRole('button',{name:'Save',exact:true}).tap()
    await expect(reel.getByLabel('Edit caption')).toHaveCount(0)
    await expect(reel).toContainText('Video '+tag+' edited')
    await expect(cover).not.toHaveAttribute('src',coverPath.slice(origin.length))
    const editedImage = await other.request.get(origin+await cover.getAttribute('src'),{headers:{'If-None-Match':image.headers().etag}})
    expect(editedImage.status()).toBe(200)
    expect(editedImage.headers().etag).not.toBe(image.headers().etag)
    const upload = async (bytes: Buffer, thumbnail=false) => {
      const ticket = await owner.request.post(api+'/posts/uploads'+(thumbnail?'?thumbnail=true':''),{headers,data:{
        size:bytes.length,checksum:createHash('sha256').update(bytes).digest('base64'),
      }})
      expect(ticket.ok()).toBe(true)
      const {id,url,headers:uploadHeaders} = await ticket.json()
      expect((await owner.request.put(url,{headers:uploadHeaders,data:bytes})).ok()).toBe(true)
      expect((await owner.request.post(api+'/uploads/'+id+'/finish',{headers})).ok()).toBe(true)
      return id
    }
    const jpeg = await image.body()
    for (let index=0; index<4; index++) {
      const [videoId,thumbnailId] = await Promise.all([upload(clip),upload(jpeg,true)])
      expect((await publish(owner,{caption:'Covered '+tag+' '+index,videoId,thumbnailId,clientId:randomUUID()})).status()).toBe(201)
    }
    await expect(feed.getByText('Covered '+tag+' 3',{exact:true})).toBeAttached()
    const frames = await feed.evaluate(async box => {
      const intervals:number[] = []
      let travel = 0
      let previous = await new Promise<number>(requestAnimationFrame)
      for (let index=0; index<60; index++) {
        box.scrollTop = (index % 30) * 12
        const now = await new Promise<number>(requestAnimationFrame)
        travel = Math.max(travel,box.scrollTop)
        intervals.push(now-previous)
        previous = now
      }
      intervals.sort((a,b)=>a-b)
      return {p95:intervals[56],max:intervals.at(-1),travel}
    })
    expect(frames.travel).toBeGreaterThan(200)
    console.log('UNIFIED_REEL_FRAMES_MS',frames)
    expect((await owner.request.put(api+'/accounts/'+source.author+'/privacy',{headers,data:{privateAccount:true}})).status()).toBe(200)
    expect((await other.request.get(coverPath,{headers:{'If-None-Match':image.headers().etag}})).status()).toBe(404)
    const hidden = (await (await other.request.get(api+'/posts?post='+quoteId)).json())[0]
    expect(hidden).toMatchObject({quote_id:null,quote_caption:null,quote_author:null})
    expect((await owner.request.post(api+'/posts/uploads?thumbnail=true',{headers,data:{
      size:120*1024+1,checksum:createHash('sha256').update(clip).digest('base64'),
    }})).status()).toBe(400)
  } finally { await Promise.all([owner.close(),other.close()]) }
})
