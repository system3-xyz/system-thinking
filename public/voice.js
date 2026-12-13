// @ts-check
// Microphone capture, voice activity, chunking, WAV encoding, ordered sending (SPEC §10.2).

const RATE = 16000;
const FRAME = 320; // 20 ms at 16 kHz
const FRAME_MS = 20;
const END_SILENCE_MS = 700;
const MIN_SPEECH_END_MS = 600;
const MIN_SPEECH_KEEP_MS = 500;
const MAX_CHUNK_MS = 25000;
const PAD_FRAMES = 10; // 200 ms
const NOISE_DROP_MS = 3000;
const MIN_ABS_RMS = 0.008;
const MAX_IN_FLIGHT = 2;
const RETRY_MS = 1000;

const WORKLET = `class Cap extends AudioWorkletProcessor {
  process(inputs) { const ch = inputs[0] && inputs[0][0]; if (ch) this.port.postMessage(ch.slice()); return true; }
}
registerProcessor('cap', Cap);`;

/**
 * 16-bit mono 16 kHz PCM WAV, 44-byte header.
 * @param {Float32Array[]} frames
 */
export function encodeWav(frames) {
  let n = 0;
  for (const f of frames) n += f.length;
  const buf = new ArrayBuffer(44 + n * 2);
  const v = new DataView(buf);
  /** @param {number} o @param {string} s */
  const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); str(8, 'WAVE');
  str(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, RATE, true); v.setUint32(28, RATE * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, 'data'); v.setUint32(40, n * 2, true);
  let o = 44;
  for (const f of frames) {
    for (let i = 0; i < f.length; i++) {
      const s = Math.max(-1, Math.min(1, f[i]));
      v.setInt16(o, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      o += 2;
    }
  }
  return new Blob([buf], { type: 'audio/wav' });
}

/**
 * @typedef {{ text: string, silenceBefore: number, failed: boolean }} ChunkText
 * @typedef {'listening' | 'transcribing' | 'paused'} VoiceState
 */

/**
 * Starts the microphone. Rejects when it is denied or missing.
 * @param {{ onChunkText: (c: ChunkText) => void, onState?: (s: VoiceState) => void }} o
 */
export async function startVoice(o) {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  });
  /** @type {AudioContext | undefined} */
  let ctx;
  try {
    ctx = new AudioContext();
    const url = URL.createObjectURL(new Blob([WORKLET], { type: 'text/javascript' }));
    try { await ctx.audioWorklet.addModule(url); } finally { URL.revokeObjectURL(url); }
  } catch (e) {
    stream.getTracks().forEach((t) => t.stop());
    if (ctx) { try { await ctx.close(); } catch { /* ignore */ } }
    throw e;
  }
  if (ctx.state === 'suspended') await ctx.resume();
  const src = ctx.createMediaStreamSource(stream);
  const node = new AudioWorkletNode(ctx, 'cap', { numberOfOutputs: 0 });
  src.connect(node);

  // ----- downsampling to 16 kHz (box average) -----
  const ratio = ctx.sampleRate / RATE; // > 1: downsample (box average); < 1: upsample (linear)
  let pos = 0;
  let prev = 0;
  let phase = 0;
  let acc = 0;
  let cnt = 0;
  let cur = new Float32Array(FRAME);
  let curN = 0;

  // ----- voice activity and chunking -----
  /** @typedef {{ pcm: Float32Array, rms: number, speech: boolean }} Fr */
  let floor = 0.004;
  let calib = 25; // first 500 ms: take the quietest as floor
  let frameNo = 0;
  let lastKeptSpeechEnd = -1e9; // frame number of last speech frame of the last sent chunk
  /** @type {Fr[]} */
  let preroll = [];
  /** @type {Fr[] | null} */
  let chunk = null;
  let speechFrames = 0;
  let silenceRun = 0;
  let lastSpeechIdx = -1;
  let chunkFirstSpeechNo = 0;
  let paused = false;
  let stopped = false;

  /** @param {Fr[]} frames @param {number} firstSpeechNo @param {number} lastSpeechNo */
  function emit(frames, firstSpeechNo, lastSpeechNo) {
    const silenceBefore = Math.max(0, (firstSpeechNo - lastKeptSpeechEnd) * FRAME_MS);
    lastKeptSpeechEnd = lastSpeechNo;
    send(encodeWav(frames.map((f) => f.pcm)), silenceBefore);
  }

  function endChunk() {
    if (!chunk) return;
    if (speechFrames * FRAME_MS >= MIN_SPEECH_KEEP_MS) {
      const keepTo = Math.min(chunk.length, lastSpeechIdx + 1 + PAD_FRAMES);
      const lastNo = frameNo - (chunk.length - 1 - lastSpeechIdx);
      emit(chunk.slice(0, keepTo), chunkFirstSpeechNo, lastNo);
    }
    chunk = null;
    speechFrames = 0;
    silenceRun = 0;
    lastSpeechIdx = -1;
    preroll = [];
  }

  function forceCut() {
    if (!chunk) return;
    // quietest 100 ms (5 frames) among the last 2 s
    const n = chunk.length;
    const from = Math.max(0, n - 100);
    let best = n - 5;
    let bestSum = Infinity;
    for (let i = from; i + 5 <= n; i++) {
      let s = 0;
      for (let j = i; j < i + 5; j++) s += chunk[j].rms;
      if (s < bestSum) { bestSum = s; best = i; }
    }
    const cutAt = best + 2; // middle of the quiet window
    const head = chunk.slice(0, cutAt);
    const rest = chunk.slice(cutAt);
    let li = -1;
    let sf = 0;
    head.forEach((f, i) => { if (f.speech) { li = i; sf++; } });
    const lastNo = frameNo - (chunk.length - 1 - (li < 0 ? 0 : li));
    if (sf * FRAME_MS >= MIN_SPEECH_KEEP_MS) emit(head, chunkFirstSpeechNo, lastNo);
    // rest starts the next chunk
    chunk = rest;
    speechFrames = 0;
    lastSpeechIdx = -1;
    silenceRun = 0;
    let first = -1;
    rest.forEach((f, i) => {
      if (f.speech) { speechFrames++; lastSpeechIdx = i; silenceRun = 0; if (first < 0) first = i; } else silenceRun++;
    });
    chunkFirstSpeechNo = first < 0 ? frameNo : frameNo - (rest.length - 1 - first);
    if (first < 0) { chunk = null; preroll = rest.slice(-PAD_FRAMES); }
  }

  /** @param {Float32Array} pcm */
  function frame(pcm) {
    frameNo++;
    if (paused || stopped) return;
    let sum = 0;
    for (let i = 0; i < pcm.length; i++) sum += pcm[i] * pcm[i];
    const rms = Math.sqrt(sum / pcm.length);
    if (calib > 0) { calib--; floor = calib === 24 ? rms : Math.min(floor, rms); floor = Math.max(floor, 0.0005); }
    else if (rms < floor) floor = Math.max(0.0005, floor * 0.9 + rms * 0.1);
    else floor = Math.min(0.02, floor * 1.0005);
    const speech = calib === 0 && rms >= floor * 3 && rms >= MIN_ABS_RMS;
    /** @type {Fr} */
    const fr = { pcm, rms, speech };
    if (!chunk) {
      preroll.push(fr);
      if (preroll.length > PAD_FRAMES) preroll.shift();
      if (speech) {
        chunk = preroll.slice();
        preroll = [];
        speechFrames = 1;
        silenceRun = 0;
        lastSpeechIdx = chunk.length - 1;
        chunkFirstSpeechNo = frameNo;
      }
      return;
    }
    chunk.push(fr);
    if (speech) { speechFrames++; silenceRun = 0; lastSpeechIdx = chunk.length - 1; } else silenceRun++;
    const speechMs = speechFrames * FRAME_MS;
    if (silenceRun * FRAME_MS >= END_SILENCE_MS && speechMs >= MIN_SPEECH_END_MS) endChunk();
    else if (silenceRun * FRAME_MS >= NOISE_DROP_MS) endChunk(); // emits only if >= 500 ms of speech
    else if (chunk.length * FRAME_MS >= MAX_CHUNK_MS) forceCut();
  }

  node.port.onmessage = (e) => {
    const block = /** @type {Float32Array} */ (e.data);
    /** @param {number} v */
    const out = (v) => {
      cur[curN++] = v;
      if (curN === FRAME) { const f = cur; cur = new Float32Array(FRAME); curN = 0; frame(f); }
    };
    for (let i = 0; i < block.length; i++) {
      const x = block[i];
      if (ratio >= 1) {
        acc += x; cnt++; pos += 1;
        if (pos >= ratio) { pos -= ratio; out(acc / cnt); acc = 0; cnt = 0; }
      } else {
        while (phase < 1) { out(prev + (x - prev) * phase); phase += ratio; }
        phase -= 1;
        prev = x;
      }
    }
  };

  // ----- ordered sending -----
  /** @type {{ blob: Blob, silenceBefore: number, result: ChunkText | null | undefined }[]} */
  const queue = [];
  let started = 0;
  let delivered = 0;
  let inFlight = 0;
  /** @type {(() => void)[]} */
  let idleWaiters = [];

  /** @returns {VoiceState} */
  function state() { return paused ? 'paused' : (queue.length > 0 ? 'transcribing' : 'listening'); }
  function report() {
    if (o.onState) o.onState(state());
    if (queue.length === 0) { const w = idleWaiters; idleWaiters = []; w.forEach((f) => f()); }
  }

  /** @param {Blob} blob @returns {Promise<string | null>} */
  async function transcribe(blob) {
    try {
      const r = await fetch('/api/transcribe', { method: 'POST', headers: { 'Content-Type': 'audio/wav' }, body: blob });
      if (!r.ok) return null;
      const j = await r.json();
      return typeof j.text === 'string' ? j.text : null;
    } catch { return null; }
  }

  /** @param {typeof queue[number]} item */
  async function run(item) {
    let text = await transcribe(item.blob);
    if (text === null) {
      await new Promise((r) => setTimeout(r, RETRY_MS));
      text = await transcribe(item.blob);
    }
    item.result = text === null
      ? { text: '[…]', silenceBefore: item.silenceBefore, failed: true }
      : (text.trim() ? { text: text.replace(/\s+/g, ' ').trim(), silenceBefore: item.silenceBefore, failed: false } : null);
    inFlight--;
    drain();
  }

  function drain() {
    // apply results strictly in order
    while (queue.length && queue[0].result !== undefined) {
      const it = /** @type {typeof queue[number]} */ (queue.shift());
      delivered++;
      if (it.result) o.onChunkText(it.result);
    }
    // start further requests (at most 2 in flight)
    for (const it of queue) {
      if (inFlight >= MAX_IN_FLIGHT) break;
      if (it.result === undefined && /** @type {any} */ (it).sent !== true) {
        /** @type {any} */ (it).sent = true;
        inFlight++;
        run(it);
      }
    }
    report();
  }

  /** @param {Blob} blob @param {number} silenceBefore */
  function send(blob, silenceBefore) {
    started++;
    queue.push({ blob, silenceBefore, result: undefined });
    drain();
  }

  function idle() {
    return new Promise((r) => { if (queue.length === 0) r(undefined); else idleWaiters.push(() => r(undefined)); });
  }

  report();
  return {
    pause() {
      if (paused || stopped) return;
      endChunk();
      paused = true;
      stream.getAudioTracks().forEach((t) => { t.enabled = false; });
      report();
    },
    resume() {
      if (!paused || stopped) return;
      paused = false;
      preroll = [];
      stream.getAudioTracks().forEach((t) => { t.enabled = true; });
      report();
    },
    isPaused: () => paused,
    /** Stops the microphone; resolves once all chunks in flight were delivered. */
    async stop() {
      if (!stopped) {
        endChunk();
        stopped = true;
        node.port.onmessage = null;
        try { src.disconnect(); } catch { /* ignore */ }
        stream.getTracks().forEach((t) => t.stop());
        try { await ctx.close(); } catch { /* ignore */ }
        report();
      }
      await idle();
    },
  };
}
