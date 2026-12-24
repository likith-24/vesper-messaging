import {expect,test,type Locator} from '@playwright/test'
import {randomUUID,createHash} from 'node:crypto'
import {readFileSync} from 'node:fs'

const origin='http://127.0.0.1:8080'
const base=origin+'/api/user'
const headers={Origin:origin}
const clip=readFileSync(new URL('./fixtures/clip.webm',import.meta.url))
const story=readFileSync(new URL('./fixtures/story.webm',import.meta.url))
const video=(name:string)=>({name,mimeType:'video/webm',buffer:clip})
async function published(form:Locator) {
  try { await expect(form).toHaveCount(0,{timeout:18000}) }
  catch (error) {
    const detail=await form.getByRole('alert').allTextContents()
    if (detail.length) throw new Error(detail.join(' '))
    throw error
  }
}

test('media in threads and wall galleries, editable covers and trimmed Stories',async ({browser}) => {
  const context=await browser.newContext({viewport:{width:390,height:844},isMobile:true,hasTouch:true})
  const visitor=await browser.newContext()
  try {
    const key=randomUUID().slice(0,8)
    for (const [index,tab] of [context,visitor].entries()) {
      expect((await tab.request.post(base+'/accounts',{headers,data:{name:'Media check '+index+' '+key,handle:'media_'+key+'_'+index}})).status()).toBe(201)
    }
    const page=await context.newPage()
    await page.goto(origin)
    const image=Buffer.from(await page.evaluate(()=>{
      const canvas=document.createElement('canvas')
      canvas.width=96; canvas.height=64
      const paint=canvas.getContext('2d')!
      paint.fillStyle='#7256bc'; paint.fillRect(0,0,96,64)
      return canvas.toDataURL('image/png').split(',')[1]
    }),'base64')
    const photo=(name:string)=>({name,mimeType:'image/png',buffer:image})
    const sections=page.getByRole('navigation',{name:'Sections'})
    await sections.getByRole('button',{name:'Posts',exact:true}).tap()
    const feed=page.locator('.posts-panel')
    await feed.getByRole('button',{name:'+ New Post'}).tap()
    const form=page.getByRole('dialog',{name:'New Post'})
    const link=form.getByLabel('Link (optional)',{exact:true})
    await expect(link).toBeVisible()
    expect(await link.evaluate(node=>node.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true})))).toBe(true)
    await link.fill('https://example.com/media')
    await form.getByLabel('Thread text').fill('Media chain '+key)
    await form.getByLabel('Choose Post media',{exact:true}).setInputFiles(photo('thread-cover.png'))
    await form.getByRole('button',{name:'Add to thread',exact:true}).tap()
    await form.getByLabel('Part 2',{exact:true}).fill('Second update '+key)
    await form.getByLabel('Part 2 tags',{exact:true}).fill('clip_'+key+', #mixed_'+key)
    await form.getByLabel('Choose media for part 2',{exact:true}).setInputFiles([photo('part-photo.png'),video('part-video.webm')])
    await form.getByRole('button',{name:'Publish Thread',exact:true}).tap()
    await published(form)
    const thread=feed.locator('.post-card').filter({hasText:'Media chain '+key})
    await expect(thread.getByRole('link',{name:/example.com/})).toBeVisible()
    await thread.getByRole('button',{name:'Share',exact:true}).tap()
    await thread.getByRole('button',{name:'Add to Story',exact:true}).tap()
    const sharedDraft=page.getByRole('dialog',{name:'Preview Story'})
    await sharedDraft.getByRole('button',{name:'Add to Story'}).tap()
    const shared=async()=> (await (await context.request.get(base+'/stories')).json())
      .find((row:{sharedPost?:string;name:string})=>row.sharedPost && row.name==='Media check 0 '+key)
    await expect.poll(shared).toBeTruthy()
    const sharedStory=await shared()
    const source=await context.request.get(base+'/posts?post='+sharedStory.sharedPost)
    expect((await source.json())[0].id).toBe(sharedStory.sharedPost)
    expect((await context.request.delete(base+'/stories/'+sharedStory.id,{headers})).ok()).toBe(true)
    await thread.getByRole('button',{name:'#clip_'+key,exact:true}).tap()
    await expect(thread.getByRole('button',{name:'#mixed_'+key,exact:true})).toBeVisible()
    await thread.getByRole('button',{name:'Open media in part 2'}).tap()
    const post=page.getByRole('dialog',{name:'Post by Media check 0 '+key})
    await expect(post.getByRole('img',{name:'Photo 1 of 2'})).toBeVisible()
    await post.getByRole('button',{name:'Next attachment'}).tap()
    await expect(post.locator('video')).toBeVisible()
    await post.getByRole('button',{name:'Back',exact:true}).tap()
    await expect(post).toHaveCount(0)
    await feed.getByRole('button',{name:'Clear filter #clip_'+key}).tap()

    await feed.getByRole('button',{name:'+ New Post'}).tap()
    await form.getByRole('button',{name:'Wall Post',exact:true}).tap()
    await form.getByLabel('Caption').fill('Four attachments '+key)
    await form.getByLabel('Choose Post media',{exact:true}).setInputFiles([
      photo('first.png'),photo('second.png'),video('third.webm'),video('fourth.webm'),
    ])
    await form.getByRole('button',{name:'Move third.webm earlier'}).tap()
    await form.getByRole('button',{name:'Move third.webm earlier'}).tap()
    await form.getByRole('button',{name:'Publish Wall Post'}).tap()
    await published(form)
    const wall=feed.locator('.post-card').filter({hasText:'Four attachments '+key})
    await wall.getByRole('button',{name:'Open gallery · 4 items'}).tap()
    await expect(post.locator('video')).toBeVisible()
    await post.getByRole('button',{name:'Reorder media'}).tap()
    await post.getByRole('button',{name:'Move attachment 1 later'}).tap()
    await post.getByRole('button',{name:'Save order'}).tap()
    await expect(post.getByRole('img',{name:'Photo 1 of 4'})).toBeVisible()
    const wallData=(await(await context.request.get(base+'/posts?type=photos')).json())
      .find((row:{caption:string})=>row.caption==='Four attachments '+key)
    const gallery=JSON.parse(wallData.gallery)
    expect(gallery.map((item:{video:boolean})=>item.video)).toEqual([false,true,false,true])
    await post.getByRole('button',{name:'Edit',exact:true}).tap()
    await post.getByLabel('Video',{exact:true}).selectOption(gallery[1].id)
    await post.getByLabel('Choose cover image').setInputFiles(photo('new-cover.png'))
    await post.getByRole('button',{name:'Save',exact:true}).tap()
    await expect(post.getByLabel('Edit caption')).toHaveCount(0)
    expect((await context.request.get(base+'/posts/'+wallData.id+'/image?thumbnail=true&attachment='+gallery[1].id)).status()).toBe(200)
    expect((await context.request.get(base+'/posts/'+wallData.id+'/image?thumbnail=true&attachment='+gallery[3].id)).status()).toBe(404)
    expect((await visitor.request.patch(base+'/posts/'+wallData.id,{headers,data:{mediaOrder:gallery.map((item:{id:string})=>item.id)}})).status()).toBe(404)
    expect((await context.request.post(base+'/posts',{headers,data:{format:'photo',clientId:randomUUID(),media:Array.from({length:5},()=>randomUUID())}})).status()).toBe(400)
    await post.getByRole('button',{name:'Back',exact:true}).tap()
    await expect(post).toHaveCount(0)

    await wall.getByRole('button',{name:'View Media check 0 '+key+' profile'}).tap()
    const profile=page.getByRole('dialog',{name:'Media check 0 '+key,exact:true})
    const tile=profile.getByRole('button',{name:'Post: Four attachments '+key})
    await expect.poll(()=>tile.locator('img').evaluate(img=>img.naturalWidth)).toBeGreaterThan(0)
    await tile.tap()
    await expect(post.getByRole('img',{name:'Photo 1 of 4'})).toBeVisible()
    await post.getByRole('button',{name:'Back',exact:true}).tap()
    await expect(post).toHaveCount(0)

    await page.setViewportSize({width:430,height:932})
    await sections.getByRole('button',{name:'Stories',exact:true}).tap()
    const input=page.getByLabel('Choose Story media')
    await input.setInputFiles({name:'long-story.webm',mimeType:'video/webm',buffer:story})
    await page.getByLabel('Clip end').waitFor()
    const editor=page.getByRole('dialog',{name:'Preview Story'})
    const editorBounds=await editor.boundingBox()
    expect(editorBounds).toEqual({x:0,y:0,width:430,height:932})
    await expect(editor).toHaveCSS('background-image',/linear-gradient/)
    await expect(editor.getByRole('button',{name:'Add to Story'})).toBeInViewport()
    await editor.getByRole('button',{name:'Fullscreen preview'}).tap()
    await expect(editor.getByRole('button',{name:'Exit fullscreen'})).toBeVisible()
    await editor.getByRole('button',{name:'Exit fullscreen'}).tap()
    await expect(editor.getByRole('button',{name:'Fullscreen preview'})).toBeVisible()
    await page.getByRole('button',{name:'Add to Story'}).tap()
    const videoStories=async()=> (await (await context.request.get(base+'/stories')).json())
      .filter((row:{name:string})=>row.name==='Media check 0 '+key)
    await expect.poll(videoStories,{timeout:30000}).toHaveLength(1)
    await input.setInputFiles({name:'trimmed-story.webm',mimeType:'video/webm',buffer:story})
    await page.getByLabel('Clip start').fill('2000')
    await page.getByLabel('Clip end').fill('9000')
    await page.getByRole('button',{name:'Rotate'}).tap()
    await page.getByLabel('Story zoom').fill('135')
    await page.getByRole('button',{name:'Add to Story'}).tap()
    await expect.poll(videoStories,{timeout:30000}).toHaveLength(2)
    expect((await videoStories())[0].viewingSeconds).toBeNull()
    await page.getByRole('button',{name:'Your Story',exact:true}).tap()
    const timer=page.getByRole('progressbar',{name:'Story viewing time'})
    await expect.poll(async()=>Number(await timer.getAttribute('aria-valuemax'))).toBeGreaterThan(59000)
    await page.getByRole('button',{name:'Next story',exact:true}).tap()
    const media = page.locator('.story-dialog video')
    await expect.poll(async () => media.evaluate(element => {
      const video = element as HTMLVideoElement
      return [Math.round(video.duration), video.videoWidth, video.videoHeight]
    })).toEqual([7, 540, 960])
    const checksum=createHash('sha256').update(story).digest('base64')
    for (const data of [{size:32*1024*1024+1},{size:story.length,trimStartMs:0,trimEndMs:61000}]) {
      expect((await context.request.post(base+'/stories/uploads',{headers,data:{...data,checksum}})).status()).toBe(400)
    }
  } finally { await Promise.all([context.close(),visitor.close()]) }
})
