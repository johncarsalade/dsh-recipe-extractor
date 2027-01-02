/**
 * Recipe extractor — Host plugin for @local/dsh-recipe-extractor.
 *
 * Provides the media pipeline and Paprika YAML tools used by the main agent
 * (guided by the bundled `recipe-extractor` skill). No @deepseek-ai imports:
 * all services are reached through the Cordis context.
 *
 * Credentials (never stored in configuration):
 *  - RECIPE_EXTRACTOR_APIFY_TOKEN      — used by the `rednote` MCP row (this bundle's patch)
 *  - recipe_youtube_download / recipe_youtube_info run yt-dlp locally (brew install yt-dlp).
 *  - RECIPE_EXTRACTOR_OPENROUTER_API_KEY — resolved per call for ASR/OCR requests
 */

import { spawn } from 'node:child_process'
import { createWriteStream, readFileSync } from 'node:fs'
import { promises as fsp } from 'node:fs'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url))
const REF_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/

export const name = 'recipe-extractor'
export const inject = ['tools', 'skills', 'workingDirectory', 'approval', 'agents']

const DEFAULTS = {
  asrModel: 'qwen/qwen3-asr-1.7b',
  ocrModel: 'perceptron/perceptron-mk1',
  photoModel: 'qwen/qwen4-35b-a3b',
  photoParallel: 8,
  openrouterBaseUrl: 'https://openrouter.ai/api/v1',
  ytDlpPath: 'yt-dlp',
  tempDir: '.recipe-extractor',
  outputDir: 'recipes',
  cleanupKeep: 3,
  ffmpegPath: 'ffmpeg',
  ffprobePath: 'ffprobe',
  frameScale: 1280,
  sheetScale: 480,
  photoMaxSize: 1600,
  photoMaxCount: 5,
  photoQuality: 3,
  browserUseBaseUrl: 'https://api.browser-use.com',
  browserUseModel: 'bu-4.0-mini',
  browserUseReasoning: 'low',
  browserUseMaxWaitSec: 240,
  browserUseEnabled: true,
  // null = direct connection (traffic at $0.20/GB); 'us' = managed residential proxy ($5/GB).
  // A failed direct attempt retries once with 'us' (site blocks the datacenter IP).
  browserUseProxyCountryCode: null,
}

function configOf(raw = {}) {
  const cfg = {}
  for (const [key, value] of Object.entries(DEFAULTS)) {
    cfg[key] = raw[key] ?? value
  }
  return cfg
}

/** Quote a scalar as a YAML double-quoted string (JSON strings are valid YAML double-quoted). */
function yamlScalar(value) {
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return JSON.stringify(String(value))
}

/** Render a multi-line value as a YAML literal block scalar; empty lines stay truly empty. */
function yamlBlock(value) {
  const lines = String(value).replace(/\r\n/g, '\n').split('\n')
  return '|\n' + lines.map((line) => (line === '' ? '' : '  ' + line)).join('\n')
}

function sanitizeFilename(input) {
  return String(input)
    .normalize('NFC')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'recipe'
}

function asLines(value) {
  if (Array.isArray(value)) return value.map((v) => String(v).trim()).filter((v) => v.length > 0)
  if (typeof value === 'string') return value.replace(/\r\n/g, '\n').split('\n').map((v) => v.trim()).filter((v) => v.length > 0)
  throw new Error('expected an array of strings or a string')
}

// ---- canonical recipe normalization --------------------------------------

const FULLWIDTH_DIGITS = { '０': '0', '１': '1', '２': '2', '３': '3', '４': '4', '５': '5', '６': '6', '７': '7', '８': '8', '９': '9' }

function toAsciiDigits(text) {
  return String(text).replace(/[０-９]/g, (d) => FULLWIDTH_DIGITS[d])
}

function collapseSpace(text) {
  return String(text).replace(/\s+/g, ' ').trim()
}

/** Convert SRT/VTT content to one cue per line: timings, cue numbers and headers stripped. */
function normalizeSubtitle(raw) {
  const trimmed = String(raw).trim()
  let lines = []
  // YouTube json3 payloads: one cue line per event, utf8 segments joined.
  if (trimmed.startsWith('{') && trimmed.includes('"segs"')) {
    try {
      const j = JSON.parse(trimmed)
      for (const ev of j.events || []) {
        if (Array.isArray(ev.segs)) {
          const text = ev.segs.map((sg) => (sg && typeof sg.utf8 === 'string' ? sg.utf8 : '')).join('')
            .replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim()
          if (text) lines.push(text)
        }
      }
    } catch { /* fall through to the SRT/VTT path */ }
  }
  if (lines.length === 0) {
    lines = String(raw)
      .replace(/\r/g, '')
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l !== '' && !/^\d{1,4}$/.test(l) && !/-->/.test(l) && !/^(WEBVTT|NOTE|STYLE|REGION|Kind:|Language:)/i.test(l))
      .map((l) => l.replace(/<[^>]*>/g, ''))
      .map((l) => l.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&nbsp;/g, ' '))
      .map((l) => l.replace(/\s+/g, ' ').trim())
      .filter((l) => l !== '')
  }
  // Collapse consecutive duplicate lines (some tracks triplicate every cue).
  const deduped = []
  for (const line of lines) {
    if (deduped[deduped.length - 1] !== line) deduped.push(line)
  }
  return deduped.join('\n')
}

/** A group header is a short line ending in ':' (ASCII or full-width), with no colon inside the label. */
function isHeaderLine(line) {
  return /^[^:：]{1,48}[：:]$/.test(line)
}

function normalizeHeader(line) {
  return collapseSpace(line.replace(/[：:]+$/, '')) + ':'
}

function stripLeadingNumber(line) {
  const hadKeycap = /[\uFE0F\u20E3]/.test(line)
  let out = line.replace(/[\uFE0F\u20E3]/g, '')
  if (hadKeycap) out = out.replace(/^\s*\d+\s*/, '')
  return out
    .replace(/^\s*(?:step\s*\d+\s*[.:\-–]\s*|\d+\s*[.、．:：)）\-–]\s*)/i, '')
    .replace(/^\s*[①-⑳❶-❿]\s*/, '')
}

/** Ingredients: one per line, headers end with ':', sections separated by a blank line, exact duplicates removed. */
function normalizeIngredients(value) {
  const lines = asLines(value)
  const out = []
  const seen = new Set()
  for (const raw of lines) {
    let line = collapseSpace(toAsciiDigits(raw))
    if (!line) continue
    if (isHeaderLine(line)) line = normalizeHeader(line)
    const key = line.toLowerCase()
    if (!isHeaderLine(line) && seen.has(key)) continue
    seen.add(key)
    out.push(line)
  }
  const withGaps = []
  for (let i = 0; i < out.length; i += 1) {
    if (i > 0 && isHeaderLine(out[i])) withGaps.push('')
    withGaps.push(out[i])
  }
  return withGaps
}

/** A directions section header: first non-space char is '#', tolerating numbering noise in front of it. */
function isStepHeaderLine(line) {
  return /^\s*(?:\d+\s*[.、．:：)）\-–]\s*)?#/.test(line)
}

/** Normalize a section header to exactly "# Label": strip numbering, collapse spaces, drop any trailing colon. */
function normalizeStepHeader(line) {
  const label = collapseSpace(line
    .replace(/^\s*(?:\d+\s*[.、．:：)）\-–]\s*)?#\s*/, '')
    .replace(/[：:]+$/, ''))
  return '# ' + label
}

/**
 * Steps: existing numbering stripped, renumbered 1. 2. 3., restarting at 1 in each section.
 * A line whose first non-space character is '#' is a section header (`# Header`, no number, no colon).
 * A blank line separates sections, but never precedes a header that is the first line of the directions.
 */
function normalizeDirections(value) {
  const items = []
  for (const raw of asLines(value)) {
    if (isStepHeaderLine(raw)) {
      const header = normalizeStepHeader(raw)
      if (header !== '#') items.push({ kind: 'header', text: header })
      continue
    }
    const line = collapseSpace(stripLeadingNumber(toAsciiDigits(raw)))
    if (line) items.push({ kind: 'step', text: line })
  }
  const lines = []
  let counter = 0
  for (const item of items) {
    if (item.kind === 'header') {
      if (lines.length > 0) lines.push('')
      lines.push(item.text)
      counter = 0
    } else {
      counter += 1
      lines.push(`${counter}. ${item.text}`)
    }
  }
  return lines
}

/** Notes: existing bullets/numbering stripped; numbered list when multiple, plain when single. */
function normalizeNotes(value) {
  if (value === undefined || value === null || value === '') return []
  const cleaned = []
  for (const raw of asLines(value)) {
    const line = collapseSpace(toAsciiDigits(raw)).replace(/^\s*(?:[-•*]\s+|\d+\s*[.、．:：)）]\s*)/, '')
    if (line) cleaned.push(line)
  }
  if (cleaned.length <= 1) return cleaned
  return cleaned.map((line, i) => `${i + 1}. ${line}`)
}

function parseJsonLoose(text) {
  const cleaned = String(text).replace(/```(?:json)?/g, '').trim()
  const start = cleaned.indexOf('{')
  const end = cleaned.lastIndexOf('}')
  if (start === -1 || end === -1 || end <= start) throw new Error('no JSON object found in model reply')
  return JSON.parse(cleaned.slice(start, end + 1))
}

function textBlock(text) {
  return [{ type: 'text', text: String(text) }]
}

function outputSchema(shape, required = []) {
  const properties = {}
  for (const [key, spec] of Object.entries(shape)) {
    if (typeof spec === 'string') properties[key] = { type: spec }
    else properties[key] = spec
  }
  return { type: 'object', properties, required }
}

export function apply(ctx, rawConfig = {}) {
  const cfg = configOf(rawConfig)

  // ---- shared helpers -----------------------------------------------------

  const credential = async (refName) => {
    if (!REF_PATTERN.test(refName)) return undefined
    const cred = ctx.get('credentials')
    if (cred && typeof cred.resolve === 'function') {
      try {
        const hit = await cred.resolve(refName)
        if (hit && typeof hit.value === 'string' && hit.value.length > 0) return hit.value
      } catch { /* fall through to environment */ }
    }
    return process.env[refName] || undefined
  }

  const openrouterKey = async () => {
    const key = await credential('RECIPE_EXTRACTOR_OPENROUTER_API_KEY')
    if (!key) {
      throw new Error(
        'OpenRouter key missing: add RECIPE_EXTRACTOR_OPENROUTER_API_KEY under refs: in the DSH credential store (~/.dsh/.credentials.yaml)',
      )
    }
    return key
  }

  const sessionDir = async (exec) => {
    if (ctx.workingDirectory && exec && exec.agent) {
      try {
        return await ctx.workingDirectory.ensure(exec.agent, exec.signal)
      } catch { /* fall back */ }
    }
    return process.cwd()
  }

  const resolveOut = async (exec, dir) => {
    if (path.isAbsolute(dir)) return dir
    return path.resolve(await sessionDir(exec), dir)
  }

  // ---- run-scoped staging --------------------------------------------------
  // One recipe extraction = one directory under <tempDir>/runs/:
  //   runs/<slug>-<YYYYMMDD-HHMMSS>/
  //     page.dump | <host>.md | <track>.subtitles.txt | media/ | video-frames/ |
  //     ocr-sheets/ | photos/{collected,candidates,previews}/
  // The run dir is created with a plain mkdir (no recursive) so a same-second
  // collision fails loudly instead of silently mixing two runs' files.
  const timestampTag = (d = new Date()) => {
    const pad = (n) => String(n).padStart(2, '0')
    return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
  }

  const createRunDir = async (exec, slug) => {
    const runsDir = path.join(await resolveOut(exec, cfg.tempDir), 'runs')
    await fsp.mkdir(runsDir, { recursive: true })
    const dir = path.join(runsDir, `${slug}-${timestampTag()}`)
    await fsp.mkdir(dir) // no recursive: a same-second collision surfaces as EEXIST
    return dir
  }

  // A path already inside a run dir names that run.
  const runDirFromPath = (p) => {
    const m = /^(.*\/runs\/[^/]+)\//.exec(String(p))
    return m ? m[1] : ''
  }

  const runChild = (cmd, args, { signal, timeoutMs = 180000, binary = false, cwd } = {}) =>
    new Promise((resolve, reject) => {
      let child
      try {
        child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], cwd })
      } catch (error) {
        reject(error)
        return
      }
      let stdout = ''
      const chunks = []
      let stderr = ''
      const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs)
      const onAbort = () => child.kill('SIGKILL')
      if (signal) {
        if (signal.aborted) {
          clearTimeout(timer)
          child.kill('SIGKILL')
          reject(Object.assign(new Error('aborted'), { aborted: true }))
          return
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }
      child.stdout.on('data', (d) => {
        if (binary) chunks.push(d)
        else stdout += d
      })
      child.stderr.on('data', (d) => { stderr += d })
      child.on('error', (error) => {
        clearTimeout(timer)
        if (signal) signal.removeEventListener('abort', onAbort)
        reject(error)
      })
      child.on('close', (code) => {
        clearTimeout(timer)
        if (signal) signal.removeEventListener('abort', onAbort)
        if (signal && signal.aborted) {
          reject(Object.assign(new Error('aborted'), { aborted: true }))
          return
        }
        if (code !== 0) {
          reject(new Error(`command failed (exit ${code}): ${cmd} ${args.join(' ')}\n${stderr.slice(-2000)}`))
          return
        }
        resolve({ stdout: binary ? Buffer.concat(chunks) : stdout, stderr })
      })
    })

  const probe = async (mediaPath, exec) => {
    const { stdout } = await runChild(cfg.ffprobePath, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', mediaPath], { signal: exec.signal })
    const data = JSON.parse(stdout)
    const streams = Array.isArray(data.streams) ? data.streams : []
    const video = streams.find((s) => s.codec_type === 'video')
    const audio = streams.find((s) => s.codec_type === 'audio')
    const durationSec = Number.parseFloat(data.format?.duration ?? '0') || 0
    return {
      durationSec,
      hasVideo: Boolean(video),
      hasAudio: Boolean(audio),
      width: video?.width,
      height: video?.height,
      videoCodec: video?.codec_name,
      audioCodec: audio?.codec_name,
      formatName: data.format?.format_name,
    }
  }

  const dataUri = async (file, mime) => {
    const b64 = (await fsp.readFile(file)).toString('base64')
    return `data:${mime};base64,${b64}`
  }

  // ---- perceptual dedup helpers -------------------------------------------

  const popcount = (v) => {
    let n = 0
    while (v !== 0n) {
      v &= v - 1n
      n += 1
    }
    return n
  }

  /** 64-bit dHash: 9x8 grayscale via ffmpeg; resolution-invariant, so the same photo at any size hashes the same. */
  const dhash = async (file, exec) => {
    const { stdout } = await runChild(cfg.ffmpegPath, ['-v', 'error', '-i', file, '-vf', 'scale=9:8,format=gray', '-f', 'rawvideo', '-'], { signal: exec.signal, timeoutMs: 120000, binary: true })
    const bytes = stdout
    if (!Buffer.isBuffer(bytes) || bytes.length < 72) throw new Error('unexpected dhash frame size')
    let hash = 0n
    for (let r = 0; r < 8; r += 1) {
      for (let c = 0; c < 8; c += 1) {
        hash = (hash << 1n) | BigInt(bytes[r * 9 + c] > bytes[r * 9 + c + 1] ? 1 : 0)
      }
    }
    return hash
  }

  const DUP_DISTANCE = 10

  /**
   * Group near-identical images (same photo at different resolutions or zooms) by dHash
   * Hamming distance; each group contributes its largest variant. Images whose hash cannot
   * be computed stay as their own group.
   */
  const dedupByContent = async (items, exec) => {
    // dHash runs are independent: compute them in parallel waves before grouping.
    const HASH_WAVE = 16
    const hashes = new Array(items.length).fill(undefined)
    for (let i = 0; i < items.length; i += HASH_WAVE) {
      const batch = items.slice(i, i + HASH_WAVE)
      const results = await Promise.all(batch.map((item) => dhash(item.path, exec).catch(() => null)))
      for (let j = 0; j < batch.length; j += 1) hashes[i + j] = results[j]
    }
    const groups = []
    for (let idx = 0; idx < items.length; idx += 1) {
      const item = items[idx]
      const hash = hashes[idx]
      if (hash === null) {
        groups.push({ hash: null, best: item })
        continue
      }
      let placed = false
      for (const group of groups) {
        if (group.hash !== null && popcount(group.hash ^ hash) <= DUP_DISTANCE) {
          if ((item.bytes ?? 0) > (group.best.bytes ?? 0)) {
            group.best = item
            group.hash = hash
          }
          placed = true
          break
        }
      }
      if (!placed) groups.push({ hash, best: item })
    }
    return groups.map((group) => group.best)
  }

  // ---- Apify REST helpers -------------------------------------------------

  const apifyToken = async () => {
    const token = await credential('RECIPE_EXTRACTOR_APIFY_TOKEN')
    if (!token) {
      throw new Error('Apify token missing: add RECIPE_EXTRACTOR_APIFY_TOKEN under refs: in the DSH credential store (~/.dsh/.credentials.yaml)')
    }
    return token
  }

  const apifyFetch = async (path, init, exec) => {
    const token = await apifyToken()
    return fetch(`https://api.apify.com/v2/${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        ...(init && init.headers ? init.headers : {}),
      },
      signal: exec.signal,
    })
  }

  /** Run an actor, poll to a terminal state, and return its dataset items. Fails fast on any error. */
  const runActor = async (actorId, input, exec, { pollMs = 3000, maxWaitMs = 240000 } = {}) => {
    const start = await apifyFetch(`acts/${actorId}/runs`, { method: 'POST', body: JSON.stringify(input) }, exec)
    const started = await start.json().catch(() => ({}))
    if (!start.ok || !started?.data?.id) {
      const message = started?.error?.message || `${start.status} ${start.statusText}`
      throw new Error(`Apify actor ${actorId} failed to start: ${message}`)
    }
    const runId = started.data.id
    const datasetId = started.data.defaultDatasetId
    const deadline = Date.now() + maxWaitMs
    let status
    for (;;) {
      if (Date.now() > deadline) {
        throw new Error(`Apify actor ${actorId} run ${runId} did not finish within ${Math.round(maxWaitMs / 1000)}s`)
      }
      const res = await apifyFetch(`actor-runs/${runId}`, {}, exec)
      const payload = await res.json().catch(() => ({}))
      status = payload?.data?.status
      if (status === 'SUCCEEDED') break
      if (['FAILED', 'ABORTED', 'TIMED-OUT'].includes(status)) {
        throw new Error(`Apify actor ${actorId} run ${runId} ended with status ${status}: ${payload?.data?.statusMessage ?? ''}`.trim())
      }
      await new Promise((resolve) => setTimeout(resolve, pollMs))
    }
    if (!datasetId) throw new Error(`Apify actor ${actorId} run ${runId}: no dataset id returned`)
    const itemsRes = await apifyFetch(`datasets/${datasetId}/items?format=json&clean=true`, {}, exec)
    const items = await itemsRes.json().catch(() => ({}))
    return { runId, datasetId, items: Array.isArray(items) ? items : [] }
  }

  // ---- shared media helpers -----------------------------------------------

  const runYtDlp = (args, exec, opts = {}) =>
    runChild(cfg.ytDlpPath, args, { signal: exec.signal, timeoutMs: opts.timeoutMs ?? 180000, cwd: opts.cwd })

  /** Pick the best downloadable stream: the original (direct) when present, else the highest-resolution dimensioned mp4. */
  const pickBestVideoFormat = (formats) => {
    const list = Array.isArray(formats) ? formats : []
    const direct = list.find((f) => f && f.format_id === 'direct' && f.url)
    if (direct) return direct
    const dimensioned = list
      .filter((f) => f && f.url && Number(f.width) > 0 && Number(f.height) > 0 && String(f.ext).toLowerCase() === 'mp4')
      .sort((a, b) => (Number(b.height) || 0) - (Number(a.height) || 0))
    return dimensioned[0] || null
  }

  /** First subtitle track whose key matches the priority list (e.g. ['source', 'zh-CN']). */
  const pickSubtitleTrack = (tracks, priority) => {
    for (const name of priority) {
      const t = tracks && tracks[name]
      if (Array.isArray(t) && t[0] && t[0].url) return { name, url: String(t[0].url) }
    }
    return null
  }

  // ---- Firefox-family User-Agent (Mozilla product-details, cached) --------------
  // XHS risk-control exists on these hops; a realistic, current Firefox UA keeps the
  // request ordinary-looking. The version comes from Mozilla's public product-details
  // endpoint and is cached on disk for 7 days (Firefox ships ~monthly), so we query
  // the endpoint only when the cache expires.
  const FIREFOX_DETAILS_URL = 'https://product-details.mozilla.org/1.0/firefox_versions.json'
  const UA_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000
  const UA_VERSION_RE = /^\d+\.\d+(\.\d+)?$/
  let uaMemo = null

  const readUaCache = async (exec) => {
    try {
      const file = path.join(await resolveOut(exec, cfg.tempDir), '.meta', 'firefox-version.json')
      const cached = JSON.parse(await fsp.readFile(file, 'utf8'))
      if (cached && typeof cached.version === 'string' && UA_VERSION_RE.test(cached.version) && Number.isFinite(cached.fetchedAt)) {
        return { version: cached.version, fetchedAt: Number(cached.fetchedAt) }
      }
    } catch { /* no or invalid cache */ }
    return null
  }

  const writeUaCache = async (exec, version) => {
    const dir = path.join(await resolveOut(exec, cfg.tempDir), '.meta')
    await fsp.mkdir(dir, { recursive: true })
    await fsp.writeFile(path.join(dir, 'firefox-version.json'), JSON.stringify({ version, fetchedAt: Date.now() }), 'utf8')
  }

  const fetchFirefoxVersion = async (exec) => {
    const now = Date.now()
    if (uaMemo && now - uaMemo.fetchedAt < UA_CACHE_TTL_MS) return uaMemo.version
    const cached = await readUaCache(exec)
    if (cached) {
      uaMemo = cached
      // Fresh cache wins; future-dated timestamps (clock skew) count as fresh too.
      if (now - cached.fetchedAt < UA_CACHE_TTL_MS || cached.fetchedAt > now) return cached.version
    }
    let version = cached ? cached.version : '162.0'
    try {
      const res = await fetch(FIREFOX_DETAILS_URL, { signal: exec.signal })
      if (res.ok) {
        const j = await res.json()
        const v = j && typeof j.LATEST_FIREFOX_VERSION === 'string' ? j.LATEST_FIREFOX_VERSION : ''
        if (UA_VERSION_RE.test(v)) {
          version = v
          uaMemo = { version, fetchedAt: now }
          await writeUaCache(exec, version).catch(() => {})
        }
      }
    } catch (error) {
      ctx.logger?.warn(`recipe-extractor: could not refresh the Firefox UA version: ${error.message}`)
    }
    return version
  }

  const firefoxUserAgent = async (exec) => {
    const version = await fetchFirefoxVersion(exec)
    const rv = version.split('.').slice(0, 2).join('.')
    return `Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:${rv}) Gecko/20100101 Firefox/${version}`
  }

  /**
   * Parse the note's embedded `window.__INITIAL_STATE__ = {...}` object by evaluating it
   * with the JS engine itself (node:vm, sandboxed + timed out) — no hand-rolled JSON
   * unescaping or brace matching. Returns the state object, or null.
   */
  const parseInitialState = (html) => {
    const match = /window\.__INITIAL_STATE__\s*=\s*([\s\S]*?)(?:;?\s*)?<\/script>/.exec(html)
    if (!match) return null
    const expr = String(match[1]).trim().replace(/;+\s*$/, '')
    if (!expr.startsWith('{')) return null
    try {
      return vm.runInNewContext(`(${expr})`, Object.create(null), { timeout: 5000 })
    } catch { return null }
  }

  // ---- tools --------------------------------------------------------------

  const tools = []

  tools.push({
    name: 'recipe_download_media',
    description:
      'Download a media file (video, subtitle, audio) from a URL into a run\'s media folder (runs/<slug>-<ts>/media). Returns the local path.',
    parameters: {
      url: { type: 'string', required: true, description: 'HTTP(S) URL to download.' },
      filename: { type: 'string', description: 'Optional output filename; defaults to the URL basename.' },
      workDir: { type: 'string', description: 'Optional run directory (e.g. the runDir returned by another tool); the file is saved into <workDir>/media.' },
    },
    output: {
      schema: outputSchema({
        path: 'string',
        bytes: 'number',
        contentType: 'string',
        runDir: 'string',
      }, ['path', 'bytes', 'contentType']),
      render: (_args, value) => textBlock(`downloaded ${value.path} (${value.bytes} bytes, ${value.contentType})`),
    },
    timeoutMs: 300000,
    async execute(args, exec) {
      const url = String(args.url)
      if (!/^https?:\/\//i.test(url)) throw new Error('url must start with http(s)://')
      let filename = args.filename ? path.basename(String(args.filename)) : ''
      if (!filename) {
        try { filename = path.basename(new URL(url).pathname) } catch { filename = '' }
      }
      filename = sanitizeFilename(filename || 'media.bin') || 'media.bin'
      const stem = sanitizeFilename(filename.replace(/\.[^.]+$/, '')) || 'media'
      const runDir = args.workDir ? path.resolve(String(args.workDir)) : await createRunDir(exec, `media-${stem}`)
      const mediaDir = path.join(runDir, 'media')
      await fsp.mkdir(mediaDir, { recursive: true })
      const target = path.join(mediaDir, filename)
      const res = await fetch(url, { signal: exec.signal, redirect: 'follow' })
      if (!res.ok) throw new Error(`download failed: HTTP ${res.status} ${res.statusText}`)
      await pipeline(Readable.fromWeb(res.body), createWriteStream(target))
      const stat = await fsp.stat(target)
      return {
        path: target,
        bytes: stat.size,
        contentType: res.headers.get('content-type') || '',
        runDir,
      }
    },
  })

  tools.push({
    name: 'recipe_probe_media',
    description:
      'Inspect a local media file with ffprobe. Returns duration, whether it has audio/video streams, codecs, and dimensions.',
    parameters: {
      mediaPath: { type: 'string', required: true, description: 'Absolute path to the media file.' },
    },
    output: {
      schema: outputSchema({
        durationSec: 'number',
        hasVideo: 'boolean',
        hasAudio: 'boolean',
        width: 'number',
        height: 'number',
        videoCodec: 'string',
        audioCodec: 'string',
        formatName: 'string',
      }, ['durationSec', 'hasVideo', 'hasAudio']),
      render: (_args, value) => textBlock(JSON.stringify(value, null, 2)),
    },
    timeoutMs: 60000,
    async execute(args, exec) {
      return probe(String(args.mediaPath), exec)
    },
  })

  tools.push({
    name: 'recipe_extract_audio',
    description:
      'Extract a 16 kHz mono PCM WAV audio track from a video with ffmpeg, for ASR. '
      + 'Fails when the media has no audio or exceeds maxSeconds (default plugin cap).',
    parameters: {
      videoPath: { type: 'string', required: true, description: 'Absolute path to the video file.' },
      outputPath: { type: 'string', description: 'Optional absolute output path; defaults to <video>.wav next to the video.' },
    },
    output: {
      schema: outputSchema({
        path: 'string',
        durationSec: 'number',
      }, ['path', 'durationSec']),
      render: (_args, value) => textBlock(`audio extracted: ${value.path} (${Math.round(value.durationSec)}s)`),
    },
    timeoutMs: 600000,
    async execute(args, exec) {
      const videoPath = String(args.videoPath)
      const info = await probe(videoPath, exec)
      if (!info.hasAudio) throw new Error('the media has no audio stream')
      const outputPath = args.outputPath
        ? String(args.outputPath)
        : (/\.(mp4|webm|mkv|mov|m4v|mp3|m4a|wav|flac|aac)$/i.test(path.basename(videoPath)) ? videoPath.replace(/\.[^.]+$/, '') : videoPath) + '.wav'
      await runChild(cfg.ffmpegPath, ['-y', '-i', videoPath, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', outputPath], { signal: exec.signal, timeoutMs: 600000 })
      return { path: outputPath, durationSec: info.durationSec }
    },
  })

  tools.push({
    name: 'recipe_extract_frames',
    description:
      'Sample frames from a video with ffmpeg (scaled to max 1280 px wide) and build 4x4 contact sheets for frame judging by the OCR model. '
      + 'The sampling is spread evenly across the sampled span: effective interval = max(minIntervalSec, span/maxFrames), where span is the '
      + 'whole video or the union of the optional headSec/tailSec windows (merged when they overlap). Use minIntervalSec 1 and maxFrames 360 '
      + 'for OCR; minIntervalSec 1, maxFrames 120, headSec 180, tailSec 300 for photo candidates.',
    parameters: {
      videoPath: { type: 'string', required: true, description: 'Absolute path to the video file.' },
      minIntervalSec: { type: 'number', required: true, description: 'Minimum seconds between sampled frames (density floor).' },
      maxFrames: { type: 'number', required: true, description: 'Frame budget, spread evenly across the sampled span.' },
      headSec: { type: 'number', description: 'Optional: also sample the first N seconds (photo windows).' },
      tailSec: { type: 'number', description: 'Optional: also sample the last N seconds (photo windows).' },
      workDir: { type: 'string', description: 'Optional run directory (e.g. the runDir returned by another tool). Defaults to a fresh run directory.' },
      purpose: { type: 'string', required: true, description: "Which pipeline the frames serve: 'ocr' writes frames to <workDir>/ocr/video-frames and contact sheets to <workDir>/ocr/sheets; 'photo' writes frames to <workDir>/photos/video-frames and builds no sheets." },
    },
    output: {
      schema: outputSchema({
        framesDir: 'string',
        sheetsDir: 'string',
        frames: { type: 'array', items: { type: 'string' } },
        sheets: { type: 'array', items: { type: 'string' } },
        durationSec: 'number',
        intervalSec: 'number',
        runDir: 'string',
      }, ['framesDir', 'sheetsDir', 'frames', 'sheets', 'durationSec', 'intervalSec']),
      render: (_args, value) => textBlock(`extracted ${value.frames.length} frames to ${value.framesDir}${value.sheets.length > 0 ? `; ${value.sheets.length} contact sheet(s) in ${value.sheetsDir}` : ' (no contact sheets)'}`),
    },
    timeoutMs: 600000,
    async execute(args, exec) {
      const videoPath = String(args.videoPath)
      const minInterval = Number(args.minIntervalSec)
      const maxFrames = Number(args.maxFrames)
      if (!(minInterval > 0) || !(maxFrames > 0)) throw new Error('minIntervalSec and maxFrames must be positive')
      const info = await probe(videoPath, exec)
      const duration = info.durationSec
      const head = args.headSec != null ? Math.min(Math.max(Number(args.headSec), 0), duration) : null
      const tailSec = args.tailSec != null ? Math.min(Math.max(Number(args.tailSec), 0), duration) : null
      const tailStart = tailSec != null ? Math.max(0, duration - tailSec) : null
      const windowsOverlap = head != null && tailSec != null && head + tailSec >= duration
      const hasWindows = !windowsOverlap && (head != null || tailSec != null)
      const span = hasWindows ? (head ?? 0) + (tailSec ?? 0) : duration
      const interval = Math.max(minInterval, span / maxFrames)
      const stem = sanitizeFilename(path.basename(videoPath).replace(/\.[^.]+$/, '')) || 'video'
      const runDir = args.workDir ? path.resolve(String(args.workDir)) : await createRunDir(exec, stem)
      const purpose = String(args.purpose || '').toLowerCase()
      if (purpose !== 'ocr' && purpose !== 'photo') {
        throw new Error("purpose is required and must be 'ocr' or 'photo'")
      }
      const isPhoto = purpose === 'photo'
      const framesDir = path.join(runDir, isPhoto ? 'photos' : 'ocr', 'video-frames')
      const sheetsDir = path.join(runDir, 'ocr', 'sheets')
      await fsp.mkdir(framesDir, { recursive: true })
      await fsp.mkdir(sheetsDir, { recursive: true })
      const scale = Number(cfg.frameScale) || 1280
      const vf = `fps=1/${interval},scale='min(${scale},iw)':-2`
      if (!hasWindows) {
        await runChild(cfg.ffmpegPath, [
          '-y', '-i', videoPath,
          '-vf', vf,
          '-q:v', '3', '-frames:v', String(maxFrames),
          path.join(framesDir, 'frame_%04d.jpg'),
        ], { signal: exec.signal, timeoutMs: 600000 })
      } else {
        // One pass per window, fps on the trimmed input: a single-pass select
        // interacts badly with fps on videos whose timestamps are irregular
        // (frames leak from between the windows or the stream collapses).
        const runs = []
        if (head != null) runs.push({ from: 0, to: head, cap: Math.ceil(head / interval) })
        if (tailStart != null) runs.push({ from: tailStart, to: duration, cap: Math.ceil(tailSec / interval) })
        for (const run of runs) {
          // Continue the numbering where the previous pass stopped so the
          // sheet-building pass below reads one continuous frame_%04d sequence.
          const existing = (await fsp.readdir(framesDir)).filter((f) => f.endsWith('.jpg')).length
          await runChild(cfg.ffmpegPath, [
            '-y', '-ss', String(run.from), '-i', videoPath,
            '-t', String(run.to - run.from),
            '-vf', vf,
            '-q:v', '3', '-frames:v', String(run.cap),
            '-start_number', String(existing + 1),
            path.join(framesDir, 'frame_%04d.jpg'),
          ], { signal: exec.signal, timeoutMs: 600000 })
        }
      }
      const frames = (await fsp.readdir(framesDir)).filter((f) => f.endsWith('.jpg')).sort().map((f) => path.join(framesDir, f))
      let sheets = []
      if (!isPhoto) {
        const sheetCount = Math.max(1, Math.ceil(frames.length / 16))
        const sheetScale = Number(cfg.sheetScale) || 480
        await runChild(cfg.ffmpegPath, [
          '-y', '-start_number', '1',
          '-i', path.join(framesDir, 'frame_%04d.jpg'),
          '-vf', `scale='min(${sheetScale},iw)':-2,tile=4x4`,
          '-frames:v', String(sheetCount),
          '-q:v', '3',
          path.join(sheetsDir, 'sheet_%02d.jpg'),
        ], { signal: exec.signal, timeoutMs: 600000 })
        sheets = (await fsp.readdir(sheetsDir)).filter((f) => f.endsWith('.jpg')).sort().map((f) => path.join(sheetsDir, f))
      }
      return { framesDir, sheetsDir, frames, sheets, durationSec: info.durationSec, intervalSec: interval, runDir }
    },
  })

  tools.push({
    name: 'recipe_asr_transcribe',
    description:
      'Transcribe a local WAV audio file with the OpenRouter speech-to-text endpoint '
      + '(model qwen/qwen3-asr-1.7b by default). Long audio is chunked automatically: '
      + 'WAV files over ~24 MB are split into ~9-minute segments, transcribed sequentially, '
      + 'and concatenated into one transcript. Returns the transcript text.',
    parameters: {
      audioPath: { type: 'string', required: true, description: 'Absolute path to the WAV audio file.' },
      language: { type: 'string', description: 'Optional ISO-639-1 language hint, e.g. zh, en, fr. Auto-detected when omitted.' },
      prompt: { type: 'string', description: 'Optional domain hint to bias recognition, e.g. cooking terms.' },
    },
    output: {
      schema: outputSchema({
        text: 'string',
        model: 'string',
        durationSec: 'number',
        costUsd: 'number',
      }, ['text', 'model']),
      render: (_args, value) => textBlock(value.text),
    },
    timeoutMs: 600000,
    async execute(args, exec) {
      const audioPath = String(args.audioPath)
      const stat = await fsp.stat(audioPath)
      const key = await openrouterKey()
      const transcribeBuffer = async (buf) => {
        const body = {
          model: cfg.asrModel,
          input_audio: { data: buf.toString('base64'), format: 'wav' },
          response_format: 'json',
        }
        if (args.language) body.language = String(args.language)
        if (args.prompt) body.prompt = String(args.prompt)
        const res = await fetch(`${cfg.openrouterBaseUrl}/audio/transcriptions`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: exec.signal,
        })
        const payload = await res.json().catch(() => ({}))
        if (!res.ok) {
          const message = payload?.error?.message || `${res.status} ${res.statusText}`
          if (res.status === 401) throw new Error(`OpenRouter rejected the key: ${message} — check RECIPE_EXTRACTOR_OPENROUTER_API_KEY in the DSH credential store`)
          if (res.status === 402) throw new Error(`OpenRouter credits exhausted: ${message}`)
          throw new Error(`OpenRouter transcription failed: ${message}`)
        }
        const text = typeof payload.text === 'string' ? payload.text : ''
        if (!text) throw new Error(`transcription returned no text: ${JSON.stringify(payload).slice(0, 400)}`)
        return { text, seconds: payload.usage?.seconds ?? 0, cost: payload.usage?.cost ?? 0 }
      }
      const maxBytes = 24 * 1024 * 1024
      if (stat.size <= maxBytes) {
        const one = await transcribeBuffer(await fsp.readFile(audioPath))
        return { text: one.text, model: cfg.asrModel, durationSec: one.seconds, costUsd: one.cost }
      }
      // Chunked path: split into ~9-minute segments and transcribe sequentially.
      const segDir = path.join(path.dirname(audioPath), `.asr-chunks-${Date.now()}`)
      await fsp.mkdir(segDir, { recursive: true })
      try {
        await runChild(cfg.ffmpegPath, [
          '-y', '-i', audioPath,
          '-f', 'segment', '-segment_time', '540', '-c:a', 'pcm_s16le',
          path.join(segDir, 'seg_%03d.wav'),
        ], { signal: exec.signal, timeoutMs: 600000 })
        const segs = (await fsp.readdir(segDir)).filter((f) => f.endsWith('.wav')).sort()
        const parts = []
        let totalSec = 0
        let totalCost = 0
        for (const seg of segs) {
          const one = await transcribeBuffer(await fsp.readFile(path.join(segDir, seg)))
          if (one.text) parts.push(one.text)
          totalSec += one.seconds
          totalCost += one.cost
        }
        if (parts.length === 0) throw new Error('chunked transcription returned no text')
        return { text: parts.join(' '), model: cfg.asrModel, durationSec: totalSec, costUsd: totalCost }
      } finally {
        await fsp.rm(segDir, { recursive: true, force: true }).catch(() => {})
      }
    },
  })

  tools.push({
    name: 'recipe_ocr_frames',
    description:
      'OCR video frames with the OpenRouter vision model (perceptron/perceptron-mk1 by default). '
      + 'Stage 1 judges the contact sheets and picks frames that carry recipe text '
      + '(ingredients, steps, quantities, tips, burned-in subtitles). Stage 2 transcribes the '
      + 'text in the selected frames, dropping duplicate transcriptions. Returns the combined extracted text.',
    parameters: {
      framesDir: { type: 'string', required: true, description: 'Run directory containing the ocr/ subdirectory (video-frames/ + sheets/) produced by recipe_extract_frames with purpose: ocr.' },
      hint: { type: 'string', description: 'Optional hint about the recipe language or topic.' },
    },
    output: {
      schema: outputSchema({
        selectedIndices: { type: 'array', items: { type: 'number' } },
        transcriptions: {
          type: 'array',
          items: {
            type: 'object',
            properties: { index: { type: 'number' }, text: { type: 'string' } },
            required: ['index', 'text'],
          },
        },
        combinedText: 'string',
        model: 'string',
      }, ['selectedIndices', 'transcriptions', 'combinedText', 'model']),
      render: (_args, value) => textBlock(value.combinedText || '(no recipe text found in the frames)'),
    },
    timeoutMs: 900000,
    async execute(args, exec) {
      const framesDir = String(args.framesDir)
      const framesPath = path.join(framesDir, 'ocr', 'video-frames')
      const sheetsPath = path.join(framesDir, 'ocr', 'sheets')
      const frames = (await fsp.readdir(framesPath)).filter((f) => f.endsWith('.jpg')).sort()
      const sheets = (await fsp.readdir(sheetsPath)).filter((f) => f.endsWith('.jpg')).sort()
      if (frames.length === 0) throw new Error('no frames found under ' + framesPath)

      const key = await openrouterKey()
      const chat = async (messages) => {
        const res = await fetch(`${cfg.openrouterBaseUrl}/chat/completions`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: cfg.ocrModel, provider: { sort: 'latency' }, messages }),
          signal: exec.signal,
        })
        const payload = await res.json().catch(() => ({}))
        if (!res.ok) {
          const message = payload?.error?.message || `${res.status} ${res.statusText}`
          if (res.status === 401) throw new Error(`OpenRouter rejected the key: ${message} — check RECIPE_EXTRACTOR_OPENROUTER_API_KEY in the DSH credential store`)
          if (res.status === 402) throw new Error(`OpenRouter credits exhausted: ${message}`)
          throw new Error(`OpenRouter OCR failed: ${message}`)
        }
        return payload.choices?.[0]?.message?.content ?? ''
      }

      // Stage 1: judge the contact sheets. Sheet k (1-based) holds frames (k-1)*16+1 .. k*16.
      const hint = args.hint ? ` The recipe language hint: ${String(args.hint)}.` : ''
      const judgePrompt =
        'You are helping extract a recipe from a cooking video. These are contact sheets of sampled frames. '
        + 'Each sheet is a 4x4 grid; sheet k (1-based) contains frames (k-1)*16+1 through k*16, in reading order. '
        + 'Identify the frames that contain recipe-relevant text: ingredient lists, quantities, cooking steps, tips, '
        + 'or burned-in subtitles carrying recipe information. Ignore logos, watermarks, usernames, and decorative text. '
        + hint
        + ' Reply with ONLY a JSON object of the form {"frames": [<1-based frame indices>]}, sorted ascending.'
      const judgeMessage = async (sheetPaths) => {
        const images = []
        for (const sheet of sheetPaths) {
          images.push({ type: 'image_url', image_url: { url: await dataUri(sheet, 'image/jpeg') } })
        }
        return [{ role: 'user', content: [{ type: 'text', text: judgePrompt }, ...images] }]
      }
      const judgeReply = await (async () => {
        const allSheets = sheets.map((sheet) => path.join(sheetsPath, sheet))
        try {
          return await chat(judgeMessage(allSheets))
        } catch (firstError) {
          // Provider-side rejection (502/529) usually means too many image tokens;
          // retry with the first sheet alone before giving up on judging.
          const single = allSheets.slice(0, 1)
          if (single.length < allSheets.length) {
            ctx.logger?.warn(`recipe-extractor: OCR judging failed with all sheets, retrying with 1 sheet: ${firstError.message}`)
            try {
              return await chat(judgeMessage(single))
            } catch (secondError) {
              ctx.logger?.warn(`recipe-extractor: OCR judging failed entirely, falling back to first frames: ${secondError.message}`)
              return ''
            }
          }
          ctx.logger?.warn(`recipe-extractor: OCR judging failed, falling back to first frames: ${firstError.message}`)
          return ''
        }
      })()
      let selected = []
      try {
        const parsed = parseJsonLoose(judgeReply)
        if (Array.isArray(parsed.frames)) selected = parsed.frames.map(Number).filter((n) => Number.isInteger(n) && n >= 1 && n <= frames.length)
      } catch { /* fall through: use the first frames */ }
      if (selected.length === 0) selected = [1, 2, 3]
      selected = [...new Set(selected)].sort((a, b) => a - b)

      // Stage 2: transcribe the selected frames, 4 images per call; duplicate
      // transcriptions (identical text on several frames) are dropped.
      const batchSize = 4
      const transcriptions = []
      const seenTexts = new Set()
      for (let i = 0; i < selected.length; i += batchSize) {
        const batch = selected.slice(i, i + batchSize)
        const images = []
        for (const index of batch) {
          images.push({ type: 'image_url', image_url: { url: await dataUri(path.join(framesPath, `frame_${String(index).padStart(4, '0')}.jpg`), 'image/jpeg') } })
        }
        const transcribePrompt =
          `Transcribe ALL text visible in each image, exactly as written, preserving the original language, characters, `
          + `numbers and units. The images are numbered: ${batch.join(', ')}. Output format:\n`
          + batch.map((n) => `[${n}] <all visible text>`).join('\n')
        const reply = await chat([
          { role: 'user', content: [{ type: 'text', text: transcribePrompt }, ...images] },
        ])
        for (const index of batch) {
          const re = new RegExp(`\\[${index}\\]\\s*([\\s\\S]*?)(?=\\n\\[\\d+\\]|$)`)
          const match = reply.match(re)
          const text = (match ? match[1] : '').trim()
          if (!text) continue
          const norm = text.toLowerCase().replace(/\s+/g, ' ')
          if (seenTexts.has(norm)) continue
          seenTexts.add(norm)
          transcriptions.push({ index, text })
        }
      }
      const combinedText = transcriptions.map((t) => `[frame ${t.index}] ${t.text}`).join('\n')
      return { selectedIndices: selected, transcriptions, combinedText, model: cfg.ocrModel }
    },
  })

  tools.push({
    name: 'recipe_fetch_web_text',
    description:
      'Fetch a recipe web page as clean markdown through the Apify web-fetch actor (paid, per fetched page — intended usage). '
      + 'Saves the markdown to a .md file in the plugin temp folder and returns the file path with a short preview. '
      + 'Fails fast: on any Apify error this tool throws with the run details; report the error to the user, do not improvise alternative fetch methods.',
    parameters: {
      url: { type: 'string', required: true, description: 'HTTP(S) URL of the recipe page to fetch.' },
      workDir: { type: 'string', description: 'Optional run directory; the markdown is saved as <workDir>/<host-slug>.md. Defaults to a fresh run directory.' },
    },
    output: {
      schema: outputSchema({
        path: 'string',
        title: 'string',
        sourceUrl: 'string',
        runId: 'string',
        chars: 'number',
        preview: 'string',
        runDir: 'string',
      }, ['path', 'sourceUrl']),
      render: (_args, value) => textBlock(
        `saved ${value.path} (${value.chars} chars) via Apify run ${value.runId}\n\n`
        + (value.title ? `title: ${value.title}\n\n` : '')
        + (value.preview ? `--- preview (first 1500 chars) ---\n${value.preview}\n\n` : '')
        + 'read the full text with the read tool, in chunks for long pages.',
      ),
    },
    timeoutMs: 300000,
    async execute(args, exec) {
      const url = String(args.url)
      if (!/^https?:\/\//i.test(url)) throw new Error('url must start with http(s)://')
      const parsed = new URL(url)
      const { runId, items } = await runActor('apify~web-fetch', { url }, exec)
      const item = items[0] ?? {}
      const markdown = typeof item.markdown === 'string' ? item.markdown : ''
      if (!markdown) throw new Error(`Apify web-fetch run ${runId} returned no markdown for ${url}`)
      const slug = sanitizeFilename(`${parsed.hostname}-${path.basename(parsed.pathname).replace(/\.[^.]+$/, '') || 'page'}`) || 'page'
      const runDir = args.workDir ? path.resolve(String(args.workDir)) : await createRunDir(exec, slug)
      const file = path.join(runDir, `${slug}.md`)
      await fsp.writeFile(file, markdown, 'utf8')
      const preview = markdown.length > 1500 ? `${markdown.slice(0, 1500)}…` : markdown
      return {
        path: file,
        title: typeof item.metadata?.title === 'string' ? item.metadata.title : '',
        sourceUrl: typeof item.metadata?.canonicalUrl === 'string'
          ? item.metadata.canonicalUrl
          : (typeof item.fetch?.loadedUrl === 'string' ? item.fetch.loadedUrl : url),
        runId,
        chars: markdown.length,
        preview,
        runDir,
      }
    },
  })

  tools.push({
    name: 'recipe_browser_dual_units',
    description:
      'Get both unit systems for a recipe page via Browser Use (paid, ~cents per use): a cloud browser agent finds the unit toggle and '
      + 'returns the ingredient rows with both displayed quantities ({name, qtyDefault, qtyToggled}; section headers are skipped). A '
      + 'strict copyist prompt forbids the agent from converting or inventing values. Returns found=false with a reason when the page '
      + 'has no toggle, the key is missing, the run fails or times out, or validation fails — the caller should then keep the '
      + 'single-system ingredients.',
    parameters: {
      url: { type: 'string', required: true, description: 'HTTP(S) URL of the recipe page.' },
    },
    output: {
      schema: outputSchema({
        found: 'boolean',
        defaultSystem: 'string',
        toggledSystem: 'string',
        rows: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              qtyDefault: { type: 'string' },
              qtyToggled: { type: 'string' },
            },
            required: ['name', 'qtyDefault', 'qtyToggled'],
          },
        },
        runId: 'string',
        costUsd: 'string',
        usedResidentialProxy: 'boolean',
        reason: 'string',
        message: 'string',
      }, ['found']),
      render: (_args, value) => textBlock(
        value.found
          ? `dual units captured (${value.defaultSystem} -> ${value.toggledSystem}): Browser Use run ${value.runId}, cost $${value.costUsd}${value.usedResidentialProxy ? ' (residential proxy)' : ' (direct)'}\n\n`
            + value.rows.map((r) => `${r.name}  [${r.qtyDefault} → ${r.qtyToggled}]`).join('\n')
          : `dual units skipped: ${value.reason}${value.message ? ` — ${value.message}` : ''}`,
      ),
    },
    timeoutMs: 300000,
    async execute(args, exec) {
      const url = String(args.url)
      if (!/^https?:\/\//i.test(url)) throw new Error('url must start with http(s)://')

      const skip = (reason, message = '') => ({
        found: false,
        defaultSystem: '',
        toggledSystem: '',
        rows: [],
        runId: '',
        costUsd: '',
        usedResidentialProxy: false,
        reason,
        message,
      })

      if (cfg.browserUseEnabled === false) return skip('disabled', 'browserUseEnabled is false in the plugin config')
      const key = await credential('RECIPE_EXTRACTOR_BROWSER_USE_API_KEY')
      if (!key) return skip('missing-key', 'add RECIPE_EXTRACTOR_BROWSER_USE_API_KEY to the DSH credential store')

      const buFetch = async (path, init = {}, withSignal = true) => {
        return fetch(`${cfg.browserUseBaseUrl}/api/v4/${path}`, {
          ...init,
          headers: {
            'X-Browser-Use-API-Key': key,
            'Content-Type': 'application/json',
            ...(init.headers ?? {}),
          },
          ...(withSignal ? { signal: exec.signal } : {}),
        })
      }

      const task =
        'You are a copyist, not a calculator. Your ONLY job is to transcribe exactly what the page displays. '
        + 'Never convert, calculate, round, or translate units — not even mentally. Your own knowledge of unit conversions must not be used anywhere in this task.\n\n'
        + `Page: ${url}\n\n`
        + 'Steps:\n'
        + '1. Wait for the page to finish loading, then locate the ingredient list. Scroll through ALL of it so every row is rendered (lazy-loaded rows must not be skipped).\n'
        + '2. Record which unit system is currently displayed.\n'
        + '3. Walk the list row by row, top to bottom, and transcribe ONE ROW AT A TIME: read a row, write its name and quantities immediately, then move to the next row. Never read the whole list first and write it afterwards.\n'
        + '   For each INGREDIENT row capture:\n'
        + '   - name: the ingredient\'s name text, copied from its own text element,\n'
        + '   - qtyDefault: the row\'s quantity + unit text, copied from the row\'s own quantity element, exactly as displayed (e.g. "¼ cup", "60ml", "2⅓ cups"), or empty when the row shows none.\n'
        + '   Copy the name and the quantity from their separate text elements — never reconstruct them from the row\'s visual layout.\n'
        + '   Skip section header rows entirely (e.g. "PASTA", "BECHAMEL") — list only the ingredient rows.\n'
        + '   Copy characters as displayed: keep "¼" as "¼", "60ml" as "60ml", "2 1/3" as "2 1/3". Do not normalize, re-space, re-case, or reorder.\n'
        + '   Completeness: every row that displays a quantity in either system must have BOTH qtyDefault and qtyToggled filled. Only rows that show no quantity at all get two empty strings. Never leave one side empty for a row that shows a quantity.\n'
        + '4. Find the unit-system toggle and click it. Wait for the list to update.\n'
        + '5. Walk the SAME rows in the SAME order and capture qtyToggled for each — the quantity + unit text now displayed. '
        + 'If a row\'s displayed quantity did not change, copy the identical text again; identical values are correct, not a mistake to fix.\n'
        + '6. Audit: re-read the list top to bottom once more and compare each written row against the page. Correct every discrepancy, and re-check every empty quantity field in particular.\n\n'
        + 'Rules that override everything else:\n'
        + '- The page is the truth, not your conversion knowledge. If metric mode displays "100ml milk", write "100ml milk" — never "80ml", "3.5oz", or anything derived from the other column.\n'
        + '- Never fix, merge, split, reorder, or omit rows.\n'
        + '- If any row is not clearly readable, return found=false and stop — never estimate.'
      const outputSchema = {
        type: 'object',
        additionalProperties: false,
        properties: {
          found: { type: 'boolean', description: 'false when the page has no unit toggle' },
          defaultSystem: { type: 'string', description: 'unit system shown before the toggle (metric or imperial)' },
          toggledSystem: { type: 'string', description: 'unit system shown after the toggle' },
          rows: {
            type: 'array',
            description: 'ingredient rows in display order (section headers are skipped)',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                name: { type: 'string', description: 'ingredient name as displayed' },
                qtyDefault: { type: 'string', description: 'quantity + unit before the toggle' },
                qtyToggled: { type: 'string', description: 'quantity + unit after the toggle' },
              },
              required: ['name', 'qtyDefault', 'qtyToggled'],
            },
          },
        },
        required: ['found', 'defaultSystem', 'toggledSystem', 'rows'],
      }

      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

      // One full attempt (create + poll + fetch). Returns { hardSkip } for non-retryable
      // errors, or { runId, status, summary, out, costUsd, proxyCountry } for the rest.
      const runOnce = async (proxyCountryCode) => {
        const startRes = await buFetch('runs', {
          method: 'POST',
          body: JSON.stringify({
            task,
            outputSchema,
            model: cfg.browserUseModel,
            modelParams: { reasoning: { effort: cfg.browserUseReasoning } },
            browserSettings: { proxyCountryCode },
          }),
        })
        if (startRes.status === 402) {
          const detail = await startRes.json().catch(() => ({}))
          const message = typeof detail?.detail === 'string' ? detail.detail : String(detail?.detail?.message ?? 'no credits available')
          return { hardSkip: skip('credits', message) }
        }
        if (startRes.status === 401 || startRes.status === 403) {
          return { hardSkip: skip('auth', `Browser Use rejected the API key (HTTP ${startRes.status})`) }
        }
        if (!startRes.ok) return { hardSkip: skip('api-error', `run creation failed (HTTP ${startRes.status})`) }
        const created = await startRes.json().catch(() => ({}))
        const runId = created?.id
        if (!runId) return { hardSkip: skip('api-error', 'run creation returned no run id') }

        const cancelBestEffort = async () => {
          await buFetch(`runs/${runId}/cancel`, { method: 'POST' }, false).catch(() => {})
        }

        const maxWaitMs = (Number(cfg.browserUseMaxWaitSec) || 240) * 1000
        const deadline = Date.now() + maxWaitMs
        let status = ''
        try {
          for (;;) {
            if (exec.signal && exec.signal.aborted) {
              await cancelBestEffort()
              return { hardSkip: skip('cancelled', 'the tool call was aborted; the Browser Use run was cancelled') }
            }
            if (Date.now() > deadline) {
              await cancelBestEffort()
              return { hardSkip: skip('timeout', `the Browser Use run did not finish within ${Math.round(maxWaitMs / 1000)}s and was cancelled`) }
            }
            const stRes = await buFetch(`runs/${runId}/status`)
            if (stRes.status === 429 || stRes.status === 409) {
              const retryAfter = Number.parseInt(stRes.headers.get('retry-after') ?? '', 10)
              await sleep(Number.isFinite(retryAfter) ? retryAfter * 1000 : 3000)
              continue
            }
            if (!stRes.ok) return { hardSkip: skip('api-error', `status poll failed (HTTP ${stRes.status})`) }
            status = (await stRes.json().catch(() => ({})))?.status ?? ''
            if (['completed', 'failed', 'cancelled'].includes(status)) break
            await sleep(3000)
          }
        } catch (error) {
          if (exec.signal && exec.signal.aborted) {
            await cancelBestEffort()
            return { hardSkip: skip('cancelled', 'the tool call was aborted; the Browser Use run was cancelled') }
          }
          return { hardSkip: skip('api-error', String(error?.message ?? error)) }
        }

        const summary = await buFetch(`runs/${runId}`).then((r) => r.json()).catch(() => ({}))
        return {
          runId,
          status,
          summary,
          out: summary?.output ?? null,
          costUsd: typeof summary?.totalCostUsd === 'string' ? summary.totalCostUsd : '',
          proxyCountry: proxyCountryCode,
        }
      }

      const configuredProxy = cfg.browserUseProxyCountryCode ?? null
      let attempt = await runOnce(configuredProxy)
      if (attempt.hardSkip) return attempt.hardSkip

      // A direct attempt that failed (or produced no structured output) looks blocked:
      // retry once through the residential proxy when we are not already using it.
      const blockish = attempt.status !== 'completed' || attempt.out === null
      if (blockish && attempt.status !== 'cancelled' && configuredProxy !== 'us') {
        const retry = await runOnce('us')
        if (retry.hardSkip) return retry.hardSkip
        attempt = retry
      }

      const { runId, status, summary, out, costUsd } = attempt
      const usedResidentialProxy = attempt.proxyCountry !== null

      if (status !== 'completed') {
        return { ...skip(`run-${status}`, typeof summary?.error === 'string' ? summary.error : ''), runId, costUsd }
      }
      if (out === null) {
        return { ...skip('validation-failed', 'the run returned no structured output'), runId, costUsd }
      }

      if (out.found !== true) return { ...skip('no-toggle'), runId, costUsd }

      const rows = (Array.isArray(out.rows) ? out.rows : [])
        .map((r) => ({
          name: String(r?.name ?? '').trim(),
          qtyDefault: String(r?.qtyDefault ?? ''),
          qtyToggled: String(r?.qtyToggled ?? ''),
        }))
        .filter((r) => r.name !== '')
      if (rows.length === 0) {
        return { ...skip('validation-failed', 'the agent returned empty ingredient rows'), runId, costUsd }
      }

      // Light validation per the user's rule: at least some row amounts differ after
      // toggling. Pairing/consolidation is the main agent's job (ground truth = the
      // fetched recipe text; rows are matched to it by name).
      const anyChange = rows.some((r) => r.qtyDefault.trim() !== r.qtyToggled.trim())
      if (!anyChange) return { ...skip('no-change', 'the toggle did not change any ingredient amounts'), runId, costUsd }

      return {
        found: true,
        defaultSystem: typeof out.defaultSystem === 'string' ? out.defaultSystem : '',
        toggledSystem: typeof out.toggledSystem === 'string' ? out.toggledSystem : '',
        rows,
        runId,
        costUsd,
        usedResidentialProxy,
        reason: '',
        message: '',
      }
    },
  })

  tools.push({
    name: 'recipe_canonicalize_ingredients',
    description:
      'Canonicalize ingredient lines for every recipe source: metric-first output (X g solids, X g / Y ml liquids), '
      + 'typography normalization on every line (space before units, short tokens, en-dash ranges, unicode fractions), and metric '
      + 'fill-in for imperial volume/weight lines using the bundled ExactCup density tables. Volume lines (cup/tbsp/tsp/fl oz) get '
      + 'grams from density when the ingredient is in the table; weight lines (oz/lb) get exact grams; butter sticks convert at '
      + '115 g per stick (only when the ingredient is butter). Liquids always get the full metric pair (grams AND millilitres) plus a '
      + 'computed Canadian cup/Tbsp/tsp reference when the line has none (250-ml cup, US Tbsp/tsp). Metric lines and non-English '
      + 'source text pass through with typography only; originals stay verbatim in parentheses. Returns per-line canonical lines; '
      + 'the caller applies name casing and splits combined lines.',
    parameters: {
      ingredients: { type: 'array', items: { type: 'string' }, required: true, description: 'Ingredient lines to check, e.g. "1 cup all-purpose flour", "8 oz mozzarella", "250 ml milk". The cup/tbsp convention (us/metric/australian) is inferred from the lines\' own dual-value pairs, falling back to us.' },
    },
    output: {
      schema: outputSchema({
        computed: 'number',
        unitSystem: 'string',
        results: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              line: { type: 'string' },
              matched: { type: 'boolean' },
              reason: { type: 'string' },
              merged: { type: 'string' },
              computedText: { type: 'string' },
              gramsMin: { type: 'number' },
              gramsMax: { type: 'number' },
              mlMin: { type: 'number' },
              mlMax: { type: 'number' },
            },
            required: ['line', 'matched'],
          },
        },
      }, ['computed', 'results']),
      render: (_args, value) => textBlock(
        `computed metric weights for ${value.computed} line(s) (unitSystem: ${value.unitSystem})\n\n`
        + value.results.map((r) => (r.matched ? `✓ ${r.merged}` : `· ${r.merged}${r.reason ? `  [${r.reason}]` : ''}`)).join('\n'),
      ),
    },
    timeoutMs: 30000,
    async execute(args, exec) {
      const lines = Array.isArray(args.ingredients) ? args.ingredients.map(String) : []
      if (lines.length === 0) throw new Error('ingredients must be a non-empty array')

      let unitsData
      let densityTable
      try {
        unitsData = JSON.parse(readFileSync(new URL('./data/units.json', import.meta.url), 'utf8'))
        densityTable = JSON.parse(readFileSync(new URL('./data/ingredient-density.json', import.meta.url), 'utf8'))
      } catch (error) {
        throw new Error(`cannot read bundled density data: ${error.message}`)
      }
      const volumeMl = unitsData.volume_ml ?? {}
      const weightGrams = unitsData.weight_grams ?? {}
      const entries = (Array.isArray(densityTable) ? densityTable : []).map((e) => ({
        slug: String(e.slug ?? ''),
        names: [e.name, ...(Array.isArray(e.aliases) ? e.aliases : [])].map((n) => String(n).toLowerCase()),
        gramsPerUsCup: Number(e.grams_per_us_cup),
      })).filter((e) => e.gramsPerUsCup > 0)

      // Conservative matching: the line's text must contain the full table name/alias;
      // the longest matched token wins, so "sugar" alone matches nothing.
      // Normalization collapses hyphenation/apostrophes/whitespace so "all purpose
      // flour" matches "All-Purpose Flour" without risking cross-word false positives.
      // Bare "flour" (optionally with generic modifiers like "sifted") = all-purpose.
      const FLOUR_MODIFIERS = new Set(['sifted', 'plus', 'extra', 'for', 'dusting', 'approximately', 'approx', 'about', 'divided'])
      const allPurposeEntry = entries.find((e) => e.slug === 'all-purpose-flour') ?? null
      const normalizeName = (s) => String(s).toLowerCase()
        .replace(/[’']/g, '')
        .replace(/[-–—/]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
      const densityOf = (name) => {
        const target = normalizeName(name)
        let best = null
        for (const entry of entries) {
          for (const alias of entry.names) {
            const normAlias = normalizeName(alias)
            if (target.includes(normAlias) && (best === null || normAlias.length > best.len)) best = { entry, len: normAlias.length }
          }
        }
        if (best === null && allPurposeEntry !== null) {
          const words = target.split(/\s+/).map((w) => w.replace(/[.,;:]+$/, ''))
          const qualifiers = words.filter((w) => w !== 'flour' && !FLOUR_MODIFIERS.has(w))
          if (words.includes('flour') && qualifiers.length === 0) best = { entry: allPurposeEntry, len: 5 }
        }
        return best === null ? null : best.entry
      }

      // kind: 'metric-volume' | 'metric-weight' | 'volume' (imperial) | 'weight' (imperial)
      // Unit sizes come from units.json via per-system prefix chains: a system-specific
      // key wins, then the next prefix in the chain — so a missing metric_tablespoon
      // falls back to us_tablespoon, exactly as the user specified.
      const SYSTEM_CHAINS = { us: ['us'], metric: ['metric', 'us'], australian: ['australian', 'metric', 'us'] }
      const volumeKeyFor = (system, unit) => {
        for (const prefix of (SYSTEM_CHAINS[system] ?? SYSTEM_CHAINS.us)) {
          const key = `${prefix}_${unit}`
          if (volumeMl[key] !== undefined) return key
        }
        return null
      }
      const unitInfoFor = (word) => {
        const u = String(word).toLowerCase()
        if (u === 'ml' || u === 'milliliter' || u === 'milliliters' || u === 'millilitre' || u === 'millilitres') return { kind: 'metric-volume', key: 'milliliter' }
        if (u === 'cl' || u === 'centiliter' || u === 'centiliters' || u === 'centilitre' || u === 'centilitres') return { kind: 'metric-volume', key: 'centiliter' }
        if (u === 'l' || u === 'liter' || u === 'liters' || u === 'litre' || u === 'litres') return { kind: 'metric-volume', key: 'liter' }
        if (u === 'g' || u === 'gram' || u === 'grams') return { kind: 'metric-weight', key: 'gram' }
        if (u === 'kg' || u === 'kilogram' || u === 'kilograms' || u === 'kilo' || u === 'kilos') return { kind: 'metric-weight', key: 'kilogram' }
        if (u === 'cup' || u === 'cups') {
          const key = volumeKeyFor(unitSystem, 'cup')
          return key === null ? null : { kind: 'volume', key }
        }
        if (u === 'tablespoon' || u === 'tablespoons' || u === 'tbsp' || u === 'tbs') {
          const key = volumeKeyFor(unitSystem, 'tablespoon')
          return key === null ? null : { kind: 'volume', key }
        }
        if (u === 'teaspoon' || u === 'teaspoons' || u === 'tsp') {
          const key = volumeKeyFor(unitSystem, 'teaspoon')
          return key === null ? null : { kind: 'volume', key }
        }
        if (u === 'fluid ounce' || u === 'fluid ounces' || u === 'fl oz' || u === 'fl. oz' || u === 'floz') return { kind: 'volume', key: 'us_fluid_ounce' }
        if (u === 'ounce' || u === 'ounces' || u === 'oz') return { kind: 'weight', key: 'ounce' }
        if (u === 'pound' || u === 'pounds' || u === 'lb' || u === 'lbs') return { kind: 'weight', key: 'pound' }
        if (u === 'stick' || u === 'sticks') return { kind: 'weight', key: 'stick' }
        if (u === 'pint' || u === 'pints' || u === 'pt') return { kind: 'volume', key: 'us_pint' }
        if (u === 'quart' || u === 'quarts' || u === 'qt') return { kind: 'volume', key: 'us_quart' }
        if (u === 'gallon' || u === 'gallons' || u === 'gal') return { kind: 'volume', key: 'us_gallon' }
        return null
      }

      // Qualifier words that make "X butter" something other than plain butter
      // (the table already wins for peanut/almond/sesame/buttermilk via longest match).
      const NON_PLAIN_BUTTER_QUALIFIERS = new Set(['peanut', 'almond', 'cashew', 'cocoa', 'cacao', 'shea', 'sesame', 'vegan', 'plant', 'coconut', 'apple', 'sunflower', 'pumpkin', 'seed'])
      const isPlainButter = (name) => {
        const norm = normalizeName(name)
        const prev = norm.match(/(?:^|\s)([a-z0-9]+)\s+butter\b/i)
        return prev === null || !NON_PLAIN_BUTTER_QUALIFIERS.has(prev[1].toLowerCase())
      }

      const results = []
      let computed = 0
      const fmtPair = (lo, hi) => (lo === hi ? String(lo) : `${lo}–${hi}`)

      // Scan the whole line for a metric anchor: a number+metric-unit pair anywhere
      // (the site's own published metric value, e.g. "550 ml" in "2⅓ cups (550 ml) milk").
      const scanAnchor = (line, re) => {
        const m = line.match(re)
        if (m === null) return null
        const parts = m[1].trim().split(/\s*(?:-|–|—|x|×|to)\s*/i).map(amountValue)
        if (parts.some((v) => v === null)) return null
        return { min: Math.min(...parts), max: Math.max(...parts) }
      }
      const anchorVolRe = /((?:[0-9¼½¾⅓⅔⅛⅜⅝⅞.,/\-–—]|\s)+?)(?:ml|milliliters?|millilitres?|cl|centiliters?|centilitres?|\bl\b|liters?|litres?)\b/i
      const anchorWtRe = /((?:[0-9¼½¾⅓⅔⅛⅜⅝⅞.,/\-–—]|\s)+?)\s*(?:g|grams?|kg|kilograms?|kilos?)\b/i

      // Infer the recipe's cup/tbsp convention from the lines' own dual-value pairs:
      // a line carrying both an imperial volume (cup/tbsp) and a metric volume (ml/l/cl).
      // Votes: cup≈237 → us; cup≈250 → metric-family; tbsp≈15 → us/metric-family; tbsp≈20 → australian.
      const resolveUnitSystem = (sourceLines) => {
        const imperialVolRe = /((?:[0-9¼½¾⅓⅔⅛⅜⅝⅞.,/\-–—]|\s)+?)(cups?|tablespoons?|tbsp|tbs)\b/i
        let cupUs = 0
        let cupMetric = 0
        let tbsp15 = 0
        let tbsp20 = 0
        for (const line of sourceLines) {
          const vol = scanAnchor(line, anchorVolRe)
          if (vol === null) continue
          const imp = line.match(imperialVolRe)
          if (imp === null) continue
          const amount = amountValue(imp[1].trim())
          if (amount === null || amount <= 0) continue
          const per = vol.min / amount
          if (/^cups?$/i.test(imp[2])) {
            const inUs = per >= 237 * 0.96 && per <= 237 * 1.04
            const inMetric = per >= 250 * 0.96 && per <= 250 * 1.04
            if (inUs && !inMetric) cupUs += 1
            else if (inMetric && !inUs) cupMetric += 1
          } else {
            if (per >= 15 * 0.9 && per <= 15 * 1.1) tbsp15 += 1
            else if (per >= 20 * 0.9 && per <= 20 * 1.1) tbsp20 += 1
          }
        }
        if (tbsp20 > 0 && tbsp20 >= tbsp15 && cupUs <= cupMetric) return 'australian'
        if (cupUs > 0 && cupUs > cupMetric && tbsp20 === 0) return 'us'
        if (cupMetric > 0 && cupMetric > cupUs && tbsp20 === 0) return 'metric'
        if (cupMetric > 0 && cupMetric === cupUs && tbsp20 === 0) return 'metric' // 250-family ambiguity → metric
        if (tbsp15 > 0 && cupUs === 0 && cupMetric === 0 && tbsp20 === 0) return 'us'
        return 'us'
      }
      const unitSystem = resolveUnitSystem(lines)

      const stripMetricParen = (name) => String(name).replace(/\([^()]*\b(?:ml|milliliters?|millilitres?|cl|centiliters?|centilitres?|g|grams?|kg|kilograms?|kilos?)\b[^()]*\)/g, '').replace(/\s+/g, ' ').trim()
      const imperialParen = (name) => {
        const m = String(name).match(/\(([^()]*\b(?:cups?|tbsp|tsp|tablespoons?|teaspoons?|oz|lb|ounces?|pounds?)\b[^()]*)\)/)
        return m === null ? null : { text: m[1], outer: m[0] }
      }

      // ---- typography canonicalization (quantity/unit tokens only) ----
      const ASCII_FRACS = { '1/8': '⅛', '1/4': '¼', '1/3': '⅓', '1/2': '½', '2/3': '⅔', '3/4': '¾', '3/8': '⅜', '5/8': '⅝', '7/8': '⅞' }
      const typography = (text) => String(text)
        .replace(/\btablespoons?\b/gi, 'Tbsp')
        .replace(/\btbs\b/gi, 'Tbsp')
        .replace(/\btbsp\b/gi, 'Tbsp')
        .replace(/\bteaspoons?\b/gi, 'tsp')
        .replace(/\bpounds?\b/gi, 'lb')
        .replace(/\blbs?\b/gi, 'lb')
        .replace(/\bounces?\b/gi, 'oz')
        .replace(/\bkilos?\b/gi, 'kg')
        .replace(/\bkilograms?\b/gi, 'kg')
        .replace(/\bgrams?\b/gi, 'g')
        .replace(/\bmilliliters?\b/gi, 'ml')
        .replace(/\bmillilitres?\b/gi, 'ml')
        .replace(/\bliters?\b/gi, 'l')
        .replace(/\blitres?\b/gi, 'l')
        .replace(/\bcentiliters?\b/gi, 'cl')
        .replace(/\bcentilitres?\b/gi, 'cl')
        .replace(/(\d)\s+(1\/8|1\/4|1\/3|1\/2|2\/3|3\/4|3\/8|5\/8|7\/8)\b/g, (_m, n, f) => n + ASCII_FRACS[f])
        .replace(/\b(1\/8|1\/4|1\/3|1\/2|2\/3|3\/4|3\/8|5\/8|7\/8)\b/g, (_m, f) => ASCII_FRACS[f])
        .replace(/(\d)[,](\d)/g, '$1.$2')
        .replace(/(\d)\s*[-–—]\s*(\d)/g, '$1–$2')
        .replace(/(\d(?:½|¼|⅓|⅔|¾|⅜|⅝|⅞)?)([a-zA-Z°])/g, '$1 $2')
         .replace(/(\d(?:½|¼|⅓|⅔|¾|⅜|⅝|⅞)?(?: ?[a-zA-Z°]+)?)\s*\/\s*(\d)/g, '$1 / $2')
        .replace(/\s+/g, ' ')
        .trim()

      // ---- Canadian liquid display ladder (computed cup/Tbsp/tsp) ----
      const CUP_ML = volumeMl.metric_cup
      const TBSP_ML = volumeMl.us_tablespoon
      const TSP_ML = volumeMl.us_teaspoon
      const FRAC_STEPS = [[0, ''], [1 / 4, '¼'], [1 / 3, '⅓'], [1 / 2, '½'], [2 / 3, '⅔'], [3 / 4, '¾']]
      const fracNum = (v) => {
        const whole = Math.floor(v)
        const frac = v - whole
        let best = FRAC_STEPS[0]
        for (const step of FRAC_STEPS) {
          if (Math.abs(frac - step[0]) < Math.abs(frac - best[0])) best = step
        }
        const val = whole + best[0]
        if (best[0] === 0) return String(val)
        return whole === 0 ? best[1] : `${whole}${best[1]}`
      }
      const cupLabel = (v) => (v === 1 ? '1 cup' : v < 1 ? `${fracNum(v)} cup` : `${fracNum(v)} cups`)
      const tspDisplay = (ml) => {
        const n = ml / TSP_ML
        const r = Math.round(n * 4) / 4
        if (r === 0) return null
        const err = Math.abs(r * TSP_ML - ml) / ml
        if (ml < 5 && err > 0.2) return null
        if (err > 0.04) return null
        return `${fracNum(r)} tsp`
      }
      const canadianLiquidDisplay = (ml) => {
        if (ml < 15) return tspDisplay(ml)
        const cups = ml / CUP_ML
        // 1) plain quarter-family fraction within ±6%
        let bestPlain = null
        for (let whole = Math.floor(cups); whole <= Math.floor(cups) + 1; whole++) {
          for (const [f] of FRAC_STEPS) {
            const val = whole + f
            const err = Math.abs(val * CUP_ML - ml) / ml
            if (err <= 0.06 && (bestPlain === null || err < bestPlain.err)) bestPlain = { err, val }
          }
        }
        if (bestPlain !== null) return cupLabel(bestPlain.val)
        // 2) largest lower quarter-family base + small remainder
        let baseVal = 0
        for (const [f] of FRAC_STEPS) {
          const v = Math.floor(cups) + f
          if (v <= cups) baseVal = Math.max(baseVal, v)
        }
        const baseValMl = baseVal * CUP_ML
        const remainder = ml - baseValMl
        let part2 = null
        if (remainder < 15) {
          part2 = tspDisplay(remainder)
        } else {
          const n = remainder / TBSP_ML
          const half = Math.round(n * 2) / 2
          const quarter = Math.round(n * 4) / 4
          let pick = half
          if (n >= 1 && n <= 4 && Math.abs(quarter - n) * 2.01 < Math.abs(half - n)) pick = quarter
          const err = Math.abs(pick * TBSP_ML - remainder) / ml
          if (err <= 0.02) {
            part2 = `${fracNum(pick)} Tbsp`
          } else if (n >= 1 && n < 2) {
            // Tbsp + tsp combo, judged on the TOTAL error
            const wholeT = Math.floor(n)
            const remMl = remainder - wholeT * TBSP_ML
            const tR = Math.round((remMl / TSP_ML) * 4) / 4
            if (tR > 0) {
              const total = wholeT * TBSP_ML + tR * TSP_ML
              if (Math.abs(total - remainder) / ml <= 0.02) part2 = `${wholeT} Tbsp + ${fracNum(tR)} tsp`
            }
          }
        }
        if (part2 === null) return null
        if (baseVal === 0) return part2
        return `${cupLabel(baseVal)} + ${part2}`
      }

      // ---- canonical metric-first line builder ----
      const buildLine = (liquid, gMin, gMax, mMin, mMax, amountText, unitWord, name, hasMetricPrimary) => {
        const primary = liquid
          ? `${fmtPair(gMin, gMax)} g / ${fmtPair(mMin, mMax)} ml`
          : `${fmtPair(gMin, gMax)} g`
        let originalPart = ''
        let cleanName = stripMetricParen(name)
        if (hasMetricPrimary) {
          const ip = imperialParen(cleanName)
          if (ip !== null) {
            originalPart = typography(ip.text)
            cleanName = cleanName.replace(ip.outer, '').trim()
          }
        } else {
          originalPart = typography(`${amountText} ${unitWord}`)
        }
        let computedPart = ''
        if (liquid && !/(?:cups?|Tbsp|tbsp|tbs|tsp|teaspoons?|tablespoons?)\b/i.test(`${originalPart} ${name}`)) {
          const lo = canadianLiquidDisplay(mMin)
          const hi = canadianLiquidDisplay(mMax)
          if (lo !== null && hi !== null) computedPart = lo === hi ? lo : `${lo}–${hi}`
        }
        const paren = [originalPart, computedPart].filter((s) => s !== '').join(' / ')
        const merged = paren === '' ? `${primary} ${cleanName}` : `${primary} (${paren}) ${cleanName}`
        return merged.replace(/\s+/g, ' ').trim()
      }

      for (const line of lines) {
        let amountText = ''
        let unitWord = ''
        let name = line
        const skip = (reason) => {
          // Unmatched lines still get typography on their quantity/unit prefix.
          const mergedText = unitWord !== '' ? typography(`${amountText} ${unitWord} ${name}`) : typography(line)
          results.push({ line, matched: false, reason, merged: mergedText })
        }
        const lead = line.match(/^((?:[0-9¼½¾⅓⅔⅛⅜⅝⅞.,\-–—]|\s)+)/)
        if (lead === null || lead[1].trim() === '') { skip('no-amount'); continue }
        amountText = lead[1].trim()
        const rest = line.slice(lead[0].length).trim()
        name = rest
        const unitMatch = rest.match(/^(pounds?|lbs?|kilograms?|kilos?|milliliters?|millilitres?|tablespoons?|teaspoons?|centiliters?|centilitres?|fluid ounces?|gallons?|ounces?|liters?|litres?|quarts?|pints?|grams?|sticks?|fl\.?\s?oz|floz|tbsp|tbs|tsp|cups?|kg|oz|lb|pt|qt|gal|ml|cl|g|l)\b\s*/i)
        if (unitMatch !== null) {
          unitWord = unitMatch[1]
          name = rest.slice(unitMatch[0].length).trim()
        }
        const unitInfo = unitWord === '' ? null : unitInfoFor(unitWord)
        if (unitInfo === null) { skip('no-unit'); continue }

        const rangeParts = amountText.split(/\s*(?:-|–|—|x|×|to)\s*/i)
        const values = rangeParts.map(amountValue)
        if (values.some((v) => v === null)) { skip('no-amount'); continue }
        const min = Math.min(...values)
        const max = Math.max(...values)

        const entry = name === '' ? null : densityOf(name)
        const isLiquid = entry !== null && LIQUID_SLUGS.has(entry.slug)
        if (name === '') { skip('no-name'); continue }

        const anchorVol = scanAnchor(line, anchorVolRe)
        const anchorWt = scanAnchor(line, anchorWtRe)
        const hasMetricPrimary = unitInfo.kind === 'metric-volume' || unitInfo.kind === 'metric-weight'
        const metricVolKnown = anchorVol !== null || (hasMetricPrimary && unitInfo.kind === 'metric-volume')
        const metricWtKnown = anchorWt !== null || (hasMetricPrimary && unitInfo.kind === 'metric-weight')

        // Non-liquids: only exclusively-imperial lines are converted; metric lines keep their text.
        if (!isLiquid) {
          if (hasMetricPrimary || anchorVol !== null || anchorWt !== null) { skip('metric-non-liquid'); continue }
          let gramsMin
          let gramsMax
          if (unitInfo.kind === 'volume') {
            // Needs a density match.
            if (entry === null) { skip('no-density-match'); continue }
            const mlFactor = volumeMl[unitInfo.key]
            if (mlFactor === undefined) { skip('no-unit'); continue }
            const gPerMl = entry.gramsPerUsCup / 236.5882365
            gramsMin = Math.round(min * mlFactor * gPerMl)
            gramsMax = Math.round(max * mlFactor * gPerMl)
          } else {
            // imperial weight: exact conversion; a "stick" is 115 g and only applies to plain butter
            if (unitInfo.key === 'stick' && !(entry?.slug === 'butter' && isPlainButter(name))) { skip('stick-non-butter'); continue }
            const factor = unitInfo.key === 'stick' ? 115 : weightGrams[unitInfo.key]
            if (factor === undefined) { skip('no-unit'); continue }
            gramsMin = Math.round(min * factor)
            gramsMax = Math.round(max * factor)
          }
          const merged = buildLine(false, gramsMin, gramsMax, null, null, amountText, unitWord, name, hasMetricPrimary)
          computed += 1
          results.push({ line, matched: true, merged, computedText: `${fmtPair(gramsMin, gramsMax)} g`, gramsMin, gramsMax })
          continue
        }

        // Liquids: the line must end up with BOTH metric sides.
        if (metricVolKnown && metricWtKnown) { skip('both-present'); continue }
        let gramsMin
        let gramsMax
        let mlMin
        let mlMax
        if (hasMetricPrimary || anchorVol !== null || anchorWt !== null) {
          // A metric side exists: derive the missing one from it (site-first anchor).
          const gPerMl = entry.gramsPerUsCup / 236.5882365
          if (metricVolKnown) {
            const vol = hasMetricPrimary && unitInfo.kind === 'metric-volume' ? { min, max } : anchorVol
            const mlFactor = hasMetricPrimary ? (volumeMl[unitInfo.key] ?? NaN) : 1
            if (!Number.isFinite(mlFactor)) { skip('no-unit'); continue }
            mlMin = Math.round(vol.min * mlFactor)
            mlMax = Math.round(vol.max * mlFactor)
            gramsMin = Math.round(vol.min * mlFactor * gPerMl)
            gramsMax = Math.round(vol.max * mlFactor * gPerMl)
          } else {
            const wt = hasMetricPrimary && unitInfo.kind === 'metric-weight' ? { min, max } : anchorWt
            const gFactor = hasMetricPrimary ? (weightGrams[unitInfo.key] ?? NaN) : 1
            if (!Number.isFinite(gFactor)) { skip('no-unit'); continue }
            gramsMin = Math.round(wt.min * gFactor)
            gramsMax = Math.round(wt.max * gFactor)
            mlMin = Math.round((wt.min * gFactor) / gPerMl)
            mlMax = Math.round((wt.max * gFactor) / gPerMl)
          }
        } else {
          // Imperial primary, no site metric anywhere: compute both from the imperial amount.
          if (unitInfo.kind === 'weight') {
            if (unitInfo.key === 'stick' && !(entry?.slug === 'butter' && isPlainButter(name))) { skip('stick-non-butter'); continue }
            const factor = unitInfo.key === 'stick' ? 115 : weightGrams[unitInfo.key]
            if (factor === undefined) { skip('no-unit'); continue }
            gramsMin = Math.round(min * factor)
            gramsMax = Math.round(max * factor)
            const gPerMl = entry.gramsPerUsCup / 236.5882365
            mlMin = Math.round((min * factor) / gPerMl)
            mlMax = Math.round((max * factor) / gPerMl)
          } else {
            const mlFactor = volumeMl[unitInfo.key]
            if (mlFactor === undefined) { skip('no-unit'); continue }
            const gPerMl = entry.gramsPerUsCup / 236.5882365
            gramsMin = Math.round(min * mlFactor * gPerMl)
            gramsMax = Math.round(max * mlFactor * gPerMl)
            mlMin = Math.round(min * mlFactor)
            mlMax = Math.round(max * mlFactor)
          }
        }
        const merged = buildLine(true, gramsMin, gramsMax, mlMin, mlMax, amountText, unitWord, name, hasMetricPrimary)
        computed += 1
        const result = { line, matched: true, merged, computedText: `${fmtPair(gramsMin, gramsMax)} g / ${fmtPair(mlMin, mlMax)} ml`, gramsMin, gramsMax, mlMin, mlMax }
        results.push(result)
      }
      return { computed, unitSystem, results }
    },
  })

  tools.push({
    name: 'recipe_youtube_info',
    description:
      'Get YouTube video metadata with yt-dlp (local, free): title, the full description (inline, uncapped), thumbnail URL, '
      + 'video id, duration, and the video\'s language field. Subtitle selection: the creator\'s own (manual) subtitles first; '
      + 'if none, the auto-generated track in the video\'s language (from the language field); otherwise no track. The chosen '
      + 'track is returned as a label (`subtitleTrack`) and its fetchable URL (`subtitleTrackUrl`) — convert it with '
      + 'recipe_subtitle_to_text.',
    parameters: {
      url: { type: 'string', required: true, description: 'YouTube video or Short URL (youtube.com/watch, youtu.be, youtube.com/shorts).' },
    },
    output: {
      schema: outputSchema({
        title: 'string',
        description: 'string',
        thumbnailUrl: 'string',
        videoId: 'string',
        author: 'string',
        durationSec: 'number',
        language: 'string',
        subtitleTrack: 'string',
        subtitleTrackUrl: 'string',
      }, ['title', 'videoId', 'author']),
      render: (_args, value) => textBlock(
        `${value.title}\nvideoId: ${value.videoId}\nauthor: ${value.author}\nthumbnail: ${value.thumbnailUrl || '(none)'}\nlanguage: ${value.language || '(unknown)'} · subtitle: ${value.subtitleTrack ? `${value.subtitleTrack} → ${value.subtitleTrackUrl}` : 'none'}\n\n${value.description}`,
      ),
    },
    timeoutMs: 300000,
    async execute(args, exec) {
      const url = String(args.url)
      if (!/^https?:\/\//i.test(url)) throw new Error('url must start with http(s)://')
      let video
      try {
        const out = await runChild(cfg.ytDlpPath, ['--no-playlist', '--skip-download', '--dump-single-json', url], { signal: exec.signal, timeoutMs: 120000 })
        video = JSON.parse(String(out.stdout).trim())
      } catch (error) {
        if (String(error.message).includes('ENOENT')) {
          throw new Error('yt-dlp not found: install it with `brew install yt-dlp` (or set ytDlpPath in the plugin config)')
        }
        if (String(error.message).includes('confirm you')) {
          throw new Error(`yt-dlp was blocked by YouTube (bot check) — retry later: ${error.message.slice(-400)}`)
        }
        throw new Error(`yt-dlp metadata failed: ${String(error.message).slice(-600)}`)
      }
      const primaryLang = (tag) => String(tag || '').toLowerCase().split('-')[0]
      const lang = primaryLang(video.language)
      const trackKeys = (obj) => Object.keys(obj || {}).filter((k) => k !== 'live_chat' && Array.isArray(obj[k]) && obj[k].length > 0)
      let picked = null
      const mKeys = trackKeys(video.subtitles)
      if (mKeys.length > 0) {
        const key = mKeys.find((k) => primaryLang(k) === lang) || mKeys[0]
        picked = { key, tracks: video.subtitles[key], kind: 'user_generated' }
      } else {
        const aKeys = trackKeys(video.automatic_captions)
        const ordered = [
          aKeys.find((k) => k.toLowerCase() === `${lang}-orig`),
          aKeys.find((k) => k.toLowerCase() === lang),
          aKeys.find((k) => primaryLang(k) === lang),
        ].filter(Boolean)
        if (ordered[0]) picked = { key: ordered[0], tracks: video.automatic_captions[ordered[0]], kind: 'auto_generated' }
      }
      let subtitleTrack = ''
      let subtitleTrackUrl = ''
      if (picked) {
        subtitleTrack = `${picked.kind}:${picked.key}`
        const entry = picked.tracks.find((t) => t && (t.ext === 'vtt' || t.ext === 'srt')) || picked.tracks[0]
        subtitleTrackUrl = (entry && entry.url) ? String(entry.url) : ''
      }
      return {
        title: typeof video.title === 'string' ? video.title : '',
        description: typeof video.description === 'string' ? video.description : '',
        thumbnailUrl: typeof video.thumbnail === 'string' ? video.thumbnail : '',
        videoId: typeof video.id === 'string' ? video.id : '',
        author: (typeof video.channel === 'string' && video.channel) || (typeof video.uploader === 'string' && video.uploader) || 'YouTube',
        durationSec: Number(video.duration) || 0,
        language: typeof video.language === 'string' ? video.language : '',
        subtitleTrack,
        subtitleTrackUrl,
      }
    },
  })

  tools.push({
    name: 'recipe_subtitle_to_text',
    description:
      'Convert an SRT/VTT subtitle track to readable cue-line text (one line per cue; timestamps, cue numbers and headers '
      + 'stripped; consecutive duplicate lines collapsed). Takes a local file path or a URL (e.g. a RedNote or YouTube track). '
      + 'Saves the result to a .txt file and returns its path plus a preview; read the file for the complete copy.',
    parameters: {
      url: { type: 'string', description: 'HTTP(S) URL of the subtitle file (e.g. a RedNote or YouTube track URL).' },
      path: { type: 'string', description: 'Absolute path of a local SRT/VTT file.' },
      filename: { type: 'string', description: 'Optional output filename; defaults to the source basename + .subtitles.txt.' },
      workDir: { type: 'string', description: 'Optional run directory (e.g. the runDir returned by recipe_rednote_info); the .txt is saved into it.' },
    },
    output: {
      schema: outputSchema({
        path: 'string',
        lines: 'number',
        preview: 'string',
        text: 'string',
        runDir: 'string',
      }, ['path', 'lines', 'text']),
      render: (_args, value) => textBlock(`subtitle text: ${value.path} (${value.lines} lines)\n\n${value.preview}`),
    },
    timeoutMs: 300000,
    async execute(args, exec) {
      let raw
      let sourceName = 'subtitle'
      if (args.path) {
        raw = await fsp.readFile(String(args.path), 'utf8')
        sourceName = path.basename(String(args.path)).replace(/\.[^.]+$/, '')
      } else if (args.url && /^https?:\/\//i.test(String(args.url))) {
        const res = await fetch(String(args.url), { signal: exec.signal, redirect: 'follow' })
        if (!res.ok) throw new Error(`subtitle download failed: HTTP ${res.status} ${res.statusText}`)
        raw = await res.text()
        try { sourceName = path.basename(new URL(String(args.url)).pathname).replace(/\.[^.]+$/, '') } catch { /* keep default */ }
      } else {
        throw new Error('provide either url or path')
      }
      const text = normalizeSubtitle(raw)
      const outName = args.filename ? sanitizeFilename(String(args.filename)) : `${sanitizeFilename(sourceName) || 'subtitle'}.subtitles.txt`
      const slug = sanitizeFilename((args.filename ? String(args.filename) : sourceName).replace(/\.subtitles\.txt$/, '').replace(/\.txt$/, '')) || 'subtitle'
      const runDir = args.workDir ? path.resolve(String(args.workDir)) : await createRunDir(exec, slug)
      const outPath = path.join(runDir, outName)
      await fsp.writeFile(outPath, text + '\n', 'utf8')
      return { path: outPath, lines: text === '' ? 0 : text.split('\n').length, preview: text.slice(0, 600), text, runDir }
    },
  })

  tools.push({
    name: 'recipe_rednote_info',
    description:
      'Resolve a RedNote (Xiaohongshu) share link (xhslink.cn / xhslink.com) and return the note\'s recipe evidence using '
      + 'local yt-dlp (free, no Apify, no cookies): title, description, the full-resolution cover URL, the original video '
      + 'stream URL (the pre-transcode "direct" stream when available, otherwise the HD transcode), and the chosen subtitle '
      + 'track — the note\'s own "source" track first, else the "zh-CN" track (no other track). The subtitle URL is direct; '
      + 'convert it with recipe_subtitle_to_text.',
    parameters: {
      url: { type: 'string', required: true, description: 'RedNote share link (xhslink.cn/<code> or xhslink.com/<code>).' },
    },
    output: {
      schema: outputSchema({
        title: 'string',
        description: 'string',
        coverImageUrl: 'string',
        videoUrl: 'string',
        author: 'string',
        videoWidth: 'number',
        videoHeight: 'number',
        videoDurationSec: 'number',
        subtitleTrack: 'string',
        subtitleUrl: 'string',
        runDir: 'string',
      }, ['title', 'author']),
      render: (_args, value) => textBlock(
        `${value.title}\nauthor: ${value.author}\nrun: ${value.runDir}\ncover: ${value.coverImageUrl || '(none)'}\nvideo: ${value.videoUrl} (${value.videoWidth > 0 ? `${value.videoWidth}x${value.videoHeight}` : 'original'})\nsubtitle: ${value.subtitleTrack ? `${value.subtitleTrack} → ${value.subtitleUrl}` : 'none'}\n\n${value.description}`,
      ),
    },
    timeoutMs: 420000,
    async execute(args, exec) {
      const url = String(args.url)
      if (!/^https?:\/\//i.test(url)) throw new Error('url must start with http(s)://')
      // 1. Resolve the share link: the Location header carries the item id + xsec_token.
      //    (Node's fetch cannot connect to xhslink.cn — its edge blocks undici's TLS — so curl resolves it.)
      //    This hop is a lightweight GET whose failures are transient (per-IP throttling
      //    was observed once), so retry twice: 3 s then 30 s before giving up.
      const RESOLVE_RETRY_DELAYS_MS = [3000, 30000]
      let loc = ''
      let lastError = null
      for (let attempt = 0; attempt <= RESOLVE_RETRY_DELAYS_MS.length; attempt += 1) {
        try {
          const out = await runChild('curl', ['-s', '--max-redirs', '0', '-o', '/dev/null', '-w', '%{redirect_url}', '-A', await firefoxUserAgent(exec), url], { signal: exec.signal, timeoutMs: 30000 })
          loc = String(out.stdout).trim()
          if (loc) break
        } catch (error) {
          lastError = error
          if (String(error.message).includes('ENOENT')) {
            throw new Error('curl not found — it is required to resolve RedNote share links')
          }
        }
        if (!loc && attempt < RESOLVE_RETRY_DELAYS_MS.length && !exec.signal?.aborted) {
          await new Promise((resolve) => setTimeout(resolve, RESOLVE_RETRY_DELAYS_MS[attempt]))
        }
      }
      if (!loc) {
        throw new Error(`share link could not be resolved: ${String(lastError?.message ?? 'no redirect URL').slice(-300)}`)
      }
      const idMatch = /\/discovery\/item\/([0-9a-f]{24})/i.exec(loc)
      if (!idMatch) throw new Error('share link could not be resolved to a RedNote note (it may be expired or private)')
      const itemId = idMatch[1]
      const runDir = await createRunDir(exec, itemId)
      const tokMatch = /[?&]xsec_token=([^&]+)/.exec(loc)
      const token = tokMatch ? decodeURIComponent(tokMatch[1]) : ''
      const canonical = `https://www.xiaohongshu.com/discovery/item/${itemId}?xsec_token=${encodeURIComponent(token)}&xsec_source=app_share`
      // 2. Metadata, cover and video streams via --dump-single-json.
      let meta
      try {
        const out = await runYtDlp(['--no-playlist', '--skip-download', '--dump-single-json', canonical], exec, { timeoutMs: 180000 })
        meta = JSON.parse(String(out.stdout).trim())
      } catch (error) {
        if (String(error.message).includes('ENOENT')) {
          throw new Error('yt-dlp not found: install it with `brew install yt-dlp` (or set ytDlpPath in the plugin config)')
        }
        throw new Error(`RedNote metadata failed: ${String(error.message).slice(-600)}`)
      }
      const chosen = pickBestVideoFormat(meta && meta.formats)
      if (!chosen || !chosen.url) throw new Error('no downloadable video stream found on the note')
      const thumbnails = Array.isArray(meta.thumbnails) ? meta.thumbnails : []
      const fullResThumb = thumbnails.find((t) => t && typeof t.url === 'string' && t.url.includes('!nd_dft')) || thumbnails[0]
      const coverImageUrl = String((fullResThumb && fullResThumb.url) || meta.thumbnail || '')
      // 3. Subtitle tracks live in the page's __INITIAL_STATE__: dump the page via
      //    yt-dlp (our only client that passes RedNote's TLS gate) and parse them.
      let subtitleTrack = ''
      let subtitleUrl = ''
      let author = 'RedNote'
      const pageDir = runDir
      try {
        await runYtDlp(['--no-playlist', '--skip-download', '--write-pages', '--no-warnings', canonical], exec, { timeoutMs: 180000, cwd: pageDir })
        const dumps = (await fsp.readdir(pageDir)).filter((n) => n.endsWith('.dump'))
        if (dumps[0]) {
          const dumpPath = path.join(pageDir, dumps[0])
          const page = await fsp.readFile(dumpPath, 'utf8')
          await fsp.rename(dumpPath, path.join(pageDir, 'page.dump')).catch(() => {})
          const state = parseInitialState(page)
          let tracks = null
          const entry = state && state.note && state.note.noteDetailMap ? state.note.noteDetailMap[itemId] : null
          if (entry && entry.note && entry.note.user && typeof entry.note.user.nickname === 'string' && entry.note.user.nickname) {
            author = entry.note.user.nickname
          }
          const video = entry && entry.note ? entry.note.video : null
          if (video && typeof video.mediaV2 === 'string') {
            // mediaV2 is a stringified JSON blob holding the subtitle tracks;
            // the vm evaluation has already decoded all page escaping, so a plain
            // JSON.parse works here.
            try {
              const v2 = JSON.parse(video.mediaV2)
              tracks = v2 && v2.video ? v2.video.subtitles : null
            } catch { /* mediaV2 is not JSON */ }
          }
          const pick = tracks ? pickSubtitleTrack(tracks, ['source', 'zh-CN']) : null
          if (pick) {
            subtitleTrack = pick.name
            subtitleUrl = pick.url
          }
        }
      } catch { /* subtitles degrade to empty */ }
      return {
        title: typeof meta.title === 'string' ? meta.title : '',
        description: typeof meta.description === 'string' ? meta.description : '',
        coverImageUrl,
        videoUrl: String(chosen.url),
        author,
        videoWidth: Number(chosen.width) || 0,
        videoHeight: Number(chosen.height) || 0,
        videoDurationSec: Number(chosen.duration || (meta && meta.duration)) || 0,
        subtitleTrack,
        subtitleUrl,
        runDir,
      }
    },
  })

  tools.push({
    name: 'recipe_youtube_download',
    description:
      'Download a YouTube video (or Short) with yt-dlp (local, free): the best video up to 1080p on the short side plus audio, '
      + 'merged to mp4 with ffmpeg. Call recipe_youtube_info first and pass its videoId so the file is named predictably. '
      + 'Fails fast when yt-dlp is missing or YouTube blocks the download.',
    parameters: {
      url: { type: 'string', required: true, description: 'YouTube video or Short URL (youtube.com/watch, youtu.be, youtube.com/shorts).' },
      videoId: { type: 'string', description: 'Optional YouTube video id (from recipe_youtube_info) used as the output filename.' },
      workDir: { type: 'string', description: 'Optional run directory; the video is saved into <workDir>/media. Defaults to a fresh run directory.' },
    },
    output: {
      schema: outputSchema({
        path: 'string',
        videoId: 'string',
        filename: 'string',
        runDir: 'string',
      }, ['path']),
      render: (_args, value) => textBlock(`downloaded: ${value.path}`),
    },
    timeoutMs: 900000,
    async execute(args, exec) {
      const url = String(args.url)
      if (!/^https?:\/\//i.test(url)) throw new Error('url must start with http(s)://')
      const urlIdMatch = /(?:v=|shorts\/|youtu\.be\/)([A-Za-z0-9_-]{11})/.exec(url)
      const slug = args.videoId ? sanitizeFilename(String(args.videoId)) : (urlIdMatch ? urlIdMatch[1] : 'youtube')
      const runDir = args.workDir ? path.resolve(String(args.workDir)) : await createRunDir(exec, slug)
      const dir = path.join(runDir, 'media')
      await fsp.mkdir(dir, { recursive: true })
      const name = args.videoId ? sanitizeFilename(String(args.videoId)) : '%(id)s'
      let out
      try {
        out = await runChild(cfg.ytDlpPath, [
          '--no-playlist',
          '-f', 'bestvideo[height<=1080][width>=1080]+bestaudio/bestvideo[width<=1080]+bestaudio/bestvideo+bestaudio/best',
          '--merge-output-format', 'mp4',
          '--print', 'after_move:filepath',
          '-o', path.join(dir, `${name}.%(ext)s`),
          url,
        ], { signal: exec.signal, timeoutMs: 900000 })
      } catch (error) {
        if (String(error.message).includes('ENOENT')) {
          throw new Error('yt-dlp not found: install it with `brew install yt-dlp` (or set ytDlpPath in the plugin config)')
        }
        if (String(error.message).includes('confirm you')) {
          throw new Error(`yt-dlp was blocked by YouTube (bot check) — retry later: ${String(error.message).slice(-400)}`)
        }
        throw new Error(`yt-dlp download failed: ${String(error.message).slice(-600)}`)
      }
      const lines = String(out.stdout).split('\n').map((l) => l.trim()).filter(Boolean)
      const target = lines[lines.length - 1] || ''
      if (!target) throw new Error('yt-dlp completed but no output path was reported')
      const resolvedId = args.videoId ? String(args.videoId) : (path.basename(target).split('.')[0] || '')
      return { path: target, videoId: resolvedId, filename: path.basename(target), runDir }
    },
  })

  tools.push({
    name: 'recipe_collect_web_photos',
    description:
      'Fetch a recipe web page, harvest candidate dish-photo image URLs (og:image, schema.org recipe images, and <img> tags), '
      + 'download them into <workDir>/photos/collected and write digests.json alongside them (workDir defaults to a fresh run '
      + 'directory). Does not rank or crop — feed the result to recipe_prepare_photo_candidates.',
    parameters: {
      url: { type: 'string', required: true, description: 'HTTP(S) URL of the recipe page.' },
      maxCandidates: { type: 'number', description: 'Cap on downloaded candidates (default 10, max 20).' },
      workDir: { type: 'string', description: 'Optional run directory (e.g. the runDir returned by recipe_fetch_web_text); images go to <workDir>/photos/collected. Defaults to a fresh run directory.' },
    },
    output: {
      schema: outputSchema({
        runDir: 'string',
        workDir: 'string',
        digestsPath: 'string',
        candidates: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              source: { type: 'string' },
              url: { type: 'string' },
              path: { type: 'string' },
              bytes: { type: 'number' },
              digest: { type: 'string' },
            },
            required: ['path'],
          },
        },
        total: 'number',
        downloaded: 'number',
      }, ['workDir', 'candidates', 'total']),
      render: (_args, value) => textBlock(
        `collected ${value.total} distinct candidate photo(s) (${value.downloaded} downloaded) in ${value.workDir}\n\n`
        + value.candidates.map((c) => `${c.path} | ${c.digest || '(no digest)'}`).join('\n'),
      ),
    },
    timeoutMs: 180000,
    async execute(args, exec) {
      const url = String(args.url)
      if (!/^https?:\/\//i.test(url)) throw new Error('url must start with http(s)://')
      const cap = Math.min(Math.max(args.maxCandidates ?? 10, 1), 20)
      const parsed = new URL(url)
      const slug = sanitizeFilename(`${parsed.hostname}-${path.basename(parsed.pathname).replace(/\.[^.]+$/, '') || 'page'}`) || 'page'
      const runDir = args.workDir ? path.resolve(String(args.workDir)) : await createRunDir(exec, slug)
      const workDir = path.join(runDir, 'photos', 'collected')
      await fsp.mkdir(workDir, { recursive: true })
      const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36'
      const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: exec.signal, redirect: 'follow' })
      if (!res.ok) throw new Error(`page fetch failed: HTTP ${res.status} ${res.statusText}`)
      const html = await res.text()

      const urls = new Set()
      // Structural digests per URL: context the vision model uses to reject related-recipe
      // cards, author/branding, icons and other non-dish images. Keyed by href and by
      // pathname so canonicalized variants still resolve.
      const digestByUrl = new Map()
      const compactDigest = (s, n) => {
        const t = String(s).replace(/\s+/g, ' ').trim()
        return t.length > n ? `${t.slice(0, n - 1)}…` : t
      }
      const putDigest = (absolute, digest, overwrite) => {
        if (!overwrite && digestByUrl.has(absolute.href)) return
        digestByUrl.set(absolute.href, digest)
        const key = `${absolute.protocol}//${absolute.host}${absolute.pathname}`
        if (!overwrite && digestByUrl.has(key)) return
        digestByUrl.set(key, digest)
      }
      const digestFor = (absolute) => {
        if (digestByUrl.has(absolute.href)) return digestByUrl.get(absolute.href)
        const key = `${absolute.protocol}//${absolute.host}${absolute.pathname}`
        return digestByUrl.get(key) ?? ''
      }
      // <img> tags first (richest context: surrounding headings, anchors, classes, position).
      const imgMatches = [...html.matchAll(/<img[^>]*(?:src|data-src|data-lazy-src)=["']([^"']+)["']/gi)]
      imgMatches.forEach((m, i) => {
        let absolute
        try {
          absolute = new URL(m[1].replace(/&amp;/g, '&'), parsed)
        } catch { return }
        const before = html.slice(Math.max(0, m.index - 4000), m.index)
        const alt = m[0].match(/alt=["']([^"']{0,80})["']/i)?.[1] ?? ''
        const headings = [...before.matchAll(/<h[1-4][^>]*>\s*([^<]{0,80})/gi)]
        const heading = headings.length > 0 ? headings[headings.length - 1][1] : ''
        const anchors = [...before.slice(-1500).matchAll(/href=["']([^"']{0,120})["']/gi)]
        const anchor = anchors.length > 0 ? anchors[anchors.length - 1][1] : ''
        const classes = [...before.matchAll(/class=["']([^"']{0,60})["']/gi)].slice(-8)
          .map((c) => c[1].split(/\s+/).slice(0, 3).join('.')).join(' ')
        putDigest(absolute, compactDigest(
          `pos ${i + 1}/${imgMatches.length} | alt:"${alt}" | heading:"${heading}" | anchor:"${anchor}" | classes: ${classes}`, 260,
        ), true)
        urls.add(m[1])
      })
      // og:image metas (fill only when no richer digest exists).
      for (const m of html.matchAll(/<meta[^>]+property=["']og:image(?::\w+)?["'][^>]+content=["']([^"']+)["']/gi)) {
        urls.add(m[1])
        try { putDigest(new URL(m[1].replace(/&amp;/g, '&'), parsed), 'og:image', false) } catch { /* skip */ }
      }
      for (const m of html.matchAll(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image(?::\w+)?["']/gi)) {
        urls.add(m[1])
        try { putDigest(new URL(m[1].replace(/&amp;/g, '&'), parsed), 'og:image', false) } catch { /* skip */ }
      }
      // schema.org ld+json images (fill only when no richer digest exists).
      for (const m of html.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
        try {
          const data = JSON.parse(m[1])
          const walk = (node) => {
            if (!node || typeof node !== 'object') return
            const addImage = (value) => {
              urls.add(value)
              try { putDigest(new URL(value.replace(/&amp;/g, '&'), parsed), 'schema recipe image', false) } catch { /* skip */ }
            }
            if (typeof node.image === 'string') addImage(node.image)
            else if (Array.isArray(node.image)) {
              for (const im of node.image) {
                if (typeof im === 'string') addImage(im)
                else if (im && typeof im.url === 'string') addImage(im.url)
              }
            }
            if (typeof node.thumbnailUrl === 'string') addImage(node.thumbnailUrl)
            for (const v of Object.values(node)) {
              if (Array.isArray(v)) v.forEach(walk)
              else walk(v)
            }
          }
          walk(data)
        } catch { /* skip malformed ld+json */ }
      }

      // URL-level canonicalization: one variant per pathname (shortest query string wins),
      // icon/logo/avatar and thumbnail-style paths dropped. CDN sizing variants of the same
      // photo share a pathname, so this collapses most duplicates before downloading.
      const byPath = new Map()
      for (const raw of urls) {
        let absolute
        try {
          absolute = new URL(raw.replace(/&amp;/g, '&'), parsed)
        } catch { continue }
        if (/(icon|logo|avatar|pixel|gravatar|sprite|emoji|badge|1x1|placeholder)/i.test(absolute.pathname)) continue
        if (/(\/thumbs?\/|[-_]?\d{2,4}x\d{2,4}(?=[._]))/i.test(absolute.pathname)) continue
        const key = `${absolute.protocol}//${absolute.host}${absolute.pathname}`
        const existing = byPath.get(key)
        if (existing === undefined || absolute.search.length < existing.search.length) byPath.set(key, absolute)
      }

      const rawCandidates = []
      const seen = new Set()
      for (const absolute of byPath.values()) {
        if (rawCandidates.length >= Math.min(cap * 3, 30)) break
        if (seen.has(absolute.href)) continue
        seen.add(absolute.href)
        try {
          const imgRes = await fetch(absolute.href, { headers: { 'User-Agent': UA }, signal: exec.signal, redirect: 'follow' })
          if (!imgRes.ok) continue
          const contentType = imgRes.headers.get('content-type') || ''
          if (!contentType.startsWith('image/')) continue
          const buf = Buffer.from(await imgRes.arrayBuffer())
          if (buf.length < 5000 || buf.length > 15 * 1024 * 1024) continue
          const file = path.join(workDir, `raw-${String(rawCandidates.length + 1).padStart(2, '0')}.jpg`)
          await fsp.writeFile(file, buf)
          rawCandidates.push({ source: 'page', url: absolute.href, path: file, bytes: buf.length, digest: digestFor(absolute) })
        } catch { /* skip broken image */ }
      }
      if (rawCandidates.length === 0) throw new Error('no usable image candidates found on the page')
      // Content dedup: drop near-identical photos (different resolutions/zooms of the same image).
      const candidates = (await dedupByContent(rawCandidates, exec)).slice(0, cap)
      if (candidates.length === 0) throw new Error('no usable image candidates found on the page')
      // Persist the digests next to the images so the photo stage can be re-run
      // from disk without re-collecting the page.
      const digestsPath = path.join(workDir, 'digests.json')
      await fsp.writeFile(digestsPath, JSON.stringify({
        page: url,
        candidates: candidates.map((c) => ({ path: path.basename(c.path), url: c.url, source: c.source, digest: c.digest })),
      }, null, 2) + '\n', 'utf8')
      return { runDir, workDir, digestsPath, candidates, total: candidates.length, downloaded: rawCandidates.length }
    },
  })

  tools.push({
    name: 'recipe_prepare_photo_candidates',
    description:
      'Rank candidate recipe photos with the OpenRouter vision model (this recipe\'s food clearly visible — finished dish preferred, preparation/plating acceptable; minimal text/watermarks) and produce up to '
      + 'maxCount square-cropped JPEGs: the model suggests where to center the square crop, the crop is applied to the ORIGINAL image, '
      + 'and the result is resized to at most 1600 px. Structural digests from recipe_collect_web_photos are used to reject related-recipe '
      + 'cards, author/branding, icons, screenshots, and any photo that is not this recipe. Returns the prepared candidates ordered best-first.',
    parameters: {
      images: { type: 'array', items: { type: 'string' }, required: true, description: 'Absolute paths of candidate image files.' },
      digests: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional structural digests for each image, in the same order as images (produced by recipe_collect_web_photos).',
      },
      maxCount: { type: 'number', description: 'Maximum prepared candidates (default 5: thumbnail + up to 4 more).' },
      protectedIndices: { type: 'array', items: { type: 'number' }, description: 'Optional 1-based input indices that must never be rejected or dropped (e.g. [1] for the video thumbnail).' },

      workDir: { type: 'string', description: 'Optional run directory (e.g. the runDir returned by another tool); outputs go to <workDir>/photos/candidates and previews to <workDir>/photos/previews. Defaults to the run directory of the first input image, or a fresh one.' },
      hint: { type: 'string', description: 'Optional hint, e.g. the dish name, to guide the ranking.' },
    },
    output: {
      schema: outputSchema({
        outputDir: 'string',
        candidates: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              rank: { type: 'number' },
              index: { type: 'number' },
              path: { type: 'string' },
              width: { type: 'number' },
              height: { type: 'number' },
              bytes: { type: 'number' },
            },
            required: ['rank', 'path'],
          },
        },
        ranked: { type: 'array', items: { type: 'number' } },
        model: 'string',
        runDir: 'string',
      }, ['outputDir', 'candidates', 'ranked', 'model']),
      render: (_args, value) => textBlock(
        `prepared ${value.candidates.length} photo candidate(s) in ${value.outputDir}\n\n`
        + value.candidates.map((c) => `candidate-${c.rank}.jpg <- input image ${c.index}`).join('\n'),
      ),
    },
    timeoutMs: 900000,
    async execute(args, exec) {
      let images = Array.isArray(args.images) ? args.images.map(String) : []
      if (images.length === 0) throw new Error('images must be a non-empty array of paths')
      // Directory entries expand to their contained images (sorted), so the skill can
      // pass the frames folder instead of enumerating every frame.
      const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif'])
      const expanded = []
      for (const entry of images) {
        let st
        try {
          st = await fsp.stat(entry)
        } catch (error) {
          throw new Error(`cannot read image path: ${entry} (${error.message})`)
        }
        if (st.isDirectory()) {
          const names = (await fsp.readdir(entry)).filter((n) => IMAGE_EXTS.has(path.extname(n).toLowerCase())).sort()
          for (const n of names) expanded.push(path.join(entry, n))
        } else {
          expanded.push(entry)
        }
      }
      images = expanded
      const protectedSet = new Set(
        (Array.isArray(args.protectedIndices) ? args.protectedIndices : [])
          .map(Number)
          .filter((k) => Number.isInteger(k) && k >= 1),
      )
      const maxCount = Math.min(Math.max(args.maxCount ?? cfg.photoMaxCount, 1), 6)
      const runDir = args.workDir
        ? path.resolve(String(args.workDir))
        : (runDirFromPath(images[0]) || await createRunDir(exec, 'photos'))
      const photosDir = path.join(runDir, 'photos')
      const previewsDir = path.join(photosDir, 'previews')
      await fsp.mkdir(previewsDir, { recursive: true })

      // Content dedup before ranking: near-identical photos (same image at different
      // resolutions/zooms) collapse into their largest variant, so ranking sees distinct photos.
      const digests = Array.isArray(args.digests) ? args.digests.map(String) : []
      const withBytes = []
      for (let i = 0; i < images.length; i += 1) {
        try {
          withBytes.push({ path: images[i], bytes: (await fsp.stat(images[i])).size, idx: i })
        } catch { /* skip unreadable paths */ }
      }
      const unique = await dedupByContent(withBytes, exec)
      // Protected images must survive dedup: re-insert any that got merged away,
      // so protectedIndices keep pointing at the right input.
      {
        const uniquePaths = new Set(unique.map((u) => u.path))
        for (const idx of protectedSet) {
          const item = withBytes[idx - 1]
          if (item && !uniquePaths.has(item.path)) {
            unique.splice(idx - 1, 0, item)
            uniquePaths.add(item.path)
          }
        }
      }

      // Build readable metadata + small ranking previews for up to 128 candidates
      // (evenly sampled when there are more); ranking runs in chunks of 8 with
      // champions rounds so every candidate is considered.
      const PREVIEW_CAP = 128
      const step = Math.max(1, Math.ceil(unique.length / PREVIEW_CAP))
      const pool = unique.filter((_, idx) => idx % step === 0).slice(0, PREVIEW_CAP)
      const meta = []
      const PREVIEW_WAVE = 16
      for (let wave = 0; wave < pool.length; wave += PREVIEW_WAVE) {
        const batch = pool.slice(wave, wave + PREVIEW_WAVE)
        const results = await Promise.all(batch.map(async (item, j) => {
          const i = wave + j
          const src = item.path
          let info
          try {
            info = await probe(src, exec)
          } catch { return null }
          if (!info.hasVideo || !info.width) return null
          const preview = path.join(previewsDir, `p${i + 1}.jpg`)
          try {
            await runChild(cfg.ffmpegPath, ['-y', '-i', src, '-vf', "scale='min(640,iw)':-2", '-q:v', '3', '-frames:v', '1', preview], { signal: exec.signal, timeoutMs: 120000 })
          } catch { return null }
          return {
            index: i,
            srcIdx: item.idx + 1,
            src,
            width: info.width,
            height: info.height,
            digest: typeof digests[item.idx] === 'string' ? digests[item.idx] : '',
          }
        }))
        for (const m of results) if (m) meta.push(m)
      }
      if (meta.length === 0) throw new Error('no readable images among the candidates')

      // Vision ranking with crop hints and structural rejection, chunked into rounds
      // of 8 images; each round keeps the top 2 per chunk and re-ranks the finalists.
      // Per-chunk failures fall back to input order for that chunk.
      let ranked = meta.map((m) => m.index + 1)
      // Serving candidates DISCOVERED by the model across chunks (position-independent).
      const servingCandidates = new Set()
      const cropHints = {}
      const key = await openrouterKey()
      const rankChunk = async (chunk) => {
        const hint = args.hint ? ` The dish is: ${String(args.hint)}.` : ''
        const contextLines = chunk
          .map((m, idx) => `Image ${idx + 1} context: ${m.digest || 'unknown'}`)
          .join('\n')
        const prompt =
          'You are choosing the best photo for a recipe. Criteria, most important first: '
          + '1) clearly shows this recipe\'s food — the finished dish is preferred, but preparation, assembly and plating shots are acceptable, '
          + '2) little or no text, watermark, or logo, 3) good composition and lighting, 4) sharp and in focus — reject blurry or mid-transition frames.'
          + hint
          + ' Each image comes with structural context from the page (alt text, headings, link targets, container classes, position). '
          + 'REJECT only images that do NOT show this recipe at all: other dishes, unrelated people without food, logos, icons, UI screenshots, '
          + 'or decorative graphics. Do NOT reject frames that show the dish being prepared, assembled, or plated. '
          + 'Images with visible text, watermarks or logos MUST rank BELOW clean images — prefer a text-free frame even if slightly less polished. '
          + 'Images flagged as the recipe\'s thumbnail must never be rejected or listed as blurry. '
          + 'Rank every finished-dish shot strictly ABOVE plating shots, and plating ABOVE preparation/assembly; process shots may only fill the remaining slots. '
          + 'A shot of the dish already cut/sliced and plated (a serving shot) is a DIFFERENT scene from a whole-dish shot — both are valuable; prefer variety across whole-dish vs sliced/served shots. '
          + 'If two or more images show the same scene or composition — even at slightly different moments, zooms or crops — '
          + 'rank only the BEST one among them and fill the remaining slots with DIFFERENT scenes. The final card needs variety: never include two near-duplicate shots.'
          + ' The images are numbered 1..N. Reply with ONLY a JSON object: '
          + '{"reject":[<1-based indices of images that are not this recipe>, may be empty], '
          + '"ranked":[<1-based image indices, best first, excluding rejected ones>], '
          + '"crops":{"<index>":{"anchor":"top|center|bottom","bias":"left|center|right","zoom":<0.85..1, default 1>}}, '
          + '"blurry":[<1-based indices of frames with motion blur, double edges, or transition smear — may be empty>], '
          + '"serving": <the 1-based position in this chunk that best shows the dish sliced/cut and plated, or 0 if none>} '
          + 'where crops tells, for each ranked image, where to place the SQUARE crop. The square is the largest possible: use zoom 1 (or omit it) '
          + 'by default and position it to keep the entire dish visible. When a watermark, logo or text overlay sits on one side of a frame, '
          + 'shift the square AWAY from that side (via x/y) so the overlay is excluded while the dish stays as centered as possible. '
          + 'Zoom may only SLIGHTLY tighten the crop (0.85 to 1) to shave off an edge overlay or distraction; never a deep zoom and never cut through the dish itself. '
          + 'BLUR IS A HARD RULE: any frame with motion blur, double edges, or transition smear MUST be listed in "blurry" (these are discarded entirely), '
          + 'even when it otherwise shows the dish.'
          + '\n\n' + contextLines
        const content = [{ type: 'text', text: prompt }]
        for (const m of chunk) {
          content.push({ type: 'image_url', image_url: { url: await dataUri(path.join(previewsDir, `p${m.index + 1}.jpg`), 'image/jpeg') } })
        }
        const res = await fetch(`${cfg.openrouterBaseUrl}/chat/completions`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: cfg.photoModel, provider: { sort: 'latency' }, messages: [{ role: 'user', content }] }),
          signal: exec.signal,
        })
        const payload = await res.json().catch(() => ({}))
        if (!res.ok) throw new Error(payload?.error?.message || `${res.status} ${res.statusText}`)
        const reply = payload.choices?.[0]?.message?.content ?? ''
        const parsed = parseJsonLoose(reply)
        const rejected = new Set(
          Array.isArray(parsed.reject)
            ? parsed.reject.map(Number).filter((k) => Number.isInteger(k))
            : [],
        )
        const blurry = new Set(
          Array.isArray(parsed.blurry)
            ? parsed.blurry.map(Number).filter((k) => Number.isInteger(k))
            : [],
        )
        const isProtected = (k) => k >= 1 && k <= chunk.length && protectedSet.has(chunk[k - 1].index + 1)
        let order = chunk.map((m) => m.index + 1)
        if (Array.isArray(parsed.ranked)) {
          order = parsed.ranked
            .map(Number)
            .filter((k) => Number.isInteger(k) && k >= 1 && k <= chunk.length && (!rejected.has(k) || isProtected(k)) && (!blurry.has(k) || isProtected(k)))
        } else if (rejected.size > 0 || blurry.size > 0) {
          order = order.filter((k) => (!rejected.has(k) || isProtected(k)) && (!blurry.has(k) || isProtected(k)))
        }
        // A degenerate model reply (everything rejected, or indices outside the
        // chunk) must not empty the ranking: keep the chunk's input order instead.
        if (order.length === 0) order = chunk.map((m) => m.index + 1)
        if (parsed.crops && typeof parsed.crops === 'object') {
          for (const [k, v] of Object.entries(parsed.crops)) {
            const kk = Number(k)
            if (v && typeof v === 'object' && chunk[kk - 1]) cropHints[chunk[kk - 1].index + 1] = v
          }
        }
        let servingPick = null
        const sp = Number(parsed.serving)
        if (Number.isInteger(sp) && sp >= 1 && sp <= chunk.length && !rejected.has(sp) && !blurry.has(sp)) {
          servingPick = chunk[sp - 1].index + 1
        }
        return { order, serving: servingPick }
      }
      const champions = async (items) => {
        if (items.length <= 8) {
          try {
            const res = await rankChunk(items)
            if (res.serving) servingCandidates.add(res.serving)
            return res.order.map((k) => items[k - 1]).filter(Boolean)
          } catch (error) {
            ctx.logger?.warn(`recipe-extractor: photo chunk ranking failed, keeping input order: ${error.message}`)
            return items.slice()
          }
        }
        const chunks = []
        for (let i = 0; i < items.length; i += 8) chunks.push(items.slice(i, i + 8))
        const finalists = []
        // First round dominates the cost: rank the chunks in parallel waves
        // (photoParallel) to stay under provider burst limits while cutting latency.
        const concurrency = Math.max(1, Math.min(Number(cfg.photoParallel) || 8, 16))
        for (let wave = 0; wave < chunks.length; wave += concurrency) {
          const batch = chunks.slice(wave, wave + concurrency)
          const results = await Promise.all(batch.map(async (chunk) => {
            let best = chunk.slice(0, 2)
            try {
              const res = await rankChunk(chunk)
              const top = res.order.map((k) => chunk[k - 1]).filter(Boolean).slice(0, 2)
              const srv = res.serving ? chunk.find((m) => m.index + 1 === res.serving) : null
              if (srv) servingCandidates.add(srv.index + 1)
              best = [...top]
              if (srv && !top.includes(srv)) best.push(srv)
            } catch (error) {
              ctx.logger?.warn(`recipe-extractor: photo chunk ranking failed, keeping first two: ${error.message}`)
            }
            return best
          }))
          for (const best of results) finalists.push(...best)
        }
        return champions(finalists)
      }
      ranked = (await champions(meta)).map((m) => m.index + 1)
      // Protected images (e.g. the video thumbnail) always lead the ranking.
      const protectedOrder = []
      for (const idx of protectedSet) {
        if (meta.some((m) => m.index + 1 === idx) && !protectedOrder.includes(idx)) protectedOrder.push(idx)
      }
      ranked = [...protectedOrder, ...ranked.filter((k) => !protectedOrder.includes(k))]
      const isServing = (k) => servingCandidates.has(k)

      // Finalize: ONE model call assembles the whole card — keeps visually distinct
      // shots (thumbnail always first, best serving shot always included), drops
      // overlay-bearing images, and gives every kept image a crop that excludes
      // text/watermark/drawings. No forced backfill: fewer entries when the video
      // lacks distinct clean shots.
      if (ranked.length > 1) {
        const finInput = ranked.slice(0, Math.min(12, ranked.length))
        // Serving frames must be visible to the Finalize call even when they lost
        // their ranking chunk, so the serving rule can be enforced.
        const servingMeta = meta.filter((m) => servingCandidates.has(m.index + 1))
        for (const m of servingMeta) {
          if (!finInput.includes(m.index + 1)) finInput.push(m.index + 1)
        }
        const finInputCapped = finInput.slice(0, Math.min(16, finInput.length))
        const entries = finInputCapped.map((k) => meta.find((m) => m.index + 1 === k)).filter(Boolean)
        try {
          const protectedPos = protectedOrder.map((p) => finInput.indexOf(p) + 1).filter((x) => x >= 1)
          const content = [{
            type: 'text',
            text:
              'You are finalizing a photo card for this recipe.'
              + (args.hint ? ` The dish is: ${String(args.hint)}.` : '')
              + ` The ${entries.length} images below are ranked candidates. `
              + (protectedPos.length > 0 ? `Image ${protectedPos.join(', ')} is the recipe's official thumbnail: it MUST be kept, and given a crop that excludes any text/watermark/drawing. ` : '')
              + (servingCandidates.size > 0 ? 'At least one of the marked serving candidates must be kept: pick the best shot of the dish sliced/cut and plated. ' : '')
              + 'Return ONLY a JSON object: {"keep": [<1-based positions to keep, best first>], "recrop": {"<position>": {"x": <0..1 square center>, "y": <0..1>, "zoom": <0.85..1>}}}. Rules: '
              + '1) treat two images as duplicates ONLY when they show the same angle and framing; a different angle or composition is a DIFFERENT option and should be kept; '
              + '2) a whole-dish shot and a sliced/served-on-a-plate shot are NOT duplicates — keep both when both are good; '
              + '3) for images with visible text, watermark or drawing: if a different square position can exclude the overlay, put that crop in "recrop"; otherwise drop the image (except the thumbnail); '
              + '4) prefer finished-dish shots; the list may contain fewer entries than the images shown.',
          }]
          for (const m of entries) {
            content.push({ type: 'image_url', image_url: { url: await dataUri(path.join(previewsDir, `p${m.index + 1}.jpg`), 'image/jpeg') } })
          }
          const res = await fetch(`${cfg.openrouterBaseUrl}/chat/completions`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: cfg.photoModel, provider: { sort: 'latency' }, messages: [{ role: 'user', content }] }),
            signal: exec.signal,
          })
          const payload = await res.json().catch(() => ({}))
          if (!res.ok) throw new Error(payload?.error?.message || `${res.status} ${res.statusText}`)
          const parsed = parseJsonLoose(payload.choices?.[0]?.message?.content ?? '')
          if (parsed && Array.isArray(parsed.keep)) {
            for (const [posStr, crop] of Object.entries(parsed.recrop && typeof parsed.recrop === 'object' ? parsed.recrop : {})) {
              const pos = Number(posStr)
              if (pos >= 1 && pos <= entries.length && crop && typeof crop === 'object') {
                cropHints[entries[pos - 1].index + 1] = crop
              }
            }
            let keptList = parsed.keep
              .map(Number)
              .filter((k) => Number.isInteger(k) && k >= 1 && k <= entries.length)
              .map((k) => entries[k - 1].index + 1)
            // Protected images (the thumbnail) are ALWAYS present and LEAD the card:
            // add any the model omitted, then reorder so they come first.
            for (const p of protectedOrder) if (!keptList.includes(p)) keptList.unshift(p)
            const keptProtected = protectedOrder.filter((p) => keptList.includes(p))
            keptList = [...keptProtected, ...keptList.filter((k) => !keptProtected.includes(k))]
            // Enforce the serving-shot rule: if the model's keep list contains no
            // serving frame, insert the best-ranked one right after the thumbnail.
            if (servingCandidates.size > 0 && !keptList.some(isServing)) {
              const bestServing = ranked.find(isServing) ?? (servingMeta[0] ? servingMeta[0].index + 1 : null)
              if (bestServing && !keptList.includes(bestServing)) keptList.splice(1, 0, bestServing)
            }
            ranked = keptList
          }
        } catch (error) {
          ctx.logger?.warn(`recipe-extractor: photo finalize call failed, keeping ranking: ${error.message}`)
        }
      }

      // Prepare the top candidates from the ORIGINAL images with their model crops
      // (distinctness is already guaranteed by the dedup + the finalize call).
      const maxSize = Number(cfg.photoMaxSize) || 1600
      const quality = Number(cfg.photoQuality) || 3
      const outDir = path.join(photosDir, 'candidates')
      await fsp.mkdir(outDir, { recursive: true })
      const candidates = []
      for (const idx1 of ranked) {
        if (candidates.length >= maxCount) break
        const m = meta.find((x) => x.index + 1 === idx1)
        if (!m) continue
        const hintCrop = cropHints[idx1] || {}
        const zoomRaw = Number(hintCrop.zoom)
        const zoom = zoomRaw > 0 && zoomRaw <= 1 ? Math.min(Math.max(zoomRaw, 0.85), 1) : 1
        const size = Math.max(1, Math.round(Math.min(m.width, m.height) * zoom))
        const fracX = Number(hintCrop.x)
        const fracY = Number(hintCrop.y)
        let x
        let y
        if (fracX >= 0 && fracX <= 1 && fracY >= 0 && fracY <= 1) {
          // Fractional crop centers (qwen4-style): x/y are the square's center, 0..1.
          x = Math.min(Math.max(Math.round(fracX * m.width - size / 2), 0), m.width - size)
          y = Math.min(Math.max(Math.round(fracY * m.height - size / 2), 0), m.height - size)
        } else {
          const anchor = ['top', 'center', 'bottom'].includes(hintCrop.anchor) ? hintCrop.anchor : 'center'
          const bias = ['left', 'center', 'right'].includes(hintCrop.bias) ? hintCrop.bias : 'center'
          x = bias === 'left' ? 0 : bias === 'right' ? m.width - size : Math.round((m.width - size) / 2)
          y = anchor === 'top' ? 0 : anchor === 'bottom' ? m.height - size : Math.round((m.height - size) / 2)
        }
        const rank = candidates.length + 1
        const out = path.join(outDir, `candidate-${rank}.jpg`)
        await runChild(cfg.ffmpegPath, [
          '-y', '-i', m.src,
          '-vf', `crop=${size}:${size}:${x}:${y},scale='min(${maxSize},${size})':-2`,
          '-q:v', String(quality), '-frames:v', '1', out,
        ], { signal: exec.signal, timeoutMs: 180000 })
        const stat = await fsp.stat(out)
        const dims = await probe(out, exec)
        candidates.push({ rank, index: m.srcIdx, path: out, width: dims.width, height: dims.height, bytes: stat.size })
      }
      if (candidates.length === 0) throw new Error('no candidates could be prepared')
      return { outputDir: outDir, candidates, ranked: candidates.map((c) => c.index), model: cfg.photoModel, runDir }
    },
  })

  tools.push({
    name: 'recipe_cleanup_runs',
    description:
      'Delete old recipe extraction runs under the plugin temp folder, keeping the newest `keep` runs. Runs hold '
      + 'scratch evidence (page dumps, downloads, frames, photo candidates); recipe YAMLs in the recipes folder and '
      + 'plugin state (.meta) are never touched. Returns what was deleted.',
    parameters: {
      keep: { type: 'number', description: 'Number of newest runs to keep (default from the plugin config, cleanupKeep).' },
    },
    output: {
      schema: outputSchema({
        deleted: { type: 'array', items: { type: 'string' } },
        freedBytes: 'number',
        kept: 'number',
      }, ['deleted', 'kept']),
      render: (_args, value) => textBlock(
        `deleted ${value.deleted.length} run(s), kept ${value.kept}\n\n${value.deleted.map((p) => `- ${p}`).join('\n')}`,
      ),
    },
    timeoutMs: 120000,
    async execute(args, exec) {
      const keep = Math.max(Number(args.keep ?? cfg.cleanupKeep) || 0, 0)
      const runsDir = path.join(await resolveOut(exec, cfg.tempDir), 'runs')
      let entries = []
      try { entries = await fsp.readdir(runsDir) } catch { return { deleted: [], freedBytes: 0, kept: 0 } }
      const dirs = []
      for (const name of entries) {
        const dir = path.join(runsDir, name)
        try {
          if ((await fsp.stat(dir)).isDirectory()) dirs.push(dir)
        } catch { /* skip */ }
      }
      dirs.sort()
      const toDelete = dirs.slice(0, Math.max(0, dirs.length - keep))
      let freedBytes = 0
      const sumBytes = async (dir) => {
        for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
          const child = path.join(dir, entry.name)
          if (entry.isDirectory()) await sumBytes(child)
          else {
            try { freedBytes += (await fsp.stat(child)).size } catch { /* ignore */ }
          }
        }
      }
      for (const dir of toDelete) {
        await sumBytes(dir).catch(() => {})
        await fsp.rm(dir, { recursive: true, force: true })
      }
      return { deleted: toDelete, freedBytes, kept: Math.max(0, dirs.length - toDelete.length) }
    },
  })

  tools.push({
    name: 'recipe_write_paprika_yaml',
    description:
      'Write a canonical recipe as a Paprika-importable YAML file (UTF-8) with a fixed, consistent format. '
      + 'Required fields: name, ingredients, directions. The tool normalizes everything: steps are renumbered 1. 2. 3., '
      + 'ingredient group headers must end with ":" and sections are separated by a blank line, notes become a numbered '
      + 'list (plain when there is only one note), and the difficulty, rating, nutritional_info, and categories fields '
      + 'are always omitted. '
      + 'Saves to the workspace recipes folder by default; when the filename already exists, the tool asks the user for approval to replace the existing file, and fails without writing when that approval is denied or unavailable. '
      + 'Returns the canonicalized recipe it actually wrote.',
    parameters: {
      recipeJson: {
        type: 'string',
        required: true,
        description:
          'JSON string of the recipe: {"name": "...", "ingredients": ["..."], "directions": ["..."], '
          + 'optional: servings, source, sourceUrl, prepTime, cookTime, notes (string or array of lines). '
          + 'difficulty, rating, nutritionalInfo, and categories are accepted but never written.',
      },
      photoPath: {
        type: 'string',
        description:
          'Optional absolute path of the chosen square photo (JPEG). The tool base64-encodes it into the photo field; '
          + 'omitting it writes the recipe without a photo.',
      },
      outputDir: { type: 'string', description: 'Optional output directory; defaults to the workspace recipes folder.' },
      filename: { type: 'string', description: 'Optional filename without extension; defaults to the sanitized recipe name.' },
    },
    output: {
      schema: outputSchema({
        path: 'string',
        name: 'string',
        content: 'string',
        recipe: { type: 'object' },
        photoIncluded: 'boolean',
      }, ['path', 'name', 'content', 'recipe']),
      render: (_args, value) => textBlock(`saved ${value.path}\n\n${value.content}`),
    },
    timeoutMs: 30000,
    async execute(args, exec) {
      let recipe
      try {
        recipe = JSON.parse(String(args.recipeJson))
      } catch (error) {
        throw new Error(`recipeJson is not valid JSON: ${error.message}`)
      }
      if (typeof recipe !== 'object' || recipe === null || Array.isArray(recipe)) throw new Error('recipeJson must be a JSON object')

      const name = collapseSpace(recipe.name ?? '')
      if (!name) throw new Error('recipe.name is required')
      const ingredients = normalizeIngredients(recipe.ingredients)
      const directions = normalizeDirections(recipe.directions)
      if (ingredients.filter((l) => l !== '').length === 0) throw new Error('recipe.ingredients is required')
      if (directions.length === 0) throw new Error('recipe.directions is required')

      const scalar = (key) => {
        const value = recipe[key]
        return value === undefined || value === null ? '' : collapseSpace(value)
      }
      const canonical = {
        name,
        ingredients,
        directions,
      }
      if (scalar('servings')) canonical.servings = scalar('servings')
      if (scalar('source')) canonical.source = scalar('source')
      if (scalar('sourceUrl')) canonical.sourceUrl = scalar('sourceUrl')
      if (scalar('prepTime')) canonical.prepTime = scalar('prepTime')
      if (scalar('cookTime')) canonical.cookTime = scalar('cookTime')
      const notes = normalizeNotes(recipe.notes)
      if (notes.length > 0) canonical.notes = notes

      // Optional photo: read the chosen JPEG and base64-encode it (raw base64, per Paprika's format).
      let photoB64 = ''
      if (args.photoPath) {
        const photoPath = String(args.photoPath)
        const stat = await fsp.stat(photoPath)
        if (stat.size > 2.5 * 1024 * 1024) throw new Error('photo file exceeds 2.5 MB; prepare it with recipe_prepare_photo_candidates first')
        const info = await probe(photoPath, exec).catch(() => undefined)
        if (info && !info.hasVideo) throw new Error('photoPath does not point to a readable image')
        photoB64 = (await fsp.readFile(photoPath)).toString('base64')
      }

      // Fixed field order; difficulty, rating, nutritionalInfo, and categories are deliberately never written.
      const out = []
      out.push(`name: ${yamlScalar(canonical.name)}`)
      if (canonical.servings) out.push(`servings: ${yamlScalar(canonical.servings)}`)
      if (canonical.source) out.push(`source: ${yamlScalar(canonical.source)}`)
      if (canonical.sourceUrl) out.push(`source_url: ${yamlScalar(canonical.sourceUrl)}`)
      if (canonical.prepTime) out.push(`prep_time: ${yamlScalar(canonical.prepTime)}`)
      if (canonical.cookTime) out.push(`cook_time: ${yamlScalar(canonical.cookTime)}`)
      if (photoB64) out.push(`photo: ${photoB64}`)
      if (canonical.notes) out.push(`notes: ${yamlBlock(canonical.notes.join('\n'))}`)
      out.push(`ingredients: ${yamlBlock(canonical.ingredients.join('\n'))}`)
      out.push(`directions: ${yamlBlock(canonical.directions.join('\n'))}`)
      out.push('')
      const content = out.join('\n')

      const base = sanitizeFilename(args.filename ?? name)
      const dir = await resolveOut(exec, args.outputDir ?? cfg.outputDir)
      await fsp.mkdir(dir, { recursive: true })
      const target = path.join(dir, `${base}.yaml`)
      const exists = await fsp.access(target).then(() => true, () => false)
      if (exists) {
        // One stable name per recipe: an existing file is never silently replaced
        // or silently duplicated — the user must approve the overwrite.
        const approval = ctx.approval
        const agent = ctx.agents && typeof ctx.agents.currentInitiator === 'function' ? ctx.agents.currentInitiator() : undefined
        if (!approval || !agent) {
          throw new Error(`recipe not saved: a file named ${path.basename(target)} already exists and the approval service is unavailable — nothing was overwritten`)
        }
        const outcome = await approval.request({
          agent,
          toolName: 'recipe_write_paprika_yaml',
          reason: `Replace the existing recipe file ${path.basename(target)}?`,
          displayReason: { en: `A recipe file named "${path.basename(target)}" already exists. Allow replacing it with the newly extracted recipe?` },
          signal: exec.signal,
        })
        if (outcome !== 'allowed-once') {
          throw new Error(`recipe not saved: existing file ${path.basename(target)} left untouched (approval outcome: ${outcome})`)
        }
      }
      await fsp.writeFile(target, content, 'utf8')
      return { path: target, name, content, recipe: canonical, photoIncluded: photoB64.length > 0 }
    },
  })

  for (const tool of tools) {
    ctx.tools.register(tool)
  }

  // ---- skill ---------------------------------------------------------------

  if (ctx.skills && typeof ctx.skills.register === 'function') {
    try {
      const content = readSkillSync()
      ctx.skills.register({
        name: 'recipe-extractor',
        description:
          'Extract a recipe from a Xiaohongshu (RedNote) link, a recipe web page, or pasted text, '
          + 'and save a Paprika-importable YAML file.',
        whenToUse:
          'Use when the user asks to extract, save, or import a recipe from Xiaohongshu/RedNote, '
          + 'a recipe URL, or pasted recipe text, or when they ask for a Paprika YAML file.',
        source: 'bundled',
        content,
      })
    } catch (error) {
      ctx.logger?.warn(`recipe-extractor: skill registration failed: ${error}`)
    }
  }
}

function readSkillSync() {
  try {
    return readFileSync(new URL('./SKILL.md', import.meta.url), 'utf8')
  } catch (error) {
    throw new Error(`cannot read SKILL.md: ${error.message}`)
  }
}

// ---- metric weight computation (ExactCup density tables) -----------------

const FRACTION_VALUES = { '¼': 0.25, '½': 0.5, '¾': 0.75, '⅓': 1 / 3, '⅔': 2 / 3, '⅛': 0.125, '⅜': 0.375, '⅝': 0.625, '⅞': 0.875 }

/** Pourable fluids: get both grams and millilitres when computed. Spoonable pastes get grams only. */
const LIQUID_SLUGS = new Set([
  'water', 'milk', 'buttermilk', 'heavy-cream', 'evaporated-milk', 'sweetened-condensed-milk',
  'vegetable-oil', 'olive-oil', 'coconut-oil', 'honey', 'maple-syrup', 'corn-syrup',
  'molasses', 'golden-syrup', 'agave-nectar',
])

/** Amount token → number, or null. Handles "2", "1/2", "2⅓", "⅓". */
function amountValue(token) {
  const t = String(token).trim().replace(/,/g, '.')
  if (!t) return null
  const mixed = t.match(/^(\d+(?:\.\d+)?)\s*([¼½¾⅓⅔⅛⅜⅝⅞])$/)
  if (mixed) return Number(mixed[1]) + FRACTION_VALUES[mixed[2]]
  const slash = t.match(/^(\d+(?:\.\d+)?)\/(\d+)$/)
  if (slash) return Number(slash[1]) / Number(slash[2])
  if (FRACTION_VALUES[t] !== undefined) return FRACTION_VALUES[t]
  const n = Number.parseFloat(t)
  return Number.isFinite(n) ? n : null
}
