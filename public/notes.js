// @ts-check
// Note output parsing, placement, paced typing, dim/dismiss, highlight, phone dots (SPEC §3.3, §5.6, §5.7).

export const PHASES = ['exploring', 'clarifying', 'structuring', 'converging', 'deciding'];

/** id -> label (SPEC §4.4) */
export const FRAMEWORKS = {
  'first-principles': 'first principles',
  'five-whys': '5 whys',
  'inversion': 'inversion',
  'pre-mortem': 'pre-mortem',
  'second-order': 'second-order effects',
  'steelman': 'steelman',
  'assumptions': 'assumption audit',
  'reversibility': 'reversible or not',
  'ten-ten-ten': '10/10/10',
  'circle-of-control': 'circle of control',
  'criteria': 'criteria',
  'opportunity-cost': 'opportunity cost',
};

/** @param {string | null | undefined} id */
export function frameworkLabel(id) {
  if (!id || id === '-') return null;
  return Object.prototype.hasOwnProperty.call(FRAMEWORKS, id) ? /** @type {Record<string,string>} */ (FRAMEWORKS)[id] : null;
}

const MAX_NOTE_WORDS = 40;
const NOTE_CPS = 40;

/**
 * @typedef {{ id: string, text: string, paragraph: number, quote: string, framework: string, phase: string,
 *   model: string | null, promptVersion: string | null, createdAt: number, dismissed: boolean }} Note
 */

/**
 * Placement by quote, searching outward from the stored paragraph; fallback clamp (§5.7).
 * @param {{ paragraph: number, quote?: string }} note
 * @param {{ text: string }[]} paras paragraphs, paras[i].n === i + 1
 * @returns {number | null} paragraph number, null when the page is empty
 */
export function placeNote(note, paras) {
  const count = paras.length;
  if (!count) return null;
  const start = Math.min(count, Math.max(1, Math.round(note.paragraph) || 1));
  const q = (note.quote || '').trim();
  if (q) {
    const ql = q.toLowerCase();
    for (const loose of [false, true]) {
      for (let d = 0; d < count; d++) {
        for (const sign of d === 0 ? [1] : [1, -1]) {
          const i = start + sign * d;
          if (i < 1 || i > count) continue;
          const t = paras[i - 1].text;
          if (loose ? t.toLowerCase().includes(ql) : t.includes(q)) return i;
        }
      }
    }
  }
  return start;
}

/**
 * Cap at 40 words; ends with an ellipsis when cut. Text should already be trimStart()ed.
 * @param {string} raw
 */
export function capNote(raw) {
  const re = /\S+/g;
  let m;
  let n = 0;
  let lastEnd = 0;
  while ((m = re.exec(raw))) {
    if (++n > MAX_NOTE_WORDS) return { text: raw.slice(0, lastEnd) + '…', capped: true };
    lastEnd = m.index + m[0].length;
  }
  return { text: raw.trimEnd(), capped: false };
}

const QUOTE_CHARS = /^[\s"'“”‘’„«»`]+|[\s"'“”‘’„«»`]+$/g;
const FENCE = /^`{3,}\s*\w*\s*$/;
const SILENT = /^[`*\s]*silent[\s.!?:;,*`]*$/i;
const MAPLINE = /^[`*\s]*map[\s]*:?[\s*`]*$/i;

/**
 * Streaming parser for the note output format (§5.6).
 */
export class NoteParser {
  /**
   * @param {Set<number>} sentNs paragraph numbers that were sent
   * @param {{ onHeader: (h: { n: number, quote: string, framework: string, phase: string }) => void,
   *   onText: (t: string) => void, onLine: (finalText: string) => void, onInvalid: () => void }} cb
   */
  constructor(sentNs, cb) {
    this.sentNs = sentNs;
    this.cb = cb;
    /** @type {'start' | 'note' | 'marker' | 'map' | 'nomap' | 'invalid'} */
    this.stage = 'start';
    this.buf = '';
    this.raw = '';
    this.emitted = '';
    this.mapRaw = '';
    this.silent = false;
  }

  /** @param {string} s */
  feed(s) {
    if (this.stage === 'invalid' || this.stage === 'nomap') return;
    this.buf += s;
    this.pump(false);
  }

  end() {
    if (this.stage === 'invalid' || this.stage === 'nomap') return;
    this.pump(true);
  }

  /** The collected map text, or null when none was taken. */
  map() {
    if (this.stage !== 'map') return null;
    return this.mapRaw.replace(/\r/g, '').split('\n').filter((l) => !FENCE.test(l.trim())).join('\n').trim();
  }

  /** @param {string} line */
  parseHeader(line) {
    const f = line.split('|').map((x) => x.trim());
    if (f.length < 4) return null;
    const m = /^\[?\s*p?(\d+)\s*\]?$/i.exec(f[0]);
    if (!m) return null;
    const n = parseInt(m[1], 10);
    if (!this.sentNs.has(n)) return null;
    const phase = f[f.length - 1].toLowerCase().replace(/[.\s`*]+$/g, '');
    if (!PHASES.includes(phase)) return null;
    const fwRaw = f[f.length - 2].toLowerCase();
    const framework = Object.prototype.hasOwnProperty.call(FRAMEWORKS, fwRaw) ? fwRaw : '-';
    const quote = f.slice(1, -2).join('|').replace(QUOTE_CHARS, '');
    return { n, quote, framework, phase };
  }

  /** @param {string} piece */
  addNote(piece) {
    this.raw += piece.replace(/\r/g, '');
    const { text } = capNote(this.raw.trimStart());
    if (text.length > this.emitted.length && text.startsWith(this.emitted)) {
      this.cb.onText(text.slice(this.emitted.length));
      this.emitted = text;
    }
  }

  /** @param {boolean} final */
  pump(final) {
    for (;;) {
      if (this.stage === 'map') { this.mapRaw += this.buf; this.buf = ''; return; }
      if (this.stage === 'invalid' || this.stage === 'nomap') return;

      if (this.stage === 'note') {
        const i = this.buf.indexOf('\n');
        const piece = i < 0 ? this.buf : this.buf.slice(0, i);
        this.buf = i < 0 ? '' : this.buf.slice(i + 1);
        if (this.raw.trim() === '' && i >= 0 && piece.trim() === '') continue; // blank line before note
        if (this.raw.trim() === '' && MAPLINE.test(piece.trim())) { // header but no note line
          this.stage = 'invalid';
          this.cb.onInvalid();
          return;
        }
        this.addNote(piece);
        if (i < 0) return; // note line not finished yet
        const finalText = capNote(this.raw.trimStart()).text;
        this.cb.onLine(finalText);
        this.stage = 'marker';
        continue;
      }

      // line-based stages: 'start' and 'marker'
      const i = this.buf.indexOf('\n');
      /** @type {string} */
      let line;
      if (i < 0) {
        if (!final || this.stage === 'start' || !this.buf) return;
        line = this.buf;
        this.buf = '';
      } else {
        line = this.buf.slice(0, i);
        this.buf = this.buf.slice(i + 1);
      }
      const t = line.replace(/\r/g, '').trim();
      if (t === '' || FENCE.test(t)) continue;

      if (this.stage === 'start') {
        if (SILENT.test(t)) { this.silent = true; this.stage = 'marker'; continue; }
        const h = this.parseHeader(t);
        if (!h) { this.stage = 'invalid'; this.cb.onInvalid(); return; }
        this.cb.onHeader(h);
        this.stage = 'note';
        continue;
      }
      // marker
      if (MAPLINE.test(t)) { this.stage = 'map'; continue; }
      this.stage = 'nomap';
      return;
    }
  }
}

/** @param {string} s @param {number} k */
function take(s, k) {
  let i = 0;
  while (k > 0 && i < s.length) {
    const c = s.codePointAt(i) || 0;
    i += c > 0xffff ? 2 : 1;
    k--;
  }
  return [s.slice(0, i), s.slice(i)];
}

/**
 * @param {string} cls @param {string} [tag]
 */
function mk(cls, tag = 'div') {
  const el = document.createElement(tag);
  el.className = cls;
  return el;
}

/**
 * @typedef {{ note: Note, el: HTMLElement, tEl: HTMLElement, lEl: HTMLElement, dot: HTMLElement, buf: string, acc: number,
 *   shown: string, received: string, lineDone: boolean, complete: boolean, n: number | null, session: any, removed: boolean }} View
 */

/**
 * @param {{ editor: ReturnType<typeof import('./editor.js').createEditor>, overlay: HTMLElement, strip: HTMLElement,
 *   getPage: () => { notes: Note[], map?: { text: string, updatedAt: number } },
 *   persist: () => void, newId: () => string, onNoteComplete?: () => void, dotShift?: (n: number) => number }} o
 */
export function createNotes(o) {
  const { editor, overlay, strip } = o;
  /** @type {View[]} */
  let views = [];
  let notesOff = false;
  /** @type {View | null} */
  let stripView = null;
  /** @type {any} */
  let session = null;
  let typing = false;
  let lastT = 0;
  let inLayout = false;
  /** @type {View | null} */
  let hoverView = null;
  const mq = window.matchMedia('(max-width: 899.98px)');

  const stripT = mk('t', 'span');
  const stripL = mk('label', 'span');
  const stripX = /** @type {HTMLButtonElement} */ (mk('x', 'button'));
  stripX.type = 'button';
  stripX.textContent = '×';
  stripX.setAttribute('aria-label', 'dismiss note');
  strip.append(stripT, stripL, stripX);
  strip.hidden = true;

  /** @param {View} v */
  function render(v) {
    v.tEl.textContent = v.shown;
    v.lEl.textContent = v.complete ? (frameworkLabel(v.note.framework) || '') : '';
    v.el.classList.toggle('empty', v.shown === '');
    if (stripView === v) renderStrip();
  }

  function renderStrip() {
    if (!stripView) return;
    stripT.textContent = stripView.shown;
    stripL.textContent = stripView.complete ? (frameworkLabel(stripView.note.framework) || '') : '';
  }

  /** @param {Note} note @param {boolean} streaming */
  function makeView(note, streaming) {
    const el = mk('note');
    const x = /** @type {HTMLButtonElement} */ (mk('x', 'button'));
    x.type = 'button';
    x.textContent = '×';
    x.setAttribute('aria-label', 'dismiss note');
    const tEl = mk('t', 'span');
    const lEl = mk('label', 'span');
    el.append(x, tEl, lEl);
    const dot = /** @type {HTMLButtonElement} */ (mk('dot', 'button'));
    dot.type = 'button';
    dot.setAttribute('aria-label', 'show note');
    overlay.append(el, dot);
    /** @type {View} */
    const v = {
      note, el, tEl, lEl, dot, buf: '', acc: 0,
      shown: streaming ? '' : note.text, received: streaming ? '' : note.text,
      lineDone: !streaming, complete: !streaming, n: null, session: null, removed: false,
    };
    x.addEventListener('click', (e) => { e.stopPropagation(); dismiss(v); });
    el.addEventListener('mouseenter', () => hover(v));
    el.addEventListener('mouseleave', () => unhover(v));
    dot.addEventListener('click', () => openStrip(v));
    for (const b of [el, dot]) b.addEventListener('mousedown', (e) => e.preventDefault());
    return v;
  }

  /** @param {View} v */
  function hover(v) {
    if (v.n == null) return;
    hoverView = v;
    editor.setHighlight(v.n, v.note.quote);
  }
  /** @param {View} v */
  function unhover(v) {
    if (hoverView === v) { hoverView = null; editor.setHighlight(null); }
  }

  /** @param {View} v */
  function openStrip(v) {
    if (stripView && stripView !== v) unhover(stripView);
    stripView = v;
    strip.hidden = false;
    document.body.classList.add('strip-open');
    renderStrip();
    hover(v);
  }
  function closeStrip() {
    if (!stripView) return;
    const v = stripView;
    stripView = null;
    unhover(v);
    strip.hidden = true;
    document.body.classList.remove('strip-open');
  }
  stripX.addEventListener('click', () => { if (stripView) dismiss(stripView); });
  strip.addEventListener('mousedown', (e) => e.preventDefault());
  document.addEventListener('pointerdown', (e) => {
    if (!stripView) return;
    const t = e.target;
    if (t instanceof Element && (strip.contains(t) || t.closest('.dot'))) return;
    closeStrip();
  });

  /** @param {View} v @param {number} ms */
  function removeView(v, ms) {
    if (v.removed) return;
    v.removed = true;
    views = views.filter((x) => x !== v);
    unhover(v);
    if (stripView === v) closeStrip();
    v.el.style.setProperty('--fade', ms + 'ms');
    v.dot.style.setProperty('--fade', ms + 'ms');
    v.el.classList.add('gone');
    v.dot.classList.add('gone');
    setTimeout(() => { v.el.remove(); v.dot.remove(); }, ms + 50);
    layout();
  }

  /** @param {View} v */
  function dismiss(v) {
    if (v.note.dismissed || v.removed) return;
    v.note.dismissed = true;
    const s = v.session;
    if (s && !v.lineDone && !s.cancelled) {
      s.dismissed = true;
      const t = capNote(v.received.trimStart()).text;
      if (t) {
        v.note.text = t;
        o.getPage().notes.push(v.note);
        s.noteSaved = true;
        o.persist();
      }
      s.abort();
    } else {
      o.persist();
    }
    removeView(v, 300);
  }

  function layout() {
    if (inLayout) return;
    inLayout = true;
    try {
      const paras = editor.paragraphs();
      const narrow = mq.matches;
      overlay.classList.toggle('narrow', narrow);
      overlay.classList.toggle('wide', !narrow);
      /** @type {View[]} */
      const live = [];
      for (const v of views) {
        v.n = placeNote(v.note, paras);
        const gone = v.n == null;
        v.el.hidden = gone;
        v.dot.hidden = gone;
        if (!gone) live.push(v);
      }
      live.forEach((v, i) => {
        const old = i < live.length - 3;
        v.el.classList.toggle('old', old);
        v.dot.classList.toggle('old', old);
      });
      if (stripView && stripView.n == null) closeStrip();
      if (!live.length) return;
      if (narrow) {
        /** @type {Map<number, number>} */
        const seen = new Map();
        for (const v of live) {
          const n = /** @type {number} */ (v.n);
          const m = editor.metrics(n);
          if (!m) continue;
          const k = seen.get(n) || 0;
          seen.set(n, k + 1);
          const shift = o.dotShift ? o.dotShift(n) : 0;
          let left = m.endX + 8 + shift + k * 15;
          let top = m.endY + m.endH / 2 - 4.5;
          if (left > m.width + 10) { // no room to the right: keep the voice dot's spot clear, drop below it
            left = Math.min(m.endX + 8 + k * 15, m.width + 10);
            if (shift) top += 26;
          }
          v.dot.style.left = left + 'px';
          v.dot.style.top = top + 'px';
        }
      } else {
        const ow = overlay.getBoundingClientRect();
        const avail = window.innerWidth - ow.right - 24 - 24;
        overlay.style.setProperty('--note-w', Math.max(120, Math.min(260, avail)) + 'px');
        const items = live.map((v, i) => ({ v, i, top: editor.top(/** @type {number} */ (v.n)) || 0 }));
        items.sort((a, b) => a.top - b.top || a.i - b.i);
        let bottom = -Infinity;
        for (const it of items) {
          const y = Math.max(it.top + 3, bottom + 12);
          it.v.el.style.top = y + 'px';
          bottom = y + it.v.el.offsetHeight;
        }
      }
    } finally {
      inLayout = false;
    }
  }

  function ensureTyping() {
    if (typing) return;
    typing = true;
    lastT = performance.now();
    requestAnimationFrame(pump);
  }

  /** @param {number} t */
  function pump(t) {
    const dt = Math.min(0.1, (t - lastT) / 1000);
    lastT = t;
    let busy = false;
    for (const v of views) {
      if (v.complete) continue;
      if (v.buf) {
        v.acc += dt * NOTE_CPS;
        const k = Math.floor(v.acc);
        if (k > 0) {
          v.acc -= k;
          const [chunk, rest] = take(v.buf, k);
          v.buf = rest;
          v.shown += chunk;
          render(v);
        }
      } else {
        v.acc = 0;
      }
      if (!v.buf && v.lineDone) { v.complete = true; render(v); } else busy = true;
    }
    layout();
    if (busy) requestAnimationFrame(pump); else typing = false;
  }

  function cancelSession() {
    const s = session;
    session = null;
    if (!s) return;
    s.cancelled = true;
    if (s.view && !s.view.lineDone && !s.view.removed) removeView(s.view, 1200);
  }

  /**
   * @param {{ sentNs: Set<number>, abort: () => void }} opts
   */
  function startSession(opts) {
    cancelSession();
    const page = o.getPage();
    const s = { cancelled: false, dismissed: false, invalid: false, noteSaved: false, view: /** @type {View | null} */ (null),
      abort: opts.abort, parser: /** @type {NoteParser | null} */ (null) };
    session = s;
    s.parser = new NoteParser(opts.sentNs, {
      onHeader(h) {
        /** @type {Note} */
        const note = {
          id: o.newId(), text: '', paragraph: h.n, quote: h.quote, framework: h.framework, phase: h.phase,
          model: null, promptVersion: null, createdAt: Date.now(), dismissed: false,
        };
        const v = makeView(note, true);
        v.session = s;
        s.view = v;
        views.push(v);
        layout();
        ensureTyping();
      },
      onText(t) {
        const v = s.view;
        if (!v || v.removed || s.dismissed) return;
        v.buf += t;
        v.received += t;
        ensureTyping();
      },
      onLine(text) {
        const v = s.view;
        if (!v || v.note.dismissed || s.cancelled) return;
        v.lineDone = true;
        v.received = text;
        v.note.text = text;
        page.notes.push(v.note);
        s.noteSaved = true;
        o.persist();
        if (o.onNoteComplete) o.onNoteComplete();
        ensureTyping();
      },
      onInvalid() {
        s.invalid = true;
        console.debug('[notes] invalid header, request aborted');
        s.abort();
      },
    });
    return {
      /** The note whose line finished (saved to the page), if any. */
      savedNote() { return s.noteSaved && s.view ? s.view.note : null; },
      /** @param {string} delta */
      feed(delta) {
        if (s.cancelled || s.invalid || s.dismissed) return;
        /** @type {NoteParser} */ (s.parser).feed(delta);
      },
      /**
       * @param {{ complete: boolean, model: string | null, promptVersion: string | null }} res
       * @returns {{ noteFinished: boolean }}
       */
      end(res) {
        if (s.cancelled) return { noteFinished: s.noteSaved };
        const parser = /** @type {NoteParser} */ (s.parser);
        if (!s.invalid && !s.dismissed) parser.end();
        const v = s.view;
        let changed = false;
        if (s.noteSaved && v) {
          if (res.model) { v.note.model = res.model; changed = true; }
          if (res.promptVersion) { v.note.promptVersion = res.promptVersion; changed = true; }
        }
        if (v && !v.lineDone && !v.note.dismissed && !v.removed) removeView(v, 1200);
        if (!s.invalid && !s.dismissed && res.complete) {
          const m = parser.map();
          if (m && m.length <= 2000 && m.startsWith('question:')) {
            page.map = { text: m, updatedAt: Date.now() };
            changed = true;
          }
        }
        if (changed) o.persist();
        if (session === s) session = null;
        return { noteFinished: s.noteSaved };
      },
    };
  }

  /** @param {{ notes: Note[] }} page */
  function load(page) {
    cancelSession();
    closeStrip();
    hoverView = null;
    for (const v of views) { v.el.remove(); v.dot.remove(); }
    views = [];
    for (const n of page.notes) {
      if (n.dismissed || !n.text) continue;
      const v = makeView(n, false);
      views.push(v);
      render(v);
    }
    layout();
  }

  mq.addEventListener('change', layout);

  return {
    load,
    layout,
    startSession,
    cancelSession,
    closeStrip,
    stripOpen: () => stripView !== null,
    /** Esc: dismiss the most recent visible note. */
    dismissLatest() {
      if (notesOff) return false;
      for (let i = views.length - 1; i >= 0; i--) {
        const v = views[i];
        if (!v.removed && v.n != null && !v.note.dismissed) { dismiss(v); return true; }
      }
      return false;
    },
    toggleHidden() {
      notesOff = !notesOff;
      overlay.classList.toggle('off', notesOff);
      if (notesOff) closeStrip();
    },
  };
}
