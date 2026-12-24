import { test, expect } from '@playwright/test'
import { randomUUID } from 'node:crypto'

test('Story gesture, owner activity sheet, palette persistence and frame pacing', async ({browser}, info) => {
  const origin = 'http://127.0.0.1:8080'
  const tag = randomUUID().slice(0,8)
  const author = await browser.newContext()
  const reader = await browser.newContext({viewport:{width:320,height:740}})
  let id = ''
  try {
    for (const [context,handle] of [[author,'aurora'],[reader,'luna']] as const) {
      const response = await context.request.post(origin+'/api/user/accounts', {
        headers:{Origin:origin}, data:{name:handle,handle:handle+'_'+tag}
      })
      expect(response.status()).toBe(201)
    }
    const a = await author.newPage()
    const b = await reader.newPage()
    await a.goto(origin)
    const png = await a.evaluate(() => {
      const image = document.createElement('canvas')
      image.width = 180
      image.height = 240
      const ctx = image.getContext('2d')!
      const wash = ctx.createLinearGradient(0,0,180,240)
      wash.addColorStop(0,'#3e246c')
      wash.addColorStop(1,'#546cba')
      ctx.fillStyle = wash
      ctx.fillRect(0,0,180,240)
      return image.toDataURL().split(',')[1]
    })
    await a.getByLabel('Choose Story media').setInputFiles({name:'aurora.png',mimeType:'image/png',buffer:Buffer.from(png,'base64')})
    await a.getByRole('button',{name:'Add to Story'}).click()
    const me = (await (await author.request.get(origin+'/api/user/session')).json()).account.id
    id = ''
    await expect.poll(async () => {
      const rows = await (await author.request.get(origin+'/api/user/stories')).json()
      id = rows.find((story:{author:string})=>story.author===me)?.id ?? ''
      return id
    }).toMatch(/^[a-f0-9-]{36}$/)
    await b.goto(origin+'/?story='+id)
    const media = b.locator('.story-frame')
    await expect(media.locator('img')).toBeVisible()
    const frames = b.evaluate(() => new Promise<number[]>(resolve => {
      const intervals:number[] = []
      let previous = 0
      function tick(now:number) {
        if(previous) intervals.push(now-previous)
        previous = now
        if(intervals.length < 45) requestAnimationFrame(tick)
        else resolve(intervals.sort((a,b)=>a-b))
      }
      requestAnimationFrame(tick)
    }))
    await media.dblclick({position:{x:100,y:130},delay:45})
    await expect(b.getByRole('button',{name:'Like story'})).toHaveAttribute('aria-pressed','true')
    const times = await frames
    console.log('Story heart frames (ms)', {median:times[22],p95:times[42],worst:times.at(-1),over20:times.filter(t=>t>20).length,total:times.length})
    await expect.poll(async()=> (await reader.request.get(origin+'/api/user/stories/'+id+'/viewers')).status()).toBe(404)
    await b.getByRole('button',{name:'Back',exact:true}).click()
    await expect(media).toHaveCount(0)
    const validation = b.waitForResponse(response=>response.url().endsWith('/stories/'+id+'/media') &&
      !!response.request().headers()['if-none-match'])
    await b.getByRole('button',{name:'Open story by aurora'}).click()
    expect((await validation).status()).toBe(304)
    await expect(media.locator('img')).toHaveAttribute('src',/^blob:/)
    await a.goto(origin+'/?story='+id)
    const count = a.getByRole('button',{name:'Story viewers and likes'})
    await expect(count).toHaveText('1')
    await count.click()
    const sheet = a.getByRole('dialog',{name:'Story activity'})
    await expect(sheet).toContainText('1 view · 1 like')
    await expect(sheet.getByLabel('Liked')).toBeVisible()
    await expect(sheet).toContainText('luna_'+tag)
    await a.keyboard.press('Escape')
    await expect(sheet).toHaveCount(0)
    await expect(a.locator('.story-frame')).toBeVisible()
    await a.getByRole('button',{name:'Back',exact:true}).click()
    await a.getByRole('button',{name:'aurora account'}).click()
    await a.getByText('Appearance',{exact:true}).click()
    await a.getByRole('group',{name:'Color palette'}).getByRole('button',{name:'Pure White',exact:true}).click()
    const panels = a.locator('.hub-track > .float-island')
    await expect(panels).toHaveCount(3)
    for (const width of [320,390,430,1280]) {
      await a.setViewportSize({width,height:844})
      expect(await panels.evaluateAll(nodes=>nodes.every(node=>getComputedStyle(node).boxShadow!=='none'))).toBe(true)
      expect(await a.evaluate(()=>document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    }
    const colors = a.getByRole('group',{name:'Button color'})
    await expect(colors.getByRole('button',{name:'Deep red'})).toHaveAttribute('aria-pressed','true')
    await expect(a.getByLabel('Accent',{exact:true})).toHaveCount(0)
    await colors.getByRole('button',{name:'Rose',exact:true}).click()
    await expect(colors.getByRole('button',{name:'Rose',exact:true})).toHaveAttribute('aria-pressed','true')
    await colors.getByLabel('Custom RGB button color').fill('#124c70')
    await expect(a.locator('html')).toHaveCSS('--vesper-button','#124c70')
    await a.getByRole('button',{name:'Blue Hour'}).click()
    await expect(a.locator('html')).toHaveAttribute('data-palette','blue-hour')
    await a.getByRole('button',{name:'Eye Comfort',exact:true}).click()
    const shell = a.locator('.galaxy-user')
    await expect(shell).toHaveCSS('background-color','rgb(243, 241, 232)')
    await expect(a.getByRole('dialog',{name:'Appearance'})).toHaveCSS('background-color','rgb(250, 248, 240)')
    await expect(panels.first()).toHaveCSS('background-color','rgb(250, 248, 240)')
    await a.keyboard.press('Escape')
    await a.goto(origin)
    await expect(a.locator('html')).toHaveCSS('--vesper-button','#124c70')
    await expect(a.locator('html')).toHaveAttribute('data-palette','eye-comfort')
    await a.setViewportSize({width:1440,height:880})
    await a.screenshot({path:info.outputPath('eye-comfort.png'),animations:'disabled'})
    await a.setViewportSize({width:320,height:740})
    expect(await a.evaluate(()=>document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  } finally {
    try { if (id) await author.request.delete(origin+'/api/user/stories/'+id,{headers:{Origin:origin}}) }
    finally { await Promise.all([author.close(),reader.close()]) }
  }
})
