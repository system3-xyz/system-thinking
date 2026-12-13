// @ts-check
// Decision record block: divider, streaming grey text, remove, failure line (SPEC §3.6, §5.9).

/**
 * Tiny renderer: `## ` -> heading, `- ` -> list item, else paragraph. textContent only.
 * @param {string} md
 * @returns {HTMLElement[]}
 */
export function renderMarkdown(md) {
  /** @type {HTMLElement[]} */
  const out = [];
  /** @type {HTMLElement | null} */
  let ul = null;
  for (const line of md.split(/\r?\n/)) {
    if (line.startsWith('## ')) {
      ul = null;
      const h = document.createElement('h2');
      h.textContent = line.slice(3).trim();
      out.push(h);
    } else if (line.startsWith('- ')) {
      if (!ul) { ul = document.createElement('ul'); out.push(ul); }
      const li = document.createElement('li');
      li.textContent = line.slice(2).trim();
      ul.appendChild(li);
    } else if (line.trim() === '') {
      ul = null;
    } else {
      ul = null;
      const p = document.createElement('p');
      p.textContent = line.trim();
      out.push(p);
    }
  }
  return out;
}

/**
 * @param {{ container: HTMLElement, onRemove: () => void, onRetry: () => void }} o
 */
export function createRecord({ container, onRemove, onRetry }) {
  const block = document.createElement('div');
  block.className = 'rec-block';
  const hr = document.createElement('hr');
  const body = document.createElement('div');
  body.className = 'rec-body';
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'rec-remove';
  remove.textContent = 'remove';
  block.append(hr, body, remove);
  const failed = document.createElement('button');
  failed.type = 'button';
  failed.className = 'rec-failed';
  failed.textContent = 'record failed · try again';
  container.append(block, failed);
  block.hidden = true;
  failed.hidden = true;
  container.hidden = true;

  let raw = '';
  let raf = 0;

  function paint() {
    raf = 0;
    if (raw.trim() === '') {
      body.classList.add('thinking');
      body.textContent = 'thinking…';
    } else {
      body.classList.remove('thinking');
      body.replaceChildren(...renderMarkdown(raw));
    }
  }
  function schedule() { if (!raf) raf = requestAnimationFrame(paint); }
  function flush() { if (raf) { cancelAnimationFrame(raf); } paint(); }

  remove.addEventListener('click', () => onRemove());
  failed.addEventListener('click', () => onRetry());
  for (const b of [remove, failed]) b.addEventListener('mousedown', (e) => e.preventDefault());

  return {
    el: container,
    /** Show a saved record. @param {{ markdown: string } | null | undefined} rec */
    load(rec) {
      if (raf) { cancelAnimationFrame(raf); raf = 0; }
      failed.hidden = true;
      if (!rec) { raw = ''; block.hidden = true; container.hidden = true; return; }
      raw = rec.markdown;
      container.hidden = false;
      block.hidden = false;
      flush();
    },
    start() {
      raw = '';
      failed.hidden = true;
      container.hidden = false;
      block.hidden = false;
      flush();
    },
    /** @param {string} delta */
    append(delta) { raw += delta; schedule(); },
    finish() { flush(); },
    fail() {
      if (raf) { cancelAnimationFrame(raf); raf = 0; }
      raw = '';
      block.hidden = true;
      failed.hidden = false;
      container.hidden = false;
    },
    clear() {
      if (raf) { cancelAnimationFrame(raf); raf = 0; }
      raw = '';
      block.hidden = true;
      failed.hidden = true;
      container.hidden = true;
    },
  };
}
