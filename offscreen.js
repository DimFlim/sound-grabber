// Enregistre l'audio de l'onglet en PCM puis l'encode en WAV
const MAX_SECONDS = 20 * 60; // sécurité mémoire
let state = null;
const blobUrls = new Set();

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.target !== 'offscreen') return;
  if (msg.type === 'start') {
    start(msg.streamId, msg.options || {})
      .then(() => sendResponse({ ok: true }))
      .catch((e) => { cleanup(); sendResponse({ ok: false, error: String(e.message || e) }); });
    return true;
  }
  if (msg.type === 'stop') { stop(); sendResponse({ ok: true }); }
  if (msg.type === 'release') {
    if (blobUrls.has(msg.url)) { URL.revokeObjectURL(msg.url); blobUrls.delete(msg.url); }
    sendResponse({ ok: true });
  }
});

async function start(streamId, options) {
  if (state) throw new Error('Déjà en cours');
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId } },
    video: false
  });
  const ctx = new AudioContext({ latencyHint: 'playback' });
  await ctx.audioWorklet.addModule('recorder-worklet.js');
  const src = ctx.createMediaStreamSource(stream);
  // la capture coupe le son de l'onglet : on le renvoie vers les haut-parleurs
  if (options.monitor !== false) src.connect(ctx.destination);
  const node = new AudioWorkletNode(ctx, 'pcm-recorder', {
    numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1],
    channelCount: 2, channelCountMode: 'explicit', channelInterpretation: 'speakers'
  });
  const sink = ctx.createGain();
  sink.gain.value = 0;
  src.connect(node); node.connect(sink); sink.connect(ctx.destination);

  state = { stream, ctx, node, src, chunksL: [], chunksR: [], frames: 0, trim: options.trim !== false, stopping: false, onDone: null };
  node.port.onmessage = (e) => {
    if (!state) return;
    if (e.data.chunk) {
      state.chunksL.push(e.data.chunk[0]);
      state.chunksR.push(e.data.chunk[1]);
      state.frames += e.data.chunk[0].length;
      if (state.frames > MAX_SECONDS * ctx.sampleRate && !state.stopping) stop();
    }
    if (e.data.done && state.onDone) state.onDone();
  };
  for (const t of stream.getAudioTracks()) t.addEventListener('ended', () => stop());
}

function stop() {
  if (!state || state.stopping) return;
  state.stopping = true;
  const s = state;
  const timeout = setTimeout(() => s.onDone && s.onDone(), 1500);
  s.onDone = () => { clearTimeout(timeout); s.onDone = null; finish(s); };
  s.node.port.postMessage('flush');
}

function finish(s) {
  try {
    const sr = s.ctx.sampleRate;
    let L = concat(s.chunksL, s.frames), R = concat(s.chunksR, s.frames);
    cleanup();
    if (s.trim) [L, R] = trimSilence(L, R, sr);
    if (!L.length) { chrome.runtime.sendMessage({ type: 'recording-ready', empty: true }); return; }
    const blob = encodeWav(L, R, sr);
    const url = URL.createObjectURL(blob);
    blobUrls.add(url);
    chrome.runtime.sendMessage({ type: 'recording-ready', url, duration: L.length / sr });
  } catch (e) {
    cleanup();
    chrome.runtime.sendMessage({ type: 'recording-error', error: String(e.message || e) });
  }
}

function cleanup() {
  if (!state) return;
  try { state.stream.getTracks().forEach((t) => t.stop()); } catch {}
  try { state.ctx.close(); } catch {}
  state = null;
}

function concat(chunks, total) {
  const out = new Float32Array(total);
  let o = 0;
  for (const c of chunks) { out.set(c.subarray(0, Math.min(c.length, total - o)), o); o += c.length; if (o >= total) break; }
  return out;
}

// Coupe le silence au début et à la fin (seuil ≈ -60 dB), garde 20 ms de marge
function trimSilence(L, R, sr) {
  const th = 0.001, n = L.length;
  let a = 0, b = n - 1;
  while (a < n && Math.abs(L[a]) < th && Math.abs(R[a]) < th) a++;
  if (a >= n) return [new Float32Array(0), new Float32Array(0)];
  while (b > a && Math.abs(L[b]) < th && Math.abs(R[b]) < th) b--;
  const pad = Math.round(sr * 0.02);
  a = Math.max(0, a - pad); b = Math.min(n - 1, b + pad);
  return [L.subarray(a, b + 1), R.subarray(a, b + 1)];
}

// WAV PCM 24 bits stéréo
function encodeWav(L, R, sr) {
  const ch = 2, bps = 3, n = L.length;
  const dataLen = n * ch * bps;
  const buf = new ArrayBuffer(44 + dataLen);
  const v = new DataView(buf);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + dataLen, true); w(8, 'WAVE');
  w(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, ch, true);
  v.setUint32(24, sr, true); v.setUint32(28, sr * ch * bps, true); v.setUint16(32, ch * bps, true); v.setUint16(34, bps * 8, true);
  w(36, 'data'); v.setUint32(40, dataLen, true);
  const bytes = new Uint8Array(buf);
  let o = 44;
  for (let i = 0; i < n; i++) {
    for (const s of [L[i], R[i]]) {
      let x = Math.max(-1, Math.min(1, s));
      x = Math.round(x < 0 ? x * 0x800000 : x * 0x7fffff);
      bytes[o++] = x & 0xff; bytes[o++] = (x >> 8) & 0xff; bytes[o++] = (x >> 16) & 0xff;
    }
  }
  return new Blob([buf], { type: 'audio/wav' });
}
