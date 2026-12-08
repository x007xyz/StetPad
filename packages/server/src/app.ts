import { serve } from '@hono/node-server'
import { serveStatic } from '@hono/node-server/serve-static'
import { blocks as yBlocks, insertBlock, newBlockId, newChangeId, trackedInsertBlock } from '@stetpad/crdt'
import { Hono, type Context } from 'hono'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, Server as HttpServer } from 'node:http'
import { dirname, join } from 'node:path'
import { WebSocketServer } from 'ws'
import * as Y from 'yjs'
import { AgentRuntime, } from './agent'
import { AssetFiles, parseRange, TooLargeError } from './assets'
import { backupDatabase, backupDue } from './backup'
import { collectAssets, referencedAssetIds } from './gc'
import { Collab, } from './collab'
import { sanitizeBlocks } from './sanitize-blocks'
import { type Block, docFromBlocks, pdfPageCount, renderPdfPage } from './content'
import { sqliteSql, Store, type FolderRow, type Sql, type User } from './db'
import { Adapters } from './adapters'
import { ExternalAgents, } from './external'
import { BridgeSessions } from './bridge-sessions'
import { generateText } from 'ai'
import {
  customKeyName,
  listModels,
  parseExtraModels,
  parseIdList,
  parseModelCaps,
  parsePrices,
  parseStored,
  parseStoredProviders,
  providerKeyNames,
  resolveModel,
  type ModelInfo,
  type ModelScope,
  type Role,
} from './models'
import type { ImageSize } from './images'
import { ROLES, roleSetting, roleState, type SavedRoles } from './roles'
import type { UnfurlDeps } from './unfurl'
import { RenderCache, wordSafeImage } from './render'
import { ResumableUploads, } from './uploads'
import type { Transcriber } from './transcribe'
import type { Access, Env, RouteDeps } from './routes/context'
import { registerFolderRoutes, registerSearchRoutes, registerTrashRoutes } from './routes/library'
import { agentAccess, registerAgentRoutes } from './routes/agents'
import { registerClipperRoutes } from './routes/clipper'
import { registerMediaRoutes } from './routes/media'
import { registerModelRoutes } from './routes/models'
import { registerRunRoutes } from './routes/runs'
import { registerResourceRoutes } from './routes/resources'
import { registerTransferRoutes } from './routes/transfer'
import { registerUploadRoutes } from './routes/uploads'
import { registerVersionRoutes } from './routes/versions'
import { fileKind, KIND_LABEL, limitOfKind, sizeLabel, } from './upload-types'

export interface ServerConfig {
  /** The data directory: the SQLite file, assets, renders and uploads live here. */
  dataDir: string
  port: number
  host?: string
  /** Built web app to serve. */
  staticDir?: string
  /** The token the desktop app and its browser clipper pairing use. Generated (and returned by startServer) when absent. */
  token?: string
  /** Encrypts saved secrets at rest. The desktop app passes the OS keychain. */
  secrets?: {
    encrypt: (plain: string) => string
    decrypt: (stored: string) => string
    /** False when `encrypt` cannot protect keys (no usable OS keychain) and stores them as written. */
    secure?: () => boolean
    /** False for a value stored without a usable keychain, so it is sealed again once one is available. */
    sealedSecurely?: (stored: string) => boolean
  }
  /** An already opened database (tests). Default: a SQLite file in `dataDir`. */
  sql?: Sql
  /** How to start the MCP bridge for external agents: command and leading arguments. */
  mcpCommand?: { command: string; args: string[]; env?: Record<string, string> }
  /** The Stetpad agent skill folder (with SKILL.md) that one-click connect installs. */
  skillDir?: string
  /** The user's home, where agents keep their config. Default: the OS home directory. */
  homeDir?: string
  /** Runs downloaded JavaScript ACP adapters as Node. Default: this process's executable. */
  nodeCommand?: { command: string; env?: Record<string, string> }
  /** fetch for downloading ACP adapters; stubbed in tests. */
  adapterFetch?: typeof fetch
  /** Where uploaded files are written. Default: `assets` inside `dataDir`. */
  assetDir?: string
  /** Base URL of the draw.io editor embed. Default: this server's `/drawio` when `drawioDir` is set, else https://embed.diagrams.net */
  drawioUrl?: string
  /** A draw.io webapp folder (containing index.html), served at `/drawio/`. Used when `drawioUrl` is not set. */
  drawioDir?: string
  /** Largest accepted video upload, in bytes. Default 1 GB. */
  maxVideoBytes?: number
  /** Prompts the desktop user when a browser extension requests pairing. */
  onPairRequest?: (req: { deviceName?: string }) => Promise<boolean>
  /** Transport for AI image providers (tests). Default: the global fetch. */
  imageFetch?: typeof fetch
  /** Collect unreferenced asset files on a schedule (5 minutes after start, then daily). Default true. */
  assetGc?: boolean
  /** How long an unreferenced upload is kept before collection. Default 7 days. */
  assetGraceDays?: number
  /**
   * Copies of the database, taken when the newest one is older than `everyHours` (checked 10 minutes after
   * start, then hourly, and on close). Default: `backups` in `dataDir`, every 24 hours, the newest 7 kept. False turns them off.
   */
  backup?: false | { dir?: string; everyHours?: number; keep?: number }
  /** Transport for link previews (tests). Default: the global fetch. */
  unfurlFetch?: typeof fetch
  /** Address lookup for link previews (tests). Default: the system resolver. */
  unfurlLookup?: UnfurlDeps['lookup']
  /** Turns a video into a transcript. Default: OpenAI Whisper or Gemini, by the user's keys. Tests inject one. */
  transcribe?: Transcriber
}

export interface RunningServer {
  port: number
  token: string
  close: () => Promise<void>
  /** Runs one asset collection now (tests). `graceMs` defaults to the configured grace period. */
  gcAssets: (opts?: { graceMs?: number }) => Promise<{ scanned: number; removed: string[] }>
  /** Purges every document trashed longer than AIW_TRASH_DAYS ago, now (tests). Returns the purged ids. */
  purgeTrash: (opts?: { now?: number }) => Promise<string[]>
  /** Applies the version and AI event retention now (tests). */
  applyRetention: (opts?: { now?: number }) => Promise<{ versions: number; events: number }>
  /** Backs up the database now, whether or not one is due. Null when backups are off or the database cannot be copied. */
  backupNow: () => Promise<string | null>
  /** Appends blocks to a document, directly or as one tracked suggestion (tests). */
  appendBlocks: (docId: string, blocks: Block[], opts?: { asSuggestion?: boolean }) => Promise<void>
}


/**
 * Content Security Policy of the web app page. The page holds the token for the whole local API, so only
 * this server's scripts may run. Images, media and embeds (link cards, pasted images, video players,
 * a remote draw.io) may come from the web.
 */
export function appCsp(port: number, drawioUrl?: string): string {
  let drawioOrigin = ''
  try {
    if (drawioUrl) drawioOrigin = new URL(drawioUrl).origin
  } catch {
    // An unparsable drawioUrl cannot be framed anyway.
  }
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https: http:",
    "media-src 'self' data: blob: https: http:",
    "font-src 'self' data:",
    `connect-src 'self' data: blob: ws://127.0.0.1:${port} ws://localhost:${port}`,
    `frame-src 'self' https:${drawioOrigin && !drawioOrigin.startsWith('https:') ? ' ' + drawioOrigin : ''}`,
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ')
}
/** Days a trashed document is kept before it is purged. AIW_TRASH_DAYS, default 30. */
const trashDaysFromEnv = (raw: string | undefined): number => {
  const n = raw && raw.trim() !== '' ? Number(raw) : NaN
  return Number.isFinite(n) && n >= 0 ? n : 30
}

export async function startServer(config: ServerConfig): Promise<RunningServer> {
  const sql = config.sql ?? (await sqliteSql(config.dataDir))
  const store = new Store(sql)
  await store.init()
  await store.interruptStaleRuns()
  const localToken = config.token ?? randomBytes(32).toString('hex')
  const localUser = await store.ensureLocalUser()
  const seal = (plain: string): string => (plain && config.secrets ? config.secrets.encrypt(plain) : plain)
  const unseal = (stored: string): string => (config.secrets ? config.secrets.decrypt(stored) : stored)
  /** The draw.io webapp folder to serve, when it holds an index.html. */
  const drawioRoot = config.drawioDir && existsSync(join(config.drawioDir, 'index.html')) ? config.drawioDir : null

  /** The caller for a bearer token: a browser clipper token, or the desktop app's local token. */
  const userByToken = async (token: string): Promise<User | null> => {
    if (!token) return null
    if (token.startsWith('clp_')) return store.userByClipperToken(token)
    return token === localToken ? localUser : null
  }

  const access = agentAccess(store)

  const collab = new Collab(store, async (token, documentId) => {
    // Agents never join collaboration: their bridge reads and suggests through /api/agent,
    // so a bridge from before that change fails loudly instead of losing its edits.
    if (token.startsWith('agt_') || token.startsWith('agr_')) return null
    const user = await userByToken(token)
    const doc = await store.liveKind(documentId)
    // A library clip opens read-only: it is a saved copy of a page, never edited.
    return user && doc && doc.user_id === user.id ? { user, readOnly: doc.kind === 'clip' } : null
  })

  /** A saved key, sealed again when it was stored before a keychain became available. */
  const readKey = async (userId: string, keyName: string): Promise<string | null> => {
    const stored = await store.getSetting(userId, `key:${keyName}`)
    if (!stored) return null
    let plain: string
    try {
      plain = unseal(stored)
    } catch {
      // An unreadable saved key is treated as absent.
      return null
    }
    const s = config.secrets
    if (s?.secure?.() && s.sealedSecurely && !s.sealedSecurely(stored)) await store.replaceSettingSecurely(userId, `key:${keyName}`, seal(plain))
    return plain
  }

  const keysFor = async (userId: string): Promise<ModelScope> => {
    const saved = new Map<string, string>()
    const custom = parseStoredProviders(await store.getSetting(userId, 'custom-providers'))
    for (const keyName of [...providerKeyNames().map((p) => p.keyName), ...custom.map((p) => customKeyName(p.id))]) {
      const plain = await readKey(userId, keyName)
      if (plain) saved.set(keyName, plain)
    }
    const disabledProviders = new Set(parseStored(await store.getSetting(userId, 'disabled-providers'), [] as string[], (v) => parseIdList(v, '')))
    const disabledModels = new Set(parseStored(await store.getSetting(userId, 'disabled-models'), [] as string[], (v) => parseIdList(v, '')))
    const extra = parseStored(await store.getSetting(userId, 'extra-models'), {}, parseExtraModels)
    const prices = parseStored(await store.getSetting(userId, 'model-prices'), {}, parsePrices)
    const caps = parseStored(await store.getSetting(userId, 'model-caps'), {}, parseModelCaps)
    return { key: (name) => saved.get(name) ?? null, custom, disabledProviders, disabledModels, extra, prices, caps }
  }
  const imageFetch: typeof fetch = config.imageFetch ?? fetch
  /** The saved choice of every role. The text role is the existing `model` setting. */
  const savedRoles = async (userId: string): Promise<SavedRoles> => {
    const out: SavedRoles = {}
    for (const { key } of ROLES) out[key] = (await store.getSetting(userId, roleSetting(key))) ?? ''
    return out
  }
  /** The model a role resolves to for a user now, or null when none is offered. */
  const resolveRole = async (userId: string, role: Role): Promise<string | null> =>
    (await roleState(role, await keysFor(userId), await savedRoles(userId), imageFetch)).effective
  const defaultModelFor = async (userId: string, models?: readonly ModelInfo[]): Promise<string | undefined> => {
    const available = models ?? listModels(await keysFor(userId))
    const saved = await store.getSetting(userId, 'model')
    return available.find((m) => m.id === saved)?.id ?? available[0]?.id
  }
  const agent = new AgentRuntime(
    store,
    collab,
    keysFor,
    (req) => media.generateImageAsset(req.userId, req.documentId, req.prompt, req.size as ImageSize | undefined).then((r) => ({ url: r.url, modelId: r.modelId })),
    // The src came from the document the run is editing, so no ownership check is needed here.
    async (req) => {
      const visionId = await resolveRole(req.userId, 'vision')
      if (!visionId) return null
      const a = await readAsset(req.src)
      const image = a ? await wordSafeImage(a) : null
      if (!image) return null
      // The run's own model is the vision model: it gets the picture itself.
      if (req.modelId === visionId) return { image }
      // Any other model (it may not take images at all) gets a description written by the vision model.
      const keys = await keysFor(req.userId)
      try {
        const r = await generateText({
          model: resolveModel(visionId, keys),
          messages: [{
            role: 'user',
            content: [
              { type: 'file', data: image.data, mediaType: image.mime },
              { type: 'text', text: 'Describe this image for a writer who cannot see it: what it shows, its layout, any text in it (verbatim), and the data of any chart or table. Be factual and complete; 3–8 sentences. Write in the language of any text in the image, else Chinese.' },
            ],
          }],
          // Reasoning models think before they answer: the budget covers both.
          maxOutputTokens: 4000,
          abortSignal: AbortSignal.timeout(90_000),
        })
        if (r.usage) await store.addUsage(req.userId, visionId, r.usage.inputTokens ?? 0, r.usage.outputTokens ?? 0).catch(() => {})
        return { description: r.text.trim() }
      } catch (err) {
        throw new Error(`识图模型无法处理图片：${err instanceof Error ? err.message : '识别失败'}`)
      }
    },
  )
  const adapters = new Adapters(join(config.dataDir, 'adapters'), config.nodeCommand ?? { command: process.execPath }, config.adapterFetch)
  const external = new ExternalAgents(collab, join(config.dataDir, 'agent-workspace'), adapters)
  const bridge = new BridgeSessions(collab)

  const app = new Hono<Env>()
  let port = config.port

  // Only requests addressed to this loopback service are served.
  app.use('*', async (c, next) => {
    const host = c.req.header('host') ?? ''
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return c.text('forbidden', 403)
    await next()
  })

  const isExtensionOrigin = (o: string): boolean => /^(chrome-extension|moz-extension|safari-web-extension):\/\//i.test(o)
  const isUntrustedWebOrigin = (c: Context<Env>): boolean => {
    const origin = c.req.header('origin')
    if (!origin || isExtensionOrigin(origin)) return false
    try {
      const u = new URL(origin)
      return (u.protocol === 'http:' || u.protocol === 'https:') && u.host !== (c.req.header('host') ?? '')
    } catch {
      return true
    }
  }
  app.use('*', async (c, next) => {
    const origin = c.req.header('origin') ?? ''
    if (isExtensionOrigin(origin)) {
      c.header('Access-Control-Allow-Origin', origin)
      c.header('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS')
      c.header('Access-Control-Allow-Headers', 'authorization, content-type, x-file-name')
      c.header('Vary', 'Origin')
      if (c.req.method === 'OPTIONS') return c.body(null, 204)
    } else if (isUntrustedWebOrigin(c)) {
      return c.text('forbidden', 403)
    }
    await next()
  })

  app.get('/api/config', (c) => {
    const fallback = drawioRoot ? `${new URL(c.req.url).origin}/drawio` : 'https://embed.diagrams.net'
    return c.json({ drawioUrl: config.drawioUrl || fallback })
  })

  const files = new AssetFiles(config.assetDir ?? join(config.dataDir, 'assets'))
  /** Mermaid SVG per source, from the editor and from earlier exports, so GET exports can draw diagrams. */
  const renderCache = new RenderCache(join(config.dataDir, 'renders'))
  const maxVideoBytes = config.maxVideoBytes ?? 1024 * 1024 * 1024
  const uploads = new ResumableUploads(join(config.dataDir, 'uploads'))
  await uploads.init()
  uploads.startSweep()
  const graceDays = config.assetGraceDays
  const defaultGraceMs = (graceDays !== undefined && Number.isFinite(graceDays) && graceDays >= 0 ? graceDays : 7) * 86400_000
  // Open documents may hold edits not yet written to the database; the collector reads them too.
  // A purged document can linger in memory until its last connection closes: only count documents that still exist
  // (trashed ones do, and keep their files).
  const liveDocs = async (): Promise<Uint8Array[]> => {
    const out: Uint8Array[] = []
    for (const [name, d] of collab.hocuspocus.documents) if (await store.getDocAny(name)) out.push(Y.encodeStateAsUpdate(d))
    return out
  }
  const gcAssets = (opts: { graceMs?: number; now?: number } = {}) => collectAssets(store, files, { graceMs: opts.graceMs ?? defaultGraceMs, now: opts.now, live: liveDocs })

  /** Removes a document for good: its rows, its render cache, and the files only it used. */
  const purgeDoc = async (id: string): Promise<void> => {
    collab.hocuspocus.closeConnections(id)
    // Files this document owns, or links to (a copied image), may become unreferenced. The collector keeps any
    // file another document still names, so only the unused ones go.
    const linked = [...referencedAssetIds(await store.docBytes(id))]
    const assetIds = await store.deleteDoc(id)
    await renderCache.forDoc(id).clear()
    await collectAssets(store, files, { graceMs: 0, onlyIds: [...new Set([...assetIds, ...linked])], live: liveDocs }).catch((err) => console.error('[assets-gc] after purge failed', err))
  }
  const trashDays = trashDaysFromEnv(process.env.AIW_TRASH_DAYS)
  /** Purges the documents that have been in the trash longer than `trashDays`. */
  const purgeTrash = async (opts: { now?: number } = {}): Promise<string[]> => {
    const ids = await store.trashedBefore((opts.now ?? Date.now()) - trashDays * 86400_000)
    for (const id of ids) await purgeDoc(id).catch((err) => console.error('[trash] purge failed', id, err))
    return ids
  }

  /** Thins out old system versions of every document and merges the streamed text of AI runs older than a day. */
  const applyRetention = async (opts: { now?: number } = {}): Promise<{ versions: number; events: number }> => {
    const now = opts.now ?? Date.now()
    let versions = 0
    for (const id of await store.documentsWithVersions()) versions += await store.pruneVersions(id, now)
    const events = await store.compactRunEvents(now - 24 * 3600_000)
    console.log(`[retention] removed ${versions} versions, merged ${events} AI events`)
    return { versions, events }
  }

  /** Bytes of an uploaded file named by its `/files/<id>` path, for server-side use (export, AI). */
  const readAsset = async (src: string): Promise<{ mime: string; data: Uint8Array } | null> => {
    const m = /^\/files\/([\w-]+)$/.exec(src)
    if (!m) return null
    const id = m[1]!
    const meta = await store.getAssetMeta(id)
    if (!meta) return null
    const data = meta.storage === 'db' ? await store.getAssetData(id) : await files.readBytes(id)
    return data ? { mime: meta.mime, data } : null
  }

  // Uploaded files. The id is unguessable; that is the access control. Files on disk stream, with Range support.
  // PDF attachments are previewed as page images: browsers' PDF viewers do not run in a sandboxed frame,
  // and serving the PDF unsandboxed would run its content under this origin.
  const pdfBytes = async (id: string): Promise<Uint8Array | null> => {
    const meta = /^[\w-]+$/.test(id) ? await store.getAssetMeta(id) : null
    if (!meta || meta.mime !== 'application/pdf') return null
    return (await readAsset(`/files/${id}`))?.data ?? null
  }
  app.get('/files/:id/pages', async (c) => {
    const data = await pdfBytes(c.req.param('id'))
    if (!data) return c.json({ error: 'not found' }, 404)
    try {
      return c.json({ pages: await pdfPageCount(data) }, 200, { 'cache-control': 'private, max-age=31536000, immutable' })
    } catch {
      return c.json({ error: '无法读取这个 PDF' }, 422)
    }
  })
  app.get('/files/:id/pages/:n', async (c) => {
    const id = c.req.param('id')
    const n = Number(c.req.param('n'))
    if (!Number.isInteger(n) || n < 1 || n > 500) return c.text('not found', 404)
    const headers = { 'content-type': 'image/png', 'x-content-type-options': 'nosniff', 'cache-control': 'private, max-age=31536000, immutable' }
    const cached = /^[\w-]+$/.test(id) ? files.derivedPath(id, `page-${n}.png`) : null
    if (cached && existsSync(cached)) return c.body(readFileSync(cached) as unknown as ArrayBuffer, 200, headers)
    const data = await pdfBytes(id)
    if (!data || !cached) return c.text('not found', 404)
    const page = await renderPdfPage(data, n).catch(() => null)
    if (!page) return c.text('not found', 404)
    mkdirSync(dirname(cached), { recursive: true })
    writeFileSync(cached, page.png)
    return c.body(page.png as unknown as ArrayBuffer, 200, headers)
  })

  app.on(['GET', 'HEAD'], '/files/:id', async (c) => {
    const id = c.req.param('id')
    const meta = /^[\w-]+$/.test(id) ? await store.getAssetMeta(id) : null
    if (!meta) return c.text('not found', 404)
    const headers = new Headers({
      'content-type': meta.mime === 'text/vtt' ? 'text/vtt; charset=utf-8' : meta.mime,
      'x-content-type-options': 'nosniff',
      'cache-control': 'private, max-age=31536000, immutable',
    })
    const kind = fileKind(meta.mime)
    // Only images and videos are shown as they are. Anything else (SVG, attachments, subtitles) is served sandboxed.
    if (meta.mime === 'image/svg+xml') headers.set('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox")
    else if (kind !== 'image' && kind !== 'video') headers.set('content-security-policy', "sandbox; default-src 'none'")
    // Attachments download under their name; a PDF is previewed as page images.
    if (kind === 'file' && meta.mime !== 'application/pdf') headers.set('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(meta.name || id)}`)
    const head = c.req.method === 'HEAD'
    if (meta.storage === 'db') {
      const data = await store.getAssetData(id)
      if (!data) return c.text('not found', 404)
      headers.set('content-length', String(data.byteLength))
      return new Response(head ? null : (data as unknown as ArrayBuffer), { headers })
    }
    headers.set('accept-ranges', 'bytes')
    const range = parseRange(c.req.header('range'), meta.size)
    if (range === 'unsatisfiable') {
      headers.set('content-range', `bytes */${meta.size}`)
      return new Response(null, { status: 416, headers })
    }
    const span = range ?? { start: 0, end: meta.size - 1 }
    headers.set('content-length', String(meta.size === 0 ? 0 : span.end - span.start + 1))
    if (range) headers.set('content-range', `bytes ${span.start}-${span.end}/${meta.size}`)
    const status = range ? 206 : 200
    if (head || meta.size === 0) return new Response(null, { status, headers })
    return new Response(files.stream(id, range), { status, headers })
  })

  const api = new Hono<Env>()
  api.use('*', async (c, next) => {
    const header = c.req.header('authorization') ?? ''
    const token = header.startsWith('Bearer ') ? header.slice(7) : ''
    const user = await userByToken(token)
    if (!user) return c.json({ error: 'unauthorized' }, 401)
    c.set('user', user)
    c.set('token', token)
    await next()
  })

  /** The live document, if the caller owns it; null otherwise (the caller gets not found). */
  const docFor = async (c: Context<Env>, id: string) => {
    const doc = await store.getDoc(id)
    if (!doc || doc.user_id !== c.get('user').id) return null
    const access: Access = 'owner'
    return { doc, access }
  }
  const notFound = (c: Context<Env>) => c.json({ error: 'not found' }, 404)
  /** The folder, if the caller owns it; null otherwise. */
  const folderFor = async (c: Context<Env>, id: string): Promise<{ folder: FolderRow; access: Access } | null> => {
    const folder = await store.getFolder(id)
    if (!folder || folder.user_id !== c.get('user').id) return null
    return { folder, access: 'owner' }
  }
  /**
   * Validates and stores one uploaded file under `id`. Shared by every upload path: a new id for browser uploads,
   * or an id the client already chose (see PUT /docs/:id/assets/:assetId).
   */
  const storeUpload = async (
    userId: string,
    documentId: string,
    id: string,
    mime: string,
    name: string | null,
    body: ReadableStream<Uint8Array> | null,
    declared?: number,
    dedup = false,
  ): Promise<{ ok: true; id: string; size: number } | { ok: false; status: 400 | 413 | 415; error: string }> => {
    const kind = fileKind(mime)
    if (!kind) return { ok: false, status: 415, error: '不支持的文件类型' }
    const limit = limitOfKind(kind, maxVideoBytes)
    const tooLarge = { ok: false as const, status: 413 as const, error: `${KIND_LABEL[kind]}超过 ${sizeLabel(limit)}` }
    if (declared !== undefined && declared > limit) return tooLarge
    if (!body) return { ok: false, status: 400, error: '没有收到文件' }
    let written: { size: number; sha256: string }
    try {
      written = await files.writeStream(id, body, limit)
    } catch (err) {
      if (err instanceof TooLargeError) return tooLarge
      throw err
    }
    const { size, sha256 } = written
    if (size === 0) {
      await files.remove(id)
      return { ok: false, status: 400, error: '没有收到文件' }
    }
    if (dedup) {
      // The same bytes already stored for this user: keep one copy and point the new link at it.
      const existing = await store.findAssetByHash(userId, sha256)
      if (existing && existing.id !== id) {
        const meta = await store.getAssetMeta(existing.id)
        if (meta && meta.storage === 'fs' && meta.mime === mime && (await files.stat(existing.id))) {
          await files.remove(id)
          await store.touchAsset(existing.id)
          return { ok: true, id: existing.id, size: meta.size }
        }
      }
    }
    await store.addAssetRecord(documentId, { id, mime, size, name, sha256 })
    return { ok: true, id, size }
  }
  const routeDeps: RouteDeps = {
    store, agent, collab, external, files, renderCache, imageFetch, maxVideoBytes,
    docFor, folderFor, notFound, purgeDoc, storeUpload, readAsset, seal, keysFor, savedRoles, resolveRole, defaultModelFor,
    keysEncrypted: () => !!config.secrets && (config.secrets.secure?.() ?? true),
  }

  api.get('/me', (c) => c.json({ user: c.get('user') }))

  registerClipperRoutes(app, api, routeDeps, { localUser, onPairRequest: config.onPairRequest, isUntrustedWebOrigin })

  const connectionFile = join(config.dataDir, 'mcp-connection.json')
  registerAgentRoutes(app, api, routeDeps, { access, adapters, bridge, localToken, connectionFile, port: () => port, config })

  // --- documents
  api.get('/docs', async (c) => c.json(await store.listDocs(c.get('user').id)))
  api.post('/docs', async (c) => {
    const body = (await c.req.json<{ title?: unknown; empty?: boolean; folderId?: string } | null>().catch(() => null)) ?? {}
    if (body.title !== undefined && typeof body.title !== 'string') return c.json({ error: '文档标题必须是字符串' }, 400)
    const folder = body.folderId ? await folderFor(c, body.folderId) : null
    if (body.folderId && !folder) return notFound(c)
    // `empty`: no initial paragraph.
    const state = Y.encodeStateAsUpdate(body.empty ? new Y.Doc() : docFromBlocks([]))
    const doc = await store.createDoc(c.get('user').id, body.title?.trim() || '未命名文档', state)
    if (folder) await store.setDocFolder(doc.id, folder.folder.id)
    return c.json(folder ? { ...doc, folder_id: folder.folder.id } : doc)
  })
  api.get('/docs/:id', async (c) => {
    const d = await docFor(c, c.req.param('id'))
    return d ? c.json({ ...d.doc, access: d.access }) : notFound(c)
  })
  api.patch('/docs/:id', async (c) => {
    const d = await docFor(c, c.req.param('id'))
    if (!d) return notFound(c)
    const body = await c.req.json<{ title?: unknown }>().catch(() => null)
    if (!body || typeof body !== 'object') return c.json({ error: 'bad request' }, 400)
    if (body.title !== undefined && typeof body.title !== 'string') return c.json({ error: '文档标题必须是字符串' }, 400)
    await store.renameDoc(d.doc.id, body.title?.trim() || '未命名文档')
    return c.json({ ok: true })
  })
  // Delete moves a document to the trash. It is hidden everywhere until restored or purged (or auto-purged).
  api.delete('/docs/:id', async (c) => {
    const d = await docFor(c, c.req.param('id'))
    if (!d) return notFound(c)
    await store.trashDoc(d.doc.id)
    // A run still editing it would keep writing into a document nobody can see.
    const running = agent.activeRun(d.doc.id)
    if (running) agent.cancel(running)
    collab.hocuspocus.closeConnections(d.doc.id)
    return c.json({ ok: true })
  })

  // --- storage
  api.get('/storage', async (c) => c.json(await store.storageInfo()))
  let compacting: Promise<void> | null = null
  api.post('/storage/compact', async (c) => {
    if (!compacting) {
      // Documents still in memory are written first, so the rewrite includes them.
      collab.hocuspocus.flushPendingStores()
      compacting = new Promise<void>((r) => setTimeout(r, 50)).then(() => store.compact()).finally(() => { compacting = null })
    }
    await compacting
    return c.json(await store.storageInfo())
  })

  registerTrashRoutes(api, routeDeps)
  registerSearchRoutes(api, routeDeps)

  registerRunRoutes(api, routeDeps)

  registerFolderRoutes(api, routeDeps)

  registerUploadRoutes(api, routeDeps, { uploads, unfurlFetch: config.unfurlFetch, unfurlLookup: config.unfurlLookup })
  registerVersionRoutes(api, routeDeps)
  registerTransferRoutes(api, routeDeps)
  registerModelRoutes(api, routeDeps)
  registerResourceRoutes(api, routeDeps)

  const media = registerMediaRoutes(api, routeDeps, config.transcribe)

  app.route('/api', api)

  // --- draw.io, self-hosted: a webapp folder served under /drawio/ (before the SPA catch-all below)
  if (drawioRoot) {
    app.use('/drawio/*', async (c, next) => {
      await next()
      c.res.headers.set('x-content-type-options', 'nosniff')
    })
    app.use(
      '/drawio/*',
      serveStatic({
        root: drawioRoot,
        rewriteRequestPath: (p) => {
          const rest = p.slice('/drawio'.length)
          return rest === '' || rest === '/' ? '/index.html' : rest
        },
      }),
    )
  }

  // --- the web app
  if (config.staticDir && existsSync(config.staticDir)) {
    const root = config.staticDir
    app.use('/assets/*', serveStatic({ root }))
    app.use('/favicon.svg', serveStatic({ root }))
    const index = (): string => readFileSync(join(root, 'index.html'), 'utf8')
    // Unknown /api and /drawio paths are not pages.
    app.get('*', (c) => {
      const p = c.req.path
      if (p.startsWith('/api/') || p === '/drawio' || p.startsWith('/drawio/')) return c.json({ error: 'not found' }, 404)
      c.header('content-security-policy', appCsp(port, config.drawioUrl))
      return c.html(index())
    })
  }

  const wss = new WebSocketServer({ noServer: true })
  const http = await new Promise<HttpServer>((resolve) => {
    const s = serve({ fetch: app.fetch, hostname: config.host ?? '127.0.0.1', port: config.port }, (info) => {
      port = info.port
      resolve(s as HttpServer)
    })
  })
  // Where agents' MCP bridges find this server; the port can differ between launches.
  try {
    mkdirSync(config.dataDir, { recursive: true })
    writeFileSync(connectionFile + '.tmp', JSON.stringify({ url: `http://127.0.0.1:${port}` }))
    renameSync(connectionFile + '.tmp', connectionFile)
  } catch (err) {
    console.error('writing the MCP connection file failed', err)
  }
  http.on('upgrade', (req: IncomingMessage, socket, head) => {
    const host = req.headers.host ?? ''
    const url = new URL(req.url ?? '/', `http://${host || 'localhost'}`)
    const hostOk = host === `127.0.0.1:${port}` || host === `localhost:${port}`
    if (url.pathname !== '/collab' || !hostOk) {
      socket.destroy()
      return
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const headers = new Headers()
      for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers.set(k, v)
      // Hocuspocus is transport-agnostic: hand it the socket and forward frames.
      const client = collab.hocuspocus.handleConnection(ws, new Request(url, { headers }))
      ws.on('message', (data: Buffer) => client.handleMessage(new Uint8Array(data)))
      ws.on('close', (code: number, reason: Buffer) =>
        client.handleClose({ code, reason: reason.toString() } as unknown as CloseEvent),
      )
    })
  })

  // Unreferenced uploads are collected a few minutes after start, then daily. Tests turn this off (assetGc: false).
  const gcTimers: { first?: ReturnType<typeof setTimeout>; daily?: ReturnType<typeof setInterval> } = {}
  if (config.assetGc !== false) {
    // Trash is purged first, so the files of the purged documents are collected in the same run.
    const sweep = (): void => {
      purgeTrash()
        .catch((err) => console.error('[trash] auto-purge failed', err))
        .then(() => applyRetention())
        .catch((err) => console.error('[retention] failed', err))
        .then(() => gcAssets())
        .catch((err) => console.error('[assets-gc] failed', err))
    }
    gcTimers.first = setTimeout(sweep, 5 * 60_000)
    gcTimers.first.unref()
    gcTimers.daily = setInterval(sweep, 86400_000)
    gcTimers.daily.unref()
  }

  const backup = config.backup === false ? null : {
    dir: config.backup?.dir ?? join(config.dataDir, 'backups'),
    everyMs: (config.backup?.everyHours ?? 24) * 3600_000,
    keep: config.backup?.keep ?? 7,
  }
  let backingUp: Promise<string | null> | null = null
  const backupNow = (): Promise<string | null> => {
    if (!backup) return Promise.resolve(null)
    backingUp ??= backupDatabase(sql, backup)
      .then((file) => {
        if (file) console.log(`[backup] wrote ${file}`)
        return file
      })
      .finally(() => { backingUp = null })
    return backingUp
  }
  const backupTimers: { first?: ReturnType<typeof setTimeout>; hourly?: ReturnType<typeof setInterval> } = {}
  if (backup) {
    const check = (): void => {
      if (backupDue(backup.dir, backup.everyMs)) void backupNow().catch((err) => console.error('[backup] failed', err))
    }
    backupTimers.first = setTimeout(check, 10 * 60_000)
    backupTimers.first.unref()
    backupTimers.hourly = setInterval(check, 3600_000)
    backupTimers.hourly.unref()
  }

  return {
    port,
    token: localToken,
    gcAssets,
    purgeTrash,
    applyRetention,
    backupNow,
    appendBlocks: (docId, raw, opts = {}) => collab.withDoc(docId, (doc) => {
      const list = sanitizeBlocks(raw)
      const start = yBlocks(doc).length
      const changeId = opts.asSuggestion ? newChangeId() : null
      doc.transact(() => list.forEach((b, i) => changeId
        ? trackedInsertBlock(doc, start + i, newBlockId(), '', { author: 'test' }, { changeId, type: b.type, attrs: b.attrs, delta: b.delta })
        : insertBlock(doc, start + i, newBlockId(), '', b.type, b.attrs, b.delta)))
    }),
    close: async () => {
      if (gcTimers.first) clearTimeout(gcTimers.first)
      if (gcTimers.daily) clearInterval(gcTimers.daily)
      if (backupTimers.first) clearTimeout(backupTimers.first)
      if (backupTimers.hourly) clearInterval(backupTimers.hourly)
      await backingUp?.catch(() => {})
      await uploads.close()
      external.stopAll()
      await bridge.drop()
      collab.hocuspocus.flushPendingStores()
      await new Promise((r) => setTimeout(r, 50))
      // Open sockets (desktop windows, agents) would keep the server from closing.
      for (const client of wss.clients) client.terminate()
      wss.close()
      const closed = new Promise<void>((r) => http.close(() => r()))
      http.closeAllConnections?.()
      await closed
      // Sessions shorter than the first check still leave a copy behind.
      if (backup && backupDue(backup.dir, backup.everyMs)) await backupNow().catch((err) => console.error('[backup] failed', err))
      await store.close()
    },
  }
}
