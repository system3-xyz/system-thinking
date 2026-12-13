// @ts-check
// Microphone capture, voice activity, chunking, WAV encoding, ordered sending (SPEC §10.2).

const RATE = 16000;
const FRAME = 320; // 20 ms at 16 kHz
const FRAME_MS = 20;
// live chunks (preview text)
const LIVE_END_SILENCE_MS = 400;
const LIVE_MIN_SPEECH_MS = 300;
const LIVE_MAX_MS = 4000;
// stretches (final text)
const STRETCH_END_SILENCE_MS = 1500;
const STRETCH_MAX_MS = 30000;
const MIN_SPEECH_KEEP_MS = 500;
const PAD_FRAMES = 10; // 200 ms
const MIN_ABS_RMS = 0.008;
const MAX_LIVE_IN_FLIGHT = 2;
const RETRY_MS = 1000;

const WORKLET = `class Cap extends AudioWorkletProcessor {
  process(inputs) { const ch = inputs[0] && inputs[0][0]; if (ch) this.port.postMessage(ch.slice()); return true; }
}
registerProcessor('cap', Cap);`;

// Words that don't end a sentence (English, German): articles, prepositions, conjunctions, possessives, auxiliaries.
const DANGLING = new Set(('the a an to of in on at for with from by about into than that which who whose and or but ' +
  'if because so as my your his her our their its is are was were be been have has had will would can could should ' +
  'der die das den dem des ein eine einen einem einer und oder aber weil dass wenn als mit von zu zum zur im in an ' +
  'auf für über unter nach bei aus mein meine dein deine sein seine ihr ihre unser unsere ist sind war waren hat ' +
  'haben wird werden kann könnte sollte').split(' '));

/**
 * Join smoothing for a final stretch appended to an existing paragraph (the transcriber cased and punctuated each
 * stretch on its own). `prev` is the paragraph so far, `next` the new text.
 * @param {string} prev @param {string} next
 * @returns {{ dropDot: boolean, text: string }}
 */
export function smoothJoin(prev, next) {
  const p = prev.trimEnd();
  const first = next.charAt(0);
  if (!p || !first) return { dropDot: false, text: next };
  const terminal = /[.?!\u2026:\]]["'\u201d\u2019\u00bb)]*$/.test(p);
  const w = (next.match(/^\S+/) || [''])[0];
  const letters = w.replace(/[^\p{L}]/gu, '');
  const keep = w === 'I' || /^I['\u2019]/.test(w) || /^I\W*$/.test(w)
    || (letters.length > 1 && letters === letters.toUpperCase())
    || /\p{Lu}/u.test(w.slice(1));
  // German capitalises every noun, so casing is left alone there; only the stray full stop goes
  const german = (p.match(/(?:^|[\s,])(ich|und|nicht|ist|der|die|das|ein|eine|mit|auf|für|dass|aber|wenn)(?=[\s,.]|$)/giu) || []).length >= 2;
  const lower = () => (german ? next : first.toLowerCase() + next.slice(1));
  // "in the." + "Countryside": a full stop after a word that can't end a sentence was a pause, not an ending
  const last = (p.match(/(\p{L}+)\.$/u) || [])[1];
  const iWord = w === 'I' || /^I['\u2019]/.test(w);
  if (last && !/\.\.$/.test(p) && DANGLING.has(last.toLowerCase()) && /\p{Lu}/u.test(first) && !iWord) {
    return { dropDot: true, text: keep ? next : lower() };
  }
  if (!terminal && /\p{Lu}/u.test(first)) {
    if (!keep) return { dropDot: false, text: lower() };
  } else if (/\.$/.test(p) && !/\.\.$/.test(p) && /\p{Ll}/u.test(first)) {
    return { dropDot: true, text: next };
  }
  return { dropDot: false, text: next };
}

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
 * @typedef {{ id: number, text: string, silenceBefore: number, forced: boolean }} LiveText
 * @typedef {{ id: number, text: string, silenceBefore: number, forced: boolean, failed: boolean }} FinalText
 * @typedef {'listening' | 'paused'} VoiceState
 * @typedef {{ pcm: Float32Array, rms: number, speech: boolean }} Fr
 * @typedef {{ id: number, frames: Fr[], silenceBefore: number, forced: boolean, speech: number, silence: number, last: number,
 *   lStart: number, lSpeech: number, lSilence: number, lLast: number, liveTexts: string[], liveSeq: number, done: boolean }} Stretch
 */

/**
 * Starts the microphone. Rejects when it is denied or missing.
 * onLive: preview text of an open stretch. onFinal: a stretch's final text (text '' = nothing to show; the live text goes away).
 * @param {{ onLive: (c: LiveText) => void, onFinal: (c: FinalText) => void, onState?: (s: VoiceState) => void }} o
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

  // ----- resampling to 16 kHz: box average when downsampling, linear interpolation when upsampling -----
  const ratio = ctx.sampleRate / RATE;
  let pos = 0;
  let prev = 0;
  let phase = 0;
  let acc = 0;
  let cnt = 0;
  let cur = new Float32Array(FRAME);
  let curN = 0;

  // ----- voice activity -----
  let floor = 0.004;
  let calib = 25; // first 500 ms: take the quietest as floor
  let frameNo = 0;
  let lastSpeechNo = -1e9; // frame number of the last speech frame of the previous stretch
  let level = 0;
  /** @type {Fr[]} */
  let preroll = [];
  /** @type {Stretch | null} */
  let S = null;
  let stretchSeq = 0;
  let paused = false;
  let stopped = false;

  /** @param {Fr[]} frames @param {boolean} forced @param {number} silenceBefore @returns {Stretch} */
  function newStretch(frames, forced, silenceBefore) {
    return {
      id: ++stretchSeq, frames, silenceBefore, forced, speech: 0, silence: 0, last: -1,
      lStart: -1, lSpeech: 0, lSilence: 0, lLast: -1, liveTexts: [], liveSeq: 0, done: false,
    };
  }

  /** Index of the quietest 100 ms window (5 frames) within [from, to). @param {Fr[]} fr @param {number} from @param {number} to */
  function quietest(fr, from, to) {
    let best = Math.max(from, to - 5);
    let bestSum = Infinity;
    for (let i = from; i + 5 <= to; i++) {
      let s = 0;
      for (let j = i; j < i + 5; j++) s += fr[j].rms;
      if (s < bestSum) { bestSum = s; best = i; }
    }
    return best;
  }

  // ----- live chunks -----
  /** @type {{ st: Stretch, seq: number, blob: Blob }[]} */
  const liveQueue = [];
  let liveInFlight = 0;

  /** @param {Stretch} st @param {number} a @param {number} b first/last speech-bearing frame index */
  function emitLive(st, a, b) {
    const fr = /** @type {Fr[]} */ (st.frames);
    const blob = encodeWav(fr.slice(Math.max(0, a - PAD_FRAMES), Math.min(fr.length, b + 1 + PAD_FRAMES)).map((f) => f.pcm));
    liveQueue.push({ st, seq: st.liveSeq++, blob });
    pumpLive();
  }

  function pumpLive() {
    while (liveInFlight < MAX_LIVE_IN_FLIGHT && liveQueue.length) {
      const job = /** @type {typeof liveQueue[number]} */ (liveQueue.shift());
      if (job.st.done) continue;
      liveInFlight++;
      transcribe(job.blob).then((text) => {
        liveInFlight--;
        const t = text ? text.replace(/\s+/g, ' ').trim() : '';
        if (t && !job.st.done) {
          job.st.liveTexts[job.seq] = t;
          o.onLive({ id: job.st.id, text: job.st.liveTexts.filter(Boolean).join(' '), silenceBefore: job.st.silenceBefore, forced: job.st.forced });
        }
        pumpLive();
      });
    }
  }

  /** @param {Stretch} st */
  function flushLive(st) {
    if (st.lStart >= 0 && st.lSpeech * FRAME_MS >= LIVE_MIN_SPEECH_MS) emitLive(st, st.lStart, st.lLast);
    st.lStart = -1;
    st.lSpeech = 0;
  }

  /** @param {Stretch} st @param {number} idx @param {boolean} speech */
  function liveStep(st, idx, speech) {
    if (speech) {
      if (st.lStart < 0) { st.lStart = idx; st.lSpeech = 0; }
      st.lSpeech++;
      st.lSilence = 0;
      st.lLast = idx;
      if ((idx - st.lStart + 1) * FRAME_MS >= LIVE_MAX_MS) {
        const fr = /** @type {Fr[]} */ (st.frames);
        const cutAt = quietest(fr, Math.max(st.lStart + 1, idx - 49), idx + 1) + 2;
        emitLive(st, st.lStart, Math.min(cutAt - 1, idx));
        st.lStart = Math.min(cutAt, idx);
        st.lSpeech = 0;
        st.lLast = st.lStart;
        for (let i = st.lStart; i <= idx; i++) if (fr[i].speech) { st.lSpeech++; st.lLast = i; }
      }
    } else if (st.lStart >= 0) {
      st.lSilence++;
      if (st.lSilence * FRAME_MS >= LIVE_END_SILENCE_MS && st.lSpeech * FRAME_MS >= LIVE_MIN_SPEECH_MS) {
        emitLive(st, st.lStart, st.lLast);
        st.lStart = -1;
        st.lSpeech = 0;
      }
    }
  }

  // ----- stretches and final passes -----
  /** @type {{ st: Stretch, blob: Blob | null }[]} */
  const finalQueue = [];
  let finalBusy = false;
  /** @type {(() => void)[]} */
  let idleWaiters = [];

  /** @param {Fr[]} frames @param {number} keepTo @param {Stretch} st @param {boolean} enough */
  function queueFinal(st, frames, keepTo, enough) {
    st.frames = /** @type {any} */ (null);
    finalQueue.push({ st, blob: enough ? encodeWav(frames.slice(0, keepTo).map((f) => f.pcm)) : null });
    pumpFinal();
  }

  async function pumpFinal() {
    if (finalBusy) return;
    finalBusy = true;
    while (finalQueue.length) {
      const { st, blob } = /** @type {typeof finalQueue[number]} */ (finalQueue.shift());
      /** @type {FinalText} */
      let res = { id: st.id, text: '', silenceBefore: st.silenceBefore, forced: st.forced, failed: false };
      if (blob) {
        let text = await transcribe(blob);
        if (text === null) {
          await new Promise((r) => setTimeout(r, RETRY_MS));
          text = await transcribe(blob);
        }
        if (text === null) {
          const live = st.liveTexts.filter(Boolean).join(' ');
          res = live ? { ...res, text: live } : { ...res, text: '[…]', failed: true };
        } else {
          res.text = text.replace(/\s+/g, ' ').trim();
        }
      }
      st.done = true;
      o.onFinal(res);
    }
    finalBusy = false;
    const w = idleWaiters;
    idleWaiters = [];
    w.forEach((f) => f());
  }

  function endStretch() {
    const st = S;
    if (!st) return;
    S = null;
    preroll = [];
    flushLive(st);
    const frames = /** @type {Fr[]} */ (st.frames);
    lastSpeechNo = frameNo - (frames.length - 1 - st.last);
    if (st.speech === 0) { st.done = true; return; }
    queueFinal(st, frames, Math.min(frames.length, st.last + 1 + PAD_FRAMES), st.speech * FRAME_MS >= MIN_SPEECH_KEEP_MS);
  }

  /** 30 s: cut at the quietest 100 ms of the last 2 s; the rest starts the next stretch. */
  function cutStretch() {
    const st = /** @type {Stretch} */ (S);
    const frames = /** @type {Fr[]} */ (st.frames);
    const cutAt = quietest(frames, Math.max(0, frames.length - 100), frames.length) + 2;
    const head = frames.slice(0, cutAt);
    const rest = frames.slice(cutAt);
    // flush a live chunk that is still open, up to the cut
    if (st.lStart >= 0 && st.lSpeech * FRAME_MS >= LIVE_MIN_SPEECH_MS) emitLive(st, st.lStart, Math.min(st.lLast, cutAt - 1));
    let last = -1;
    let sp = 0;
    head.forEach((f, i) => { if (f.speech) { sp++; last = i; } });
    const next = newStretch([], true, 0);
    st.frames = head;
    st.last = last;
    st.speech = sp;
    lastSpeechNo = frameNo - rest.length - (head.length - 1 - last);
    queueFinal(st, head, Math.min(head.length, last + 1 + PAD_FRAMES), sp * FRAME_MS >= MIN_SPEECH_KEEP_MS);
    S = next;
    for (const f of rest) ingest(next, f);
  }

  /** @param {Stretch} st @param {Fr} fr */
  function ingest(st, fr) {
    const fs = /** @type {Fr[]} */ (st.frames);
    fs.push(fr);
    const idx = fs.length - 1;
    if (fr.speech) { st.speech++; st.silence = 0; st.last = idx; } else st.silence++;
    liveStep(st, idx, fr.speech);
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
    level += ((speech ? Math.min(1, rms / 0.06) : 0) - level) * 0.18; // ~100 ms smoothing
    /** @type {Fr} */
    const fr = { pcm, rms, speech };
    if (!S) {
      preroll.push(fr);
      if (preroll.length > PAD_FRAMES) preroll.shift();
      if (!speech) return;
      S = newStretch(preroll.slice(0, -1), false, Math.max(0, (frameNo - lastSpeechNo) * FRAME_MS));
      preroll = [];
      // pre-roll frames carry no speech; they only pad the start
      S.frames.forEach((f) => { f.speech = false; });
    }
    ingest(S, fr);
    if (S.silence * FRAME_MS >= STRETCH_END_SILENCE_MS) endStretch();
    else if (S.frames.length * FRAME_MS >= STRETCH_MAX_MS) cutStretch();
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

  /** @param {Blob} blob @returns {Promise<string | null>} */
  async function transcribe(blob) {
    try {
      const r = await fetch('/api/transcribe', { method: 'POST', headers: { 'Content-Type': 'audio/wav' }, body: blob });
      if (!r.ok) return null;
      const j = await r.json();
      return typeof j.text === 'string' ? j.text : null;
    } catch { return null; }
  }

  function report() { if (o.onState) o.onState(paused ? 'paused' : 'listening'); }
  report();
  return {
    pause() {
      if (paused || stopped) return;
      endStretch();
      paused = true;
      level = 0;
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
    /** Smoothed input level 0..1 (read it once per animation frame). */
    level: () => (paused || stopped ? 0 : level),
    /** Stops the microphone; resolves once all final passes were delivered. */
    async stop() {
      if (!stopped) {
        endStretch();
        stopped = true;
        level = 0;
        node.port.onmessage = null;
        try { src.disconnect(); } catch { /* ignore */ }
        stream.getTracks().forEach((t) => t.stop());
        try { await ctx.close(); } catch { /* ignore */ }
      }
      if (finalBusy || finalQueue.length) await new Promise((r) => { idleWaiters.push(() => r(undefined)); });
    },
  };
}
