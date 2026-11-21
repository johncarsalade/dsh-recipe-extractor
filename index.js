/**
 * Recipe extractor — Host plugin for @local/dsh-recipe-extractor.
 *
 * Provides the media pipeline and Paprika YAML tools used by the main agent
 * (guided by the bundled `recipe-extractor` skill). No @deepseek-ai imports:
 * all services are reached through the Cordis context.
 *
 * Credentials (never stored in configuration):
 *  - RECIPE_EXTRACTOR_APIFY_TOKEN      — used by the `rednote` MCP row (this bundle's patch)
 *  - RECIPE_EXTRACTOR_OPENROUTER_API_KEY — resolved per call for ASR/OCR requests
 */

import { spawn } from 'node:child_process'
import { createWriteStream, readFileSync } from 'node:fs'
import { promises as fsp } from 'node:fs'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url))
const REF_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/

export const name = 'recipe-extractor'
export const inject = ['tools', 'skills', 'workingDirectory']

const DEFAULTS = {
  asrModel: 'qwen/qwen3-asr-1.7b',
  ocrModel: 'perceptron/perceptron-mk1',
  openrouterBaseUrl: 'https://openrouter.ai/api/v1',
  tempDir: '.recipe-extractor',
  outputDir: 'recipes',
  frameIntervalSec: 3,
  maxFrames: 60,
  maxSheets: 3,
  maxOcrFrames: 12,
  maxAudioSeconds: 600,
  ffmpegPath: 'ffmpeg',
  ffprobePath: 'ffprobe',
  frameScale: 1280,
  sheetScale: 480,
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

  const runChild = (cmd, args, { signal, timeoutMs = 180000 } = {}) =>
    new Promise((resolve, reject) => {
      let child
      try {
        child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] })
      } catch (error) {
        reject(error)
        return
      }
      let stdout = ''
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
      child.stdout.on('data', (d) => { stdout += d })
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
        resolve({ stdout, stderr })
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

  // ---- tools --------------------------------------------------------------

  const tools = []

  tools.push({
    name: 'recipe_download_media',
    description:
      'Download a media file (video, subtitle, audio) from a URL into the plugin temp folder. '
      + 'For URLs on api.apify.com the Apify credential is attached automatically (auth: auto). '
      + 'Returns the local path.',
    parameters: {
      url: { type: 'string', required: true, description: 'HTTP(S) URL to download.' },
      filename: { type: 'string', description: 'Optional output filename; defaults to the URL basename.' },
      auth: {
        type: 'string',
        enum: ['auto', 'apify', 'none'],
        description: 'auto attaches the Apify token for *.apify.com hosts; apify forces it; none sends no Authorization header.',
      },
    },
    output: {
      schema: outputSchema({
        path: 'string',
        bytes: 'number',
        contentType: 'string',
      }, ['path', 'bytes', 'contentType']),
      render: (_args, value) => textBlock(`downloaded ${value.path} (${value.bytes} bytes, ${value.contentType})`),
    },
    timeoutMs: 300000,
    async execute(args, exec) {
      const url = String(args.url)
      if (!/^https?:\/\//i.test(url)) throw new Error('url must start with http(s)://')
      const base = await resolveOut(exec, cfg.tempDir)
      await fsp.mkdir(base, { recursive: true })
      let filename = args.filename ? path.basename(String(args.filename)) : ''
      if (!filename) {
        try { filename = path.basename(new URL(url).pathname) } catch { filename = '' }
      }
      filename = sanitizeFilename(filename || 'media.bin') || 'media.bin'
      const target = path.join(base, filename)
      const headers = {}
      const mode = args.auth ?? 'auto'
      const host = new URL(url).hostname.toLowerCase()
      const useApify = mode === 'apify' || (mode === 'auto' && (host === 'api.apify.com' || host.endsWith('.apify.com')))
      if (useApify) {
        const token = await credential('RECIPE_EXTRACTOR_APIFY_TOKEN')
        if (!token) throw new Error('Apify token missing: add RECIPE_EXTRACTOR_APIFY_TOKEN under refs: in the DSH credential store (~/.dsh/.credentials.yaml)')
        headers.Authorization = `Bearer ${token}`
      }
      const res = await fetch(url, { headers, signal: exec.signal, redirect: 'follow' })
      if (!res.ok) throw new Error(`download failed: HTTP ${res.status} ${res.statusText}`)
      await pipeline(Readable.fromWeb(res.body), createWriteStream(target))
      const stat = await fsp.stat(target)
      return {
        path: target,
        bytes: stat.size,
        contentType: res.headers.get('content-type') || '',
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
      maxSeconds: { type: 'number', description: 'Override the plugin audio duration cap (default 600).' },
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
      const cap = args.maxSeconds ?? cfg.maxAudioSeconds
      if (info.durationSec > cap) {
        throw new Error(`audio is ${Math.round(info.durationSec)}s, above the ${cap}s cap; pass a higher maxSeconds only if you accept the cost`)
      }
      const outputPath = args.outputPath
        ? String(args.outputPath)
        : videoPath.replace(/\.[^.]+$/, '') + '.wav'
      await runChild(cfg.ffmpegPath, ['-y', '-i', videoPath, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', outputPath], { signal: exec.signal, timeoutMs: 600000 })
      return { path: outputPath, durationSec: info.durationSec }
    },
  })

  tools.push({
    name: 'recipe_extract_frames',
    description:
      'Sample frames from a video with ffmpeg (default every 3 s, scaled to max 1280 px wide) and build 4x4 contact sheets for frame judging by the OCR model.',
    parameters: {
      videoPath: { type: 'string', required: true, description: 'Absolute path to the video file.' },
      intervalSec: { type: 'number', description: 'Seconds between sampled frames (default 3).' },
      maxFrames: { type: 'number', description: 'Maximum number of frames to sample (default 60).' },
      workDir: { type: 'string', description: 'Optional working directory; defaults to the plugin temp folder.' },
    },
    output: {
      schema: outputSchema({
        framesDir: 'string',
        sheetsDir: 'string',
        frames: { type: 'array', items: { type: 'string' } },
        sheets: { type: 'array', items: { type: 'string' } },
        durationSec: 'number',
        intervalSec: 'number',
      }, ['framesDir', 'sheetsDir', 'frames', 'sheets', 'durationSec', 'intervalSec']),
      render: (_args, value) => textBlock(`extracted ${value.frames.length} frames to ${value.framesDir}; ${value.sheets.length} contact sheet(s) in ${value.sheetsDir}`),
    },
    timeoutMs: 600000,
    async execute(args, exec) {
      const videoPath = String(args.videoPath)
      const interval = args.intervalSec ?? cfg.frameIntervalSec
      const maxFrames = args.maxFrames ?? cfg.maxFrames
      if (interval <= 0 || maxFrames <= 0) throw new Error('intervalSec and maxFrames must be positive')
      const info = await probe(videoPath, exec)
      const base = await resolveOut(exec, args.workDir ?? cfg.tempDir)
      const name = sanitizeFilename(path.basename(videoPath).replace(/\.[^.]+$/, ''))
      const workDir = path.join(base, name)
      const framesDir = path.join(workDir, 'frames')
      const sheetsDir = path.join(workDir, 'sheets')
      await fsp.mkdir(framesDir, { recursive: true })
      await fsp.mkdir(sheetsDir, { recursive: true })
      const scale = Number(cfg.frameScale) || 1280
      await runChild(cfg.ffmpegPath, [
        '-y', '-i', videoPath,
        '-vf', `fps=1/${interval},scale='min(${scale},iw)':-2`,
        '-q:v', '3', '-frames:v', String(maxFrames),
        path.join(framesDir, 'frame_%04d.jpg'),
      ], { signal: exec.signal, timeoutMs: 600000 })
      const frames = (await fsp.readdir(framesDir)).filter((f) => f.endsWith('.jpg')).sort().map((f) => path.join(framesDir, f))
      const sheetCount = Math.min(Math.max(1, Math.ceil(frames.length / 16)), Number(cfg.maxSheets) || 3)
      const sheetScale = Number(cfg.sheetScale) || 480
      await runChild(cfg.ffmpegPath, [
        '-y', '-start_number', '1',
        '-i', path.join(framesDir, 'frame_%04d.jpg'),
        '-vf', `scale='min(${sheetScale},iw)':-2,tile=4x4`,
        '-frames:v', String(sheetCount),
        '-q:v', '3',
        path.join(sheetsDir, 'sheet_%02d.jpg'),
      ], { signal: exec.signal, timeoutMs: 600000 })
      const sheets = (await fsp.readdir(sheetsDir)).filter((f) => f.endsWith('.jpg')).sort().map((f) => path.join(sheetsDir, f))
      return { framesDir, sheetsDir, frames, sheets, durationSec: info.durationSec, intervalSec: interval }
    },
  })

  tools.push({
    name: 'recipe_asr_transcribe',
    description:
      'Transcribe a local WAV audio file with the OpenRouter speech-to-text endpoint '
      + '(model qwen/qwen3-asr-1.7b by default). Returns the transcript text.',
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
      if (stat.size > 24 * 1024 * 1024) throw new Error('audio file exceeds 24 MB; trim the clip or lower maxSeconds')
      const key = await openrouterKey()
      const body = {
        model: cfg.asrModel,
        input_audio: { data: (await fsp.readFile(audioPath)).toString('base64'), format: 'wav' },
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
      return {
        text,
        model: cfg.asrModel,
        durationSec: payload.usage?.seconds,
        costUsd: payload.usage?.cost,
      }
    },
  })

  tools.push({
    name: 'recipe_ocr_frames',
    description:
      'OCR video frames with the OpenRouter vision model (perceptron/perceptron-mk1 by default). '
      + 'Stage 1 judges the contact sheets and picks frames that carry recipe text '
      + '(ingredients, steps, quantities, tips, burned-in subtitles). Stage 2 transcribes the '
      + 'text in the selected frames. Returns the combined extracted text.',
    parameters: {
      framesDir: { type: 'string', required: true, description: 'Directory containing frames/ and sheets/ subdirectories produced by recipe_extract_frames.' },
      hint: { type: 'string', description: 'Optional hint about the recipe language or topic.' },
      maxOcrFrames: { type: 'number', description: 'Cap on frames transcribed in stage 2 (default 12).' },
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
      const framesPath = path.join(framesDir, 'frames')
      const sheetsPath = path.join(framesDir, 'sheets')
      const frames = (await fsp.readdir(framesPath)).filter((f) => f.endsWith('.jpg')).sort()
      const sheets = (await fsp.readdir(sheetsPath)).filter((f) => f.endsWith('.jpg')).sort()
      if (frames.length === 0) throw new Error('no frames found under ' + framesPath)

      const key = await openrouterKey()
      const chat = async (messages) => {
        const res = await fetch(`${cfg.openrouterBaseUrl}/chat/completions`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: cfg.ocrModel, messages }),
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
        const allSheets = sheets.slice(0, Number(cfg.maxSheets) || 3).map((sheet) => path.join(sheetsPath, sheet))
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
      selected = [...new Set(selected)].sort((a, b) => a - b).slice(0, args.maxOcrFrames ?? cfg.maxOcrFrames)

      // Stage 2: transcribe the selected frames, 4 images per call.
      const batchSize = 4
      const transcriptions = []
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
          if (text) transcriptions.push({ index, text })
        }
      }
      const combinedText = transcriptions.map((t) => `[frame ${t.index}] ${t.text}`).join('\n')
      return { selectedIndices: selected, transcriptions, combinedText, model: cfg.ocrModel }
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
      + 'Saves to the workspace recipes folder by default; an existing filename gets a -2, -3… suffix instead of being overwritten. '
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
      outputDir: { type: 'string', description: 'Optional output directory; defaults to the workspace recipes folder.' },
      filename: { type: 'string', description: 'Optional filename without extension; defaults to the sanitized recipe name.' },
    },
    output: {
      schema: outputSchema({
        path: 'string',
        name: 'string',
        content: 'string',
        recipe: { type: 'object' },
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

      // Fixed field order; difficulty, rating, nutritionalInfo, and categories are deliberately never written.
      const out = []
      out.push(`name: ${yamlScalar(canonical.name)}`)
      if (canonical.servings) out.push(`servings: ${yamlScalar(canonical.servings)}`)
      if (canonical.source) out.push(`source: ${yamlScalar(canonical.source)}`)
      if (canonical.sourceUrl) out.push(`source_url: ${yamlScalar(canonical.sourceUrl)}`)
      if (canonical.prepTime) out.push(`prep_time: ${yamlScalar(canonical.prepTime)}`)
      if (canonical.cookTime) out.push(`cook_time: ${yamlScalar(canonical.cookTime)}`)
      if (canonical.notes) out.push(`notes: ${yamlBlock(canonical.notes.join('\n'))}`)
      out.push(`ingredients: ${yamlBlock(canonical.ingredients.join('\n'))}`)
      out.push(`directions: ${yamlBlock(canonical.directions.join('\n'))}`)
      out.push('')
      const content = out.join('\n')

      const base = sanitizeFilename(args.filename ?? name)
      const dir = await resolveOut(exec, args.outputDir ?? cfg.outputDir)
      await fsp.mkdir(dir, { recursive: true })
      let target = path.join(dir, `${base}.yaml`)
      for (let n = 2; await fsp.access(target).then(() => true, () => false); n += 1) {
        target = path.join(dir, `${base}-${n}.yaml`)
      }
      await fsp.writeFile(target, content, 'utf8')
      return { path: target, name, content, recipe: canonical }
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
