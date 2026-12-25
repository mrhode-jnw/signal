// Service worker: shows incoming pushes, stores them on this device and keeps
// the app available offline. All paths are relative so the app works in a subfolder.

const CACHE = 'signal-shell-v18';
const SHELL = ['./', 'index.html', 'app.js', 'config.js', 'manifest.webmanifest', 'icons/icon-192.png'];
const MAX_MESSAGES = 500;

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('signal', 2);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('messages')) db.createObjectStore('messages', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv', { keyPath: 'key' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

// Stores the message and returns how many are unread, or -1 when the
// person switched the number on the app icon off.
async function saveMessage(message) {
  const db = await openDb();
  let unread = 0;
  let badge = true;
  await new Promise((resolve, reject) => {
    const tx = db.transaction(['messages', 'kv'], 'readwrite');
    const store = tx.objectStore('messages');
    // The app may already have taken this message from the fetched list (a late push): keep its read mark.
    const old = store.get(message.id);
    old.onsuccess = () => {
      store.put(old.result ? { ...message, read: Boolean(old.result.read) } : message);
      const all = store.getAll();
      all.onsuccess = () => {
        const sorted = all.result.sort((a, b) => b.ts - a.ts);
        sorted.slice(MAX_MESSAGES).forEach((m) => store.delete(m.id));
        unread = sorted.slice(0, MAX_MESSAGES).filter((m) => !m.read).length;
      };
    };
    const opts = tx.objectStore('kv').get('settings');
    opts.onsuccess = () => { if (opts.result && opts.result.value && opts.result.value.badge === false) badge = false; };
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  });
  db.close();
  return badge ? unread : -1;
}

// A push whose tag starts with "status:" is a figure to show at the top of the app
// (for example today's bookings). Only the latest one per tag is kept; it does not
// go into the history and does not count as unread.
async function saveStatus(message) {
  const db = await openDb();
  await new Promise((resolve, reject) => {
    const tx = db.transaction('kv', 'readwrite');
    tx.objectStore('kv').put({
      key: message.tag,
      value: { label: message.source, value: message.title, detail: message.body, url: message.url, ts: message.ts },
    });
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
    read: false,
  };
  const options = {
    body: message.body,
    icon: new URL('icons/icon-192.png', self.registration.scope).href,
    badge: new URL('icons/badge-96.png', self.registration.scope).href,
    data: { url: message.url },
  };
  if (message.tag) options.tag = message.tag;
  const isStatus = message.tag.startsWith('status:');
  // A new figure replaces the previous notification quietly, where the device allows it.
  if (isStatus) options.silent = true;

  event.waitUntil(
    Promise.all([
      // The service name leads the notification so it is clear who is writing.
      self.registration.showNotification(
        message.source ? `${message.source} · ${message.title}` : message.title,
        options
      ),
      (isStatus ? saveStatus(message).then(() => 0) : saveMessage(message))
        .then((unread) => {
          if (unread > 0 && self.navigator.setAppBadge) return self.navigator.setAppBadge(unread);
        })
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
