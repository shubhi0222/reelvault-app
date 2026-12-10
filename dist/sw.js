// Turns a phone share (a reel link sent to ReelVault) into a normal app URL.
// There is no POST handling on a static host, so the service worker answers it.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'POST' || !url.pathname.endsWith('/share-target')) return;

  event.respondWith((async () => {
    const form = await event.request.formData();
    const raw = [form.get('url'), form.get('text'), form.get('title')].filter(Boolean).join(' ');
    const match = String(raw).match(/https?:\/\/\S+/);
    const target = new URL('./', self.registration.scope);
    if (match) {
      target.searchParams.set('shared', match[0].replace(/[),.;]+$/, ''));
      // Any words sent with the link only help the keyword filing.
      const hint = String(raw).replace(/https?:\/\/\S+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
      if (hint) target.searchParams.set('text', hint);
    }
    return Response.redirect(target.href, 303);
  })());
});
