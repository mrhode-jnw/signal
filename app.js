(() => {
  const $ = (id) => document.getElementById(id);
  let registration = null;
  let settings = { timeMode: 'minutes', badge: true, highlight: true };
  let filter = '';
  let panelTouched = false;
  const missingIcons = new Set();

  const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const isStandalone = window.matchMedia('(display-mode: standalone)').matches ||
    navigator.standalone === true;
  const pushSupported = 'serviceWorker' in navigator && 'PushManager' in window &&
    'Notification' in window;

  // ---------- storage (IndexedDB, shared with the service worker) ----------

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

  async function withStore(name, mode, work) {
    const db = await openDb();
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(name, mode);
        let result;
        const out = work(tx.objectStore(name));
        if (out && 'onsuccess' in out) out.onsuccess = () => { result = out.result; };
        tx.oncomplete = () => resolve(result);
        tx.onerror = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  }

  async function readMessages() {
    try {
      let all = (await withStore('messages', 'readonly', (s) => s.getAll())) || [];
      // A figure that reached an older version of the app as a message is not part of the history.
      const stray = all.filter((m) => String(m.tag || '').startsWith('status:'));
      if (stray.length) {
        await withStore('messages', 'readwrite', (s) => { stray.forEach((m) => s.delete(m.id)); }).catch(() => {});
        all = all.filter((m) => !stray.includes(m));
      }
      return all.sort((a, b) => b.ts - a.ts);
    } catch {
      return [];
    }
  }

  const kvGet = async (key) => {
    try { return ((await withStore('kv', 'readonly', (s) => s.get(key))) || {}).value; } catch { return undefined; }
  };
  const kvSet = (key, value) => withStore('kv', 'readwrite', (s) => { s.put({ key, value }); }).catch(() => {});

  async function readStatus() {
    try {
      const all = (await withStore('kv', 'readonly', (s) => s.getAll())) || [];
      return all.filter((e) => String(e.key).startsWith('status:') && e.value)
        .sort((x, y) => String(x.key).localeCompare(String(y.key)))
        .map((e) => e.value);
    } catch {
      return [];
    }
  }

  // Figures also arrive without a notification: the sender publishes them encrypted for
  // each device, with a key derived from this device's own push secret. Only this
  // device can read its entry.
  async function decryptStatus(doc, endpoint, authBuffer) {
    const enc = new TextEncoder();
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(endpoint)));
    let bin = '';
    hash.forEach((x) => { bin += String.fromCharCode(x); });
    const id = btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const entry = doc && doc.devices && doc.devices[id];
    if (!entry) return null;
    const ikm = await crypto.subtle.importKey('raw', authBuffer, 'HKDF', false, ['deriveKey']);
    const key = await crypto.subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt: enc.encode('signal-status-v1'), info: enc.encode(endpoint) },
      ikm, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64urlToBytes(entry.iv) }, key, b64urlToBytes(entry.data));
    return JSON.parse(new TextDecoder().decode(plain));
  }

  // Messages also arrive without a push: the same encrypted file carries the recent
  // messages ("inbox"). A message whose push never reached this device is added here, with
  // the same id, so nothing shows twice. What was already taken over once, or was sent
  // before the history was last cleared, is not brought back.
  // On a newly installed app the list is the history: it comes back as read, without a mark.
  // The sender may since have removed the service's name from the front of the title.
  const bareTitle = (m) => {
    const t = String(m.title || '').trim();
    const i = t.indexOf(': ');
    return (i > 0 && i <= 40 ? t.slice(i + 2) : t).toLowerCase();
  };
  const sameMessage = (x, y) => Math.abs(x.ts - y.ts) < 30 * 60000 &&
    (x.title === y.title || bareTitle(x) === bareTitle(y));
  async function importInbox(list) {
    if (!Array.isArray(list) || !list.length) return 0;
    const valid = list.filter((m) => m && typeof m.id === 'string' && m.id && typeof m.title === 'string' && m.title &&
      Number.isFinite(m.ts) && !String(m.tag || '').startsWith('status:'));
    if (!valid.length) return 0;
    const local = await readMessages();
    const have = new Set(local.map((m) => m.id));
    const seen = new Set((await kvGet('inboxSeen')) || []);
    const clearedAt = Number(await kvGet('clearedAt')) || 0;
    const restore = seen.size === 0 && !(await kvGet('inboxInit'));
    // A message recorded again later under a new id (same text, about the same time) is
    // the one this device already has, not a missed one.
    const pushed = local.filter((m) => !m.late);
    const missed = valid.filter((m) => !have.has(m.id) && !seen.has(m.id) && m.ts > clearedAt &&
      !pushed.some((p) => sameMessage(p, m)));
    const twins = local.filter((m) => m.late && pushed.some((p) => sameMessage(p, m)));
    if (missed.length || twins.length) {
      await withStore('messages', 'readwrite', (s) => {
        twins.forEach((m) => s.delete(m.id));
        missed.forEach((m) => s.put({ id: m.id, source: String(m.source || ''), title: m.title, body: String(m.body || ''),
          url: String(m.url || ''), tag: String(m.tag || ''), ts: m.ts,
          // older than a day: part of the history, not news
          read: restore || m.ts < Date.now() - 86400000, late: !restore }));
      });
    }
    const ids = [...seen, ...valid.map((m) => m.id).filter((id) => !seen.has(id))].slice(-600);
    if (ids.length !== seen.size) await kvSet('inboxSeen', ids);
    if (restore) await kvSet('inboxInit', true);
    return missed.length + twins.length;
  }
  window.SignalStatus = { decrypt: decryptStatus, importInbox };

  // Why the figures at the top are (not) there; shown in the settings.
  let statusNote = '';
  let statusFetchedAt = 0;
  function setStatusNote(text) {
    statusNote = text;
    const node = $('status-note');
    if (node) node.textContent = text;
  }

  async function fetchStatus(force) {
    const url = window.SIGNAL_CONFIG?.statusUrl;
    if (!url) return;
    if (!force && Date.now() - statusFetchedAt < 60000) return; // focus and visibility fire together
    statusFetchedAt = Date.now();
    try {
      const sub = registration ? await registration.pushManager.getSubscription() : null;
      if (!sub) { setStatusNote('Kennzahlen: erst nach „Mitteilungen aktivieren“ auf diesem Gerät.'); return; }
      // The browser's own cache revalidates the file; an unchanged file does not count
      // against GitHub's limit for anonymous requests.
      const res = await fetch(url, { headers: { Accept: 'application/vnd.github.raw+json' } });
      const at = new Date().toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
      if (!res.ok) {
        const limited = res.status === 403 || res.status === 429;
        setStatusNote(`Kennzahlen: Abruf fehlgeschlagen (${res.status}${limited ? ', zu viele Abrufe von diesem Anschluss' : ''}), ${at}.`);
        return;
      }
      const state = await decryptStatus(await res.json(), sub.endpoint, sub.getKey('auth'));
      if (!state) {
        setStatusNote('Kennzahlen: kein Eintrag für dieses Gerät. Sein Geräte-Code fehlt im Secret SUBSCRIPTIONS oder ist veraltet.');
        return;
      }
      await withStore('kv', 'readwrite', (s) => {
        for (const [key, value] of Object.entries(state)) {
          if (key.startsWith('status:') && value && value.value != null) s.put({ key, value });
        }
      });
      setStatusNote(`Kennzahlen: aktuell (geprüft ${at}).`);
      const access = state.sync && state.sync.token && /^[\w.-]+\/[\w.-]+$/.test(state.sync.repo || '') ? { repo: state.sync.repo, token: state.sync.token } : null;
      await kvSet('sync', access);
      renderStatus();
      // Messages whose push did not arrive; a problem there is not a problem of the figures.
      try { if (await importInbox(state.inbox)) render(); } catch {}
      syncRead();
    } catch (err) {
      setStatusNote('Kennzahlen: Abruf fehlgeschlagen (' + (err && err.message ? err.message : 'unbekannter Fehler') + ').');
    }
  }

  // Marks the given messages as read, or all of them when no ids are given.
  async function markRead(ids) {
    const all = await readMessages();
    const wanted = ids ? new Set(ids) : null;
    const changed = all.filter((m) => !m.read && (!wanted || wanted.has(m.id)));
    if (!changed.length) return;
    await withStore('messages', 'readwrite', (s) => { changed.forEach((m) => s.put({ ...m, read: true })); }).catch(() => {});
  }

  // ---------- read marks shared between the devices ----------
  // Each device writes the ids of the messages the person marked as read on it into its own
  // file in a private repository and reads the files of the others. Only ids travel, no
  // texts. Only marks the person set count: a history restored on a new installation is
  // read by default and must not mark anything on another device.

  const SYNC_MAX = 600;

  function setSyncNote(text) { const n = $('sync-note'); if (n) n.textContent = text; }

  // For what the person does: mark as read here, then tell the other devices.
  async function markReadByPerson(ids) {
    const unread = (await readMessages()).filter((m) => !m.read).map((m) => m.id);
    const now = ids ? unread.filter((id) => ids.includes(id)) : unread;
    await markRead(now);
    if (now.length) {
      const own = (await kvGet('syncOwn')) || { ids: [], dirty: false, sha: '' };
      await kvSet('syncOwn', { ...own, ids: [...new Set([...own.ids, ...now])].slice(-SYNC_MAX), dirty: true });
      syncRead();
    }
  }

  let syncRunning = false;
  let syncAgain = false;
  async function syncRead() {
    if (syncRunning) { syncAgain = true; return; }
    syncRunning = true;
    try {
      do { syncAgain = false; await syncOnce(); } while (syncAgain);
    } catch (err) {
      setSyncNote('Gelesen-Abgleich: gerade nicht möglich (' + (err && err.message ? err.message : 'unbekannter Fehler') + ').');
    } finally {
      syncRunning = false;
    }
  }

  async function syncOnce() {
    const access = await kvGet('sync');
    if (!access) { setSyncNote('Gelesen-Abgleich zwischen Geräten: noch nicht eingerichtet.'); return; }
    const base = `https://api.github.com/repos/${access.repo}/contents/read`;
    const call = async (path, options = {}) => {
      const res = await fetch(base + path, { cache: 'no-store', ...options,
        headers: { Authorization: 'Bearer ' + access.token, Accept: options.raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json' } });
      if (res.status === 401) throw new Error('Zugang abgelaufen, SYNC_TOKEN erneuern');
      return res;
    };
    let device = await kvGet('syncDevice');
    if (!device) { device = crypto.randomUUID(); await kvSet('syncDevice', device); }
    const mine = device + '.json';

    // Own marks first, so they get out even when the app is left right after the tap.
    const upload = async () => {
      const own = await kvGet('syncOwn');
      if (!own || !own.dirty) return true;
      const res = await call('/' + mine, { method: 'PUT', keepalive: true,
        body: JSON.stringify({ message: 'read', content: btoa(JSON.stringify({ v: 1, ids: own.ids })), ...(own.sha ? { sha: own.sha } : {}) }) });
      if (res.status === 409 || res.status === 422) return false; // the file changed or its version is unknown here
      if (!res.ok) throw new Error('Schreiben: ' + res.status);
      const sha = ((await res.json()).content || {}).sha || '';
      const later = (await kvGet('syncOwn')) || own; // marks set while this was on its way
      await kvSet('syncOwn', { ...later, sha, dirty: later.ids.length !== own.ids.length || later.ids.at(-1) !== own.ids.at(-1) });
      return true;
    };
    const sent = await upload();

    const res = await call('');
    if (!res.ok && res.status !== 404) throw new Error('Lesen: ' + res.status);
    const files = res.ok ? await res.json() : []; // 404: nothing written yet
    if (!sent) {
      const f = files.find((x) => x.name === mine);
      await kvSet('syncOwn', { ...(await kvGet('syncOwn')), sha: f ? f.sha : '' });
      await upload();
    }
    const known = (await kvGet('syncOthers')) || {};
    const others = {};
    for (const f of files) {
      if (f.name === mine || !/\.json$/.test(f.name)) continue;
      if (known[f.name] && known[f.name].sha === f.sha) { others[f.name] = known[f.name]; continue; }
      const r = await call('/' + f.name, { raw: true });
      if (!r.ok) { if (known[f.name]) others[f.name] = known[f.name]; continue; }
      let ids = [];
      try { ids = (await r.json()).ids.filter((x) => typeof x === 'string'); } catch {}
      others[f.name] = { sha: f.sha, ids };
    }
    await kvSet('syncOthers', others);
    if (await applyOthers()) render();
    setSyncNote('Gelesen-Abgleich: aktiv (geprüft ' + clock(Date.now()) + ').');
  }

  // Also used when a message arrives here later than the mark from another device.
  async function applyOthers() {
    const ids = new Set(Object.values((await kvGet('syncOthers')) || {}).flatMap((o) => o.ids || []));
    if (!ids.size) return false;
    const hit = (await readMessages()).filter((m) => !m.read && ids.has(m.id)).map((m) => m.id);
    if (hit.length) await markRead(hit);
    return hit.length > 0;
  }

  // ---------- small helpers ----------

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

  // The code the sender needs for this device: the push subscription plus a label.
  function deviceCode(sub) {
    const { endpoint, keys } = sub.toJSON();
    return toB64url(JSON.stringify({ endpoint, keys, device: deviceName() }));
  }

  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  };

  // ---------- time ----------

  const clock = (ts) => new Date(ts).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });

  function dayDiff(ts) {
    const day = new Date(ts); day.setHours(0, 0, 0, 0);
    const today = new Date(); today.setHours(0, 0, 0, 0);
    return Math.round((today - day) / 86400000);
  }

  function shortDate(ts) {
    const date = new Date(ts);
    const opts = { day: '2-digit', month: '2-digit' };
    if (date.getFullYear() !== new Date().getFullYear()) opts.year = 'numeric';
    return date.toLocaleDateString('de-DE', opts);
  }

  // Minutes up to two hours, then hours, from yesterday on the clock time.
  function timeLabel(ts) {
    const days = dayDiff(ts);
    if (days === 1) return 'gestern, ' + clock(ts);
    if (days > 1) return shortDate(ts) + ', ' + clock(ts);
    if (settings.timeMode === 'clock') return clock(ts);
    const min = Math.floor(Math.max(0, Date.now() - ts) / 60000);
    if (min < 1) return 'gerade eben';
    if (min < 120) return `vor ${min} Min.`;
    return `vor ${Math.floor(min / 60)} Std.`;
  }

  function dayLabel(ts) {
    const days = dayDiff(ts);
    if (days === 0) return 'Heute';
    if (days === 1) return 'Gestern';
    const day = new Date(ts);
    const opts = { weekday: 'long', day: 'numeric', month: 'long' };
    if (day.getFullYear() !== new Date().getFullYear()) opts.year = 'numeric';
    return day.toLocaleDateString('de-DE', opts);
  }

  const exactTime = (ts) => new Date(ts).toLocaleString('de-DE', { dateStyle: 'medium', timeStyle: 'short' });

  // ---------- rendering ----------

  const slug = (name) => name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

  // Each service gets its own picture: icons/sources/<name>.png if that file exists,
  // otherwise its initials on a colour that is always the same for that name.
  function avatar(source) {
    const node = el('div', 'avatar');
    node.setAttribute('aria-hidden', 'true');
    const name = source || 'Signal';
    const key = slug(name) || 'signal';
    let hash = 0;
    for (const ch of key) hash = (hash * 31 + ch.charCodeAt(0)) % 360;
    node.style.background = source ? `hsl(${hash} 52% 42%)` : 'var(--accent)';
    const words = name.trim().split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w));
    node.textContent = (words.length > 1 ? words[0][0] + words[1][0] : name.trim().slice(0, 1)).toUpperCase();
    if (source && !missingIcons.has(key)) {
      const img = new Image();
      img.alt = '';
      img.onload = () => { node.textContent = ''; node.style.background = 'transparent'; node.append(img); };
      img.onerror = () => missingIcons.add(key);
      img.src = `icons/sources/${key}.png`;
    }
    return node;
  }

  // Links to claude.ai (dashboards and other artifacts) can open in the Claude app
  // instead of the browser: the app answers to claude:// links. On by default on a
  // computer, off on a phone, and switchable in the settings.
  const claudeAppOn = () => (settings.claudeApp == null ? !isIOS && !/Android/.test(navigator.userAgent) : settings.claudeApp);
  function applyLink(a, url) {
    const m = claudeAppOn() ? /^https:\/\/claude\.ai\/(.+)$/.exec(url) : null;
    if (m) {
      a.href = 'claude://claude.ai/' + m[1];
      a.removeAttribute('target');
      a.title = 'Öffnet in der Claude-App';
    } else {
      a.href = url;
      a.target = '_blank';
      a.rel = 'noopener';
    }
  }

  const linkOf = (m) => (m.url && /^https?:\/\//.test(m.url) ? m.url : '');
  const hostOf = (url) => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; } };

  function timeNode(ts) {
    const time = el('time', '', timeLabel(ts));
    time.dateTime = new Date(ts).toISOString();
    time.dataset.ts = ts;
    time.title = exactTime(ts);
    return time;
  }

  function textBlock(m, unread) {
    const text = el('div', 'text');
    const meta = el('div', 'meta');
    const source = el('span', 'source', m.source || 'Signal');
    // Taken from the fetched list because the push did not reach this device.
    if (m.late) source.append(el('span', 'late', ' · nachgeholt'));
    meta.append(source, timeNode(m.ts));
    const title = el('div', 'title');
    if (unread) {
      const mark = el('span', 'mark');
      mark.setAttribute('role', 'img');
      mark.setAttribute('aria-label', 'Ungelesen');
      title.append(mark);
    }
    title.append(document.createTextNode(m.title));
    text.append(meta, title);
    if (m.body) text.append(el('div', 'body', m.body));
    return text;
  }

  // A new message: one prominent card with its own actions.
  function freshCard(m) {
    const card = el('article', 'fresh');
    const text = textBlock(m, true);
    const acts = el('div', 'acts');
    const url = linkOf(m);
    if (url) {
      const open = el('a', 'open', 'Öffnen');
      applyLink(open, url);
      open.addEventListener('click', () => { markReadByPerson([m.id]).then(render); });
      acts.append(open, el('span', 'host', hostOf(url)));
    }
    const done = el('button', 'done', 'Gelesen');
    done.addEventListener('click', () => { markReadByPerson([m.id]).then(render); });
    acts.append(done);
    text.append(acts);
    card.append(avatar(m.source || ''), text);
    return card;
  }

  // A message in the day list: with a link the whole row opens it.
  function listRow(m) {
    const li = el('li', 'msg');
    const url = linkOf(m);
    const row = el(url ? 'a' : 'div', 'row');
    if (url) {
      applyLink(row, url);
      if (!m.read) row.addEventListener('click', () => { markReadByPerson([m.id]).then(render); });
    }
    const text = textBlock(m, !m.read);
    if (url) text.append(el('div', 'link', hostOf(url) + ' ↗'));
    row.append(avatar(m.source || ''), text);
    li.append(row);
    return li;
  }

  function renderChips(all) {
    const sources = [...new Set(all.map((m) => m.source || '').filter(Boolean))].sort((a, b) => a.localeCompare(b, 'de'));
    const chips = $('chips');
    chips.textContent = '';
    if (sources.length < 2) { chips.hidden = true; filter = ''; return; }
    if (filter && !sources.includes(filter)) filter = '';
    chips.hidden = false;
    for (const name of ['', ...sources]) {
      const chip = el('button', 'chip', name || 'Alle');
      chip.setAttribute('aria-pressed', String(filter === name));
      chip.addEventListener('click', () => { filter = name; render(); });
      chips.append(chip);
    }
  }

  function setBadge(count) {
    try {
      if (!('setAppBadge' in navigator)) return;
      if (settings.badge && count > 0) navigator.setAppBadge(count);
      else navigator.clearAppBadge();
    } catch {}
  }

  // Figures sent as "status:" pushes, shown above the messages.
  async function renderStatus() {
    const box = $('status');
    const items = await readStatus();
    box.textContent = '';
    box.hidden = items.length === 0;
    for (const it of items) {
      const url = linkOf(it);
      const tile = el(url ? 'a' : 'div', 'tile');
      if (url) applyLink(tile, url);
      const head = el('div', 'tile-head');
      const stand = el('span', 'stand');
      stand.append(timeNode(it.ts));
      head.append(el('span', 'tile-label', it.label || 'Status'), el('span', 'tile-value', it.value), stand);
      tile.append(head);
      if (it.detail) tile.append(el('div', 'tile-detail', it.detail));
      box.append(tile);
    }
  }

  async function render() {
    renderStatus();
    const all = await readMessages();
    const unreadAll = all.filter((m) => !m.read);

    $('new-count').hidden = unreadAll.length === 0;
    $('new-count').textContent = unreadAll.length + ' neu';
    $('mark-all').hidden = unreadAll.length === 0;
    $('total').textContent = all.length === 1 ? '1 Mitteilung auf diesem Gerät' : all.length + ' Mitteilungen auf diesem Gerät';
    $('clear').disabled = all.length === 0;
    setBadge(unreadAll.length);
    $('tab-messages').replaceChildren('Mitteilungen', ...(unreadAll.length ? [el('span', 'n', ' ' + unreadAll.length)] : []));

    renderChips(all);
    const shown = filter ? all.filter((m) => (m.source || '') === filter) : all;
    const history = $('history');
    history.textContent = '';
    $('empty').hidden = all.length > 0;

    let rest = shown;
    if (settings.highlight) {
      const fresh = shown.filter((m) => !m.read);
      if (fresh.length) {
        history.append(el('h2', 'new', 'Neu'));
        fresh.forEach((m) => history.append(freshCard(m)));
      }
      rest = shown.filter((m) => m.read);
    }
    let label = null;
    let list = null;
    for (const m of rest) {
      const day = dayLabel(m.ts);
      if (day !== label) {
        label = day;
        const card = el('div', 'card list');
        list = el('ul');
        card.append(list);
        history.append(el('h2', '', day), card);
      }
      list.append(listRow(m));
    }
  }

  function refreshTimes() {
    document.querySelectorAll('time[data-ts]').forEach((t) => { t.textContent = timeLabel(Number(t.dataset.ts)); });
  }

  // ---------- view "Heute": briefing, due to-dos, routines that need attention ----------
  // The content comes from the private repository the read marks use (today.json).

  let view = 'messages';
  let todayNote = '';
  let todayFetchedAt = 0;
  const TODO_SHOWN = 4;
  let showAllLate = false;

  const isoToday = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
  const dayShort = (iso) => (/^\d{4}-\d{2}-\d{2}/.test(iso || '') ? `${iso.slice(8, 10)}.${iso.slice(5, 7)}.` : '');
  const standText = (iso) => { const t = Date.parse(iso); return Number.isFinite(t) ? timeLabel(t) : ''; };

  function setView(next) {
    view = next;
    for (const name of ['messages', 'today']) {
      $('view-' + name).hidden = name !== view;
      $('tab-' + name).setAttribute('aria-selected', String(name === view));
    }
    if (view === 'today') { renderToday(); fetchToday(); }
  }

  async function fetchToday(force) {
    if (!force && Date.now() - todayFetchedAt < 60000) return;
    const access = await kvGet('sync');
    if (!access) { todayNote = 'Dieses Gerät hat noch keinen Zugang. Er kommt mit der nächsten stündlichen Aktualisierung.'; if (view === 'today') renderToday(); return; }
    todayFetchedAt = Date.now();
    try {
      const res = await fetch(`https://api.github.com/repos/${access.repo}/contents/today.json`, { cache: 'no-store',
        headers: { Authorization: 'Bearer ' + access.token, Accept: 'application/vnd.github.raw+json' } });
      if (res.status === 401) throw new Error('Zugang abgelaufen, SYNC_TOKEN erneuern');
      if (!res.ok) throw new Error('Fehler ' + res.status);
      const data = await res.json();
      if (!data || data.v !== 1) throw new Error('unbekanntes Format');
      await kvSet('today', data);
      todayNote = '';
    } catch (err) {
      todayNote = 'Gerade nicht aktualisierbar (' + (err && err.message ? err.message : 'unbekannter Fehler') + ').';
    }
    if (view === 'today') renderToday();
  }

  const openButton = (text, url) => { const a = el('a', 'open', text); applyLink(a, url); return a; };

  async function renderToday() {
    const box = $('view-today');
    const data = await kvGet('today');
    const out = [];
    const today = isoToday();
    const cockpit = (window.SIGNAL_CONFIG?.shortcuts || []).find((s) => s.label === 'Cockpit');
    if (todayNote) out.push(el('p', 'hint', todayNote));
    if (!data) {
      if (!todayNote) out.push(el('p', 'hint', 'Wird geladen …'));
      box.replaceChildren(...out);
      return;
    }

    // To-dos
    out.push(el('h2', '', 'To-dos'));
    const tBox = el('div', 'box');
    if (!data.todos) {
      tBox.append(el('p', '', 'Noch keine To-dos vom Cockpit. Sie erscheinen nach seinem nächsten Lauf.'));
    } else {
      const due = data.todos.items.filter((t) => t.due === today);
      const late = data.todos.items.filter((t) => t.due < today).sort((a, b) => b.due.localeCompare(a.due)); // newest first
      const rank = { hoch: 0, mittel: 1, niedrig: 2 };
      due.sort((a, b) => (rank[a.prio] ?? 3) - (rank[b.prio] ?? 3));
      const row = (t, isLate) => {
        const r = el('div', 'todo');
        const sub = el('div', 'sub');
        sub.append(isLate ? el('span', 'late', 'fällig seit ' + dayShort(t.due)) : el('span', '', 'heute fällig'));
        const more = [t.prio === 'hoch' ? 'Priorität hoch' : '', t.project].filter(Boolean).join(' · ');
        if (more) sub.append(document.createTextNode(' · ' + more));
        r.append(el('div', 'name', t.title), sub);
        return r;
      };
      if (!due.length) tBox.append(el('p', '', 'Heute ist nichts fällig.'));
      due.forEach((t) => tBox.append(row(t, false)));
      const shown = showAllLate ? late : late.slice(0, TODO_SHOWN);
      shown.forEach((t) => tBox.append(row(t, true)));
      if (late.length > shown.length) {
        const more = el('button', 'open', `${late.length - shown.length} weitere überfällige zeigen`);
        more.addEventListener('click', () => { showAllLate = true; renderToday(); });
        tBox.append(more, document.createTextNode(' '));
      }
      tBox.append(el('p', 'hint', 'Stand des Cockpits: ' + standText(data.todos.stand)));
    }
    if (cockpit) tBox.append(openButton('Cockpit öffnen', cockpit.url));
    out.push(tBox);

    // Briefing
    out.push(el('h2', '', 'Morning Briefing'));
    const b = data.briefing;
    const bBox = el('div', 'box');
    if (!b) bBox.append(el('p', '', 'Das Briefing ist gerade nicht verfügbar.'));
    else {
      if (b.fuer !== today) bBox.append(el('p', 'hint', `Das Briefing für heute liegt noch nicht vor. Hier steht das vom ${dayShort(b.fuer)}`));
      if (b.lage) bBox.append(el('p', '', b.lage));
      if (b.kritisch.length) {
        const ul = el('ul', 'points');
        b.kritisch.forEach((k) => ul.append(el('li', '', k)));
        bBox.append(ul);
      }
      bBox.append(el('p', 'hint', `Berichtstag ${dayShort(b.berichtstag)}` + (b.warnungen ? ` · ${b.warnungen} ${b.warnungen === 1 ? 'weitere Warnung' : 'weitere Warnungen'} im Briefing` : '')));
      bBox.append(openButton('Briefing öffnen', b.url));
    }
    out.push(bBox);

    // Routines: only when something is off
    const r = data.routinen;
    if (r && r.heute === today && r.probleme.length) {
      out.push(el('h2', '', 'Routinen mit Abweichung'));
      const rBox = el('div', 'box');
      r.probleme.forEach((p) => {
        const d = el('div', 'todo');
        d.append(el('div', 'name', p.name), el('div', 'sub', p.text));
        rBox.append(d);
      });
      rBox.append(el('p', 'hint', 'Stand ' + standText(r.stand)));
      out.push(rBox);
    }
    box.replaceChildren(...out);
  }

  // ---------- settings panel ----------

  // Quick access: the pages listed under "shortcuts" in config.js.
  function setApps(open) {
    $('apps-menu').hidden = !open;
    $('apps').setAttribute('aria-expanded', String(open));
    if (open && !$('panel').hidden && $('dot').classList.contains('ok')) setPanel(false);
  }

  function renderShortcuts() {
    const list = (window.SIGNAL_CONFIG?.shortcuts || []).filter((s) => s && s.label && /^https?:\/\//.test(s.url || ''));
    $('apps').hidden = list.length === 0;
    const menu = $('apps-menu');
    menu.textContent = '';
    for (const s of list) {
      const a = el('a');
      applyLink(a, s.url);
      a.append(avatar(s.label), el('span', '', s.label), el('span', 'go', '↗'));
      a.addEventListener('click', () => setApps(false));
      menu.append(a);
    }
  }

  function setPanel(open) {
    if (open) setApps(false);
    $('panel').hidden = !open;
    $('gear').setAttribute('aria-expanded', String(open));
    $('gear').setAttribute('aria-label', open ? 'Einstellungen schließen' : 'Einstellungen');
  }

  function note(text) { $('note').textContent = text || ''; }

  // kind: 'ok' (receiving), 'warn' (cannot receive), '' (not set up yet)
  function setState(kind, title, text) {
    $('dot').className = 'dot' + (kind ? ' ' + kind : '');
    $('state-title').textContent = title;
    $('state-text').textContent = text;
    $('gear-flag').hidden = kind === 'ok';
    // Until the person opens or closes it themselves, show the panel only when there is something to do.
    if (!panelTouched) setPanel(kind !== 'ok');
  }

  function syncOptions() {
    document.querySelectorAll('[data-time]').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.time === settings.timeMode)));
    $('opt-badge').setAttribute('aria-checked', String(settings.badge));
    $('opt-highlight').setAttribute('aria-checked', String(settings.highlight));
    $('opt-claude').setAttribute('aria-checked', String(claudeAppOn()));
    if (!('setAppBadge' in navigator)) {
      $('opt-badge').disabled = true;
      $('badge-sub').textContent = 'Auf diesem Gerät nicht verfügbar';
    }
  }

  async function changeSettings(patch) {
    settings = { ...settings, ...patch };
    await kvSet('settings', settings);
    syncOptions();
    render();
  }

  async function refreshState() {
    $('enable').hidden = $('copy').hidden = $('disable').hidden = true;
    if (!pushSupported) {
      if (isIOS && !isStandalone) {
        setState('warn', 'Erst zum Home-Bildschirm hinzufügen',
          'In Safari teilen, „Zum Home-Bildschirm“ wählen und die App von dort öffnen.');
      } else {
        setState('warn', 'Keine Push-Mitteilungen möglich', 'Dieser Browser unterstützt sie nicht.');
      }
      return;
    }
    if (Notification.permission === 'denied') {
      setState('warn', 'Mitteilungen sind blockiert', 'In den Einstellungen des Geräts für diese App erlauben, dann neu laden.');
      return;
    }
    const sub = registration ? await registration.pushManager.getSubscription() : null;
    if (sub && Notification.permission === 'granted') {
      setState('ok', 'Mitteilungen aktiv', deviceName());
      $('copy').hidden = $('disable').hidden = false;
    } else {
      setState('', 'Noch nicht aktiv', 'Dieses Gerät bekommt noch keine Mitteilungen.');
      $('enable').hidden = false;
    }
  }

  async function copyCode() {
    const sub = registration ? await registration.pushManager.getSubscription() : null;
    if (!sub) return;
    const code = deviceCode(sub);
    try {
      await navigator.clipboard.writeText(code);
      $('code').hidden = true;
      note('Code kopiert. Er gehört ins Secret SUBSCRIPTIONS.');
    } catch {
      $('code').value = code;
      $('code').hidden = false;
      $('code').focus();
      $('code').select();
      note('Bitte den markierten Code von Hand kopieren.');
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
      await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: b64urlToBytes(publicKey),
      });
      panelTouched = true; // keep the panel open: the code still has to be stored
      setPanel(true);
      note('Aktiv. Jetzt den Geräte-Code kopieren und im Secret SUBSCRIPTIONS hinterlegen.');
    } catch (err) {
      note('Aktivieren fehlgeschlagen: ' + err.message);
    } finally {
      $('enable').disabled = false;
      refreshState().then(() => fetchStatus(true));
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
    $('code').hidden = true;
    refreshState();
  }

  // ---------- backup: take everything along to a newly installed app ----------
  // History, read marks, figures and settings travel as one text through the clipboard.
  // The registration for notifications cannot travel: a new installation gets a new one.

  const BACKUP_KEYS = ['settings', 'inboxSeen', 'clearedAt', 'readInit', 'inboxInit'];

  async function packBytes(bytes, method) {
    const stream = new Blob([bytes]).stream().pipeThrough(method);
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }
  const bytesToB64 = (bytes) => {
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(bin);
  };
  const b64ToBytes = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

  async function makeBackup() {
    const kv = (await withStore('kv', 'readonly', (s) => s.getAll())) || [];
    const data = {
      v: 1,
      at: Date.now(),
      messages: await readMessages(),
      kv: kv.filter((e) => BACKUP_KEYS.includes(e.key) || String(e.key).startsWith('status:')),
    };
    const raw = new TextEncoder().encode(JSON.stringify(data));
    try {
      if ('CompressionStream' in window) return 'SIGNAL1G:' + bytesToB64(await packBytes(raw, new CompressionStream('gzip')));
    } catch {}
    return 'SIGNAL1J:' + bytesToB64(raw);
  }

  async function readBackup(text) {
    const m = /SIGNAL1([GJ]):([A-Za-z0-9+/=]+)/.exec(String(text).replace(/\s+/g, ''));
    if (!m) throw new Error('Das ist keine Signal-Sicherung.');
    let bytes = b64ToBytes(m[2]);
    if (m[1] === 'G') bytes = await packBytes(bytes, new DecompressionStream('gzip'));
    const data = JSON.parse(new TextDecoder().decode(bytes));
    if (!data || data.v !== 1 || !Array.isArray(data.messages) || !Array.isArray(data.kv)) throw new Error('Die Sicherung ist unvollständig.');
    return data;
  }

  async function applyBackup(text) {
    const data = await readBackup(text);
    const messages = data.messages.filter((x) => x && typeof x.id === 'string' && x.id && typeof x.title === 'string' && Number.isFinite(x.ts))
      .map((x) => ({ id: x.id, source: String(x.source || ''), title: x.title, body: String(x.body || ''), url: String(x.url || ''),
        tag: String(x.tag || ''), ts: x.ts, read: Boolean(x.read), ...(x.late ? { late: true } : {}) }));
    // What this device received since the backup was made stays as it is.
    const local = await readMessages();
    const have = new Set(local.map((x) => x.id));
    const fresh = messages.filter((x) => !have.has(x.id) && !local.some((y) => sameMessage(x, y)));
    const seenNow = (await kvGet('inboxSeen')) || [];
    await withStore('messages', 'readwrite', (s) => { fresh.forEach((x) => s.put(x)); });
    await withStore('kv', 'readwrite', (s) => {
      for (const e of data.kv) {
        if (!e || typeof e.key !== 'string') continue;
        if (e.key === 'inboxSeen') s.put({ key: e.key, value: [...new Set([...(Array.isArray(e.value) ? e.value : []), ...seenNow])].slice(-600) });
        else if (BACKUP_KEYS.includes(e.key) || e.key.startsWith('status:')) s.put({ key: e.key, value: e.value });
      }
      s.put({ key: 'inboxInit', value: true });
      s.put({ key: 'readInit', value: true });
    });
    settings = { timeMode: 'minutes', badge: true, highlight: true, ...((await kvGet('settings')) || {}) };
    syncOptions();
    renderShortcuts();
    render();
    return { added: fresh.length, total: messages.length, at: data.at };
  }
  window.SignalBackup = { make: makeBackup, apply: applyBackup };

  function backupNote(text) { $('backup-note').textContent = text || ''; }

  async function copyBackup() {
    backupNote('');
    const text = makeBackup();
    const count = (await readMessages()).length;
    const done = () => backupNote(`Sicherung kopiert (${count} Mitteilungen). Jetzt kann die App gelöscht werden; nach der Neuinstallation hier „Sicherung einfügen“.`);
    try {
      // Safari only allows copying when the text is handed over as a promise right at the tap.
      await navigator.clipboard.write([new ClipboardItem({ 'text/plain': text.then((t) => new Blob([t], { type: 'text/plain' })) })]);
      done();
      return;
    } catch {}
    try {
      await navigator.clipboard.writeText(await text);
      done();
    } catch {
      $('backup-text').value = await text;
      $('backup-text').hidden = false;
      $('backup-apply').hidden = true;
      $('backup-text').focus();
      $('backup-text').select();
      backupNote('Bitte den markierten Text von Hand kopieren.');
    }
  }

  async function pasteBackup() {
    backupNote('Sicherung in das Feld einfügen, dann „Übernehmen“.');
    $('backup-text').value = '';
    $('backup-text').hidden = false;
    $('backup-apply').hidden = false;
    $('backup-text').focus();
    try {
      const text = await navigator.clipboard.readText();
      if (/SIGNAL1[GJ]:/.test(text) && !$('backup-text').value) $('backup-text').value = text;
    } catch {}
  }

  async function useBackup() {
    try {
      const r = await applyBackup($('backup-text').value);
      $('backup-text').hidden = true;
      $('backup-apply').hidden = true;
      $('backup-text').value = '';
      const when = new Date(r.at).toLocaleString('de-DE', { dateStyle: 'short', timeStyle: 'short' });
      backupNote(`Übernommen: ${r.added} von ${r.total} Mitteilungen neu, dazu Einstellungen und Kennzahlen (Sicherung vom ${when}).`);
    } catch (err) {
      backupNote('Nicht übernommen: ' + (err && err.message ? err.message : 'unbekannter Fehler'));
    }
  }

  // ---------- start ----------

  async function start() {
    settings = { ...settings, ...((await kvGet('settings')) || {}) };
    syncOptions();
    renderShortcuts();
    // Everything received before read marks existed counts as read.
    if (!(await kvGet('readInit'))) {
      await markRead();
      await kvSet('readInit', true);
    }
    render();

    if ('serviceWorker' in navigator) {
      try {
        const hadController = Boolean(navigator.serviceWorker.controller);
        registration = await navigator.serviceWorker.register('sw.js');
        await navigator.serviceWorker.ready;
        navigator.serviceWorker.addEventListener('message', (e) => {
          if (e.data?.type === 'push') applyOthers().then(render);
        });
        // A newer version took over while the app was open: load it.
        let reloaded = false;
        navigator.serviceWorker.addEventListener('controllerchange', () => {
          if (!hadController || reloaded) return;
          reloaded = true;
          location.reload();
        });
      } catch (err) {
        note('Service Worker konnte nicht starten: ' + err.message);
      }
    }
    await refreshState();
    fetchStatus();
  }

  $('tab-messages').addEventListener('click', () => setView('messages'));
  $('tab-today').addEventListener('click', () => setView('today'));
  $('apps').addEventListener('click', () => setApps($('apps-menu').hidden));
  document.addEventListener('click', (e) => {
    if (!$('apps-menu').hidden && !$('apps-menu').contains(e.target) && !$('apps').contains(e.target)) setApps(false);
  });
  $('gear').addEventListener('click', () => { panelTouched = true; setPanel($('panel').hidden); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('apps-menu').hidden) { setApps(false); $('apps').focus(); return; }
    if (e.key === 'Escape' && !$('panel').hidden) { panelTouched = true; setPanel(false); $('gear').focus(); }
  });
  // A click outside closes the panel, but only once the device is set up.
  document.addEventListener('click', (e) => {
    if ($('panel').hidden || $('panel').contains(e.target) || $('gear').contains(e.target)) return;
    if ($('dot').classList.contains('ok')) { panelTouched = true; setPanel(false); }
  });
  $('mark-all').addEventListener('click', () => { markReadByPerson().then(render); });
  $('enable').addEventListener('click', enable);
  $('disable').addEventListener('click', disable);
  $('copy').addEventListener('click', copyCode);
  document.querySelectorAll('[data-time]').forEach((b) => b.addEventListener('click', () => changeSettings({ timeMode: b.dataset.time })));
  $('opt-badge').addEventListener('click', () => changeSettings({ badge: !settings.badge }));
  $('backup-copy').addEventListener('click', copyBackup);
  $('backup-paste').addEventListener('click', pasteBackup);
  $('backup-apply').addEventListener('click', useBackup);
  $('opt-highlight').addEventListener('click', () => changeSettings({ highlight: !settings.highlight }));
  $('opt-claude').addEventListener('click', () => changeSettings({ claudeApp: !claudeAppOn() }).then(() => { renderShortcuts(); if (view === 'today') renderToday(); }));

  // "Verlauf leeren" asks once more on the button itself.
  let clearArmed = null;
  $('clear').addEventListener('click', async () => {
    if (!clearArmed) {
      $('clear').textContent = 'Wirklich leeren?';
      clearArmed = setTimeout(() => { clearArmed = null; $('clear').textContent = 'Verlauf leeren'; }, 4000);
      return;
    }
    clearTimeout(clearArmed);
    clearArmed = null;
    $('clear').textContent = 'Verlauf leeren';
    await withStore('messages', 'readwrite', (s) => { s.clear(); }).catch(() => {});
    await kvSet('clearedAt', Date.now());   // the fetched list must not bring them back
    render();
  });

  setInterval(refreshTimes, 30000);
  const wake = () => { render(); fetchStatus(); syncRead(); if (view === 'today') { renderToday(); fetchToday(); } if (registration) registration.update().catch(() => {}); };
  setInterval(() => { if (!document.hidden) { fetchStatus(); if (view === 'today') fetchToday(); } }, 5 * 60000);
  // Every 20 seconds while visible; in the background every two minutes, for the number on the icon.
  let syncTick = 0;
  setInterval(() => { syncTick += 1; if (!document.hidden || syncTick % 6 === 0) syncRead(); }, 20000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) wake(); });
  window.addEventListener('focus', wake);

  start();
})();
