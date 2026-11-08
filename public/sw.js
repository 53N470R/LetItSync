// Network-only navigation with a public offline fallback. No private responses are cached.
const CACHE = 'letitsync-v1.7.4';
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', event => event.waitUntil((async () => {
  const previous = ['blast', 'loop-'].join('');
  for (const key of await caches.keys()) if ((key.startsWith(previous) || key.startsWith('letitsync-')) && key !== CACHE) await caches.delete(key);
  await self.clients.claim();
})()));
self.addEventListener('fetch', event => {
  if (event.request.mode !== 'navigate') return;
  event.respondWith(fetch(event.request).catch(() => new Response('<!doctype html><meta name="viewport" content="width=device-width"><title>LetItSync · Offline</title><body style="background:#101313;color:#f5f6f2;font:16px system-ui;padding:40px"><h1>You’re offline.</h1><p>Reconnect, then return to your room. Your settings are saved on this device.</p><button onclick="location.reload()" style="padding:12px 24px">Try again</button></body>', { headers: { 'Content-Type': 'text/html; charset=utf-8' } })));
});
