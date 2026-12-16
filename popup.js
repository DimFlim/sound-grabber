const $ = (id) => document.getElementById(id);
const send = (msg) => chrome.runtime.sendMessage(msg);
let tab, sounds = [], recording = null, timer = null, playingUrl = null;

const fmtSize = (b) => !b ? '' : b < 1024 * 1024 ? `${Math.round(b / 1024)} Ko` : `${(b / 1048576).toFixed(1)} Mo`;
const fmtTime = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

async function init() {
  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const opts = await chrome.storage.local.get(['trim', 'showVideo']);
  $('trim').checked = opts.trim !== false;
  $('showVideo').checked = !!opts.showVideo;
  $('trim').onchange = () => chrome.storage.local.set({ trim: $('trim').checked });
  $('showVideo').onchange = () => { chrome.storage.local.set({ showVideo: $('showVideo').checked }); renderList(); };
  $('recBtn').onclick = toggleRecording;
  $('scanBtn').onclick = scanPage;
  $('clearBtn').onclick = async () => { await send({ type: 'clear', tabId: tab.id }); refresh(); };
  $('allBtn').onclick = () => visible().forEach((s) => send({ type: 'download', url: s.url, filename: s.name }));
  $('result').onclick = async () => { await send({ type: 'dismiss-result' }); $('result').hidden = true; };
  $('player').onended = () => { playingUrl = null; renderList(); };
  chrome.storage.session.onChanged.addListener(refresh);
  await refresh();
  scanPage(true);
}

async function refresh() {
  const st = await send({ type: 'get-state', tabId: tab.id });
  if (!st) return;
  sounds = st.sounds;
  recording = st.recording;
  renderRec(st.lastResult);
  renderList();
}

function renderRec(lastResult) {
  const btn = $('recBtn');
  clearInterval(timer);
  if (recording) {
    const here = recording.tabId === tab.id;
    btn.classList.add('on');
    const tick = () => {
      const t = fmtTime((Date.now() - recording.startedAt) / 1000);
      $('recLabel').textContent = `Arrêter et enregistrer · ${t}`;
    };
    tick(); timer = setInterval(tick, 500);
    $('recInfo').textContent = here ? 'Enregistrement en cours…' : `Enregistrement en cours sur ${recording.host}`;
  } else {
    btn.classList.remove('on');
    $('recLabel').textContent = "Enregistrer l'onglet";
    $('recInfo').textContent = "Capture tout ce que joue l'onglet, en WAV 24 bits.";
  }
  const r = $('result');
  if (lastResult && Date.now() - lastResult.at < 5 * 60 * 1000) {
    r.hidden = false;
    r.classList.toggle('err', !!lastResult.error);
    r.textContent = lastResult.error
      ? `⚠ ${lastResult.error}`
      : `✓ ${lastResult.filename} (${fmtTime(lastResult.duration)}) → Téléchargements/SoundGrabber`;
  } else r.hidden = true;
}

const visible = () => sounds.filter((s) => s.kind === 'audio' || $('showVideo').checked);

function renderList() {
  const list = visible();
  $('count').textContent = list.length;
  $('empty').hidden = list.length > 0;
  const ul = $('list');
  ul.replaceChildren();
  for (const s of list) {
    const li = document.createElement('li');
    const meta = document.createElement('div');
    meta.className = 'meta';
    const name = document.createElement('div');
    name.className = 'name'; name.textContent = s.name; name.title = s.url;
    const sub = document.createElement('div');
    sub.className = 'sub';
    sub.textContent = [s.kind === 'video' ? '🎬 vidéo' : '🔊 audio', s.mime, fmtSize(s.size)].filter(Boolean).join(' · ');
    meta.append(name, sub);

    const play = document.createElement('button');
    const isPlaying = playingUrl === s.url;
    play.textContent = isPlaying ? '■' : '▶';
    play.title = 'Écouter';
    if (isPlaying) play.classList.add('playing');
    play.onclick = () => {
      const p = $('player');
      if (playingUrl === s.url) { p.pause(); playingUrl = null; }
      else { p.src = s.url; p.play().catch(() => {}); playingUrl = s.url; }
      renderList();
    };
    const dl = document.createElement('button');
    dl.textContent = '⬇'; dl.title = 'Télécharger';
    dl.onclick = async () => {
      const r = await send({ type: 'download', url: s.url, filename: s.name });
      dl.textContent = r && r.ok ? '✓' : '!';
    };
    li.append(meta, play, dl);
    ul.append(li);
  }
}

// Cherche les <audio>/<video>/<source> présents dans la page (toutes frames)
async function scanPage(silent) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id, allFrames: true },
      func: () => {
        const out = [];
        document.querySelectorAll('audio, video, source').forEach((el) => {
          for (const u of [el.currentSrc, el.src]) {
            if (u && /^https?:/i.test(u)) {
              const tag = el.tagName === 'SOURCE' ? (el.parentElement && el.parentElement.tagName) : el.tagName;
              out.push({ url: u, kind: tag === 'VIDEO' ? 'video' : 'audio', mime: el.type || '' });
            }
          }
        });
        return out;
      }
    });
    const items = [];
    for (const r of results) for (const it of r.result || []) {
      let name = 'son';
      try { name = decodeURIComponent(new URL(it.url).pathname.split('/').pop()) || name; } catch {}
      items.push({ ...it, name, size: 0, time: Date.now(), source: 'page' });
    }
    if (items.length) await send({ type: 'add-sounds', tabId: tab.id, items });
    if (!silent) { $('scanBtn').textContent = items.length ? `+${items.length}` : 'Rien'; setTimeout(() => ($('scanBtn').textContent = 'Scanner'), 1500); }
  } catch (e) {
    if (!silent) { $('scanBtn').textContent = 'Bloqué'; setTimeout(() => ($('scanBtn').textContent = 'Scanner'), 1500); }
  }
}

async function toggleRecording() {
  const btn = $('recBtn');
  btn.disabled = true;
  try {
    if (recording) {
      await send({ type: 'stop-recording' });
      $('recLabel').textContent = 'Encodage du WAV…';
    } else {
      const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });
      const r = await send({ type: 'start-recording', tabId: tab.id, streamId, options: { trim: $('trim').checked } });
      if (!r || !r.ok) throw new Error((r && r.error) || 'Erreur');
    }
  } catch (e) {
    const res = $('result');
    res.hidden = false; res.classList.add('err');
    res.textContent = `⚠ ${e.message || e}`;
  } finally {
    btn.disabled = false;
    refresh();
  }
}

init();
