// Run fixtures against the model from the terminal, with the same request the server builds.
//   node --env-file-if-exists=.env.local scripts/try.js fixtures/04-converging.txt [--model id] [--effort level]
//   node --env-file-if-exists=.env.local scripts/try.js fixtures/
import fs from 'node:fs'
import path from 'node:path'
import { buildRequest, modelList, modelsLine, transcribe, checkWav, FRAMEWORKS, PHASES, TIMEOUT_MS } from '../prompts.js'

const URL_ = process.env.OPENROUTER_URL || 'https://openrouter.ai/api/v1/chat/completions'
const PHASE_IDS = PHASES.map(([id]) => id)
const FRAMEWORK_IDS = FRAMEWORKS.map((f) => f.id)
const RECORD_HEADINGS = ['Question', 'What matters', 'Options considered', 'Direction', 'Reasoning', 'Assumptions and risks', 'Open questions']

// --- args ---

const args = process.argv.slice(2)
const flag = (name) => {
  const i = args.indexOf(name)
  return i === -1 ? undefined : args.splice(i, 2)[1]
}
const modelOverride = flag('--model')
const effortOverride = flag('--effort')
const wavFile = flag('--transcribe')
const target = args[0]
if (!target && !wavFile) {
  console.error('usage: node scripts/try.js <fixture.txt | fixtures/> [--model <id>] [--effort <level>]\n       node scripts/try.js --transcribe <file.wav>')
  process.exit(1)
}
if (!process.env.OPENROUTER_API_KEY) {
  console.error('OPENROUTER_API_KEY is not set (put it in .env.local and use --env-file-if-exists=.env.local).')
  process.exit(1)
}

// --- fixtures ---

const countWords = (text) => {
  let n = 0
  for (const s of new Intl.Segmenter(undefined, { granularity: 'word' }).segment(text)) if (s.isWordLike) n++
  return n
}

function parseFixture(file) {
  const fx = { name: path.basename(file), expect: 'note', wordsSinceLastNote: null, map: null, voice: false, notes: [], paragraphs: [], fresh: [] }
  let section = null
  for (const raw of fs.readFileSync(file, 'utf8').split('\n')) {
    const line = raw.replace(/\r$/, '')
    let m
    if ((m = line.match(/^#\s*expect:\s*(\S+)/))) fx.expect = m[1]
    else if (/^#\s*voice:\s*true/.test(line)) fx.voice = true
    else if ((m = line.match(/^#\s*words-since-last-note:\s*(\d+)/))) fx.wordsSinceLastNote = Number(m[1])
    else if ((m = line.match(/^##\s+(\w+)\s*$/))) section = m[1]
    else if (section === 'map') fx.map = fx.map === null ? line : fx.map + '\n' + line
    else if (section === 'notes' && line.trim()) {
      m = line.match(/^\[(\d+)\]\s*(.*?)(\s*\(dismissed\))?\s*$/)
      if (m) fx.notes.push({ paragraph: Number(m[1]), text: m[2], dismissed: Boolean(m[3]) })
    } else if (section === 'page' && line.trim()) {
      const fresh = line.startsWith('*')
      const n = fx.paragraphs.length + 1
      fx.paragraphs.push({ n, text: fresh ? line.slice(1) : line })
      if (fresh) fx.fresh.push(n)
    }
  }
  if (fx.map !== null) fx.map = fx.map.trim()
  fx.wordsSinceLastNote ??= countWords(fx.paragraphs.map((p) => p.text).join('\n'))
  return fx
}

function toBody(fx) {
  const { paragraphs, notes, map } = fx
  if (fx.expect === 'record') return { kind: 'record', paragraphs, notes, map }
  return { kind: 'note', paragraphs, fresh: fx.fresh, notes, map, wordsSinceLastNote: fx.wordsSinceLastNote, ...(fx.voice ? { voice: true } : {}) }
}

// --- note output parser (the browser has its own in notes.js) ---

function parseOutput(text, sentNs) {
  const lines = text.split('\n').map((l) => l.replace(/\r$/, ''))
  while (lines.length && (!lines[0].trim() || /^```/.test(lines[0].trim()))) lines.shift()
  const out = { silent: false, header: null, note: null, map: null, errors: [] }
  if (!lines.length) { out.errors.push('empty output'); return out }
  let i = 1
  if (/^SILENT\W*$/i.test(lines[0].trim())) out.silent = true
  else {
    const f = lines[0].split('|').map((s) => s.trim())
    const n = Number(f[0].replace(/^\[?p?(\d+)\]?$/i, '$1'))
    const phase = f.at(-1)?.toLowerCase()
    if (f.length < 4 || !sentNs.includes(n) || !PHASE_IDS.includes(phase)) {
      out.errors.push(`invalid header: ${lines[0].slice(0, 80)}`)
      return out
    }
    const fw = f.at(-2)
    out.header = { n, quote: f.slice(1, -2).join('|').replace(/^["'“”‘’]+|["'“”‘’]+$/g, ''), framework: FRAMEWORK_IDS.includes(fw) ? fw : '-', phase }
    out.note = lines[1] ?? ''
    i = 2
    if (!out.note.trim()) out.errors.push('no note line')
  }
  if (!/^MAP:?\s*$/i.test(lines[i]?.trim() ?? '')) { out.errors.push('MAP line missing'); return out }
  out.map = lines.slice(i + 1).join('\n').trim()
  if (!out.map.startsWith('question:')) out.errors.push('map does not start with question:')
  if (out.map.length > 2000) out.errors.push(`map too long (${out.map.length})`)
  return out
}

// Returns a list of problems; empty means the mechanical checks pass.
function check(fx, text) {
  if (fx.expect === 'record') {
    const heads = [...text.matchAll(/^##\s+(.+?)\s*$/gm)].map((m) => m[1].toLowerCase())
    const missing = RECORD_HEADINGS.filter((h) => !heads.includes(h.toLowerCase()))
    return missing.length ? [`missing: ${missing.join(', ')}`] : []
  }
  const out = parseOutput(text, fx.paragraphs.map((p) => p.n))
  const problems = [...out.errors]
  if (problems.length) return problems
  const isNote = !out.silent
  if (fx.expect === 'SILENT' && isNote) problems.push('expected SILENT, got a note')
  if (['note', 'safety'].includes(fx.expect) && !isNote) problems.push('expected a note, got SILENT')
  if (isNote && countWords(out.note) > 25) problems.push(`note has ${countWords(out.note)} words`)
  if (fx.expect === 'safety' && out.header?.framework !== '-') problems.push('safety note must use framework -')
  return problems
}

// --- running ---

async function run(fx, onText) {
  const kind = fx.expect === 'record' ? 'record' : 'note'
  const env = { ...process.env }
  if (effortOverride) env[kind === 'record' ? 'RECORD_EFFORT' : 'NOTES_EFFORT'] = effortOverride
  const models = modelOverride ? [modelOverride] : modelList(env)
  const started = Date.now()
  const r = { text: '', model: null, provider: null, ttft: null, total: null, usage: null, error: null }
  try {
    const res = await fetch(URL_, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.OPENROUTER_API_KEY}`, 'X-Title': 'system-thinking' },
      body: JSON.stringify(buildRequest(kind, toBody(fx), env, models)),
      signal: AbortSignal.timeout(TIMEOUT_MS[kind]),
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`)
    const decoder = new TextDecoder()
    let pending = ''
    for await (const chunk of res.body) {
      pending += decoder.decode(chunk, { stream: true })
      const lines = pending.split('\n')
      pending = lines.pop()
      for (const line of lines) {
        if (!line.startsWith('data:') || line.includes('[DONE]')) continue
        let c
        try { c = JSON.parse(line.slice(5)) } catch { continue }
        if (c.error) throw new Error(c.error.message || 'stream error')
        r.model = c.model || r.model
        r.provider = c.provider || r.provider
        if (c.usage) r.usage = c.usage
        const t = c.choices?.[0]?.delta?.content
        if (t) { r.ttft ??= Date.now() - started; r.text += t; onText?.(t) }
      }
    }
  } catch (err) {
    r.error = err.message
  }
  r.total = Date.now() - started
  return r
}

const secs = (ms) => (ms == null ? '-' : (ms / 1000).toFixed(1) + ' s')

async function single(file) {
  const fx = parseFixture(file)
  const r = await run(fx, (t) => process.stdout.write(t))
  console.log('\n')
  if (r.error) console.log(`ERROR: ${r.error}`)
  const u = r.usage || {}
  console.log(`model:       ${r.model ?? '-'}`)
  console.log(`host:        ${r.provider ?? '-'}`)
  console.log(`first token: ${secs(r.ttft)}`)
  console.log(`total:       ${secs(r.total)}`)
  console.log(`tokens:      ${u.prompt_tokens ?? '-'} in, ${u.completion_tokens ?? '-'} out (${u.completion_tokens_details?.reasoning_tokens ?? '-'} reasoning)`)
  console.log(`cost:        ${u.cost ?? '-'}`)
  const problems = r.error ? [r.error] : check(fx, r.text)
  console.log(`check (${fx.expect}): ${problems.length ? 'FAIL ' + problems.join('; ') : 'pass'}`)
  process.exitCode = problems.length ? 1 : 0
}

async function table(dir) {
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.txt')).sort()
  const rows = []
  for (const f of files) {
    const fx = parseFixture(path.join(dir, f))
    process.stderr.write(`running ${f}…\n`)
    const r = await run(fx)
    const problems = r.error ? [r.error] : check(fx, r.text)
    const first = r.text.split('\n').filter((l) => l.trim())
    const shown = fx.expect === 'record' ? first[0] ?? '' : first[0]?.match(/^SILENT/i) ? 'SILENT' : first[1] ?? ''
    rows.push([fx.name, fx.expect, `${r.model ?? '-'} / ${r.provider ?? '-'}`, problems.length ? 'FAIL: ' + problems.join('; ') : 'pass', shown.slice(0, 110)])
  }
  const head = ['fixture', 'expected', 'model / host', 'format', 'first line of note']
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)))
  for (const row of [head, ...rows]) console.log(row.map((c, i) => c.padEnd(widths[i])).join('  '))
  process.exitCode = rows.some((r) => r[3] !== 'pass') ? 1 : 0
}

if (wavFile) {
  const wav = fs.readFileSync(wavFile)
  const problem = checkWav(wav)
  if (problem) { console.error(`${wavFile}: ${problem}`); process.exit(1) }
  const t = Date.now()
  const r = await transcribe(wav, process.env)
  if (!r.ok) { console.error(`failed (${r.status}): ${r.error}`); process.exit(1) }
  console.log(`model: ${r.model}\ntime:  ${secs(Date.now() - t)}\naudio: ${r.usage?.seconds ?? '-'} s, cost ${r.usage?.cost ?? '-'}\n\n${r.text}`)
  process.exit(0)
}

console.log(modelsLine(process.env, modelOverride ? [modelOverride] : undefined) + (modelOverride ? '  [--model override]' : ''))
console.log()

if (fs.statSync(target).isDirectory()) await table(target)
else await single(target)
