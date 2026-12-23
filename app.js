(() => {
  const $ = (id) => document.getElementById(id);
  let registration = null;

  const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const isStandalone = window.matchMedia('(display-mode: standalone)').matches ||
    navigator.standalone === true;
  const pushSupported = 'serviceWorker' in navigator && 'PushManager' in window &&
    'Notification' in window;

  function b64urlToBytes(s) {
    const pad = '='.repeat((4 - (s.length % 4)) % 4);
    const bin = atob((s + pad).replace(/-/g, '+').replace(/_/g, '/'));
    return Uint8Array.from(bin, (c) => c.charCodeAt(0));
  }

  function toB64url(text) {
    const bytes = new TextEncoder().encode(text);
    let bin = '';
    bytes.forEach((b) => { bin += String.fromCharCode(b); });
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function deviceName() {
    const ua = navigator.userAgent;
    const os = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android'
      : /Mac/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : 'Gerät';
    const browser = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox'
      : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
    return os + ' · ' + browser;
  }

  // The code Claude needs to send to this device: the push subscription plus a label.
  function deviceCode(sub) {
    const { endpoint, keys } = sub.toJSON();
    return toB64url(JSON.stringify({ endpoint, keys, device: deviceName() }));
  }

  function setState(kind, title, text) {
    $('dot').className = 'dot' + (kind ? ' ' + kind : '');
    $('state-title').textContent = title;
    $('state-text').textContent = text;
  }

  function note(text) { $('note').textContent = text || ''; }

  function showCode(sub) {
    $('code').value = deviceCode(sub);
    $('code-box').hidden = false;
    $('show-code').hidden = true;
  }

  async function refreshState() {
    $('enable').hidden = $('show-code').hidden = $('disable').hidden = true;
    if (!pushSupported) {
      $('code-box').hidden = true;
      if (isIOS && !isStandalone) {
        setState('warn', 'Erst zum Home-Bildschirm hinzufügen',
          'Auf iPhone und iPad gehen Mitteilungen nur in der installierten App: in Safari teilen, „Zum Home-Bildschirm“ wählen, dann die App von dort öffnen.');
      } else {
        setState('warn', 'Dieser Browser kann keine Push-Mitteilungen', '');
      }
      return;
    }
    if (Notification.permission === 'denied') {
      $('code-box').hidden = true;
      setState('warn', 'Mitteilungen sind blockiert',
        'Erlaube sie für diese App in den Einstellungen des Geräts oder Browsers und lade neu.');
      return;
    }
    const sub = registration ? await registration.pushManager.getSubscription() : null;
    if (sub && Notification.permission === 'granted') {
      setState('ok', 'Aktiv auf diesem Gerät', deviceName());
      $('disable').hidden = false;
      $('show-code').hidden = !$('code-box').hidden;
    } else {
      $('code-box').hidden = true;
      setState('', 'Noch nicht aktiv', 'Dieses Gerät bekommt noch keine Mitteilungen.');
      $('enable').hidden = false;
    }
  }

  async function enable() {
    note('');
    $('enable').disabled = true;
    try {
      const permission = await Notification.requestPermission();
      if (permission !== 'granted') return;
      const publicKey = window.SIGNAL_CONFIG?.publicKey;
      if (!publicKey) throw new Error('Schlüssel fehlt in config.js');
      const sub = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: b64urlToBytes(publicKey),
      });
      showCode(sub);
    } catch (err) {
      note('Aktivieren fehlgeschlagen: ' + err.message);
    } finally {
      $('enable').disabled = false;
      refreshState();
    }
  }

  async function disable() {
    note('');
    try {
      const sub = await registration.pushManager.getSubscription();
      if (sub) await sub.unsubscribe();
    } catch (err) {
      note('Deaktivieren fehlgeschlagen: ' + err.message);
    }
    refreshState();
  }

  function openDb() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open('signal', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('messages', { keyPath: 'id' });
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function readMessages() {
    try {
      const db = await openDb();
      const all = await new Promise((resolve, reject) => {
        const req = db.transaction('messages').objectStore('messages').getAll();
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      db.close();
      return all.sort((a, b) => b.ts - a.ts);
    } catch {
      return [];
    }
  }

  function formatTime(ts) {
    const d = new Date(ts);
    const time = d.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
    return d.toDateString() === new Date().toDateString()
      ? time
      : d.toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit' }) + ' ' + time;
  }

  async function loadMessages() {
    const messages = await readMessages();
    const list = $('messages');
    list.textContent = '';
    $('empty').hidden = messages.length > 0;
    for (const m of messages) {
      const li = document.createElement('li');
      li.className = 'msg';
      const hasLink = m.url && /^https?:\/\//.test(m.url);
      // A message with a link is one big tap target that opens it.
      const row = document.createElement(hasLink ? 'a' : 'div');
      row.className = 'row';
      if (hasLink) {
        row.href = m.url;
        row.target = '_blank';
        row.rel = 'noopener';
      }
      const top = document.createElement('div');
      top.className = 'top';
      const title = document.createElement('span');
      title.className = 'title';
      title.textContent = m.title;
      const time = document.createElement('time');
      time.textContent = formatTime(m.ts);
      top.append(title, time);
      row.append(top);
      if (m.body) {
        const body = document.createElement('div');
        body.className = 'body';
        body.textContent = m.body;
        row.append(body);
      }
      if (hasLink) {
        const hint = document.createElement('div');
        hint.className = 'link';
        try { hint.textContent = new URL(m.url).hostname.replace(/^www\./, '') + ' ↗'; } catch { hint.textContent = 'Öffnen ↗'; }
        row.append(hint);
      }
      li.append(row);
      list.append(li);
    }
    $('count').textContent = messages.length ? String(messages.length) : '';
  }

  async function start() {
    if ('serviceWorker' in navigator) {
      try {
        registration = await navigator.serviceWorker.register('sw.js');
        await navigator.serviceWorker.ready;
        navigator.serviceWorker.addEventListener('message', (e) => {
          if (e.data?.type === 'push') loadMessages();
        });
      } catch (err) {
        note('Service Worker konnte nicht starten: ' + err.message);
      }
    }
    await refreshState();
    loadMessages();
  }

  $('enable').addEventListener('click', enable);
  $('disable').addEventListener('click', disable);
  $('show-code').addEventListener('click', async () => {
    const sub = await registration.pushManager.getSubscription();
    if (sub) showCode(sub);
  });
  $('copy').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText($('code').value);
      note('Code kopiert.');
    } catch {
      $('code').focus();
      $('code').select();
      note('Bitte den markierten Code von Hand kopieren.');
    }
  });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) loadMessages(); });

  start();
})();
