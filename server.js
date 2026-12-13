// Static files from public/ and POST /api/chat (check, validate, proxy the stream to OpenRouter).
// Node built-ins only. Start: node --watch --env-file-if-exists=.env.local server.js
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { buildRequest, modelsLine, transcribe, checkWav, PROMPT_VERSION, TIMEOUT_MS } from './prompts.js'

const ROOT = import.meta.dirname
const PUBLIC = path.join(ROOT, 'public')
const PORT = Number(process.env.PORT) || 8080
const HOST = process.env.HOST || '127.0.0.1'
const KEY = process.env.OPENROUTER_API_KEY
const UPSTREAM = process.env.OPENROUTER_URL || 'https://openrouter.ai/api/v1/chat/completions'
const LOG_AI = process.env.LOG_AI === '1'
const MAX_BODY = 600 * 1024
const MAX_AUDIO = 2 * 1024 * 1024
const RATE_LIMIT = { chat: 30, transcribe: 120 } // calls per minute, server-wide, one bucket each

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
}

function sendJson(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(obj))
}

// --- static files ---

function serveStatic(req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 404, { error: 'not found' })
  let pathname
  try {
    pathname = decodeURIComponent(new URL(req.url, 'http://x').pathname)
  } catch {
    return sendJson(res, 404, { error: 'not found' })
  }
  if (pathname === '/') pathname = '/index.html'
  const file = path.resolve(PUBLIC, '.' + pathname)
  const type = MIME[path.extname(file).toLowerCase()]
  if (pathname.includes('\0') || !file.startsWith(PUBLIC + path.sep) || !type) {
    return sendJson(res, 404, { error: 'not found' })
  }
  fs.readFile(file, (err, data) => {
    if (err) return sendJson(res, 404, { error: 'not found' })
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' })
    res.end(req.method === 'HEAD' ? undefined : data)
  })
}

// --- request checks ---

function allowedHosts() {
  const names = ['localhost', '127.0.0.1', '[::1]']
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) names.push(a.family === 'IPv6' ? `[${a.address}]` : a.address)
  }
  const hosts = new Set(names.map((n) => `${n}:${PORT}`))
  if (PORT === 80) names.forEach((n) => hosts.add(n))
  return hosts
}

const calls = { chat: [], transcribe: [] }
function rateLimited(bucket) {
  const list = calls[bucket]
  const now = Date.now()
  while (list.length && list[0] < now - 60_000) list.shift()
  if (list.length >= RATE_LIMIT[bucket]) return true
  list.push(now)
  return false
}

const isInt = (v, min = 0) => Number.isInteger(v) && v >= min

// Returns an error message, or null when the body is valid.
function validate(b) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return 'body must be an object'
  if (b.kind !== 'note' && b.kind !== 'record') return 'kind must be note or record'
  const { paragraphs, notes, map } = b
  if (!Array.isArray(paragraphs) || paragraphs.length > 2000) return 'paragraphs: array of at most 2000'
  let prev = 0
  let chars = 0
  for (const p of paragraphs) {
    if (!p || !isInt(p.n, 1) || p.n <= prev || typeof p.text !== 'string') return 'paragraphs: bad item'
    prev = p.n
    chars += p.text.length
  }
  if (chars > 120_000) return 'paragraphs: too long'
  if (!Array.isArray(notes) || notes.length > 300) return 'notes: array of at most 300'
  for (const n of notes) {
    if (!n || typeof n.text !== 'string' || n.text.length > 400) return 'notes: bad text'
    if (!isInt(n.paragraph, 1) || typeof n.dismissed !== 'boolean') return 'notes: bad item'
  }
  if (map !== null && (typeof map !== 'string' || map.length > 3000)) return 'map: string up to 3000 or null'
  if (b.voice !== undefined && typeof b.voice !== 'boolean') return 'voice must be a boolean'
  if (b.kind === 'note') {
    if (!isInt(b.wordsSinceLastNote)) return 'wordsSinceLastNote: integer >= 0'
    const sent = new Set(paragraphs.map((p) => p.n))
    if (!Array.isArray(b.fresh) || !b.fresh.every((n) => sent.has(n))) return 'fresh: must be sent paragraph numbers'
  }
  return null
}

// Resolves with the raw body, or null (after answering 400) when it is bigger than `max`.
function readBody(req, res, max) {
  return new Promise((resolve) => {
    const chunks = []
    let size = 0
    req.on('data', (c) => {
      size += c.length
      if (size > max) { req.removeAllListeners('data'); req.resume(); sendJson(res, 400, { error: 'body too large' }); resolve(null) }
      else chunks.push(c)
    })
    req.on('end', () => { if (size <= max) resolve(Buffer.concat(chunks)) })
    req.on('error', () => resolve(null))
    req.on('close', () => { if (!req.complete) resolve(null) })
  })
}

// --- /api/chat ---

// Host must be this machine (blocks DNS rebinding); an Origin header must match the Host.
function originOk(req, hosts) {
  const host = req.headers.host
  const origin = req.headers.origin
  return hosts.has(host) && (origin === undefined || origin === `http://${host}`)
}

async function chat(req, res, hosts) {
  if (!originOk(req, hosts)) return sendJson(res, 403, { error: 'forbidden' })
  const type = (req.headers['content-type'] || '').split(';')[0].trim().toLowerCase()
  if (type !== 'application/json') return sendJson(res, 415, { error: 'content type must be application/json' })
  if (rateLimited('chat')) return sendJson(res, 429, { error: 'too many requests' })
  if (!KEY) return sendJson(res, 503, { error: 'no API key configured' })
  const raw = await readBody(req, res, MAX_BODY)
  if (!raw) return
  let body
  try { body = JSON.parse(raw.toString('utf8')) } catch { return sendJson(res, 400, { error: 'invalid JSON' }) }
  const problem = validate(body)
  if (problem) return sendJson(res, 400, { error: problem })

  const upstreamBody = buildRequest(body.kind, body, process.env)
  const started = Date.now()
  const ctl = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => { timedOut = true; ctl.abort() }, TIMEOUT_MS[body.kind])
  // The writer moved on (dismissed note, page switch, remove): stop the upstream call.
  res.on('close', () => { if (!res.writableFinished) ctl.abort() })

  const log = { kind: body.kind, promptVersion: PROMPT_VERSION, model: null, ttft: null, usage: null, output: '', error: null }
  let upstream
  try {
    upstream = await fetch(UPSTREAM, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${KEY}`, 'X-Title': 'system-thinking' },
      body: JSON.stringify(upstreamBody),
      signal: ctl.signal,
    })
    if (!upstream.ok) {
      const text = await upstream.text()
      let message = text.slice(0, 200)
      try { const e = JSON.parse(text).error; message = e?.message || e || message } catch {}
      log.error = `upstream ${upstream.status}: ${message}`
      sendJson(res, upstream.status, { error: String(message).slice(0, 200) || 'upstream error' })
      return
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'X-Prompt-Version': PROMPT_VERSION,
    })
    res.flushHeaders()
    const decoder = new TextDecoder()
    let pending = ''
    for await (const chunk of upstream.body) {
      res.write(chunk) // bytes pass through unchanged
      if (LOG_AI) {
        pending += decoder.decode(chunk, { stream: true })
        const lines = pending.split('\n')
        pending = lines.pop()
        for (const line of lines) collect(line, log, started)
      }
    }
    res.end()
  } catch (err) {
    if (res.writableEnded || res.destroyed) {
      log.error = 'client closed'
    } else {
      log.error = timedOut ? 'timeout' : `upstream connection lost: ${err.message}`
      const message = timedOut ? 'timeout' : 'upstream connection lost'
      if (res.headersSent) {
        res.write(`data: ${JSON.stringify({ error: { message } })}\n\n`)
        res.end()
      } else {
        sendJson(res, timedOut ? 504 : 502, { error: message })
      }
    }
  } finally {
    clearTimeout(timer)
    if (LOG_AI) writeLog(log, started)
  }
}

// --- /api/transcribe ---

async function transcribeChunk(req, res, hosts) {
  if (!originOk(req, hosts)) return sendJson(res, 403, { error: 'forbidden' })
  const type = (req.headers['content-type'] || '').split(';')[0].trim().toLowerCase()
  if (type !== 'audio/wav') return sendJson(res, 415, { error: 'content type must be audio/wav' })
  if (rateLimited('transcribe')) return sendJson(res, 429, { error: 'too many requests' })
  if (!KEY) return sendJson(res, 503, { error: 'no API key configured' })
  const wav = await readBody(req, res, MAX_AUDIO)
  if (!wav) return
  const problem = checkWav(wav)
  if (problem) return sendJson(res, 400, { error: problem })

  const started = Date.now()
  const ctl = new AbortController()
  res.on('close', () => { if (!res.writableFinished) ctl.abort() })
  const r = await transcribe(wav, process.env, ctl.signal)
  if (LOG_AI) {
    logLine({
      time: new Date(started).toISOString(), kind: 'transcribe', model: r.model ?? null,
      seconds: r.usage?.seconds ?? (wav.length - 44) / 32000, cost: r.usage?.cost ?? null,
      totalMs: Date.now() - started, error: r.ok ? null : r.error, text: r.ok ? r.text : '',
    })
  }
  if (res.destroyed) return
  if (r.ok) sendJson(res, 200, { text: r.text, model: r.model })
  else sendJson(res, r.status, { error: r.error })
}

// Reads one SSE line from the copy of the stream: output text, model, usage.
function collect(line, log, started) {
  if (!line.startsWith('data:') || line.includes('[DONE]')) return
  let chunk
  try { chunk = JSON.parse(line.slice(5)) } catch { return }
  if (chunk.model) log.model = chunk.model
  if (chunk.usage) log.usage = chunk.usage
  const text = chunk.choices?.[0]?.delta?.content
  if (text) {
    log.ttft ??= Date.now() - started
    log.output += text
  }
}

function writeLog(log, started) {
  const u = log.usage || {}
  const line = {
    time: new Date(started).toISOString(),
    kind: log.kind,
    model: log.model,
    promptVersion: log.promptVersion,
    ttftMs: log.ttft,
    totalMs: Date.now() - started,
    tokens: { prompt: u.prompt_tokens ?? null, completion: u.completion_tokens ?? null, total: u.total_tokens ?? null },
    reasoningTokens: u.completion_tokens_details?.reasoning_tokens ?? null,
    cost: u.cost ?? null,
    error: log.error,
    output: log.output,
  }
  logLine(line)
}

function logLine(line) {
  try {
    fs.mkdirSync(path.join(ROOT, 'logs'), { recursive: true })
    fs.appendFileSync(path.join(ROOT, 'logs', 'ai.jsonl'), JSON.stringify(line) + '\n')
  } catch (err) {
    console.error('log write failed:', err.message)
  }
}

// --- start ---

const hosts = allowedHosts()
const server = http.createServer((req, res) => {
  let pathname
  try { pathname = new URL(req.url, 'http://x').pathname } catch { res.writeHead(400).end(); return }
  if ((pathname === '/api/chat' || pathname === '/api/transcribe') && req.method === 'POST') {
    (pathname === '/api/chat' ? chat : transcribeChunk)(req, res, hosts).catch((err) => {
      console.error(err)
      if (!res.headersSent) sendJson(res, 500, { error: 'server error' })
      else res.end()
    })
  } else {
    serveStatic(req, res)
  }
})

console.log(modelsLine(process.env))
if (!KEY) console.warn('Warning: OPENROUTER_API_KEY is not set. Writing works; /api/chat returns 503.')
server.listen(PORT, HOST, () => console.log(`http://localhost:${PORT}`))
