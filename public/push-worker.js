self.addEventListener('install', event => event.waitUntil(self.skipWaiting()))
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()))

self.addEventListener('push', event => {
  event.waitUntil(showMessage(event))
})

async function showMessage(event) {
  let message
  try { message = event.data?.json() } catch {}
  if (message?.test) {
    await self.registration.showNotification('Vesper notification test',{
      body:'Alerts are reaching this device.', icon:'/icons/vesper-192.png', tag:'vesper-test',
    })
    return
  }
  const {actorName,actorId,recipient,count,total} = message ?? {}
  const title = actorName || 'Vesper'
  const body = actorName ? (count > 1 ? 'Sent you ' + count + ' messages' : 'Sent you a message') : 'You have new messages.'
  const banner=self.registration.showNotification(title,{
    body, icon:'/icons/vesper-192.png', tag:'vesper-inbox', renotify:false,
    data:{actorId,recipient},
  })
  const badge=total > 0 ? self.navigator.setAppBadge?.(total).catch(()=>{}) : undefined
  await Promise.all([banner,badge])
}

self.addEventListener('pushsubscriptionchange', event => {
  event.waitUntil((async () => {
    try {
      const sub=event.newSubscription ?? (event.oldSubscription?.options &&
        await self.registration.pushManager.subscribe(event.oldSubscription.options))
      if (!sub) return
      const {p256dh,auth}=sub.toJSON().keys ?? {}
      await fetch('/api/user/notifications/push',{
        method:'PUT',credentials:'same-origin',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({endpoint:sub.endpoint,p256dh,auth}),
      })
    } catch { /* The signed-in app checks and repairs the subscription on return. */ }
  })())
})

self.addEventListener('notificationclick', event => {
  event.notification.close()
  event.waitUntil((async () => {
    const url = new URL('/',self.location.origin)
    const {actorId,recipient} = event.notification.data ?? {}
    if (actorId && recipient) {
      url.searchParams.set('chat',actorId)
      url.searchParams.set('recipient',recipient)
    }
    const windows = await self.clients.matchAll({type:'window',includeUncontrolled:true})
    const tab = windows.find(client => new URL(client.url).origin === url.origin)
    if (tab) {
      const reopened=await tab.navigate(url.href)
      if (reopened) { await reopened.focus(); return }
    }
    await self.clients.openWindow(url.href)
  })())
})
