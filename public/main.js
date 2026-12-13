// @ts-check
// Wiring: page lifecycle, corner + menu, past pages, note trigger, decision record request.
import { createEditor, countWords } from './editor.js';
import { createNotes, placeNote } from './notes.js';
import { createRecord } from './record.js';
import { streamChat } from './llm.js';
import * as store from './store.js';
import { startVoice, smoothJoin } from './voice.js';

const PAUSE_MS = 4000;
const MIN_NEW_WORDS = 45;
const MIN_NEW_WORDS_VOICE = 40;
const VOICE_NEW_PARA_SILENCE_MS = 8000;
const VOICE_MAX_PARA_WORDS = 150;
// long pages (§5.4)
const LONG_PAGE_WORDS = 8000;
const HEAD_WORDS = 1000;
const TAIL_WORDS = 6000;
const MAX_CHARS = 110000;
const RETRY_AFTER_FAIL_MS = 20000;
const SAVE_MS = 500;
const CORNER_FADE_MS = 3000;

/** @param {string} id */
const $ = (id) => /** @type {HTMLElement} */ (document.getElementById(id));

const textarea = /** @type {HTMLTextAreaElement} */ ($('text'));
const corner = $('corner');
const menu = $('menu');
const countBtn = $('count');
const viewEl = $('view');
const listEl = $('list');

/** @type {import('./store.js').Page} */
let page = store.newPage();
let stored = false;
/** @type {'page' | 'list'} */
let view = 'page';
let menuOpen = false;
let saveTimer = 0;
let cornerTimer = 0;
let lastWords = -1;
let pageScroll = 0;

/**
 * @typedef {{ wordsAtLastRequest: number, wordsAtLastNote: number, lastSent: Map<string, number>,
 *   inFlight: AbortController | null, retryAt: number }} Trigger
 */
/** @type {Trigger} */
let trigger = { wordsAtLastRequest: 0, wordsAtLastNote: 0, lastSent: new Map(), inFlight: null, retryAt: 0 };
/** @type {AbortController | null} */
let recordAbort = null;
/** Set when the server answers 503 (no key): no more note requests until reload. */
let noteAiOff = false;
let recordAiOff = false;

// ---------- editor, notes, record ----------

const editor = createEditor({
  field: $('field'),
  textarea,
  mirror: $('mirror'),
  pauseMs: PAUSE_MS,
  onInput: () => { clearTimeout(saveTimer); saveTimer = window.setTimeout(persist, SAVE_MS); },
  onPause: () => onPause(),
  onLayout: () => { notes.layout(); updateCorner(); placeVoiceDot(); },
});

const notes = createNotes({
  editor,
  overlay: $('overlay'),
  strip: $('strip'),
  getPage: () => page,
  persist: () => { persist(); },
  dotShift: (n) => (voice && n === editor.paragraphs().length ? 34 : 0),
  newId: store.newId,
  onNoteComplete: () => { trigger.wordsAtLastNote = editor.words(); },
});

const record = createRecord({
  container: $('record'),
  onRemove: removeRecord,
  onRetry: () => runRecord(),
});

// ---------- persistence ----------

async function persist() {
  clearTimeout(saveTimer);
  const text = editor.value();
  if (text !== page.text) { page.text = text; page.updatedAt = Date.now(); }
  if (!stored && text.trim() === '') return;
  stored = true;
  await store.putPage(page);
}

// ---------- page lifecycle ----------

/** @param {Map<string, number>} m @param {string[]} texts */
function multiset(texts, m = new Map()) {
  for (const t of texts) m.set(t, (m.get(t) || 0) + 1);
  return m;
}

function cancelWork() {
  leaveVoice();
  editor.cancelPause();
  clearTimeout(saveTimer);
  if (trigger.inFlight) trigger.inFlight.abort();
  notes.cancelSession();
  if (recordAbort) { recordAbort.abort(); recordAbort = null; }
}

/** @param {import('./store.js').Page} p @param {boolean} isStored */
function openPage(p, isStored) {
  cancelWork();
  page = p;
  stored = isStored;
  store.setLastId(p.id);
  editor.setValue(p.text);
  editor.flush();
  const words = editor.words();
  trigger = {
    wordsAtLastRequest: words,
    wordsAtLastNote: words,
    lastSent: multiset(editor.paragraphs().map((x) => x.text)),
    inFlight: null,
    retryAt: 0,
  };
  notes.load(p);
  record.load(p.decisionRecord);
  lastWords = -1;
  updateCorner();
  textarea.focus({ preventScroll: true });
  textarea.setSelectionRange(p.text.length, p.text.length);
  editor.scrollToEnd();
}

async function newPageAction() {
  closeMenu();
  leaveVoice();
  if (editor.value().trim() === '' && !stored) { showPage(); return; }
  await persist();
  openPage(store.newPage(), false);
  showPage();
  window.scrollTo(0, 0);
}

/** @param {string} id */
async function openById(id) {
  if (id === page.id) { showPage(); return; }
  await persist();
  const p = await store.getPage(id);
  if (!p) return;
  openPage(p, true);
  showPage();
}

/** @param {string} id */
async function deleteById(id) {
  deletedIds.add(id);
  if (id === page.id) {
    cancelWork();
    await store.deletePage(id);
    openPage(store.newPage(), false);
  } else {
    await store.deletePage(id);
  }
  await showList();
}

// ---------- past pages view ----------

async function showList() {
  closeMenu();
  leaveVoice();
  if (view === 'page') pageScroll = window.scrollY;
  await persist();
  const pages = (await store.listPages())
    .filter((p) => p.text.trim() !== '')
    .sort((a, b) => b.updatedAt - a.updatedAt);
  listEl.replaceChildren();
  if (!pages.length) {
    const e = document.createElement('div');
    e.className = 'list-empty';
    e.textContent = 'no past pages';
    listEl.append(e);
  }
  for (const p of pages) {
    const row = document.createElement('div');
    row.className = 'row';
    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'open';
    open.textContent = store.titleOf(p);
    open.addEventListener('click', () => openById(p.id));
    const date = document.createElement('span');
    date.className = 'date';
    date.textContent = store.ymd(p.updatedAt);
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'del';
    del.textContent = 'delete';
    /** @type {number} */
    let t = 0;
    del.addEventListener('click', () => {
      if (del.classList.contains('sure')) { clearTimeout(t); deleteById(p.id); return; }
      del.classList.add('sure');
      del.textContent = 'delete?';
      t = window.setTimeout(() => { del.classList.remove('sure'); del.textContent = 'delete'; }, 4000);
    });
    row.append(open, date, del);
    listEl.append(row);
  }
  view = 'list';
  viewEl.hidden = true;
  listEl.hidden = false;
  textarea.blur();
  window.scrollTo(0, 0);
  updateCorner();
}

function showPage() {
  closeMenu();
  view = 'page';
  listEl.hidden = true;
  viewEl.hidden = false;
  editor.schedule();
  editor.flush();
  window.scrollTo(0, pageScroll);
  textarea.focus({ preventScroll: true });
  updateCorner();
}

// ---------- corner + menu ----------

function updateCorner() {
  const words = view === 'page' ? editor.words() : countWords(page.text);
  if (words !== lastWords) {
    lastWords = words;
    countBtn.textContent = String(words);
    for (const b of /** @type {NodeListOf<HTMLElement>} */ (menu.querySelectorAll('[data-act="record"], [data-act="download"]'))) {
      b.hidden = words === 0;
    }
  }
  corner.classList.toggle('has-words', words > 0);
}

function revealCorner() {
  corner.classList.add('show');
  clearTimeout(cornerTimer);
  cornerTimer = window.setTimeout(() => { if (!menuOpen) corner.classList.remove('show'); }, CORNER_FADE_MS);
}

function openMenu() {
  menuOpen = true;
  menu.hidden = false;
  corner.classList.add('menu-open');
}
function closeMenu() {
  if (!menuOpen) return;
  menuOpen = false;
  menu.hidden = true;
  corner.classList.remove('menu-open');
  revealCorner();
}
function toggleMenu() { if (menuOpen) closeMenu(); else openMenu(); }

countBtn.addEventListener('click', toggleMenu);
for (const b of [corner]) b.addEventListener('mousedown', (e) => e.preventDefault());
menu.addEventListener('click', async (e) => {
  const t = e.target instanceof Element ? e.target.closest('button') : null;
  if (!t) return;
  const act = t.dataset.act;
  closeMenu();
  if (act === 'record') { if (view !== 'page') showPage(); runRecord(); }
  else if (act === 'past') await showList();
  else if (act === 'new') await newPageAction();
  else if (act === 'voice') { if (voice) leaveVoice(); else await enterVoice(); }
  else if (act === 'download') { await persist(); store.downloadPage(page); }
});
document.addEventListener('pointerdown', (e) => {
  if (menuOpen && e.target instanceof Node && !corner.contains(e.target)) closeMenu();
});
window.addEventListener('pointermove', revealCorner, { passive: true });
window.addEventListener('pointerdown', revealCorner, { passive: true });

// ---------- voice mode (§10) ----------

/**
 * @typedef {{ handle: Awaited<ReturnType<typeof startVoice>>, pg: import('./store.js').Page, newPara: boolean,
 *   paraWords: number, chain: Promise<void>, active: boolean,
 *   live: Map<number, { text: string, silenceBefore: number, forced: boolean }> }} VoiceSession
 */
/** @type {VoiceSession | null} */
let voice = null;
/** Ids of pages deleted this session: late voice chunks for them are dropped. @type {Set<string>} */
const deletedIds = new Set();
const voiceBtn = /** @type {HTMLElement} */ (menu.querySelector('[data-act="voice"]'));
voiceBtn.hidden = !(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
const vdot = document.createElement('button');
vdot.type = 'button';
vdot.className = 'vdot';
vdot.setAttribute('aria-label', 'pause or resume listening');
vdot.hidden = true;
$('overlay').append(vdot);
vdot.addEventListener('mousedown', (e) => e.preventDefault());
vdot.addEventListener('click', () => {
  if (!voice) return;
  if (voice.handle.isPaused()) voice.handle.resume(); else voice.handle.pause();
});
/** @type {number} */
let noticeTimer = 0;

function showNotice(text) {
  const n = $('notice');
  n.textContent = text;
  n.hidden = false;
  clearTimeout(noticeTimer);
  noticeTimer = window.setTimeout(() => { n.hidden = true; }, 4000);
}

function updateCaretClass() {
  document.body.classList.toggle('caret-hidden', !!voice && editor.caretAtEnd());
}
document.addEventListener('selectionchange', updateCaretClass);

function placeVoiceDot() {
  if (!voice || vdot.hidden) return;
  const p = editor.endOfText();
  const w = $('field').offsetWidth;
  vdot.style.left = Math.min(p.x + 8, w + 6) + 'px';
  vdot.style.top = (p.y + p.h / 2 - 5) + 'px';
}

async function enterVoice() {
  if (voice) return;
  if (view !== 'page') showPage();
  const pg = page;
  /** @type {VoiceSession} */
  const sess = { handle: /** @type {any} */ (null), pg, newPara: true, paraWords: 0, chain: Promise.resolve(), active: true, live: new Map() };
  try {
    sess.handle = await startVoice({
      onLive: (c) => { sess.live.set(c.id, c); showLive(sess); },
      onFinal: (c) => applyFinal(sess, c),
      onState: (st) => {
        if (voice !== sess) return;
        vdot.classList.toggle('listening', st === 'listening');
        vdot.classList.toggle('paused', st === 'paused');
        if (st === 'paused') { vdot.style.transform = ''; vdot.style.opacity = ''; }
      },
    });
  } catch {
    showNotice('microphone not available');
    return;
  }
  if (page.id !== pg.id || voice) { sess.handle.stop(); return; }
  voice = sess;
  voiceBtn.textContent = 'write';
  notes.layout();
  vdot.hidden = false;
  vdot.classList.remove('transcribing', 'paused'); // left over from the previous session
  vdot.classList.add('listening');
  startLevelLoop();
  document.body.classList.add('voice');
  updateCaretClass();
  placeVoiceDot();
}

/** Leave voice mode: the microphone stops; chunks in flight are still finished and appended. */
function leaveVoice() {
  const sess = voice;
  if (!sess) return;
  voice = null;
  voiceBtn.textContent = 'speak';
  notes.layout();
  vdot.hidden = true;
  document.body.classList.remove('voice', 'caret-hidden');
  vdot.style.transform = '';
  vdot.style.opacity = '';
  sess.handle.stop();
}

/** Dot size follows the input level: a CSS transform, written at most once per animation frame, no layout. */
let levelRaf = 0;
function startLevelLoop() {
  if (levelRaf) return;
  const tick = () => {
    levelRaf = 0;
    const sess = voice;
    if (!sess) return;
    if (!sess.handle.isPaused()) {
      const lv = sess.handle.level();
      vdot.style.transform = `scale(${(1 + 0.8 * Math.min(1, lv)).toFixed(3)})`;
      vdot.style.opacity = (0.4 + 0.4 * Math.min(1, lv)).toFixed(3);
    }
    levelRaf = requestAnimationFrame(tick);
  };
  levelRaf = requestAnimationFrame(tick);
}

/** Does text from a stretch start a new paragraph? (§10.1) */
function startsParagraph(sess, c) {
  if (sess.newPara) return true;
  if (c.forced) return false;
  return c.silenceBefore >= VOICE_NEW_PARA_SILENCE_MS || sess.paraWords >= VOICE_MAX_PARA_WORDS;
}

/** Grey preview of the stretches still waiting for their final text. */
function showLive(sess) {
  if (sess.pg.id !== page.id) return;
  const items = [...sess.live.values()].filter((c) => c.text);
  if (!items.length) { editor.setLive(null); return; }
  const newLine = startsParagraph(sess, items[0]);
  const follow = $('field').getBoundingClientRect().bottom < window.innerHeight * 1.2;
  editor.setLive(items.map((c) => c.text).join(' '), newLine);
  editor.flush();
  if (follow) editor.scrollToEnd();
}

/** @param {VoiceSession} sess @param {{ id: number, text: string, silenceBefore: number, forced: boolean, failed: boolean }} c */
function applyFinal(sess, c) {
  sess.live.delete(c.id);
  sess.chain = sess.chain.then(() => {
    if (sess.pg.id === page.id) { appendLive(sess, c); showLive(sess); } else return appendStored(sess, c);
  });
}

/**
 * Joins final text to the page: new paragraph after a long pause or a long paragraph, else a space, with the
 * casing/full-stop smoothing of voice.js. Returns what to append and how many trailing characters to drop first.
 * @returns {{ add: string, drop: number, text: string }}
 */
function joinChunk(sess, current, c) {
  if (!c.text) return { add: '', drop: 0, text: '' };
  const startNew = startsParagraph(sess, c);
  sess.newPara = false;
  const w = countWords(c.text);
  sess.paraWords = startNew ? w : sess.paraWords + w;
  if (current === '') return { add: c.text, drop: 0, text: c.text };
  if (startNew) return { add: (current.endsWith('\n') ? '' : '\n') + c.text, drop: 0, text: c.text };
  const line = current.slice(current.lastIndexOf('\n') + 1);
  if (line.trim() === '') return { add: c.text, drop: 0, text: c.text };
  const tw = current.length - current.trimEnd().length;
  const r = smoothJoin(line, c.text);
  if (r.dropDot) return { add: ' ' + r.text, drop: tw + 1, text: r.text };
  return { add: (tw ? '' : ' ') + r.text, drop: 0, text: r.text };
}

/** @param {VoiceSession} sess @param {{ text: string, silenceBefore: number, forced: boolean }} c */
function appendLive(sess, c) {
  const { add, drop, text } = joinChunk(sess, editor.value(), c);
  // follow the end only if it (or the live text) was on screen; don't pull a reader back down
  const wasVisible = $('field').getBoundingClientRect().top + editor.endOfText().y < window.innerHeight;
  editor.setLive(null);
  if (!add) return;
  const start = editor.appendText(add, drop);
  editor.flush();
  editor.greyFade(start + add.length - text.length, start + add.length);
  updateCaretClass();
  if (wasVisible) editor.scrollToEnd();
  if (voice) maybeRequestNote(MIN_NEW_WORDS_VOICE);
}

/** Page was left while stretches were in flight: append to the stored page. */
async function appendStored(sess, c) {
  if (deletedIds.has(sess.pg.id)) return;
  let p = await store.getPage(sess.pg.id);
  if (!p) p = { ...sess.pg, text: '', notes: [], createdAt: sess.pg.createdAt }; // never stored: now it is not empty
  const j = joinChunk(sess, p.text, c);
  p.text = (j.drop ? p.text.slice(0, -j.drop) : p.text) + j.add;
  p.updatedAt = Date.now();
  await store.putPage(p);
}

// ---------- keyboard ----------

document.addEventListener('keydown', (e) => {
  if (e.isComposing) return;
  const mod = e.metaKey || e.ctrlKey;
  if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    toggleMenu();
  } else if (mod && !e.shiftKey && !e.altKey && e.key === '.') {
    e.preventDefault();
    notes.toggleHidden();
  } else if (e.key === 'Escape') {
    if (menuOpen) closeMenu();
    else if (view === 'list') showPage();
    else if (notes.stripOpen()) notes.closeStrip();
    else notes.dismissLatest();
  }
});

// clicking the empty page focuses the text
document.addEventListener('click', (e) => {
  if (view !== 'page') return;
  const t = e.target;
  if (!(t instanceof Element) || t.closest('button, #corner, #record, .note, .dot, #strip, textarea')) return;
  const sel = window.getSelection();
  if (sel && sel.toString()) return;
  textarea.focus({ preventScroll: true });
});

// keep fixed UI above the on-screen keyboard
function updateViewport() {
  const vv = window.visualViewport;
  const kb = vv ? Math.max(0, window.innerHeight - vv.height - vv.offsetTop) : 0;
  document.documentElement.style.setProperty('--kb', kb + 'px');
}
if (window.visualViewport) {
  window.visualViewport.addEventListener('resize', updateViewport);
  window.visualViewport.addEventListener('scroll', updateViewport);
}
updateViewport();

window.addEventListener('pagehide', () => { persist(); });
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') { leaveVoice(); persist(); } });

// ---------- sending: shared helpers ----------

/**
 * Cut a long page to the first ~1000 and last ~6000 words, keeping numbers.
 * @param {{ n: number, text: string }[]} paras
 */
function cutParagraphs(paras) {
  const wc = paras.map((p) => countWords(p.text));
  const total = wc.reduce((a, b) => a + b, 0);
  const totalChars = paras.reduce((a, p) => a + p.text.length, 0);
  let out = paras;
  if (total > LONG_PAGE_WORDS) {
    out = headTail(paras, wc, HEAD_WORDS, TAIL_WORDS);
  }
  if (totalChars > MAX_CHARS) {
    // also cut by characters (server limit 120,000), same first/last shape
    const ch = out.map((p) => p.text.length);
    out = headTail(out, ch, Math.round(MAX_CHARS / 7), Math.round(MAX_CHARS * 6 / 7));
  }
  if (out.length > 2000) out = out.slice(0, 200).concat(out.slice(-1800));
  return out.map((p) => ({ n: p.n, text: p.text.slice(0, MAX_CHARS) }));
}

/**
 * First paragraphs covering >= headW and last covering >= tailW (weights w), keeping numbers.
 * @param {{ n: number, text: string }[]} paras @param {number[]} w
 */
function headTail(paras, w, headW, tailW) {
  let head = 0;
  let acc = 0;
  while (head < paras.length && acc < headW) acc += w[head++];
  let tail = paras.length;
  acc = 0;
  while (tail > head && acc < tailW) acc += w[--tail];
  return paras.slice(0, head).concat(paras.slice(tail));
}

/** @param {{ n: number, text: string }[]} all */
function sentNotes(all) {
  return (page.notes || [])
    .filter((n) => n.text)
    .slice(-300)
    .map((n) => ({
      paragraph: placeNote(n, all) || 1,
      text: n.text.slice(0, 400),
      dismissed: !!n.dismissed,
    }));
}

// ---------- note trigger (§5.4) ----------

function onPause() {
  if (voice) return; // in voice mode notes are considered when a final text lands, not on a pause timer
  maybeRequestNote(MIN_NEW_WORDS);
}

/** @param {number} minWords */
function maybeRequestNote(minWords) {
  if (view !== 'page') return;
  const t = trigger;
  if (t.inFlight) return;
  if (document.visibilityState !== 'visible') return;
  if (noteAiOff || Date.now() < t.retryAt) return;
  if (editor.words() - t.wordsAtLastRequest < minWords) return;
  requestNote();
}

async function requestNote() {
  const t = trigger;
  const pg = page;
  const all = editor.paragraphs();
  const words = editor.words();
  const paras = cutParagraphs(all);
  const fresh = [];
  const left = new Map(t.lastSent);
  for (const p of paras) {
    const c = left.get(p.text) || 0;
    if (c > 0) left.set(p.text, c - 1); else fresh.push(p.n);
  }
  /** @type {Record<string, any>} */
  const body = {
    kind: 'note',
    paragraphs: paras,
    fresh,
    notes: sentNotes(all),
    map: pg.map ? pg.map.text : null,
    wordsSinceLastNote: Math.max(0, words - t.wordsAtLastNote),
  };
  if (voice) body.voice = true;
  const prev = { req: t.wordsAtLastRequest, sent: t.lastSent };
  t.wordsAtLastRequest = words;
  t.lastSent = multiset(paras.map((p) => p.text));
  const ac = new AbortController();
  t.inFlight = ac;
  const { deltas, done } = streamChat(body, ac.signal);
  const sess = notes.startSession({ sentNs: new Set(paras.map((p) => p.n)), abort: () => ac.abort() });
  try {
    for await (const d of deltas) sess.feed(d);
  } catch { /* deltas never throw; be safe */ }
  const res = await done;
  if (t.inFlight === ac) t.inFlight = null;
  if (res.status === 503) noteAiOff = true;
  if (t !== trigger || pg !== page) {
    // page switched: nothing new is saved, but a note whose line finished gets its model/promptVersion
    const saved = sess.savedNote();
    if (saved) patchNote(pg.id, saved.id, res);
    return;
  }
  const r = sess.end(res);
  if (!res.complete && !r.noteFinished) {
    t.wordsAtLastRequest = prev.req;
    t.lastSent = prev.sent;
    t.retryAt = Date.now() + RETRY_AFTER_FAIL_MS;
  }
}

/** @param {string} pageId @param {string} noteId @param {{ model: string | null, promptVersion: string | null }} res */
async function patchNote(pageId, noteId, res) {
  if (!res.model && !res.promptVersion) return;
  const p = await store.getPage(pageId);
  const n = p && p.notes.find((x) => x.id === noteId);
  if (!p || !n) return;
  if (res.model) n.model = res.model;
  if (res.promptVersion) n.promptVersion = res.promptVersion;
  await store.putPage(p);
}

// ---------- decision record (§5.9) ----------

async function runRecord() {
  if (recordAbort) recordAbort.abort();
  const pg = page;
  const all = editor.paragraphs();
  if (!all.length) return;
  const ac = new AbortController();
  recordAbort = ac;
  record.start();
  if (recordAiOff) { recordAbort = null; record.fail(); return; }
  record.el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  const body = {
    kind: 'record',
    paragraphs: cutParagraphs(all),
    notes: sentNotes(all),
    map: pg.map ? pg.map.text : null,
  };
  const { deltas, done } = streamChat(body, ac.signal);
  let text = '';
  try {
    for await (const d of deltas) {
      if (ac.signal.aborted) break;
      text += d;
      record.append(d);
    }
  } catch { /* ignore */ }
  const res = await done;
  if (res.status === 503) recordAiOff = true;
  if (ac.signal.aborted || recordAbort !== ac || pg !== page) return; // removed or page switched
  recordAbort = null;
  if (res.complete && text.trim()) {
    pg.decisionRecord = { markdown: text.trim(), model: res.model, createdAt: Date.now() };
    record.finish();
    persist();
  } else {
    record.fail();
    if (pg.decisionRecord) { delete pg.decisionRecord; persist(); } // storage matches the screen
  }
}

function removeRecord() {
  if (recordAbort) { recordAbort.abort(); recordAbort = null; }
  record.clear();
  if (page.decisionRecord) {
    delete page.decisionRecord;
    persist();
  }
}

// ---------- boot ----------

async function boot() {
  const lastId = store.getLastId();
  if (!lastId) store.requestPersist();
  let p = lastId ? await store.getPage(lastId) : null;
  if (p) openPage(p, true);
  else openPage(store.newPage(), false);
}
boot();
