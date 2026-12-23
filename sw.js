// Service worker: shows incoming pushes, stores them on this device and keeps
// the app available offline. All paths are relative so the app works in a subfolder.

const CACHE = 'signal-shell-v4';
const SHELL = ['./', 'index.html', 'app.js', 'config.js', 'manifest.webmanifest', 'icons/icon-192.png'];
const MAX_MESSAGES = 500;

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('signal', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('messages', { keyPath: 'id' });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function saveMessage(message) {
  const db = await openDb();
  await new Promise((resolve, reject) => {
    const tx = db.transaction('messages', 'readwrite');
    const store = tx.objectStore('messages');
    store.put(message);
    const all = store.getAll();
    all.onsuccess = () => {
      const old = all.result.sort((a, b) => b.ts - a.ts).slice(MAX_MESSAGES);
      old.forEach((m) => store.delete(m.id));
    };
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== location.origin) return;
  // Network first, cached copy when offline.
  event.respondWith(
    fetch(event.request)
      .then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(event.request, copy));
        }
        return res;
      })
      .catch(() => caches.match(event.request).then((hit) => hit || caches.match('index.html')))
  );
});

self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { title: event.data ? event.data.text() : '' };
  }
  const message = {
    id: data.id || String(Date.now()),
    source: data.source || '',
    title: data.title || 'Neue Mitteilung',
    body: data.body || '',
    url: data.url || '',
    tag: data.tag || '',
    ts: data.ts || Date.now(),
  };
  const options = {
    body: message.body,
    icon: new URL('icons/icon-192.png', self.registration.scope).href,
    badge: new URL('icons/badge-96.png', self.registration.scope).href,
    data: { url: message.url },
  };
  if (message.tag) options.tag = message.tag;

  event.waitUntil(
    Promise.all([
      // The service name leads the notification so it is clear who is writing.
      self.registration.showNotification(
        message.source ? `${message.source} · ${message.title}` : message.title,
        options
      ),
      saveMessage(message)
        .catch(() => {})
        .then(() => self.clients.matchAll({ type: 'window', includeUncontrolled: true }))
        .then((list) => list.forEach((c) => c.postMessage({ type: 'push' }))),
    ])
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const link = event.notification.data?.url;
  const target = link && /^https?:\/\//.test(link) ? link : self.registration.scope;
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      if (target === self.registration.scope) {
        const open = list.find((c) => 'focus' in c);
        if (open) return open.focus();
      }
      return self.clients.openWindow(target);
    })
  );
});
