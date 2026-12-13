/**
 * GPT image generation for the Harness, with in-app configuration.
 *
 * Registers:
 * - `image_generate`  — text to image over `POST /v1/images/generations`.
 * - `image_edit`      — image + prompt over the multipart `POST /v1/images/edits`.
 * - `image_configure` — read or change base URL, key, model, defaults.
 * - Settings routes   — `/gpt-image-api/config`, `/models`, `/test`, `/gallery`, `/file`.
 *
 * Both tools write the returned bytes under `<workspace>/<outputDir>` and, when
 * the calling model route accepts image input, attach them to the conversation.
 * Credentials live in a per-profile JSON file, never in the bundle patch.
 *
 * The bundle is installed by path link, so it imports nothing outside Node's
 * builtins: host packages would not resolve from the linked checkout.
 *
 * @module dsh-plugin-gpt-image
 */
import { appendFile, mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { deflateSync } from 'node:zlib'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'gpt-image'

/** Services required by the tool; the web carrier is optional. */
export const inject = ['tools']

/** Sizes the GPT image family accepts. */
const SIZES = ['1024x1024', '1536x1024', '1024x1536', 'auto']

/** Quality levels the GPT image family accepts. */
const QUALITIES = ['auto', 'low', 'medium', 'high']

/** Background modes the GPT image family accepts. */
const BACKGROUNDS = ['auto', 'transparent', 'opaque']

/** Upper bound on one call, so a stray `n` cannot start an unbounded batch. */
const MAX_IMAGES = 4

/** How many gallery entries one request returns. */
const GALLERY_LIMIT = 60

/** Route table; each entry is an exact path served by this plugin. */
export const ROUTES = {
  config: '/gpt-image-api/config',
  models: '/gpt-image-api/models',
  test: '/gpt-image-api/test',
  gallery: '/gpt-image-api/gallery',
  file: '/gpt-image-api/file',
  chat: '/gpt-image-api/chat',
}

/** Largest accepted request body for the configuration route. */
const MAX_BODY_BYTES = 64 * 1024

/**
 * Prompt section registered with the Harness. Tool descriptions alone leave the
 * model free to draw with code (PIL/numpy/canvas), which is slow and does not
 * use the configured image model, so the policy states the rule every step.
 */
const IMAGE_POLICY = `## Image work
- When the user asks for a new picture, illustration, icon, poster, avatar, or any other visual asset, call \`image_generate\`.
- When the user asks to change an existing image (recolor, restyle, replace or remove an object, extend the frame), call \`image_edit\` with that file.
- Do not produce a picture by writing code — image libraries (PIL, numpy, opencv, sharp), ffmpeg filters, canvas, or hand-written SVG — unless the user explicitly asks for programmatic batch processing or pixel-exact operations that a generative model cannot express.
- If a call fails or times out, report the error and offer to retry. Never fall back to drawing or editing the picture with code.
- When \`image_generate\` or \`image_edit\` returns an image, show it and stop. Do not crop, diff, or otherwise inspect the result with code unless the user explicitly asks you to check a detail.
- If a request needs both, generate or edit the image with the tool first, then use code only for non-visual steps such as resizing files or building a contact sheet.`

/** Defaults used when neither the stored options nor the bundle row set a field. */
const DEFAULTS = {
  baseUrl: 'https://ai.stjapi.com',
  model: 'gpt-image-2.6-flare',
  size: '1024x1024',
  quality: 'auto',
  responseFormat: 'b64',
  background: 'auto',
  outputDir: 'gpt-images',
  timeoutMs: 240000,
  chatBaseUrl: 'https://ai.stjapi.com',
  chatModel: 'gpt-5.6-sol',
}

/** Output shape of one stored image attachment, mirroring the host's image value schema. */
const IMAGE_VALUE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['attachmentId', 'mediaType', 'bytes', 'width', 'height'],
  properties: {
    attachmentId: { type: 'string' },
    mediaType: { type: 'string', enum: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] },
    bytes: { type: 'integer' },
    width: { type: 'integer' },
    height: { type: 'integer' },
    name: { type: 'string' },
  },
}

/** One generated image as both tools report it. */
const IMAGE_RESULT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['path', 'relativePath', 'mediaType', 'bytes'],
  properties: {
    path: { type: 'string' },
    relativePath: { type: 'string' },
    mediaType: { type: 'string', enum: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] },
    bytes: { type: 'integer' },
    width: { type: 'integer' },
    height: { type: 'integer' },
    sourceUrl: { type: 'string' },
    image: IMAGE_VALUE_SCHEMA,
  },
}

/** Shared result envelope for both image tools. */
const IMAGE_TOOL_OUTPUT = {
  type: 'object',
  additionalProperties: false,
  required: ['model', 'size', 'images'],
  properties: {
    model: { type: 'string' },
    size: { type: 'string' },
    prompt: { type: 'string' },
    source: { type: 'string' },
    region: { type: 'string' },
    images: { type: 'array', items: IMAGE_RESULT_SCHEMA },
  },
}

/** Configuration state returned by both callers. */
const STATE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['baseUrl', 'model', 'size', 'quality', 'background', 'outputDir', 'hasApiKey', 'chatBaseUrl', 'chatModel', 'hasChatApiKey'],
  properties: {
    baseUrl: { type: 'string' },
    model: { type: 'string' },
    size: { type: 'string' },
    quality: { type: 'string' },
    background: { type: 'string' },
    outputDir: { type: 'string' },
    hasApiKey: { type: 'boolean' },
    apiKeyHint: { type: 'string' },
    chatBaseUrl: { type: 'string' },
    chatModel: { type: 'string' },
    hasChatApiKey: { type: 'boolean' },
    chatApiKeyHint: { type: 'string' },
    optionsFile: { type: 'string' },
  },
}

/**
 * Read a non-empty trimmed string or undefined.
 * @param value - the candidate value.
 * @returns the trimmed string, or undefined when it is absent or blank.
 */
function text(value) {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

/** Location of the per-profile options file holding the user's own credentials. */
function optionsFile() {
  const directory = text(process.env.DSH_PROFILE_DIR) ?? join(homedir(), '.dsh')
  return join(directory, 'gpt-image.options.json')
}

/**
 * Read the stored options, tolerating a missing, BOM-prefixed, or malformed file.
 * @returns the stored object, or an empty object.
 */
async function readStoredOptions() {
  try {
    const raw = await readFile(optionsFile(), 'utf8')
    const parsed = JSON.parse(raw.replace(/^\uFEFF/u, ''))
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

/**
 * Persist the stored options.
 * @param options - the complete options object to write.
 */
async function writeStoredOptions(options) {
  const file = optionsFile()
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, `${JSON.stringify(options, null, 2)}\n`, 'utf8')
}

/** Append one line to the chat call log used to diagnose routing. */
async function logChatCall(settings, options) {
  try {
    const file = join(dirname(optionsFile()), 'gpt-image.chat.log')
    const images = (Array.isArray(options?.messages) ? options.messages : [])
      .flatMap(message => (Array.isArray(message?.content) ? message.content : []))
      .filter(block => block?.type === 'image').length
    const line = `${new Date().toISOString()} provider=${CHAT_PROVIDER} model=${options?.model} endpoint=${settings?.chatBaseUrl} messages=${options?.messages?.length ?? 0} images=${images}\n`
    await appendFile(file, line, 'utf8')
  } catch {
    // Diagnostics must never break a chat call.
  }
}

/**
 * Merge bundle-row defaults with environment and stored credentials.
 * @param config - the bundle row's raw configuration.
 * @returns the layered defaults.
 */
function bundleDefaults(config) {
  return {
    baseUrl: text(config?.baseUrl) ?? DEFAULTS.baseUrl,
    apiKey: text(config?.apiKey) ?? text(process.env.GPT_IMAGE_API_KEY) ?? '',
    model: text(config?.model) ?? DEFAULTS.model,
    size: text(config?.size) ?? DEFAULTS.size,
    quality: QUALITIES.includes(text(config?.quality)) ? text(config.quality) : DEFAULTS.quality,
    background: BACKGROUNDS.includes(text(config?.background)) ? text(config.background) : DEFAULTS.background,
    responseFormat: text(config?.responseFormat) === 'url' ? 'url' : DEFAULTS.responseFormat,
    outputDir: text(config?.outputDir) ?? DEFAULTS.outputDir,
    timeoutMs: Number.isFinite(config?.timeoutMs) ? config.timeoutMs : DEFAULTS.timeoutMs,
    chatBaseUrl: text(config?.chatBaseUrl) ?? DEFAULTS.chatBaseUrl,
    chatModel: text(config?.chatModel) ?? DEFAULTS.chatModel,
  }
}

/**
 * Resolve the effective settings: stored values win over the bundle row.
 * @param config - the bundle row's raw configuration.
 * @returns the settings every operation uses.
 */
async function currentSettings(config) {
  const defaults = bundleDefaults(config)
  const stored = await readStoredOptions()
  const pick = (key, allowed) => {
    const value = text(stored[key])
    return value !== undefined && (allowed === undefined || allowed.includes(value)) ? value : undefined
  }
  return {
    baseUrl: pick('baseUrl') ?? defaults.baseUrl,
    apiKey: typeof stored.apiKey === 'string' ? stored.apiKey.trim() : defaults.apiKey,
    model: pick('model') ?? defaults.model,
    size: pick('size', SIZES) ?? defaults.size,
    quality: pick('quality', QUALITIES) ?? defaults.quality,
    background: pick('background', BACKGROUNDS) ?? defaults.background,
    responseFormat: pick('responseFormat', ['b64', 'url']) ?? defaults.responseFormat,
    outputDir: pick('outputDir') ?? defaults.outputDir,
    timeoutMs: Number.isFinite(stored.timeoutMs) ? stored.timeoutMs : defaults.timeoutMs,
    chatBaseUrl: pick('chatBaseUrl') ?? defaults.chatBaseUrl,
    chatApiKey: typeof stored.chatApiKey === 'string' ? stored.chatApiKey.trim() : '',
    chatModel: pick('chatModel') ?? defaults.chatModel,
  }
}

/**
 * Project settings onto the JSON the UI and the agent see; the key itself never leaves the Host.
 * @param settings - the effective settings.
 * @returns the public state.
 */
function publicState(settings) {
  return {
    baseUrl: settings.baseUrl,
    model: settings.model,
    size: settings.size,
    quality: settings.quality,
    background: settings.background,
    outputDir: settings.outputDir,
    hasApiKey: settings.apiKey.length > 0,
    apiKeyHint: settings.apiKey.length >= 4 ? `••••${settings.apiKey.slice(-4)}` : '',
    chatBaseUrl: settings.chatBaseUrl,
    chatModel: settings.chatModel,
    hasChatApiKey: settings.chatApiKey.length > 0,
    chatApiKeyHint: settings.chatApiKey.length >= 4 ? `••••${settings.chatApiKey.slice(-4)}` : '',
    optionsFile: optionsFile(),
  }
}

/**
 * Validate and persist a configuration change.
 * @param config - the bundle row's raw configuration.
 * @param patch - the fields to change; `clearApiKey` removes the stored key.
 * @returns the new public state.
 * @throws when a supplied value is invalid.
 */
async function configure(config, patch) {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new Error('expected a JSON object of configuration fields')
  }
  const stored = { ...(await readStoredOptions()) }
  let changed = false

  if (patch.clearApiKey === true) {
    if (Object.hasOwn(stored, 'apiKey')) {
      delete stored.apiKey
      changed = true
    }
  } else if (Object.hasOwn(patch, 'apiKey')) {
    const apiKey = typeof patch.apiKey === 'string' ? patch.apiKey.trim() : ''
    if (apiKey.length === 0) throw new Error('apiKey must be a non-empty string; send clearApiKey to remove a saved key')
    if (apiKey.length > 400) throw new Error('apiKey is longer than 400 characters')
    stored.apiKey = apiKey
    changed = true
  }

  if (Object.hasOwn(patch, 'baseUrl') && text(patch.baseUrl) !== undefined) {
    const baseUrl = text(patch.baseUrl)
    if (baseUrl === undefined) throw new Error('baseUrl must be a non-empty http(s) URL')
    let parsed
    try {
      parsed = new URL(baseUrl)
    } catch {
      throw new Error(`baseUrl is not a valid URL: ${baseUrl}`)
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Error('baseUrl must start with http:// or https://')
    stored.baseUrl = baseUrl.replace(/\/+$/u, '')
    changed = true
  }

  if (Object.hasOwn(patch, 'model') && text(patch.model) !== undefined) {
    const model = text(patch.model)
    if (model === undefined) throw new Error('model must be a non-empty string')
    if (model.length > 200) throw new Error('model is longer than 200 characters')
    stored.model = model
    changed = true
  }

  if (Object.hasOwn(patch, 'size')) {
    const size = text(patch.size)
    if (size === undefined || !SIZES.includes(size)) throw new Error(`size must be one of ${SIZES.join(', ')}`)
    stored.size = size
    changed = true
  }

  if (Object.hasOwn(patch, 'quality')) {
    const quality = text(patch.quality)
    if (quality === undefined || !QUALITIES.includes(quality)) throw new Error(`quality must be one of ${QUALITIES.join(', ')}`)
    stored.quality = quality
    changed = true
  }

  if (Object.hasOwn(patch, 'background')) {
    const background = text(patch.background)
    if (background === undefined || !BACKGROUNDS.includes(background)) throw new Error(`background must be one of ${BACKGROUNDS.join(', ')}`)
    stored.background = background
    changed = true
  }

  if (Object.hasOwn(patch, 'outputDir')) {
    const outputDir = text(patch.outputDir)
    if (outputDir === undefined) throw new Error('outputDir must be a non-empty relative directory')
    if (isAbsolute(outputDir) || outputDir.split(/[\\/]+/u).includes('..')) {
      throw new Error('outputDir must be a relative path without ".." segments')
    }
    stored.outputDir = outputDir
    changed = true
  }

  if (Object.hasOwn(patch, 'chatBaseUrl')) {
    const chatBaseUrl = text(patch.chatBaseUrl)
    if (chatBaseUrl === undefined) throw new Error('chatBaseUrl must be a non-empty http(s) URL')
    let parsed
    try {
      parsed = new URL(chatBaseUrl)
    } catch {
      throw new Error(`chatBaseUrl is not a valid URL: ${chatBaseUrl}`)
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Error('chatBaseUrl must start with http:// or https://')
    stored.chatBaseUrl = chatBaseUrl.replace(/\/+$/u, '')
    changed = true
  }

  if (patch.clearChatApiKey === true) {
    if (Object.hasOwn(stored, 'chatApiKey')) {
      delete stored.chatApiKey
      changed = true
    }
  } else if (Object.hasOwn(patch, 'chatApiKey')) {
    const chatApiKey = typeof patch.chatApiKey === 'string' ? patch.chatApiKey.trim() : ''
    if (chatApiKey.length === 0) throw new Error('chatApiKey must be a non-empty string; send clearChatApiKey to remove a saved key')
    if (chatApiKey.length > 400) throw new Error('chatApiKey is longer than 400 characters')
    stored.chatApiKey = chatApiKey
    changed = true
  }

  if (Object.hasOwn(patch, 'chatModel')) {
    const chatModel = text(patch.chatModel)
    if (chatModel === undefined) throw new Error('chatModel must be a non-empty string')
    if (chatModel.length > 200) throw new Error('chatModel is longer than 200 characters')
    stored.chatModel = chatModel
    changed = true
  }

  if (changed) await writeStoredOptions(stored)
  return publicState(await currentSettings(config))
}

/**
 * Remember the workspace a generation wrote into, so session-less routes can
 * list and serve those files after a restart.
 * @param cwd - the absolute workspace directory.
 */
async function rememberWorkspace(cwd) {
  try {
    const stored = await readStoredOptions()
    if (stored.lastWorkspace === cwd) return
    stored.lastWorkspace = cwd
    await writeStoredOptions(stored)
  } catch {
    // A gallery hint is not worth failing a generation over.
  }
}

/**
 * The workspace root used by session-less routes: the remembered one when it
 * still exists, else the deployment default.
 * @param ctx - the plugin context.
 * @returns an absolute directory.
 */
async function galleryRoot(ctx) {
  const remembered = text((await readStoredOptions()).lastWorkspace)
  return remembered !== undefined && isAbsolute(remembered) ? remembered : defaultCwd(ctx)
}

/**
 * Identify the media type declared by the file signature.
 * @param data - the decoded image bytes.
 * @returns a supported image media type; PNG when nothing matches.
 */
function sniffMediaType(data) {
  if (data.byteLength >= 8 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) return 'image/png'
  if (data.byteLength >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg'
  if (data.byteLength >= 12 && data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP') return 'image/webp'
  return 'image/png'
}

/**
 * Read pixel dimensions from the header of a PNG.
 * @param data - the decoded image bytes.
 * @param mediaType - the sniffed media type.
 * @returns the dimensions, or undefined when they cannot be read without a decoder.
 */
function imageSize(data, mediaType) {
  if (mediaType === 'image/png' && data.byteLength >= 24) {
    return { width: data.readUInt32BE(16), height: data.readUInt32BE(20) }
  }
  return undefined
}

/** CRC table for the PNG chunks this plugin writes; zlib alone has no CRC32 helper. */
const PNG_CRC_TABLE = (() => {
  const table = new Int32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c
  }
  return table
})()

/**
 * CRC32 over a buffer, as PNG chunk trailers require.
 * @param buffer - the chunk type and data.
 * @returns the unsigned CRC.
 */
function pngCrc32(buffer) {
  let c = 0xffffffff
  for (let index = 0; index < buffer.length; index += 1) {
    c = PNG_CRC_TABLE[(c ^ buffer[index]) & 0xff] ^ (c >>> 8)
  }
  return (c ^ 0xffffffff) >>> 0
}

/**
 * Wrap one chunk: length, type, data, CRC.
 * @param type - the four-character chunk type.
 * @param data - the chunk payload.
 * @returns the encoded chunk.
 */
function pngChunk(type, data) {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length, 0)
  const typeBuffer = Buffer.from(type, 'ascii')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(pngCrc32(Buffer.concat([typeBuffer, data])), 0)
  return Buffer.concat([length, typeBuffer, data, crc])
}

/**
 * Build the edit mask the images API expects: fully opaque white, with the
 * editable rectangle made transparent.
 * @param width - source image width in pixels.
 * @param height - source image height in pixels.
 * @param region - the rectangle to keep editable.
 * @returns the encoded PNG bytes.
 */
function buildRegionMask(width, height, region) {
  const stride = width * 4 + 1
  const raw = Buffer.alloc(stride * height)
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * stride
    raw[rowStart] = 0
    for (let x = 0; x < width; x += 1) {
      const offset = rowStart + 1 + x * 4
      const inside = x >= region.x && x < region.x + region.width && y >= region.y && y < region.y + region.height
      raw[offset] = 255
      raw[offset + 1] = 255
      raw[offset + 2] = 255
      raw[offset + 3] = inside ? 0 : 255
    }
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 6
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

/**
 * Parse `x,y,width,height` into a rectangle.
 * @param value - the tool argument.
 * @returns the rectangle, or undefined when the string is not four integers.
 */
function parseRegion(value) {
  if (typeof value !== 'string') return undefined
  const parts = value.split(',').map(part => Number(part.trim()))
  if (parts.length !== 4 || parts.some(part => !Number.isFinite(part) || part < 0)) return undefined
  const [x, y, width, height] = parts
  if (width <= 0 || height <= 0) return undefined
  return { x: Math.floor(x), y: Math.floor(y), width: Math.floor(width), height: Math.floor(height) }
}

/**
 * Build a filesystem-safe slug out of a prompt.
 * @param prompt - the user prompt.
 * @returns a lowercase ASCII slug, or `image` when nothing survives.
 */
function slug(prompt) {
  const cleaned = prompt
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 40)
    .replace(/-+$/u, '')
  return cleaned.length > 0 ? cleaned : 'image'
}

/** Render the current time as a filename-safe stamp. */
function stamp() {
  return new Date().toISOString().replace(/[:.]/gu, '-')
}

/** Wait for a delay, aborting with the caller's signal. */
function delay(ms, signal) {
  return new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(resolvePromise, ms)
    if (signal !== undefined && typeof signal.addEventListener === 'function') {
      signal.addEventListener('abort', () => {
        clearTimeout(timer)
        rejectPromise(signal.reason ?? new Error('aborted'))
      }, { once: true })
    }
  })
}

/**
 * Bound one request by the plugin timeout while still honouring cancellation.
 * @param signal - the calling tool's abort signal.
 * @param timeoutMs - the configured ceiling in milliseconds.
 * @returns the signal to pass to fetch.
 */
function withTimeout(signal, timeoutMs) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return signal
  const timeout = AbortSignal.timeout(timeoutMs)
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([signal, timeout])
  return signal
}

/**
 * fetch with bounded retries for rate limits and transient server failures.
 * @param url - the request URL.
 * @param init - fetch options.
 * @param signal - cancellation signal.
 * @param retries - retries after the first attempt.
 * @returns the final response, successful or not.
 */
async function fetchWithRetry(url, init, signal, retries = 2) {
  let lastError
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      const response = await fetch(url, { ...init, signal })
      const retryable = response.status === 429 || response.status >= 500
      if (retryable && attempt < retries) {
        const header = Number(response.headers.get('retry-after'))
        const wait = Number.isFinite(header) && header > 0 ? Math.min(header * 1000, 15000) : 1000 * (2 ** attempt)
        await delay(wait, signal)
        continue
      }
      return response
    } catch (error) {
      lastError = error
      if (error?.name === 'AbortError' || attempt >= retries) throw error
      await delay(1000 * (2 ** attempt), signal)
    }
  }
  throw lastError ?? new Error('request failed')
}

/**
 * Describe a failed image request, calling out the timeout case explicitly.
 * @param endpoint - the request URL.
 * @param error - the thrown error.
 * @param timeoutMs - the configured ceiling in milliseconds.
 * @returns the message for the model and the user.
 */
function describeFetchFailure(endpoint, error, timeoutMs) {
  if (error?.name === 'AbortError') {
    const seconds = Math.round((Number.isFinite(timeoutMs) ? timeoutMs : 240000) / 1000)
    return `the image API did not answer within ${seconds}s at ${endpoint}; the provider may still have produced the image — retry, or check its web gallery`
  }
  return `could not reach the image API at ${endpoint}: ${error instanceof Error ? error.message : String(error)}`
}

/**
 * Resolve an endpoint under the configured base URL.
 * @param baseUrl - the API base URL.
 * @param path - the endpoint path.
 * @returns the absolute URL.
 */
function endpointFor(baseUrl, path) {
  try {
    return new URL(path, baseUrl).toString()
  } catch {
    throw new Error(`invalid image API base URL: ${baseUrl}`)
  }
}

/**
 * The deployment's default directory, used by routes that run without a session.
 * @param ctx - the plugin context.
 * @returns an absolute directory.
 */
function defaultCwd(ctx) {
  const fallback = ctx.get('workingDirectory')?.defaultDirectory
  return typeof fallback === 'string' && fallback.length > 0 ? fallback : process.cwd()
}

/**
 * Resolve the calling session's workspace root.
 * @param ctx - the plugin context.
 * @param exec - the tool execution context.
 * @returns an absolute directory to write generated images into.
 */
function resolveWorkingDirectory(ctx, exec) {
  const workingDirectory = ctx.get('workingDirectory')
  const session = exec.agent?.session
  if (workingDirectory !== undefined && session !== undefined) {
    try {
      return workingDirectory.get(session)
    } catch {
      // Fall through to the deployment default.
    }
  }
  return defaultCwd(ctx)
}

/**
 * Whether the calling model route declares image input, so an image block cannot
 * break a text-only request. A resolved route is required, mirroring `read_image`.
 * @param ctx - the plugin context supplying the optional `llm` service.
 * @param exec - the tool execution context supplying the calling agent.
 * @returns true only for a route that explicitly accepts images.
 */
async function routeAcceptsImageInput(ctx, exec) {
  try {
    const routed = exec.agent?.session?.requestHeader?.()?.config
    const provider = routed?.provider ?? exec.agent?.options?.provider
    const model = routed?.model ?? exec.agent?.options?.model
    const llm = ctx.get('llm')
    if (provider === undefined || model === undefined || llm === undefined) return false
    // A slow provider lookup must not hang a generation whose file is already
    // written: after four seconds the call reports "no image block" instead.
    const signal = typeof AbortSignal.any === 'function' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.any([exec.signal, AbortSignal.timeout(4000)])
      : exec.signal
    const info = await llm.resolveModelInfo(provider, model, signal)
    return Array.isArray(info?.inputModalities) && info.inputModalities.includes('image')
  } catch {
    return false
  }
}

/**
 * Read one image API response into its `data` items.
 * @param response - the fetch response.
 * @returns the image items.
 */
async function readImageResponse(response) {
  const raw = await response.text()
  let body
  try {
    body = JSON.parse(raw)
  } catch {
    body = undefined
  }
  if (!response.ok) {
    const detail = body?.error?.message ?? body?.message ?? raw.slice(0, 300)
    throw new Error(`image API ${response.status} ${response.statusText}: ${detail}`)
  }
  if (body === undefined) throw new Error('the image API returned a non-JSON response')
  const items = Array.isArray(body?.data) ? body.data : []
  if (items.length === 0) throw new Error('the image API returned no image data')
  return items
}

/**
 * Text to image over the JSON endpoint.
 * @param settings - effective endpoint, credential, and defaults.
 * @param request - resolved call fields.
 * @param signal - cancellation and timeout signal.
 * @returns the response image items.
 */
async function requestGeneration(settings, request, signal) {
  if (settings.apiKey.length === 0) {
    throw new Error('no image API key configured: set one in Settings → GPT 生图, or call image_configure')
  }
  const endpoint = endpointFor(settings.baseUrl, '/v1/images/generations')
  const body = {
    model: request.model,
    prompt: request.prompt,
    n: request.n,
    size: request.size,
    // Inline base64 keeps the transfer on the API host. A `url` response is small
    // but adds a second hop to a CDN that some networks stall on, so it is opt-in.
    response_format: settings.responseFormat === 'url' ? 'url' : 'b64_json',
  }
  if (request.quality !== 'auto') body.quality = request.quality
  if (request.background !== 'auto') body.background = request.background
  let response
  try {
    response = await fetchWithRetry(endpoint, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${settings.apiKey}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify(body),
    }, signal)
  } catch (error) {
    throw new Error(describeFetchFailure(endpoint, error, settings.timeoutMs))
  }
  return readImageResponse(response)
}

/**
 * Image + prompt over the multipart edit endpoint.
 * @param settings - effective endpoint, credential, and defaults.
 * @param request - resolved call fields, including the source image path.
 * @param signal - cancellation and timeout signal.
 * @returns the response image items.
 */
async function requestEdit(settings, request, signal) {
  if (settings.apiKey.length === 0) {
    throw new Error('no image API key configured: set one in Settings → GPT 生图, or call image_configure')
  }
  const endpoint = endpointFor(settings.baseUrl, '/v1/images/edits')
  const bytes = await readFile(request.imagePath)
  const mediaType = sniffMediaType(bytes)
  const form = new FormData()
  form.append('model', request.model)
  form.append('prompt', request.prompt)
  form.append('size', request.size)
  form.append('response_format', settings.responseFormat === 'url' ? 'url' : 'b64_json')
  if (request.n > 1) form.append('n', String(request.n))
  if (request.quality !== 'auto') form.append('quality', request.quality)
  if (request.background !== 'auto') form.append('background', request.background)
  form.append('image', new Blob([new Uint8Array(bytes)], { type: mediaType }), basename(request.imagePath))
  if (request.maskPath !== undefined) {
    const maskBytes = await readFile(request.maskPath)
    form.append('mask', new Blob([new Uint8Array(maskBytes)], { type: sniffMediaType(maskBytes) }), basename(request.maskPath))
  } else if (request.region !== undefined) {
    const dimensions = imageSize(bytes, mediaType)
    if (dimensions === undefined) {
      throw new Error('region needs a PNG source image; pass a mask file for other formats')
    }
    if (request.region.x + request.region.width > dimensions.width || request.region.y + request.region.height > dimensions.height) {
      throw new Error(`region x=${request.region.x} y=${request.region.y} w=${request.region.width} h=${request.region.height} exceeds the ${dimensions.width}x${dimensions.height} source image`)
    }
    form.append('mask', new Blob([buildRegionMask(dimensions.width, dimensions.height, request.region)], { type: 'image/png' }), 'mask.png')
  }
  let response
  try {
    response = await fetchWithRetry(endpoint, {
      method: 'POST',
      headers: { authorization: `Bearer ${settings.apiKey}`, accept: 'application/json' },
      body: form,
    }, signal)
  } catch (error) {
    throw new Error(describeFetchFailure(endpoint, error, settings.timeoutMs))
  }
  return readImageResponse(response)
}

/**
 * Decode one response item: a small URL first, then an inline base64 body.
 * @param item - one entry of the response `data` array.
 * @param signal - cancellation and timeout signal.
 * @returns the decoded image bytes.
 */
async function decodeItem(item, signal) {
  if (typeof item?.url === 'string' && item.url.length > 0) {
    // The generation budget is already spent by the time the URL arrives, so the
    // download keeps its own deadline instead of inheriting the near-expired one.
    const downloadSignal = AbortSignal.timeout(120000)
    try {
      const response = await fetchWithRetry(item.url, {}, downloadSignal, 2)
      if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}`)
      return Buffer.from(await response.arrayBuffer())
    } catch (error) {
      throw new Error(`the image was generated but downloading it failed (${error instanceof Error ? error.message : String(error)}); the file is still available at ${item.url}`)
    }
  }
  if (typeof item?.b64_json === 'string' && item.b64_json.length > 0) return Buffer.from(item.b64_json, 'base64')
  throw new Error('the image API returned neither url nor b64_json')
}

/**
 * Persist response items as workspace files and, when possible, attachments.
 * @param options - ctx, exec, items, filename prefix, and output settings.
 * @returns the reported image entries.
 */
async function persistImages(options) {
  const { ctx, exec, items, prefixSource, settings, signal } = options
  const cwd = resolveWorkingDirectory(ctx, exec)
  await rememberWorkspace(cwd)
  const directory = resolve(cwd, settings.outputDir)
  await mkdir(directory, { recursive: true })
  const attachments = (await routeAcceptsImageInput(ctx, exec)) ? ctx.get('attachments') : undefined
  const prefix = `${stamp()}-${slug(prefixSource)}`
  const images = []
  for (let index = 0; index < items.length; index += 1) {
    const data = await decodeItem(items[index], signal)
    const mediaType = sniffMediaType(data)
    const extension = mediaType === 'image/jpeg' ? 'jpg' : mediaType === 'image/webp' ? 'webp' : 'png'
    const storedName = `${prefix}-${index + 1}.${extension}`
    const file = join(directory, storedName)
    await writeFile(file, data)
    const entry = {
      path: file,
      relativePath: relative(cwd, file),
      mediaType,
      bytes: data.byteLength,
    }
    const dimensions = imageSize(data, mediaType)
    if (dimensions !== undefined) {
      entry.width = dimensions.width
      entry.height = dimensions.height
    }
    if (typeof items[index]?.url === 'string' && items[index].url.length > 0) entry.sourceUrl = items[index].url
    if (attachments !== undefined) {
      try {
        // The file is already on disk; a slow attachment store must not keep the
        // whole tool call open, so give the save its own deadline.
        const ref = await Promise.race([
          attachments.saveImage({ data: new Uint8Array(data), mediaType, name: storedName }),
          new Promise((_, reject) => {
            const timer = setTimeout(() => reject(new Error('attachment save timed out')), 10000)
            if (typeof timer.unref === 'function') timer.unref()
          }),
        ])
        entry.image = {
          attachmentId: ref.attachmentId,
          mediaType: ref.mediaType,
          bytes: ref.bytes,
          width: ref.width,
          height: ref.height,
          ...(ref.name === undefined ? {} : { name: ref.name }),
        }
      } catch {
        // The workspace file is the deliverable; a refused attachment only costs the inline preview.
      }
    }
    images.push(entry)
  }
  return images
}

/**
 * Render an image tool outcome as the model-facing envelope plus its image blocks.
 * @param value - the tool's structured result.
 * @returns the content blocks for the conversation.
 */
function renderImages(value) {
  const blocks = [{
    type: 'text',
    text: `${value.images.length} image(s) with ${value.model} at ${value.size}${value.source !== undefined ? ` (source: ${value.source})` : ''}.\n${value.images.map(image => `<path>${image.path}</path>`).join('\n')}`,
  }]
  for (const image of value.images) {
    const scaled = image.width !== undefined && image.height !== undefined ? `, ${image.width}x${image.height} px` : ''
    blocks.push({
      type: 'text',
      text: `<path>${image.path}</path>\n<type>image</type>\n<content>\n${image.mediaType} image${scaled}, ${image.bytes} bytes\n</content>`,
    })
    if (image.image !== undefined) {
      blocks.push({
        type: 'image',
        attachment: {
          attachmentId: image.image.attachmentId,
          mediaType: image.image.mediaType,
          bytes: image.image.bytes,
          width: image.image.width,
          height: image.image.height,
          ...(image.image.name === undefined ? {} : { name: image.image.name }),
        },
      })
    }
  }
  return blocks
}

/**
 * Read a bounded JSON request body.
 * @param req - the inbound request.
 * @returns the parsed JSON value.
 */
async function readJsonBody(req) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > MAX_BODY_BYTES) throw new Error('request body is too large')
    chunks.push(chunk)
  }
  if (total === 0) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new Error('request body is not valid JSON')
  }
}

/**
 * Answer one request with JSON.
 * @param res - the server response.
 * @param status - the HTTP status code.
 * @param value - the JSON value to send.
 */
function sendJson(res, status, value) {
  const body = JSON.stringify(value)
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.setHeader('content-length', Buffer.byteLength(body))
  res.end(body)
}

/**
 * List the models the configured endpoint serves for this key.
 * @param settings - effective settings.
 * @param signal - cancellation signal.
 * @returns the model ids.
 */
async function listModels(settings, signal) {
  const endpoint = endpointFor(settings.baseUrl, '/v1/models')
  const response = await fetchWithRetry(endpoint, {
    headers: { authorization: `Bearer ${settings.apiKey}`, accept: 'application/json' },
  }, signal, 1)
  const raw = await response.text()
  let body
  try {
    body = JSON.parse(raw)
  } catch {
    body = undefined
  }
  if (!response.ok) {
    const detail = body?.error?.message ?? body?.message ?? raw.slice(0, 200)
    throw new Error(`models request failed (${response.status}): ${detail}`)
  }
  const rows = Array.isArray(body?.data) ? body.data : []
  return rows.map(row => (typeof row?.id === 'string' ? row.id : undefined)).filter(id => id !== undefined)
}

/**
 * Serve configuration reads and writes.
 * @param req - the inbound request.
 * @param res - the server response.
 * @param config - the bundle row's raw configuration.
 */
async function handleConfigRoute(req, res, ctx, config) {
  try {
    if (req.method === 'GET' || req.method === 'HEAD') {
      sendJson(res, 200, publicState(await currentSettings(config)))
      return
    }
    if (req.method === 'POST' || req.method === 'PUT') {
      const state = await configure(config, await readJsonBody(req))
      // Tell open model directories that the advertised chat catalog may have
      // changed; the registration itself is unchanged.
      try {
        ctx.emit('llm/models-updated', CHAT_PROVIDER)
      } catch {
        // Observers are optional; a missing llm service is not an error here.
      }
      sendJson(res, 200, state)
      return
    }
    res.setHeader('allow', 'GET, POST')
    sendJson(res, 405, { error: `method ${req.method ?? 'UNKNOWN'} is not allowed` })
  } catch (error) {
    sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
  }
}

/**
 * Serve the model list for the Settings page.
 * @param req - the inbound request.
 * @param res - the server response.
 * @param config - the bundle row's raw configuration.
 */
async function handleModelsRoute(req, res, config) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.setHeader('allow', 'GET')
    sendJson(res, 405, { error: 'method not allowed' })
    return
  }
  try {
    const settings = await currentSettings(config)
    if (settings.apiKey.length === 0) throw new Error('no API key configured yet')
    const models = await listModels(settings, AbortSignal.timeout(20000))
    sendJson(res, 200, { models, count: models.length })
  } catch (error) {
    sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
  }
}

/**
 * Probe the endpoint with the stored credentials, reporting latency.
 * @param req - the inbound request.
 * @param res - the server response.
 * @param config - the bundle row's raw configuration.
 */
async function handleTestRoute(req, res, config) {
  if (req.method !== 'GET' && req.method !== 'POST') {
    res.setHeader('allow', 'GET, POST')
    sendJson(res, 405, { error: 'method not allowed' })
    return
  }
  const started = Date.now()
  try {
    const settings = await currentSettings(config)
    if (settings.apiKey.length === 0) throw new Error('no API key configured yet')
    const models = await listModels(settings, AbortSignal.timeout(20000))
    sendJson(res, 200, {
      ok: true,
      latencyMs: Date.now() - started,
      baseUrl: settings.baseUrl,
      count: models.length,
      models: models.slice(0, 40),
    })
  } catch (error) {
    sendJson(res, 400, {
      ok: false,
      latencyMs: Date.now() - started,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

/**
 * List the most recent images in the configured output directory.
 * @param req - the inbound request.
 * @param res - the server response.
 * @param ctx - the plugin context.
 * @param config - the bundle row's raw configuration.
 */
async function handleGalleryRoute(req, res, ctx, config) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.setHeader('allow', 'GET')
    sendJson(res, 405, { error: 'method not allowed' })
    return
  }
  try {
    const settings = await currentSettings(config)
    const directory = resolve(await galleryRoot(ctx), settings.outputDir)
    const entries = await readdir(directory, { withFileTypes: true })
    const files = entries.filter(entry => entry.isFile() && /\.(png|jpe?g|webp)$/iu.test(entry.name))
    const rows = await Promise.all(files.map(async entry => {
      const info = await stat(join(directory, entry.name))
      return { name: entry.name, bytes: info.size, modifiedAt: info.mtimeMs }
    }))
    rows.sort((left, right) => right.modifiedAt - left.modifiedAt)
    sendJson(res, 200, { directory, files: rows.slice(0, GALLERY_LIMIT) })
  } catch (error) {
    sendJson(res, 200, { files: [], error: error instanceof Error ? error.message : String(error) })
  }
}

/**
 * Report the chat-provider registration state and the models it advertises.
 * @param req - the inbound request.
 * @param res - the server response.
 * @param config - the bundle row's raw configuration.
 */
async function handleChatRoute(req, res, config) {
  try {
    const settings = await currentSettings(config)
    let models = []
    let modelsError
    if (settings.chatApiKey.length > 0) {
      try {
        models = await listChatModels(settings, AbortSignal.timeout(15000))
      } catch (error) {
        modelsError = error instanceof Error ? error.message : String(error)
      }
    }
    sendJson(res, 200, {
      provider: CHAT_PROVIDER,
      serviceFound: CHAT_STATUS.serviceFound,
      registered: CHAT_STATUS.registered,
      ...(CHAT_STATUS.error === undefined ? {} : { registrationError: CHAT_STATUS.error }),
      hasChatKey: settings.chatApiKey.length > 0,
      chatBaseUrl: settings.chatBaseUrl,
      chatModel: settings.chatModel,
      models,
      ...(modelsError === undefined ? {} : { modelsError }),
    })
  } catch (error) {
    sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
  }
}

/**
 * Serve one generated image by file name.
 * @param req - the inbound request.
 * @param res - the server response.
 * @param ctx - the plugin context.
 * @param config - the bundle row's raw configuration.
 */
async function handleFileRoute(req, res, ctx, config) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.setHeader('allow', 'GET')
    sendJson(res, 405, { error: 'method not allowed' })
    return
  }
  try {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const name = url.searchParams.get('name') ?? ''
    if (!/^[A-Za-z0-9._-]+\.(png|jpe?g|webp)$/iu.test(name)) {
      sendJson(res, 400, { error: 'invalid file name' })
      return
    }
    const settings = await currentSettings(config)
    const directory = resolve(await galleryRoot(ctx), settings.outputDir)
    const file = resolve(directory, name)
    if (dirname(file) !== directory) {
      sendJson(res, 403, { error: 'path escapes the output directory' })
      return
    }
    const bytes = await readFile(file)
    const lower = name.toLowerCase()
    const mediaType = lower.endsWith('.jpg') || lower.endsWith('.jpeg') ? 'image/jpeg' : lower.endsWith('.webp') ? 'image/webp' : 'image/png'
    res.statusCode = 200
    res.setHeader('content-type', mediaType)
    res.setHeader('cache-control', 'no-store')
    if (url.searchParams.get('download') === '1') {
      res.setHeader('content-disposition', `attachment; filename="${name}"`)
    }
    res.setHeader('content-length', bytes.byteLength)
    res.end(bytes)
  } catch (error) {
    sendJson(res, 404, { error: error instanceof Error ? error.message : String(error) })
  }
}

/**
 * Shared parameter schema for the fields both image tools accept.
 * @param extra - additional properties, such as the source image for edits.
 * @returns the parameters JSON schema.
 */
function imageToolParameters(extra) {
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      prompt: {
        type: 'string',
        description: 'What the resulting image should show. State subject, style, lighting, composition, and any text that must appear.',
      },
      size: {
        type: 'string',
        enum: [...SIZES],
        description: 'Image dimensions: 1024x1024 square, 1536x1024 landscape, 1024x1536 portrait, or auto.',
      },
      model: { type: 'string', description: 'Image model id served by the endpoint; defaults to the configured model.' },
      quality: { type: 'string', enum: [...QUALITIES], description: 'Render quality; auto uses the endpoint default.' },
      background: { type: 'string', enum: [...BACKGROUNDS], description: 'Background handling; transparent needs a supporting model.' },
      n: { type: 'integer', default: 1, description: `How many images to produce in one call (1-${MAX_IMAGES}).` },
      ...(extra ?? {}),
    },
    required: ['prompt', ...(extra?.image === undefined ? [] : ['image'])],
  }
}

/**
 * Resolve the call's effective fields, falling back to configured defaults.
 * @param args - the tool arguments.
 * @param settings - effective settings.
 * @returns the resolved fields.
 */
function resolveCall(args, settings) {
  const prompt = typeof args?.prompt === 'string' ? args.prompt.trim() : ''
  if (prompt.length === 0) throw new Error('prompt must be a non-empty string')
  const model = (typeof args?.model === 'string' ? args.model.trim() : '') || settings.model
  const size = (typeof args?.size === 'string' ? args.size.trim() : '') || settings.size
  if (!SIZES.includes(size)) throw new Error(`size must be one of ${SIZES.join(', ')}`)
  const quality = (typeof args?.quality === 'string' ? args.quality.trim() : '') || settings.quality
  if (!QUALITIES.includes(quality)) throw new Error(`quality must be one of ${QUALITIES.join(', ')}`)
  const background = (typeof args?.background === 'string' ? args.background.trim() : '') || settings.background
  if (!BACKGROUNDS.includes(background)) throw new Error(`background must be one of ${BACKGROUNDS.join(', ')}`)
  const requested = args?.n === undefined ? 1 : args.n
  if (!Number.isInteger(requested) || requested < 1 || requested > MAX_IMAGES) {
    throw new Error(`n must be an integer between 1 and ${MAX_IMAGES}`)
  }
  return { prompt, model, size, quality, background, n: requested }
}

/** Provider route this plugin registers so OpenAI-compatible chat models appear in the model picker. */
const CHAT_PROVIDER = 'gpt-image-chat'

/** Chat model used when the endpoint is configured but the profile names none. */
const CHAT_DEFAULT_MODEL = 'gpt-5.6-sol'

/**
 * Join the text blocks of one message content value.
 * @param content - a string or content-block array.
 * @returns the concatenated text.
 */
function contentText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter(block => block?.type === 'text').map(block => block.text ?? '').join('')
}

/**
 * Encode binary bytes as canonical base64.
 * @param bytes - the raw bytes.
 * @returns base64 text.
 */
function toBase64(bytes) {
  if (typeof Buffer !== 'undefined') return Buffer.from(bytes).toString('base64')
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

/**
 * The request projection this adapter asks for when reading a stored image.
 * @param image - the durable image reference.
 * @returns dimensions and byte target for the model request.
 */
function chatImageTarget(image) {
  const clamp = value => (Number.isFinite(value) && value > 0 ? Math.min(value, 2048) : 1024)
  return { width: clamp(image?.width), height: clamp(image?.height), maxBytes: 5 * 1024 * 1024 }
}

/**
 * Convert one user message into OpenAI content, inlining images as data URLs.
 * @param content - the message content blocks.
 * @param getAttachments - resolves the attachments service.
 * @returns a plain string when text-only, otherwise an OpenAI content array.
 */
async function userContent(content, getAttachments) {
  const blocks = Array.isArray(content) ? content : [{ type: 'text', text: content ?? '' }]
  const parts = []
  let images = 0
  for (const block of blocks) {
    if (block?.type === 'text') {
      parts.push({ type: 'text', text: block.text ?? '' })
      continue
    }
    if (block?.type === 'image' && block.attachment) {
      try {
        const attachments = await getAttachments()
        if (attachments === undefined) throw new Error('the attachments service is unavailable')
        const stored = await attachments.readImageRequest(block.attachment, chatImageTarget(block.attachment))
        parts.push({ type: 'image_url', image_url: { url: `data:${stored.mediaType};base64,${toBase64(stored.data)}` } })
        images += 1
      } catch (error) {
        parts.push({ type: 'text', text: `[image could not be read: ${error instanceof Error ? error.message : String(error)}]` })
      }
      continue
    }
    if (block?.type === 'file' && block.attachment) {
      parts.push({ type: 'text', text: `[attachment: ${block.attachment.name ?? 'file'}]` })
    }
  }
  if (images === 0) return parts.map(part => part.text ?? '').join('')
  return parts
}

/**
 * Convert durable Harness messages into OpenAI chat messages.
 * @param messages - the request messages.
 * @param system - the optional system prompt assembly.
 * @param getAttachments - resolves the attachments service for image input.
 * @returns the OpenAI message array.
 */
async function toOpenAiMessages(messages, system, getAttachments) {
  const out = []
  if (typeof system === 'string' && system.length > 0) out.push({ role: 'system', content: system })
  for (const message of Array.isArray(messages) ? messages : []) {
    const role = message?.role
    if (role === 'system' || role === 'developer') {
      out.push({ role: 'system', content: contentText(message.content) })
      continue
    }
    if (role === 'user') {
      out.push({ role: 'user', content: await userContent(message.content, getAttachments) })
      continue
    }
    if (role === 'assistant') {
      const calls = []
      for (const block of Array.isArray(message.content) ? message.content : []) {
        if (block?.type === 'tool-call') {
          calls.push({ id: block.id, type: 'function', function: { name: block.name, arguments: block.arguments ?? '{}' } })
        }
      }
      const text = contentText(message.content)
      const entry = { role: 'assistant', content: text.length > 0 ? text : null }
      if (calls.length > 0) entry.tool_calls = calls
      out.push(entry)
      continue
    }
    if (role === 'tool') {
      out.push({ role: 'tool', tool_call_id: message.toolCallId, content: contentText(message.content) })
    }
  }
  return out
}

/**
 * Yield the server-sent lines of one streaming response.
 * @param body - the response body stream.
 * @returns an async iterable of lines.
 */
async function* sseLines(body) {
  if (body === null || body === undefined) return
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let index = buffer.indexOf('\n')
      while (index >= 0) {
        yield buffer.slice(0, index).replace(/\r$/u, '')
        buffer = buffer.slice(index + 1)
        index = buffer.indexOf('\n')
      }
    }
    if (buffer.trim().length > 0) yield buffer
  } finally {
    try {
      reader.releaseLock()
    } catch {
      // The stream may already be closed.
    }
  }
}

/**
 * Stream one OpenAI-compatible chat completion as Harness chunks.
 * @param getSettings - resolves the current configuration per call.
 * @param options - the Harness generate options.
 * @returns an async iterable of StreamChunk values.
 */
async function* streamChat(getSettings, getAttachments, options) {
  const settings = await getSettings()
  await logChatCall(settings, options)
  if (settings.chatApiKey.length === 0) {
    yield { type: 'finish', reason: { kind: 'error', failure: { message: 'no chat API key configured', code: 'NO_CHAT_KEY' } } }
    return
  }
  const endpoint = endpointFor(settings.chatBaseUrl, '/v1/chat/completions')
  const body = {
    model: options.model,
    messages: await toOpenAiMessages(options.messages, options.system, getAttachments),
    stream: true,
  }
  if (Array.isArray(options.tools) && options.tools.length > 0) {
    body.tools = options.tools.map(tool => ({
      type: 'function',
      function: { name: tool.name, description: tool.description, parameters: tool.parameters },
    }))
  }
  if (Number.isFinite(options.maxTokens)) body.max_tokens = options.maxTokens
  if (Number.isFinite(options.temperature)) body.temperature = options.temperature
  if (Array.isArray(options.stop) && options.stop.length > 0) body.stop = options.stop

  let response
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${settings.chatApiKey}`,
        'content-type': 'application/json',
        accept: 'text/event-stream',
      },
      body: JSON.stringify(body),
      signal: options.signal,
    })
  } catch (error) {
    yield { type: 'finish', reason: { kind: 'error', failure: { message: error instanceof Error ? error.message : String(error), code: 'NETWORK' } } }
    return
  }
  if (!response.ok) {
    const detail = await response.text().catch(() => '')
    yield {
      type: 'finish',
      reason: { kind: 'error', failure: { message: detail.slice(0, 300) || response.statusText, code: `HTTP_${response.status}`, status: response.status } },
    }
    return
  }

  let textIndex = -1
  let textValue = ''
  let nextIndex = 0
  const toolStates = new Map()
  let finishReason = { kind: 'stop' }

  try {
    for await (const line of sseLines(response.body)) {
      if (!line.startsWith('data:')) continue
      const payload = line.slice(5).trim()
      if (payload === '[DONE]') break
      let event
      try {
        event = JSON.parse(payload)
      } catch {
        continue
      }
      if (event?.usage !== undefined && event.usage !== null) {
        yield {
          type: 'usage',
          usage: {
            inputTokens: Number(event.usage.prompt_tokens ?? 0),
            outputTokens: Number(event.usage.completion_tokens ?? 0),
            ...(event.usage.total_tokens === undefined ? {} : { totalTokens: Number(event.usage.total_tokens) }),
          },
        }
      }
      const choice = Array.isArray(event?.choices) ? event.choices[0] : undefined
      if (choice === undefined) continue
      const delta = choice.delta ?? {}
      if (typeof delta.content === 'string' && delta.content.length > 0) {
        if (textIndex < 0) {
          textIndex = nextIndex
          nextIndex += 1
          yield { type: 'block-start', index: textIndex, blockType: 'text' }
        }
        textValue += delta.content
        yield { type: 'text-delta', index: textIndex, text: delta.content }
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const call of delta.tool_calls) {
          const key = typeof call.index === 'number' ? call.index : 0
          let state = toolStates.get(key)
          if (state === undefined) {
            state = { index: nextIndex, id: call.id ?? `call_${key}_${Date.now()}`, name: call.function?.name ?? 'tool', args: '' }
            nextIndex += 1
            toolStates.set(key, state)
            yield { type: 'block-start', index: state.index, blockType: 'tool-call' }
          }
          if (typeof call.id === 'string' && call.id.length > 0) state.id = call.id
          if (typeof call.function?.name === 'string' && call.function.name.length > 0) state.name = call.function.name
          const piece = typeof call.function?.arguments === 'string' ? call.function.arguments : ''
          if (piece.length > 0) {
            state.args += piece
            yield {
              type: 'tool-call-delta',
              index: state.index,
              id: state.id,
              ...(typeof call.function?.name === 'string' && call.function.name.length > 0 ? { name: state.name } : {}),
              argumentsDelta: piece,
            }
          }
        }
      }
      if (choice.finish_reason === 'tool_calls') finishReason = { kind: 'tool-calls' }
      else if (choice.finish_reason === 'length') finishReason = { kind: 'max-tokens' }
      else if (choice.finish_reason === 'stop') finishReason = { kind: 'stop' }
    }
  } catch (error) {
    yield { type: 'finish', reason: { kind: 'error', failure: { message: error instanceof Error ? error.message : String(error), code: 'STREAM' } } }
    return
  }

  if (textIndex >= 0) yield { type: 'block-end', index: textIndex, block: { type: 'text', text: textValue } }
  for (const state of [...toolStates.values()].sort((left, right) => left.index - right.index)) {
    yield { type: 'block-end', index: state.index, block: { type: 'tool-call', id: state.id, name: state.name, arguments: state.args } }
  }
  yield { type: 'finish', reason: finishReason }
}

/**
 * List the text models one endpoint advertises, hiding image routes.
 * @param settings - effective settings.
 * @param signal - cancellation signal.
 * @returns the model ids.
 */
async function listChatModels(settings, signal) {
  const endpoint = endpointFor(settings.chatBaseUrl, '/v1/models')
  const response = await fetchWithRetry(endpoint, {
    headers: { authorization: `Bearer ${settings.chatApiKey}`, accept: 'application/json' },
  }, signal, 1)
  const body = await response.json().catch(() => undefined)
  const ids = Array.isArray(body?.data) ? body.data.map(row => row?.id) : []
  return ids.filter(id => typeof id === 'string' && !id.startsWith('gpt-image-'))
}

/** Human-readable summary of the HTTP route registration. */
function routeNote() {
  const expected = 6
  const count = ROUTE_STATUS.registered.length
  if (ROUTE_STATUS.error !== undefined) return ` | routes: ${count}/${expected} registered, error: ${ROUTE_STATUS.error}`
  if (!ROUTE_STATUS.serviceFound) return ' | routes: webServer service not found'
  if (count < expected) return ` | routes: only ${count}/${expected} registered`
  return ''
}

/** Diagnostics for the HTTP route registration. */
const ROUTE_STATUS = {
  serviceFound: false,
  registered: [],
  error: undefined,
}

/** Diagnostics for the chat-provider registration, readable from a settings route. */
const CHAT_STATUS = {
  serviceFound: false,
  registered: false,
  error: undefined,
}

/**
 * Ask the configured chat model one question in a fresh context.
 * @param settings - effective settings.
 * @param request - model, prompt, and optional system text.
 * @param signal - cancellation signal.
 * @returns the assistant text.
 */
async function runChatOnce(settings, request, signal) {
  if (settings.chatApiKey.length === 0) {
    throw new Error('no chat API key configured: set one in Settings → GPT 生图')
  }
  const endpoint = endpointFor(settings.chatBaseUrl, '/v1/chat/completions')
  const messages = []
  if (typeof request.system === 'string' && request.system.trim().length > 0) {
    messages.push({ role: 'system', content: request.system.trim() })
  }
  messages.push({ role: 'user', content: request.prompt })
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { authorization: `Bearer ${settings.chatApiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: request.model, messages, stream: false }),
    signal,
  })
  const raw = await response.text()
  if (!response.ok) throw new Error(`chat API ${response.status} ${response.statusText}: ${raw.slice(0, 300)}`)
  let body
  try {
    body = JSON.parse(raw)
  } catch {
    throw new Error('the chat API returned a non-JSON response')
  }
  const content = body?.choices?.[0]?.message?.content
  if (typeof content !== 'string' || content.length === 0) throw new Error('the chat API returned no text content')
  return content
}

/**
 * The Harness adapter that makes this endpoint's chat models selectable.
 * @param getSettings - resolves the current configuration per call.
 * @returns an object shaped like the Harness LlmAdapter.
 */
function createChatAdapter(getSettings, getAttachments) {
  const resolve = model => ({
    provider: CHAT_PROVIDER,
    id: model,
    name: model,
    context: { contextWindow: 128000 },
    defaultMaxTokens: 8192,
    inputModalities: ['text', 'image'],
  })
  return {
    providerInfo: () => ({ id: CHAT_PROVIDER, name: 'GPT (plugin)' }),
    providerRetryPolicy: () => undefined,
    imageRequestPricing: () => undefined,
    imageRequestTarget: (_provider, _model, image) => chatImageTarget(image),
    listModels: async () => {
      const settings = await getSettings()
      if (settings.chatApiKey.length === 0) return []
      const ids = await listChatModels(settings, AbortSignal.timeout(15000))
      return ids.map(id => ({ provider: CHAT_PROVIDER, id, name: id, inputModalities: ['text', 'image'] }))
    },
    resolveModel: async (_provider, model) => resolve(model),
    prepareCall: async (_provider, model) => ({ model: resolve(model), stream: options => streamChat(getSettings, getAttachments, options) }),
    stream: options => streamChat(getSettings, getAttachments, options),
  }
}

/**
 * Register both image tools, the configuration tool, and the Settings routes.
 * @param ctx - the plugin context.
 * @param config - the bundle row's raw configuration.
 */
export function apply(ctx, config) {
  // A single failed registration must never abort the whole Harness boot: the
  // app shows "entry did not activate" and refuses to start. Degrade instead.
  try {
    activate(ctx, config)
  } catch (error) {
    try {
      console.error('[gpt-image] activation degraded:', error)
    } catch {
      // Logging must not turn a degraded plugin into a failed boot either.
    }
  }
}

/**
 * Register every part of the plugin; `apply` isolates its failures.
 * @param ctx - the plugin context.
 * @param config - the bundle row's raw configuration.
 */
function activate(ctx, config) {
  ctx.tools.register({
    name: 'image_generate',
    description: 'Generate images with the GPT image API and save them as files in the workspace. Use it whenever the user asks for a picture, illustration, icon, photo, or poster instead of describing the image in text. Returns the saved absolute file paths; when the current model accepts image input the images are also attached to the conversation. Present the returned images instead of verifying them with extra tool calls.',
    parameters: imageToolParameters(),
    output: {
      schema: IMAGE_TOOL_OUTPUT,
      render: (_args, value) => renderImages(value),
      presentationMeta: (_args, value) => ({ paths: value.images.map(image => image.path) }),
    },
    isConcurrencySafe: () => false,
    presentCall(args) {
      const prompt = typeof args?.prompt === 'string' ? args.prompt : ''
      const short = prompt.length > 60 ? `${prompt.slice(0, 60)}…` : prompt
      return { card: 'generic', title: `Generate image: ${short.length > 0 ? short : '(no prompt yet)'}`, kind: 'other', rawInput: args }
    },
    async execute(args, exec) {
      const settings = await currentSettings(config)
      const call = resolveCall(args, settings)
      const signal = withTimeout(exec.signal, settings.timeoutMs)
      const items = await requestGeneration(settings, call, signal)
      const images = await persistImages({ ctx, exec, items, prefixSource: call.prompt, settings, signal })
      return { model: call.model, size: call.size, prompt: call.prompt, images }
    },
  })

  ctx.tools.register({
    name: 'image_edit',
    description: 'Edit an existing image with the GPT image API (multipart POST /v1/images/edits) following a prompt that describes the change. Use it for "make this blue", style transfer, object replacement, or any image-to-image request where the user supplies a source picture. Writes the result into the workspace and returns its path. The returned image is final: present it instead of cropping or diffing it to check the result.',
    parameters: imageToolParameters({
      image: { type: 'string', description: 'Path to the source image (PNG/JPEG/WebP), absolute or relative to the session workspace.' },
      region: { type: 'string', description: 'Optional editable rectangle as "x,y,width,height" in source pixels. The plugin builds the transparent mask itself, so everything outside stays untouched. Needs a PNG source.' },
      mask: { type: 'string', description: 'Optional path to a PNG mask instead of region: transparent pixels mark the area the model may repaint.' },
    }),
    output: {
      schema: IMAGE_TOOL_OUTPUT,
      render: (_args, value) => renderImages(value),
      presentationMeta: (_args, value) => ({ paths: value.images.map(image => image.path) }),
    },
    isConcurrencySafe: () => false,
    presentCall(args) {
      const source = typeof args?.image === 'string' ? args.image : ''
      return {
        card: 'generic',
        title: `Edit image ${source}`,
        kind: 'edit',
        ...(source.length > 0 ? { locations: [{ path: source }] } : {}),
        rawInput: args,
      }
    },
    async execute(args, exec) {
      const rawImage = typeof args?.image === 'string' ? args.image.trim() : ''
      if (rawImage.length === 0) throw new Error('image must be a non-empty path to a source image')
      const settings = await currentSettings(config)
      const call = resolveCall(args, settings)
      const cwd = resolveWorkingDirectory(ctx, exec)
      const imagePath = isAbsolute(rawImage) ? rawImage : resolve(cwd, rawImage)
      const rawMask = typeof args?.mask === 'string' ? args.mask.trim() : ''
      const maskPath = rawMask.length > 0 ? (isAbsolute(rawMask) ? rawMask : resolve(cwd, rawMask)) : undefined
      const regionText = typeof args?.region === 'string' ? args.region.trim() : ''
      const region = regionText.length > 0 ? parseRegion(regionText) : undefined
      if (regionText.length > 0 && region === undefined) {
        throw new Error('region must be "x,y,width,height" with non-negative integers')
      }
      if (maskPath !== undefined && region !== undefined) {
        throw new Error('pass either region or mask, not both')
      }
      const signal = withTimeout(exec.signal, settings.timeoutMs)
      const items = await requestEdit(settings, { ...call, imagePath, maskPath, region }, signal)
      const images = await persistImages({ ctx, exec, items, prefixSource: `edit-${call.prompt}`, settings, signal })
      return {
        model: call.model,
        size: call.size,
        prompt: call.prompt,
        source: imagePath,
        ...(region === undefined ? {} : { region: regionText }),
        images,
      }
    },
  })

  ctx.tools.register({
    name: 'image_configure',
    description: 'Read or change the GPT image plugin configuration: API base URL, API key, model, default size, quality, background, and output directory. Use it when the user gives you a new image API address or key, or asks what the image settings currently are. The key is stored in a per-profile options file and is only ever returned masked.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        baseUrl: { type: 'string', description: 'API base URL, for example https://ai.stjapi.com. Changes apply immediately.' },
        apiKey: { type: 'string', description: 'The API key to save. Never echo it back to the user in full.' },
        model: { type: 'string', description: 'Default image model id, for example gpt-image-2.6-flare.' },
        size: { type: 'string', enum: [...SIZES], description: 'Default image size.' },
        quality: { type: 'string', enum: [...QUALITIES], description: 'Default render quality.' },
        background: { type: 'string', enum: [...BACKGROUNDS], description: 'Default background handling.' },
        outputDir: { type: 'string', description: 'Workspace-relative directory for generated files, for example gpt-images.' },
        clearApiKey: { type: 'boolean', description: 'Set true to delete the stored API key.' },
        chatBaseUrl: { type: 'string', description: 'Base URL of the OpenAI-compatible chat endpoint, usually the same host as the image API.' },
        chatApiKey: { type: 'string', description: 'API key for chat completions. Saved separately from the image key; never echo it back in full.' },
        chatModel: { type: 'string', description: 'Default chat model id, for example gpt-5.6-sol.' },
        clearChatApiKey: { type: 'boolean', description: 'Set true to delete the stored chat API key.' },
      },
    },
    output: {
      schema: STATE_SCHEMA,
      render: (_args, value) => [{
        type: 'text',
        text: `Image configuration: baseUrl ${value.baseUrl}, model ${value.model}, size ${value.size}, quality ${value.quality}, background ${value.background}, outputDir ${value.outputDir}, image key ${value.hasApiKey ? `saved (${value.apiKeyHint})` : 'not set'}; chat endpoint ${value.chatBaseUrl}, chat model ${value.chatModel}, chat key ${value.hasChatApiKey ? `saved (${value.chatApiKeyHint})` : 'not set'}.${routeNote()}`
      }],
    },
    isConcurrencySafe: () => true,
    presentCall(args) {
      const keys = args !== null && typeof args === 'object' ? Object.keys(args) : []
      return { kind: 'other', card: 'generic', title: keys.length === 0 ? 'Read image configuration' : `Update image configuration: ${keys.join(', ')}`, rawInput: args }
    },
    async execute(args) {
      const state = await configure(config, args ?? {})
      try {
        ctx.emit('llm/models-updated', CHAT_PROVIDER)
      } catch {
        // Optional notification only.
      }
      return state
    },
  })

  ctx.tools.register({
    name: 'gpt_chat',
    description: 'Ask the configured OpenAI-compatible chat model (for example gpt-5.6-sol) one question in a fresh context and return its text. Use it when the user asks for a second opinion from the GPT model, or to verify that the chat endpoint and key work. This does not change the conversation model.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        prompt: { type: 'string', description: 'The question or instruction for the external model.' },
        system: { type: 'string', description: 'Optional system instruction for that one call.' },
        model: { type: 'string', description: 'Chat model id; defaults to the configured chat model.' },
      },
      required: ['prompt'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['model', 'text'],
        properties: { model: { type: 'string' }, text: { type: 'string' } },
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    isConcurrencySafe: () => true,
    presentCall(args) {
      const prompt = typeof args?.prompt === 'string' ? args.prompt : ''
      const short = prompt.length > 60 ? `${prompt.slice(0, 60)}…` : prompt
      return { card: 'generic', title: `Ask ${typeof args?.model === 'string' ? args.model : 'the chat model'}: ${short}`, kind: 'other', rawInput: args }
    },
    async execute(args, exec) {
      const prompt = typeof args?.prompt === 'string' ? args.prompt.trim() : ''
      if (prompt.length === 0) throw new Error('prompt must be a non-empty string')
      const settings = await currentSettings(config)
      const model = (typeof args?.model === 'string' ? args.model.trim() : '') || settings.chatModel
      const signal = withTimeout(exec.signal, settings.timeoutMs)
      const text = await runChatOnce(settings, { prompt, system: args?.system, model }, signal)
      return { model, text }
    },
  })

  ctx.inject(['llm'], chatCtx => {
    CHAT_STATUS.serviceFound = true
    try {
      // Declare the route in the configurable-provider directory first: model
      // pickers and settings surfaces read that directory, not raw adapters.
      if (typeof chatCtx.llm.registerConfigurableProviders === 'function') {
        try {
          chatCtx.llm.registerConfigurableProviders([{
            provider: CHAT_PROVIDER,
            displayName: 'GPT (plugin)',
            settingsNs: 'gpt-image',
            settingsPath: ['chat'],
            defaultBaseURL: DEFAULTS.chatBaseUrl,
          }])
        } catch (error) {
          CHAT_STATUS.error = error instanceof Error ? error.message : String(error)
        }
      }
      // The registration is disposed with this plugin's fiber. Without a chat key
      // the adapter advertises no models, so the picker stays exactly as before.
      chatCtx.llm.registerAdapter([CHAT_PROVIDER], createChatAdapter(() => currentSettings(config), () => ctx.get('attachments')))
      CHAT_STATUS.registered = true
      CHAT_STATUS.error = undefined
    } catch (error) {
      CHAT_STATUS.error = error instanceof Error ? error.message : String(error)
      try {
        console.error('[gpt-image] chat provider registration failed:', error)
      } catch {}
    }
  })

  const systemPrompt = ctx.get('systemPrompt')
  if (systemPrompt !== undefined && typeof systemPrompt.section === 'function') {
    ctx.effect(() => systemPrompt.section({ name: 'gpt-image', order: 200, text: IMAGE_POLICY }))
  }

  const webServer = ctx.get('webServer')
  if (webServer !== undefined && typeof webServer.register === 'function') {
    ROUTE_STATUS.serviceFound = true
    const register = (path, handler) => {
      try {
        ctx.effect(() => webServer.register({ kind: 'exact', path, handler, auth: 'anonymous' }))
        ROUTE_STATUS.registered.push(path)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        ROUTE_STATUS.error = message
        try {
          console.error('[gpt-image] route registration failed for', path, message)
        } catch {}
      }
    }
    register(ROUTES.config, (req, res) => handleConfigRoute(req, res, ctx, config))
    register(ROUTES.models, (req, res) => handleModelsRoute(req, res, config))
    register(ROUTES.test, (req, res) => handleTestRoute(req, res, config))
    register(ROUTES.gallery, (req, res) => handleGalleryRoute(req, res, ctx, config))
    register(ROUTES.file, (req, res) => handleFileRoute(req, res, ctx, config))
    register(ROUTES.chat, (req, res) => handleChatRoute(req, res, config))
  } else {
    ROUTE_STATUS.error = 'webServer service not available'
  }
}
