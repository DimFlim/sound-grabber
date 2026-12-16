// Sound Grabber — service worker
// 1) repère les fichiers audio chargés par chaque onglet
// 2) pilote l'enregistrement de l'onglet (via un document offscreen)

const AUDIO_EXT = /\.(mp3|wav|wave|ogg|oga|opus|m4a|aac|flac|weba|aif|aiff|caf)(?:[?#]|$)/i;
const VIDEO_EXT = /\.(mp4|webm|m4v|mov)(?:[?#]|$)/i;
const SKIP_CT = ['audio/mpegurl', 'audio/x-mpegurl', 'application/vnd.apple.mpegurl', 'application/dash+xml'];
const MIME_EXT = {
  'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/wave': 'wav',
  'audio/ogg': 'ogg', 'audio/opus': 'opus', 'audio/webm': 'webm', 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a',
  'audio/aac': 'aac', 'audio/flac': 'flac', 'audio/x-flac': 'flac', 'audio/aiff': 'aiff', 'audio/x-aiff': 'aiff',
  'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov'
};

const store = chrome.storage.session;
const tabKey = (tabId) => `tab_${tabId}`;
let queue = Promise.resolve(); // sérialise les écritures pour éviter les pertes

function enqueue(fn) {
  queue = queue.then(fn).catch((e) => console.warn('[SoundGrabber]', e));
  return queue;
}

function sanitize(name) {
  return name.replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_').replace(/^\.+/, '').slice(0, 120) || 'son';
}

function nameFromUrl(url, mime) {
  let base = 'son';
  try {
    const u = new URL(url);
    const last = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || '');
    if (last) base = last;
    else base = u.hostname;
  } catch {}
  base = sanitize(base);
  if (!/\.[a-z0-9]{2,5}$/i.test(base) && MIME_EXT[mime]) base += '.' + MIME_EXT[mime];
  return base;
}

function updateBadge(tabId, count) {
  chrome.action.setBadgeBackgroundColor({ tabId, color: '#e5484d' }).catch(() => {});
  chrome.action.setBadgeText({ tabId, text: count ? String(count) : '' }).catch(() => {});
}

function addSounds(tabId, items) {
  if (tabId < 0 || !items.length) return;
  return enqueue(async () => {
    const k = tabKey(tabId);
    const list = (await store.get(k))[k] || [];
    let changed = false;
    for (const it of items) {
      const existing = list.find((s) => s.url === it.url);
      if (existing) {
        if (!existing.size && it.size) { existing.size = it.size; changed = true; }
        continue;
      }
      list.unshift(it);
      changed = true;
    }
    if (!changed) return;
    if (list.length > 300) list.length = 300;
    await store.set({ [k]: list });
    const rec = (await store.get('recording')).recording;
    if (!rec || rec.tabId !== tabId) updateBadge(tabId, list.length);
  });
}

function clearTab(tabId) {
  return enqueue(async () => {
    await store.remove(tabKey(tabId));
    updateBadge(tabId, 0);
  });
}

// ---------- Détection réseau ----------
chrome.webRequest.onHeadersReceived.addListener(
  (d) => {
    if (d.tabId < 0 || !/^https?:/i.test(d.url)) return;
    if (d.statusCode && d.statusCode >= 400) return;
    const h = {};
    for (const x of d.responseHeaders || []) h[x.name.toLowerCase()] = x.value || '';
    const ct = (h['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (SKIP_CT.includes(ct) || ct.startsWith('text/') || ct.includes('html') || ct.includes('json') || ct.startsWith('image/')) return;

    let kind = null;
    if (ct.startsWith('audio/') || AUDIO_EXT.test(d.url)) kind = 'audio';
    else if (ct.startsWith('video/') || (d.type === 'media' && VIDEO_EXT.test(d.url))) kind = 'video';
    if (!kind) return;

    let size = parseInt(h['content-length'] || '0', 10) || 0;
    const m = (h['content-range'] || '').match(/\/(\d+)\s*$/);
    if (m) size = parseInt(m[1], 10);
    // ignore les petits segments vidéo de streaming (HLS/DASH)
    if (kind === 'video' && size && size < 200 * 1024) return;

    addSounds(d.tabId, [{ url: d.url, kind, mime: ct, size, name: nameFromUrl(d.url, ct), time: Date.now(), source: 'réseau' }]);
  },
  { urls: ['<all_urls>'] },
  ['responseHeaders']
);

// Vide la liste quand on change de page, et nettoie à la fermeture
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.status === 'loading' && info.url) clearTab(tabId);
});
chrome.tabs.onRemoved.addListener(async (tabId) => {
  clearTab(tabId);
  const rec = (await store.get('recording')).recording;
  if (rec && rec.tabId === tabId) stopRecording();
});

// ---------- Téléchargement ----------
async function download(url, filename) {
  return chrome.downloads.download({
    url,
    filename: 'SoundGrabber/' + sanitize(filename),
    conflictAction: 'uniquify',
    saveAs: false
  });
}

// ---------- Enregistrement ----------
async function ensureOffscreen() {
  const ctxs = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  if (ctxs.length) return;
  await chrome.offscreen.createDocument({
    url: 'offscreen.html',
    reasons: ['USER_MEDIA'],
    justification: "Enregistrer l'audio de l'onglet"
  });
}

async function startRecording(tabId, streamId, options) {
  const cur = (await store.get('recording')).recording;
  if (cur) throw new Error('Un enregistrement est déjà en cours.');
  const tab = await chrome.tabs.get(tabId);
  let host = 'onglet';
  try { host = new URL(tab.url).hostname.replace(/^www\./, ''); } catch {}
  await ensureOffscreen();
  const res = await chrome.runtime.sendMessage({ target: 'offscreen', type: 'start', streamId, options });
  if (!res || !res.ok) throw new Error((res && res.error) || "Impossible de démarrer l'enregistrement.");
  await store.set({ recording: { tabId, host, startedAt: Date.now() } });
  chrome.action.setBadgeBackgroundColor({ tabId, color: '#e5484d' });
  chrome.action.setBadgeText({ tabId, text: 'REC' });
}

async function stopRecording() {
  const ctxs = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  if (!ctxs.length) { await store.remove('recording'); return; }
  await chrome.runtime.sendMessage({ target: 'offscreen', type: 'stop' });
}

async function onRecordingReady(msg) {
  const rec = (await store.get('recording')).recording || { host: 'onglet' };
  await store.remove('recording');
  if (rec.tabId != null) {
    const k = tabKey(rec.tabId);
    const list = (await store.get(k))[k] || [];
    updateBadge(rec.tabId, list.length);
  }
  if (msg.empty) {
    await store.set({ lastResult: { error: "Rien n'a été enregistré (silence uniquement).", at: Date.now() } });
    return;
  }
  const d = new Date();
  const stamp = d.toISOString().slice(0, 19).replace('T', '_').replace(/:/g, '-');
  const filename = `${rec.host}_${stamp}.wav`;
  try {
    await download(msg.url, filename);
    await store.set({ lastResult: { ok: true, filename, duration: msg.duration, at: Date.now() } });
  } catch (e) {
    await store.set({ lastResult: { error: String(e.message || e), at: Date.now() } });
  }
  // laisse le temps au téléchargement de lire le blob, puis libère la mémoire
  setTimeout(() => chrome.runtime.sendMessage({ target: 'offscreen', type: 'release', url: msg.url }).catch(() => {}), 60000);
}

// ---------- Messages ----------
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.target === 'offscreen') return; // pas pour nous
  (async () => {
    switch (msg.type) {
      case 'get-state': {
        const k = tabKey(msg.tabId);
        const all = await store.get([k, 'recording', 'lastResult']);
        return { sounds: all[k] || [], recording: all.recording || null, lastResult: all.lastResult || null };
      }
      case 'add-sounds':
        await addSounds(msg.tabId, msg.items);
        return { ok: true };
      case 'clear':
        await clearTab(msg.tabId);
        return { ok: true };
      case 'download':
        await download(msg.url, msg.filename);
        return { ok: true };
      case 'start-recording':
        await startRecording(msg.tabId, msg.streamId, msg.options || {});
        return { ok: true };
      case 'stop-recording':
        await stopRecording();
        return { ok: true };
      case 'recording-ready':
        await onRecordingReady(msg);
        return { ok: true };
      case 'recording-error':
        await store.remove('recording');
        await store.set({ lastResult: { error: msg.error, at: Date.now() } });
        return { ok: true };
      case 'dismiss-result':
        await store.remove('lastResult');
        return { ok: true };
    }
  })()
    .then((r) => sendResponse(r))
    .catch((e) => sendResponse({ ok: false, error: String(e.message || e) }));
  return true;
});
