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

  let panelTouched = false;

  function setPanel(open) {
    $('panel').hidden = !open;
    $('pill').setAttribute('aria-expanded', String(open));
  }

  // kind: 'ok' (receiving), 'warn' (cannot receive), '' (not set up yet)
  function setState(kind, title, text) {
    $('dot').className = 'dot' + (kind ? ' ' + kind : '');
    $('pill-text').textContent = kind === 'ok' ? 'Aktiv' : kind === 'warn' ? 'Blockiert' : 'Nicht aktiv';
    $('state-title').textContent = title;
    $('state-text').textContent = text;
    // Until the person opens or closes it themselves, show the panel only when there is something to do.
    if (!panelTouched) setPanel(kind !== 'ok');
  }

  function note(text) { $('note').textContent = text || ''; }

  function showCode(sub) {
    $('code').value = deviceCode(sub);
    $('code-box').hidden = false;
    $('show-code').hidden = true;
    panelTouched = true; // keep the code in view after activating
    setPanel(true);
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

  let filter = '';
  const missingIcons = new Set();

  function relativeTime(ts) {
    const s = Math.max(0, (Date.now() - ts) / 1000);
    if (s < 45) return 'gerade eben';
    const min = Math.round(s / 60);
    if (min < 60) return `vor ${min} Min.`;
    const h = Math.round(min / 60);
    if (h < 24) return `vor ${h} Std.`;
    const d = Math.round(h / 24);
    if (d === 1) return 'gestern';
    if (d < 7) return `vor ${d} Tagen`;
    const date = new Date(ts);
    const opts = { day: '2-digit', month: '2-digit' };
    if (date.getFullYear() !== new Date().getFullYear()) opts.year = 'numeric';
    return date.toLocaleDateString('de-DE', opts);
  }

  function exactTime(ts) {
    return new Date(ts).toLocaleString('de-DE', { dateStyle: 'medium', timeStyle: 'short' });
  }

  function dayLabel(ts) {
    const day = new Date(ts); day.setHours(0, 0, 0, 0);
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const diff = Math.round((today - day) / 86400000);
    if (diff === 0) return 'Heute';
    if (diff === 1) return 'Gestern';
    const opts = { weekday: 'long', day: 'numeric', month: 'long' };
    if (day.getFullYear() !== today.getFullYear()) opts.year = 'numeric';
    return day.toLocaleDateString('de-DE', opts);
  }

  const slug = (name) => name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

  // Each service gets its own picture: icons/sources/<name>.png if that file exists,
  // otherwise its initials on a colour that is always the same for that name.
  function avatar(source) {
    const el = document.createElement('div');
    el.className = 'avatar';
    el.setAttribute('aria-hidden', 'true');
    const name = source || 'Signal';
    const key = slug(name) || 'signal';
    let hash = 0;
    for (const ch of key) hash = (hash * 31 + ch.charCodeAt(0)) % 360;
    el.style.background = source ? `hsl(${hash} 52% 44%)` : 'var(--accent)';
    const words = name.trim().split(/\s+/);
    const initials = (words.length > 1 ? words[0][0] + words[1][0] : name.trim().slice(0, 1)).toUpperCase();
    el.textContent = initials;
    if (source && !missingIcons.has(key)) {
      const img = new Image();
      img.alt = '';
      img.onload = () => { el.textContent = ''; el.style.background = 'transparent'; el.append(img); };
      img.onerror = () => missingIcons.add(key);
      img.src = `icons/sources/${key}.png`;
    }
    return el;
  }

  function renderChips(messages) {
    const sources = [...new Set(messages.map((m) => m.source || '').filter(Boolean))].sort((a, b) => a.localeCompare(b, 'de'));
    const chips = $('chips');
    chips.textContent = '';
    if (sources.length < 2) { chips.hidden = true; filter = ''; return; }
    if (filter && !sources.includes(filter)) filter = '';
    chips.hidden = false;
    for (const name of ['', ...sources]) {
      const b = document.createElement('button');
      b.className = 'chip';
      b.textContent = name || 'Alle';
      b.setAttribute('aria-pressed', String(filter === name));
      b.addEventListener('click', () => { filter = name; loadMessages(); });
      chips.append(b);
    }
  }

  function renderRow(m) {
    const li = document.createElement('li');
    li.className = 'msg';
    const hasLink = m.url && /^https?:\/\//.test(m.url);
    // A message with a link is one big tap target that opens it.
    const row = document.createElement(hasLink ? 'a' : 'div');
    row.className = 'row';
    if (hasLink) { row.href = m.url; row.target = '_blank'; row.rel = 'noopener'; }

    const text = document.createElement('div');
    text.className = 'text';
    const meta = document.createElement('div');
    meta.className = 'meta';
    const source = document.createElement('span');
    source.className = 'source';
    source.textContent = m.source || 'Signal';
    const time = document.createElement('time');
    time.dateTime = new Date(m.ts).toISOString();
    time.dataset.ts = m.ts;
    time.title = exactTime(m.ts);
    time.textContent = relativeTime(m.ts);
    meta.append(source, time);
    const title = document.createElement('div');
    title.className = 'title';
    title.textContent = m.title;
    text.append(meta, title);
    if (m.body) {
      const body = document.createElement('div');
      body.className = 'body';
      body.textContent = m.body;
      text.append(body);
    }
    if (hasLink) {
      const hint = document.createElement('div');
      hint.className = 'link';
      try { hint.textContent = new URL(m.url).hostname.replace(/^www\./, '') + ' ↗'; } catch { hint.textContent = 'Öffnen ↗'; }
      text.append(hint);
    }
    row.append(avatar(m.source || ''), text);
    li.append(row);
    return li;
  }

  async function loadMessages() {
    const all = await readMessages();
    renderChips(all);
    const messages = filter ? all.filter((m) => (m.source || '') === filter) : all;
    const history = $('history');
    history.textContent = '';
    $('empty').hidden = all.length > 0;
    let label = null;
    let list = null;
    for (const m of messages) {
      const day = dayLabel(m.ts);
      if (day !== label) {
        label = day;
        const h = document.createElement('h2');
        h.textContent = day;
        const card = document.createElement('div');
        card.className = 'card list';
        list = document.createElement('ul');
        card.append(list);
        history.append(h, card);
      }
      list.append(renderRow(m));
    }
  }

  function refreshTimes() {
    document.querySelectorAll('time[data-ts]').forEach((t) => { t.textContent = relativeTime(Number(t.dataset.ts)); });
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

  $('pill').addEventListener('click', () => { panelTouched = true; setPanel($('panel').hidden); });
  setInterval(refreshTimes, 30000);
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
  window.addEventListener('focus', loadMessages);

  start();
})();
