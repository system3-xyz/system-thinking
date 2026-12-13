// @ts-check
// Textarea + mirror layer, paragraphs, word count, pause detection (SPEC §2, §6).

const segmenter = typeof Intl !== 'undefined' && 'Segmenter' in Intl
  ? new Intl.Segmenter(undefined, { granularity: 'word' })
  : null;

/** @param {string} text */
export function countWords(text) {
  if (!text) return 0;
  if (segmenter) {
    let n = 0;
    for (const s of segmenter.segment(text)) if (s.isWordLike) n++;
    return n;
  }
  return (text.match(/\S+/g) || []).length;
}

/**
 * Paragraph = non-empty line, numbered from 1 among non-empty lines.
 * @param {string} text
 * @returns {{ n: number, text: string, line: number }[]}
 */
export function paragraphsOf(text) {
  /** @type {{ n: number, text: string, line: number }[]} */
  const out = [];
  let n = 0;
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].replace(/\r$/, '');
    if (t.trim() !== '') out.push({ n: ++n, text: t, line: i });
  }
  return out;
}

/**
 * @param {string} s
 * @param {string} q
 */
function indexOfQuote(s, q) {
  if (!q) return -1;
  const i = s.indexOf(q);
  if (i >= 0) return i;
  return s.toLowerCase().indexOf(q.toLowerCase());
}

/**
 * @param {{ field: HTMLElement, textarea: HTMLTextAreaElement, mirror: HTMLElement, pauseMs: number,
 *   onInput?: () => void, onPause?: () => void, onLayout?: () => void }} o
 */
export function createEditor(o) {
  const { field, textarea: ta, mirror } = o;
  let raf = 0;
  let pauseTimer = 0;
  /** @type {string | null} */
  let cacheText = null;
  /** @type {{ n: number, text: string, line: number }[]} */
  let cacheParas = [];
  let cacheWords = 0;
  /** @type {{ n: number, quote: string } | null} */
  let hl = null;
  let caretPending = false;
  /** @type {string[]} */
  let keys = [];
  /** @type {Map<string, number>} */
  const wcCache = new Map();

  function sync() {
    if (cacheText === ta.value) return;
    cacheText = ta.value;
    cacheParas = paragraphsOf(cacheText);
    if (wcCache.size > 5000) wcCache.clear();
    let total = 0;
    for (const p of cacheParas) {
      let c = wcCache.get(p.text);
      if (c === undefined) { c = countWords(p.text); wcCache.set(p.text, c); }
      total += c;
    }
    cacheWords = total;
  }

  /** @param {string[]} lines */
  function syncMirror(lines) {
    while (mirror.childElementCount > lines.length) /** @type {Element} */ (mirror.lastElementChild).remove();
    while (mirror.childElementCount < lines.length) mirror.appendChild(document.createElement('div'));
    keys.length = lines.length;
    const hlPara = hl ? cacheParas[hl.n - 1] : null;
    const hlLine = hlPara ? hlPara.line : -1;
    for (let i = 0; i < lines.length; i++) {
      const el = mirror.children[i];
      const t = lines[i];
      const useHl = hl !== null && i === hlLine;
      const key = useHl && hl ? '\u0001' + hl.quote + '\u0002' + t : t;
      if (keys[i] === key) continue;
      keys[i] = key;
      const at = useHl && hl ? indexOfQuote(t, hl.quote) : -1;
      if (at >= 0 && hl) {
        const len = hl.quote.length;
        const mark = document.createElement('mark');
        mark.textContent = t.slice(at, at + len);
        el.replaceChildren(t.slice(0, at), mark, t.slice(at + len));
      } else {
        el.textContent = t === '' ? '​' : t;
      }
    }
  }

  /** Viewport rect of the caret line, measured in the mirror. */
  function caretRect() {
    const pos = ta.selectionStart;
    const before = ta.value.slice(0, pos);
    const line = before.split('\n').length - 1;
    const col = pos - (before.lastIndexOf('\n') + 1);
    const el = mirror.children[line];
    if (!el) return null;
    const tn = el.firstChild;
    if (el.childNodes.length === 1 && tn && tn.nodeType === 3) {
      const r = document.createRange();
      const t = /** @type {Text} */ (tn);
      const off = t.data === '\u200b' ? 0 : Math.min(col, t.data.length);
      r.setStart(t, off);
      r.collapse(true);
      const rects = r.getClientRects();
      if (rects.length) return rects[rects.length - 1];
      // collapsed range at line end can be empty: measure the last char instead
      if (off > 0) { r.setStart(t, off - 1); r.setEnd(t, off); const rr = r.getClientRects(); if (rr.length) return rr[rr.length - 1]; }
    }
    return el.getBoundingClientRect();
  }

  /** After typing: scroll only if the caret line is outside the visible viewport. */
  function keepCaretVisible() {
    if (document.activeElement !== ta) return;
    const r = caretRect();
    if (!r) return;
    const vv = window.visualViewport;
    const top = vv ? vv.offsetTop : 0;
    const bottom = top + (vv ? vv.height : window.innerHeight);
    const lh = r.height || 32;
    if (r.bottom > bottom - 4) window.scrollBy(0, r.bottom - bottom + lh);
    else if (r.top < top) window.scrollBy(0, r.top - top - lh);
  }

  function render() {
    raf = 0;
    if (field.offsetWidth === 0) return; // hidden (list view)
    sync();
    const y = window.scrollY;
    syncMirror(ta.value.split('\n'));
    ta.style.height = 'auto';
    ta.style.height = ta.scrollHeight + 'px';
    if (window.scrollY !== y) window.scrollTo(0, y);
    if (caretPending) { caretPending = false; keepCaretVisible(); }
    if (o.onLayout) o.onLayout();
  }

  function schedule() {
    if (!raf) raf = requestAnimationFrame(render);
  }

  function flush() {
    if (raf) { cancelAnimationFrame(raf); render(); }
  }

  function resetPause() {
    clearTimeout(pauseTimer);
    pauseTimer = window.setTimeout(() => { if (o.onPause) o.onPause(); }, o.pauseMs);
  }

  ta.addEventListener('input', () => {
    caretPending = true;
    schedule();
    resetPause();
    if (o.onInput) o.onInput();
  });
  window.addEventListener('resize', schedule);
  if (window.visualViewport) window.visualViewport.addEventListener('resize', schedule);
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(schedule);

  return {
    value: () => ta.value,
    /** @param {string} text */
    setValue(text) {
      clearTimeout(pauseTimer);
      ta.value = text;
      ta.setSelectionRange(text.length, text.length);
      keys = [];
      mirror.replaceChildren();
      hl = null;
      schedule();
    },
    /** @param {boolean} [end] */
    focus(end) {
      ta.focus({ preventScroll: true });
      if (end) ta.setSelectionRange(ta.value.length, ta.value.length);
    },
    cancelPause() { clearTimeout(pauseTimer); },
    /** Append text at the very end (voice). Keeps the selection; counts as input. Returns the start offset. @param {string} s */
    appendText(s) {
      const a = ta.selectionStart;
      const b = ta.selectionEnd;
      const wasEnd = a === ta.value.length && a === b;
      const start = ta.value.length;
      ta.value += s;
      if (wasEnd) ta.setSelectionRange(ta.value.length, ta.value.length); else ta.setSelectionRange(a, b);
      schedule();
      resetPause();
      if (o.onInput) o.onInput();
      return start;
    },
    caretAtEnd() { return ta.selectionStart === ta.value.length && ta.selectionEnd === ta.value.length; },
    /** Where the end of the text is (relative to the field), for the voice dot. */
    endOfText() {
      flush();
      const last = /** @type {HTMLElement | null} */ (mirror.lastElementChild);
      if (!last) return { x: 0, y: 0, h: 32 };
      const lineText = ta.value.slice(ta.value.lastIndexOf('\n') + 1);
      if (lineText === '') return { x: 0, y: last.offsetTop, h: 32 };
      const fr = field.getBoundingClientRect();
      const r = document.createRange();
      r.selectNodeContents(last);
      const rects = r.getClientRects();
      const l = rects[rects.length - 1];
      return l ? { x: l.right - fr.left, y: l.top - fr.top, h: l.height } : { x: 0, y: last.offsetTop, h: 32 };
    },
    /** Rects (relative to the field) covering text offsets [start, end), measured in the mirror. @param {number} start @param {number} end */
    rectsFor(start, end) {
      flush();
      /** @type {{ x: number, y: number, w: number, h: number }[]} */
      const out = [];
      const fr = field.getBoundingClientRect();
      const lines = ta.value.split('\n');
      let idx = 0;
      for (let i = 0; i < lines.length; i++) {
        const ls = idx;
        const le = idx + lines[i].length;
        idx = le + 1;
        if (le < start) continue;
        if (ls > end) break;
        const a = Math.max(start, ls) - ls;
        const b = Math.min(end, le) - ls;
        if (b <= a) continue;
        const el = mirror.children[i];
        const tn = el && el.firstChild;
        if (!tn || el.childNodes.length !== 1 || tn.nodeType !== 3) continue;
        const r = document.createRange();
        r.setStart(tn, a);
        r.setEnd(tn, b);
        for (const rc of r.getClientRects()) out.push({ x: rc.left - fr.left, y: rc.top - fr.top, w: rc.width, h: rc.height });
      }
      return out;
    },
    paragraphs() { sync(); return cacheParas; },
    words() { sync(); return cacheWords; },
    schedule,
    flush,
    /** Top (px, relative to field) of paragraph n. */
    /** @param {number} n */
    top(n) {
      flush(); sync();
      const p = cacheParas[n - 1];
      const el = p ? /** @type {HTMLElement | undefined} */ (mirror.children[p.line]) : undefined;
      return el ? el.offsetTop : null;
    },
    /** End-of-paragraph geometry for phone dots. @param {number} n */
    metrics(n) {
      flush(); sync();
      const p = cacheParas[n - 1];
      const el = p ? /** @type {HTMLElement | undefined} */ (mirror.children[p.line]) : undefined;
      if (!el) return null;
      const fr = field.getBoundingClientRect();
      const r = document.createRange();
      r.selectNodeContents(el);
      const rects = r.getClientRects();
      const last = rects[rects.length - 1];
      return {
        top: el.offsetTop,
        width: fr.width,
        endX: last ? last.right - fr.left : 0,
        endY: last ? last.top - fr.top : el.offsetTop,
        endH: last ? last.height : 32,
      };
    },
    /** @param {number | null} n @param {string} [quote] */
    setHighlight(n, quote) {
      const next = n && quote ? { n, quote } : null;
      if (!next && !hl) return;
      hl = next;
      schedule();
    },
    /** Scroll so the end of the text is visible. */
    scrollToEnd() {
      flush(); sync();
      const last = cacheParas[cacheParas.length - 1];
      if (!last) return;
      const m = this.metrics(last.n);
      if (!m) return;
      const y = field.getBoundingClientRect().top + window.scrollY + m.endY;
      if (y < window.scrollY || y > window.scrollY + window.innerHeight * 0.7) {
        window.scrollTo(0, Math.max(0, y - window.innerHeight * 0.5));
      }
    },
  };
}
