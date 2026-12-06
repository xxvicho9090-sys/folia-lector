const V = 'folia-1.7.0';
const CORE = ['./', 'index.html', 'styles.css', 'app.js', 'manifest.json', 'icon.svg', 'icon-192.png', 'icon-512.png', 'icon-maskable.png',
  'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js',
  'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js',
  'https://cdnjs.cloudflare.com/ajax/libs/mammoth/1.6.0/mammoth.browser.min.js'];
self.addEventListener('install', e => { e.waitUntil(caches.open(V).then(c => c.addAll(CORE.map(u => new Request(u, { cache: 'reload' })))).then(() => self.skipWaiting())); });
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== V && k !== 'folia-shared').map(k => caches.delete(k)))).then(() => self.clients.claim())); });

// Archivos compartidos desde otras apps (WhatsApp, Drive, Gmail…): se guardan y la app los abre.
async function receiveShare(req) {
  const form = await req.formData();
  const files = form.getAll('files').filter(f => f && f.size);
  const cache = await caches.open('folia-shared');
  for (const [i, f] of files.entries()) {
    await cache.put(`./shared/${Date.now()}-${i}`, new Response(f, { headers: { 'Content-Type': f.type || 'application/octet-stream', 'X-Name': encodeURIComponent(f.name || 'documento') } }));
  }
  return Response.redirect('./?shared=' + files.length, 303);
}

self.addEventListener('message', e => { if (e.data === 'skip') self.skipWaiting(); });

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method === 'POST' && url.pathname.endsWith('/share-target')) return e.respondWith(receiveShare(e.request));
  if (e.request.method !== 'GET' || url.pathname.endsWith('version.json')) return;
  const local = url.origin === location.origin;
  // Archivos propios: red primero (para actualizar), caché si no hay conexión. CDN: caché primero.
  e.respondWith(local
    ? fetch(new Request(url.href, { cache: 'no-cache', credentials: 'same-origin' })).then(r => { const c = r.clone(); caches.open(V).then(x => x.put(e.request, c)); return r; }).catch(() => caches.match(e.request, { ignoreSearch: true }).then(r => r || caches.match('index.html')))
    : caches.match(e.request).then(r => r || fetch(e.request).then(n => { const c = n.clone(); caches.open(V).then(x => x.put(e.request, c)); return n; })));
});
