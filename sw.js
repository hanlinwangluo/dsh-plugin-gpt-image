// 鏋佺畝绂荤嚎澹筹細闈欐€佽祫婧愮紦瀛樹紭鍏堬紝API 璇锋眰鐩存帴璧扮綉缁溿€?const CACHE = 'gpt-relay-v17'
const ASSETS = ['./', './index.html', './manifest.webmanifest', './icon.png']

self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(ASSETS)).catch(() => {}))
  self.skipWaiting()
})

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys().then(keys => Promise.all(keys.filter(key => key !== CACHE).map(key => caches.delete(key))))
  )
  self.clients.claim()
})

self.addEventListener('fetch', event => {
  const url = new URL(event.request.url)
  if (url.origin !== location.origin || event.request.method !== 'GET') return
  event.respondWith(
    caches.match(event.request).then(hit => hit || fetch(event.request).then(response => {
      const copy = response.clone()
      caches.open(CACHE).then(cache => cache.put(event.request, copy)).catch(() => {})
      return response
    }).catch(() => hit))
  )
})
