// @ts-check
// IndexedDB pages, ids, Markdown export (SPEC §3.5, §5.7, §6).
import { paragraphsOf } from './editor.js';
import { placeNote, frameworkLabel } from './notes.js';

/**
 * @typedef {import('./notes.js').Note} Note
 * @typedef {{ id: string, createdAt: number, updatedAt: number, text: string, notes: Note[],
 *   map?: { text: string, updatedAt: number }, decisionRecord?: { markdown: string, model: string | null, createdAt: number } }} Page
 */

const DB_NAME = 'system-thinking';
const STORE = 'pages';
const LAST_KEY = 'system-thinking:last';

/** @type {Promise<IDBDatabase | null> | null} */
let dbp = null;
/** @type {Map<string, Page>} fallback when IndexedDB is unavailable */
const mem = new Map();

function openDb() {
  if (!dbp) {
    dbp = new Promise((resolve) => {
      try {
        const req = indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = () => { req.result.createObjectStore(STORE, { keyPath: 'id' }); };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
        req.onblocked = () => resolve(null);
      } catch { resolve(null); }
    });
  }
  return dbp;
}

/**
 * @template T
 * @param {IDBDatabase} db @param {IDBTransactionMode} mode
 * @param {(s: IDBObjectStore) => IDBRequest<T>} fn
 * @returns {Promise<T>}
 */
function run(db, mode, fn) {
  return new Promise((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    const req = fn(t.objectStore(STORE));
    t.oncomplete = () => resolve(req.result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

/** 16 hex characters; not randomUUID, which needs a secure origin. */
export function newId() {
  const a = new Uint8Array(8);
  crypto.getRandomValues(a);
  return Array.from(a, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** @returns {Page} */
export function newPage() {
  const now = Date.now();
  return { id: newId(), createdAt: now, updatedAt: now, text: '', notes: [] };
}

/** @param {string} id @returns {Promise<Page | null>} */
export async function getPage(id) {
  const db = await openDb();
  try {
    if (db) return (await run(db, 'readonly', (s) => s.get(id))) || null;
  } catch { /* fall through */ }
  const p = mem.get(id);
  return p ? structuredClone(p) : null;
}

/** @param {Page} page */
export async function putPage(page) {
  const snapshot = structuredClone(page);
  const db = await openDb();
  try {
    if (db) { await run(db, 'readwrite', (s) => s.put(snapshot)); return; }
  } catch { /* fall through */ }
  mem.set(snapshot.id, snapshot);
}

/** @param {string} id */
export async function deletePage(id) {
  const db = await openDb();
  try {
    if (db) { await run(db, 'readwrite', (s) => s.delete(id)); return; }
  } catch { /* fall through */ }
  mem.delete(id);
}

/** @returns {Promise<Page[]>} */
export async function listPages() {
  const db = await openDb();
  try {
    if (db) return await run(db, 'readonly', (s) => s.getAll());
  } catch { /* fall through */ }
  return [...mem.values()].map((p) => structuredClone(p));
}

export function getLastId() {
  try { return localStorage.getItem(LAST_KEY); } catch { return null; }
}
/** @param {string} id */
export function setLastId(id) {
  try { localStorage.setItem(LAST_KEY, id); } catch { /* ignore */ }
}
export function requestPersist() {
  try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist(); } catch { /* ignore */ }
}

/** @param {Page} page */
export function titleOf(page) {
  const p = paragraphsOf(page.text)[0];
  return p ? p.text.trim() : '';
}

/** @param {number} ts */
export function ymd(ts) {
  const d = new Date(ts);
  const z = (/** @type {number} */ n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + z(d.getMonth() + 1) + '-' + z(d.getDate());
}

/** `YYYY-MM-DD <first paragraph>.md`, illegal characters removed, base name max 60 characters. @param {Page} page */
export function fileName(page) {
  const title = titleOf(page)
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const base = ymd(page.updatedAt) + (title ? ' ' + title : '');
  const cut = Array.from(base).slice(0, 60).join('').replace(/[\s.]+$/, '');
  return cut + '.md';
}

/** @param {Page} page */
export function toMarkdown(page) {
  const paras = paragraphsOf(page.text);
  /** @type {Map<number, Note[]>} */
  const byPara = new Map();
  const notes = (page.notes || [])
    .filter((n) => !n.dismissed && n.text)
    .sort((a, b) => a.createdAt - b.createdAt);
  for (const n of notes) {
    const at = placeNote(n, paras);
    if (at == null) continue;
    const list = byPara.get(at) || [];
    list.push(n);
    byPara.set(at, list);
  }
  /** @type {string[]} */
  const blocks = [];
  for (const p of paras) {
    blocks.push(p.text.trim());
    for (const n of byPara.get(p.n) || []) {
      const lines = n.text.split(/\r?\n/).map((l) => '> ' + l);
      const label = frameworkLabel(n.framework);
      if (label) lines.push('>', '> — ' + label);
      blocks.push(lines.join('\n'));
    }
  }
  let out = blocks.join('\n\n') + '\n';
  const rec = page.decisionRecord;
  if (rec && rec.markdown.trim()) {
    const body = rec.markdown.trim().replace(/^## /gm, '### ');
    out += '\n---\n\n## Decision record\n\n' + body + '\n';
  }
  return out;
}

/** @param {Page} page */
export function downloadPage(page) {
  const blob = new Blob([toMarkdown(page)], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName(page);
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}
