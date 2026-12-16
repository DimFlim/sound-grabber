// Capture le PCM brut (float32) par paquets de ~8192 échantillons
class PcmRecorder extends AudioWorkletProcessor {
  constructor() {
    super();
    this.size = 8192;
    this.buf = [new Float32Array(this.size), new Float32Array(this.size)];
    this.pos = 0;
    this.port.onmessage = (e) => { if (e.data === 'flush') this.flush(); };
  }
  flush() {
    if (!this.pos) { this.port.postMessage({ done: true }); return; }
    const out = this.buf.map((c) => c.slice(0, this.pos));
    this.port.postMessage({ chunk: out, done: true }, out.map((c) => c.buffer));
    this.pos = 0;
  }
  process(inputs) {
    const inp = inputs[0];
    if (!inp || !inp.length) return true;
    const L = inp[0], R = inp[1] || inp[0];
    let i = 0;
    while (i < L.length) {
      const n = Math.min(L.length - i, this.size - this.pos);
      this.buf[0].set(L.subarray(i, i + n), this.pos);
      this.buf[1].set(R.subarray(i, i + n), this.pos);
      this.pos += n; i += n;
      if (this.pos === this.size) {
        const out = this.buf;
        this.port.postMessage({ chunk: out }, out.map((c) => c.buffer));
        this.buf = [new Float32Array(this.size), new Float32Array(this.size)];
        this.pos = 0;
      }
    }
    return true;
  }
}
registerProcessor('pcm-recorder', PcmRecorder);
