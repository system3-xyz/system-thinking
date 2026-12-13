// @ts-check
// streamChat(body, signal) -> { deltas, done } (SPEC §5.3)

/**
 * @typedef {{ complete: boolean, model: string | null, finishReason: string | null, promptVersion: string | null, error: string | null, status: number | null }} StreamResult
 */

/**
 * @param {object} body
 * @param {AbortSignal} [signal]
 * @returns {{ deltas: AsyncIterable<string>, done: Promise<StreamResult> }}
 */
export function streamChat(body, signal) {
  /** @type {StreamResult} */
  const result = { complete: false, model: null, finishReason: null, promptVersion: null, error: null, status: null };
  /** @type {(r: StreamResult) => void} */
  let resolveDone = () => {};
  const done = new Promise((r) => { resolveDone = r; });

  /** @type {string[]} */
  const queue = [];
  /** @type {(() => void) | null} */
  let wake = null;
  let ended = false;
  const poke = () => { const w = wake; wake = null; if (w) w(); };

  const deltas = {
    [Symbol.asyncIterator]() {
      return {
        async next() {
          for (;;) {
            if (queue.length) return { value: /** @type {string} */ (queue.shift()), done: false };
            if (ended) return { value: undefined, done: true };
            await new Promise((r) => { wake = () => r(undefined); });
          }
        },
        async return() { return { value: undefined, done: true }; },
      };
    },
  };

  /** @param {unknown} e */
  const errMsg = (e) => {
    if (typeof e === 'string') return e;
    if (e && typeof e === 'object' && 'message' in e && typeof e.message === 'string') return e.message;
    return 'error';
  };

  async function run() {
    /** @type {ReadableStreamDefaultReader<string> | null} */
    let reader = null;
    try {
      const resp = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal,
      });
      result.status = resp.status;
      result.promptVersion = resp.headers.get('X-Prompt-Version');
      if (!resp.ok) {
        try {
          const j = await resp.json();
          result.error = j && j.error != null ? errMsg(j.error) : null;
        } catch { /* not JSON */ }
        if (!result.error) result.error = 'HTTP ' + resp.status;
        return;
      }
      if (!resp.body) { result.error = 'no body'; return; }
      reader = resp.body.pipeThrough(new TextDecoderStream()).getReader();

      let buf = '';
      let sawDone = false;
      let stop = false;

      /** @param {string} raw */
      const handleLine = (raw) => {
        const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
        if (line === '' || line.startsWith(':')) return;
        if (!line.startsWith('data:')) return;
        const payload = line.slice(5).trim();
        if (payload === '[DONE]') { sawDone = true; stop = true; return; }
        let j;
        try { j = JSON.parse(payload); } catch { return; }
        if (!j || typeof j !== 'object') return;
        if (j.error) { result.error = errMsg(j.error); stop = true; return; }
        if (typeof j.model === 'string' && j.model) result.model = j.model;
        const c = Array.isArray(j.choices) ? j.choices[0] : null;
        if (c) {
          const text = c.delta && c.delta.content;
          if (typeof text === 'string' && text !== '') { queue.push(text); poke(); }
          if (c.finish_reason != null) result.finishReason = c.finish_reason;
        }
      };

      while (!stop) {
        const { value, done: finished } = await reader.read();
        if (finished) break;
        buf += value;
        let i;
        while (!stop && (i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 1);
          handleLine(line);
        }
      }
      if (!stop && buf) handleLine(buf);
      result.complete = sawDone && result.finishReason === 'stop';
    } catch (e) {
      result.complete = false;
      if (!(e instanceof Error && e.name === 'AbortError') && !(signal && signal.aborted)) {
        result.error = errMsg(e);
      }
    } finally {
      if (reader) { try { await reader.cancel(); } catch { /* ignore */ } }
      resolveDone({ ...result, complete: result.complete && !result.error });
      ended = true;
      poke();
    }
  }
  run();
  return { deltas, done };
}
