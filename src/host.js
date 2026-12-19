/**
 * Host half of the Mermind bridge.
 *
 * - Mermind (a separate desktop app) finds this Host through a discovery file
 *   holding the Web server origin and a bearer token, then calls
 *   `/plugin/mermind-bridge/status` and `/plugin/mermind-bridge/send`.
 * - The Client half reports which session each DSH page displays to
 *   `/plugin/mermind-bridge/presence`; the most recently activated page wins.
 * - Prompts enter through `sessionController.prompt`, the same path the
 *   composer uses, with a request id carrying the `mermind-` prefix. The log
 *   echoes it as `source.rpcId`, so the output Markdown is a pure fold of the
 *   session log.
 */

import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import z from '../vendor/schemastery/index.mjs'
import { REQUEST_PREFIX, foldEvent, initialState, parseState, pickDisplayedPage } from './core.js'
import { OutputWriter, expandHome } from './output.js'

export const name = 'dsh-mermind-bridge'

const PLUGIN_VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version

export const inject = ['webServer', 'connection', 'sessionProjections', 'sessions']

export const DEFAULT_OUTPUT_DIR = 'F:\\DSH_Workspace_new\\DSH_Output'
export const DEFAULT_SEPARATOR = '---\n---\n---'

// Every field is volatile: the settings page edits them without restarting the plugin.
export const Config = z.object({
  outputDir: z.string().default(DEFAULT_OUTPUT_DIR).volatile()
    .description('输出 Markdown 文件所在目录，支持 ~ 表示用户主目录。每个会话一个文件，文件名与会话标题一致。'),
  content: z.union(['final', 'all']).default('final').volatile()
    .description('每段对话写入的内容：final 只写本轮最后一条回复；all 写本轮所有回复文字。'),
  separator: z.string().role('textarea').default(DEFAULT_SEPARATOR).volatile()
    .description('两段对话输出之间的分割线（默认三层 Markdown 分割线）。'),
  showProgress: z.boolean().default(true).volatile()
    .description('DSH 仍在处理时，在该段写入“正在处理”提示。'),
})

/** A volatile field arrives as a live reference; plain values come from tests and older loaders. */
function fieldValue(field, fallback) {
  if (field !== null && typeof field === 'object' && typeof field.get === 'function') return field.get()
  return field ?? fallback
}

/**
 * Read the settings currently in force.
 * @param config - config handed to `apply`.
 * @returns `{ outputDir, render }` with defaults filled in.
 */
export function liveSettings(config) {
  const raw = config ?? {}
  const outputDir = String(fieldValue(raw.outputDir, DEFAULT_OUTPUT_DIR)).trim() || DEFAULT_OUTPUT_DIR
  const separator = String(fieldValue(raw.separator, DEFAULT_SEPARATOR))
  return {
    outputDir: expandHome(outputDir),
    render: {
      content: fieldValue(raw.content, 'final') === 'all' ? 'all' : 'final',
      separator: separator.trim() === '' ? DEFAULT_SEPARATOR : separator,
      showProgress: fieldValue(raw.showProgress, true) !== false,
    },
  }
}

/** Discovery file both apps agree on; Mermind reads the same path. */
export const BRIDGE_FILE = join(homedir(), '.mermind-dsh', 'bridge.json')
const INDEX_FILE = join(homedir(), '.mermind-dsh', 'files.json')

const ROUTE_ROOT = '/plugin/mermind-bridge'
const ROUTES = {
  status: `${ROUTE_ROOT}/status`,
  send: `${ROUTE_ROOT}/send`,
  presence: `${ROUTE_ROOT}/presence`,
}

const PROJECTION_KEY = 'mermindBridge'
const MAX_SEND_BYTES = 96 * 1024 * 1024
const MAX_PRESENCE_BYTES = 16 * 1024
const MAX_IMAGES = 16
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])
/** A page silent for this long no longer outranks live pages; hidden windows report about once a minute. */
const PAGE_STALE_MS = 3 * 60_000
const PROMPT_TIMEOUT_MS = 120_000
/** Presence reasons that make a page the most recently used one; heartbeats and blur do not. */
const ACTIVATING_REASONS = new Set(['hello', 'session', 'focus', 'visible'])

class HttpError extends Error {
  constructor(status, code, message) {
    super(message)
    this.status = status
    this.code = code
  }
}

function writeJson(res, status, body) {
  if (res.headersSent) return
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
  })
  res.end(text)
}

function readJson(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new HttpError(413, 'too-large', `request body exceeds ${limit} bytes`))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('error', reject)
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'))
      } catch {
        reject(new HttpError(400, 'bad-json', 'request body is not valid JSON'))
      }
    })
  })
}

/** Load the persisted token, or mint one; the token survives restarts so Mermind needs no re-pairing. */
function loadToken() {
  try {
    const parsed = JSON.parse(readFileSync(BRIDGE_FILE, 'utf8'))
    if (typeof parsed?.token === 'string' && /^[0-9a-f]{64}$/.test(parsed.token)) return parsed.token
  } catch {
    // Missing or unreadable discovery file: mint a fresh token below.
  }
  return randomBytes(32).toString('hex')
}

function writeBridgeFile(record) {
  mkdirSync(dirname(BRIDGE_FILE), { recursive: true })
  const temp = `${BRIDGE_FILE}.${process.pid}.tmp`
  writeFileSync(temp, `${JSON.stringify(record, null, 2)}\n`, 'utf8')
  renameSync(temp, BRIDGE_FILE)
}

/**
 * Validate one `/send` body.
 * @returns `{ text, images, sessionId, clientTimeZone }`.
 */
export function parseSendBody(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'bad-request', 'body must be an object')
  }
  const text = body.text ?? ''
  if (typeof text !== 'string') throw new HttpError(400, 'bad-request', 'text must be a string')
  const images = body.images ?? []
  if (!Array.isArray(images)) throw new HttpError(400, 'bad-request', 'images must be an array')
  if (images.length > MAX_IMAGES) throw new HttpError(400, 'too-many-images', `at most ${MAX_IMAGES} images per message`)
  const parsedImages = images.map((image, index) => {
    if (image === null || typeof image !== 'object') throw new HttpError(400, 'bad-image', `image ${index} must be an object`)
    if (!IMAGE_TYPES.has(image.mediaType)) {
      throw new HttpError(400, 'bad-image', `image ${index} has unsupported type ${JSON.stringify(image.mediaType)}`)
    }
    if (typeof image.data !== 'string' || image.data === '' || !/^[A-Za-z0-9+/=\r\n]+$/.test(image.data)) {
      throw new HttpError(400, 'bad-image', `image ${index} data must be base64`)
    }
    return {
      type: 'image',
      mediaType: image.mediaType,
      data: image.data.replace(/[\r\n]/g, ''),
      ...(typeof image.name === 'string' && image.name.trim() !== '' ? { name: image.name.trim().slice(0, 200) } : {}),
    }
  })
  if (text.trim() === '' && parsedImages.length === 0) {
    throw new HttpError(400, 'empty', 'nothing to send: the mindmap is empty and has no images')
  }
  const sessionId = body.sessionId
  if (sessionId !== undefined && (typeof sessionId !== 'string' || !sessionId.startsWith('session-'))) {
    throw new HttpError(400, 'bad-request', 'sessionId must be a DSH session id')
  }
  const clientTimeZone = typeof body.clientTimeZone === 'string' && body.clientTimeZone !== '' ? body.clientTimeZone : undefined
  return { text, images: parsedImages, sessionId, clientTimeZone }
}

/**
 * @param {Error & { code?: string, data?: object }} error - prompt rejection.
 * @returns an HTTP error preserving the Host's error code.
 */
function promptFailure(error) {
  const code = typeof error?.code === 'string' ? error.code : 'prompt-failed'
  const status = code === 'session/not-found' ? 404 : code.startsWith('session/attachment') ? 422 : 502
  const reason = typeof error?.data?.reason === 'string' ? ` (${error.data.reason})` : ''
  return new HttpError(status, code, `${error?.message ?? String(error)}${reason}`)
}

export async function apply(ctx, config) {
  const token = loadToken()
  const tokenBuffer = Buffer.from(token, 'utf8')
  /** @type {Map<string, { pageId: string, sessionId: string | null, activeAt: number, lastSeen: number, gone: boolean }>} */
  const pages = new Map()
  let lastBridgeRecord = ''

  const writer = new OutputWriter({
    settings: () => liveSettings(config),
    indexFile: INDEX_FILE,
    logger: ctx.logger,
  })
  ctx.effect(() => () => { void writer.dispose() }, 'mermind-bridge: output writer')

  const projection = await ctx.sessionProjections.register({
    key: PROJECTION_KEY,
    stateSchema: { parse: parseState },
    stateVersion: 1,
    init: () => initialState(),
    apply: foldEvent,
  })

  const stateOfId = (sessionId) => {
    const session = ctx.sessions.get(sessionId)
    return session === undefined ? undefined : projection.stateOf(session)
  }

  const rendered = new WeakMap()
  const consider = (session) => {
    const state = projection.stateOf(session)
    if (state.turns.length === 0) return
    const previous = rendered.get(session)
    if (previous !== undefined && previous.turns === state.turns && previous.title === state.title) return
    rendered.set(session, state)
    writer.schedule(session.id, () => projection.stateOf(session))
  }
  ctx.on('session/event', (session) => { consider(session) })
  ctx.effect(() => {
    // Sessions that were already live when the plugin (re)loaded.
    const timer = setTimeout(() => { for (const session of ctx.sessions.list()) consider(session) }, 0)
    return () => clearTimeout(timer)
  }, 'mermind-bridge: initial render')
  ctx.effect(() => {
    // Settings are volatile: after the output folder changes, rewrite live sessions there at once.
    let renderedSettings = JSON.stringify(liveSettings(config))
    const timer = setInterval(() => {
      const current = JSON.stringify(liveSettings(config))
      if (current === renderedSettings) return
      renderedSettings = current
      publishBridge()
      for (const session of ctx.sessions.list()) {
        if (projection.stateOf(session).turns.length > 0) writer.schedule(session.id, () => projection.stateOf(session))
      }
    }, 2000)
    return () => clearInterval(timer)
  }, 'mermind-bridge: settings watcher')

  const publishBridge = () => {
    let origin
    try {
      origin = ctx.webServer.getOrigin()
    } catch {
      return false
    }
    if (typeof origin !== 'string' || origin === '') return false
    const record = { version: 1, origin, token, outputDir: writer.dir, pid: process.pid }
    const serialized = JSON.stringify(record)
    if (serialized === lastBridgeRecord && existsSync(BRIDGE_FILE)) return true
    writeBridgeFile({ ...record, updatedAt: new Date().toISOString() })
    lastBridgeRecord = serialized
    return true
  }
  ctx.effect(() => {
    // The listener may bind after activation; retry until an origin exists.
    let attempts = 0
    const tick = () => {
      if (publishBridge() || ++attempts > 60) return
      timer = setTimeout(tick, 1000)
    }
    let timer = setTimeout(tick, 0)
    return () => {
      clearTimeout(timer)
      if (lastBridgeRecord === '') return
      try {
        writeBridgeFile({ version: 1, origin: null, token, outputDir: writer.dir, pid: process.pid, updatedAt: new Date().toISOString() })
      } catch (error) {
        ctx.logger.warn('mermind-bridge: could not retire the discovery file: %s', String(error))
      }
    }
  }, 'mermind-bridge: discovery file')

  const authorized = (req) => {
    const header = req.headers.authorization
    if (typeof header !== 'string' || !header.startsWith('Bearer ')) return false
    const presented = Buffer.from(header.slice(7).trim(), 'utf8')
    return presented.length === tokenBuffer.length && timingSafeEqual(presented, tokenBuffer)
  }

  // DSH 0.3+ authenticates `required` routes itself and hands the handler a Peer;
  // older Hosts admit every route, so the page is fenced through the connection service.
  const pageAdmitted = (req, peer) => {
    if (peer !== undefined) return true
    const rejection = ctx.connection?.requestRejection
    if (typeof rejection !== 'function') return false
    try {
      return rejection.call(ctx.connection, req) === undefined
    } catch {
      return false
    }
  }

  const displayed = () => pickDisplayedPage(pages.values(), Date.now(), PAGE_STALE_MS)

  const titleOf = async (sessionId) => {
    const live = stateOfId(sessionId)?.title
    if (typeof live === 'string') return live
    const query = ctx.get('sessionQuery')
    if (query === undefined) return null
    try {
      return (await query.readTitle(sessionId))?.title ?? null
    } catch {
      return null
    }
  }

  const describeTarget = async () => {
    const page = displayed()
    if (page === undefined) return null
    const now = Date.now()
    return {
      sessionId: page.sessionId,
      title: await titleOf(page.sessionId),
      pageLive: !page.gone && now - page.lastSeen <= PAGE_STALE_MS,
      activeAt: new Date(page.activeAt).toISOString(),
    }
  }

  // `auth` is ignored by Hosts before DSH 0.3, where every route was open.
  const route = (path, handler, auth = 'required') => ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path,
    auth,
    handler: async (req, res, peer) => {
      try {
        await handler(req, res, peer)
      } catch (error) {
        if (error instanceof HttpError) {
          writeJson(res, error.status, { ok: false, code: error.code, error: error.message })
          return
        }
        ctx.logger.warn('mermind-bridge: %s failed: %s', path, String(error?.stack ?? error))
        writeJson(res, 500, { ok: false, code: 'internal', error: String(error?.message ?? error) })
      }
    },
  }), `mermind-bridge: route ${path}`)

  route(ROUTES.presence, async (req, res, peer) => {
    if (!pageAdmitted(req, peer)) throw new HttpError(403, 'forbidden', 'forbidden')
    if (req.method !== 'POST') throw new HttpError(405, 'method', 'POST only')
    const body = await readJson(req, MAX_PRESENCE_BYTES)
    if (typeof body?.pageId !== 'string' || body.pageId.length > 100) throw new HttpError(400, 'bad-request', 'pageId')
    const now = Date.now()
    if (body.reason === 'gone') {
      const page = pages.get(body.pageId)
      if (page !== undefined) page.gone = true
      writeJson(res, 200, { ok: true })
      return
    }
    const sessionId = typeof body.sessionId === 'string' && body.sessionId.startsWith('session-') ? body.sessionId : null
    const previous = pages.get(body.pageId)
    const activated = previous === undefined || previous.gone || ACTIVATING_REASONS.has(body.reason)
      || (sessionId !== null && sessionId !== previous.sessionId)
    pages.set(body.pageId, {
      pageId: body.pageId,
      // A page showing no session (settings, plugins) keeps pointing at the session it showed last.
      sessionId: sessionId ?? previous?.sessionId ?? null,
      activeAt: activated ? now : previous.activeAt,
      lastSeen: now,
      gone: false,
    })
    for (const [id, page] of pages) {
      if (now - page.lastSeen > 24 * 60 * 60_000) pages.delete(id)
    }
    publishBridge()
    writeJson(res, 200, { ok: true })
  })

  route(ROUTES.status, async (req, res) => {
    if (!authorized(req)) throw new HttpError(401, 'unauthorized', 'missing or wrong bridge token')
    if (req.method !== 'GET') throw new HttpError(405, 'method', 'GET only')
    const target = await describeTarget()
    writeJson(res, 200, {
      ok: true,
      version: 1,
      plugin: PLUGIN_VERSION,
      target,
      outputDir: writer.dir,
      outputFile: target === null ? null : writer.pathFor(target.sessionId, target.title),
      canPrompt: ctx.get('sessionController') !== undefined,
    })
  }, 'anonymous')

  route(ROUTES.send, async (req, res) => {
    if (!authorized(req)) throw new HttpError(401, 'unauthorized', 'missing or wrong bridge token')
    if (req.method !== 'POST') throw new HttpError(405, 'method', 'POST only')
    const { text, images, sessionId: requested, clientTimeZone } = parseSendBody(await readJson(req, MAX_SEND_BYTES))
    const sessionId = requested ?? displayed()?.sessionId
    if (sessionId === undefined || sessionId === null) {
      throw new HttpError(409, 'no-session', 'DSH has not reported a displayed session yet; open a session in DSH first')
    }
    const controller = ctx.get('sessionController')
    if (controller === undefined) throw new HttpError(503, 'no-controller', 'this DSH profile has no session controller')
    const requestId = `${REQUEST_PREFIX}${randomUUID()}`
    const content = [...(text.trim() === '' ? [] : [{ type: 'text', text }]), ...images]
    try {
      await controller.prompt({
        requestId,
        sessionId,
        mode: 'queue',
        content,
        ...(clientTimeZone === undefined ? {} : { clientTimeZone }),
      }, AbortSignal.timeout(PROMPT_TIMEOUT_MS))
    } catch (error) {
      throw promptFailure(error)
    }
    const title = await titleOf(sessionId)
    writeJson(res, 200, {
      ok: true,
      sessionId,
      title,
      requestId,
      outputFile: writer.pathFor(sessionId, title),
    })
  }, 'anonymous')

  ctx.logger.info('mermind-bridge: output directory %s, discovery file %s', writer.dir, BRIDGE_FILE)
}
