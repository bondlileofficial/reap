self.addEventListener('install', (event) => {
  event.waitUntil(self.skipWaiting())
})

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim())
})

self.addEventListener('fetch', (event) => {
  if (event.request.mode !== 'navigate') return
  event.respondWith(fetch(event.request).catch(() => new Response(
    '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Reap - Offline</title><body style="font-family:sans-serif;padding:2rem;color:#17372b"><h1>Reap is offline</h1><p>Connect to the internet and try again. Your account, chat and transactions require a connection.</p></body></html>',
    { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } },
  )))
})

self.addEventListener('push', (event) => {
  event.waitUntil((async () => {
    let payload = {}
    try {
      payload = event.data?.json() || {}
    } catch (error) {
      console.error('Invalid push notification payload.', error)
    }
    await self.registration.showNotification(
      typeof payload.title === 'string' ? payload.title : 'New Reap notification',
      {
        body: typeof payload.body === 'string' ? payload.body : 'Open Reap to view your notification.',
        icon: '/reap-icon-192.png',
        tag: typeof payload.id === 'string' ? payload.id : 'reap-notification',
      },
    )
  })())
})

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
    const existing = windows.find((client) => new URL(client.url).origin === self.location.origin)
    if (existing) return existing.focus()
    return self.clients.openWindow('/')
  })())
})
