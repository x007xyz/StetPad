
import { lookup as dnsLookup } from 'node:dns/promises'
import { createReadStream } from 'node:fs'
import { Readable } from 'node:stream'
import { newAssetId } from '../assets'
import { IMAGE_EXT } from '../images'
import { pinnedFetch, unfurl, UnfurlError, type UnfurlDeps } from '../unfurl'
import { type ResumableUploads, UploadGone, type UploadRecord } from '../uploads'
import type { Api, RouteDeps } from './context'
import { baseType, fileName, kindLabel, sizeLabel, uploadLimitOf } from '../upload-types'

export interface UploadRouteDeps {
  uploads: ResumableUploads
  /** fetch and DNS lookup for link cards; stubbed in tests. */
  unfurlFetch?: typeof fetch
  unfurlLookup?: UnfurlDeps['lookup']
}

export function registerUploadRoutes(
  api: Api,
  { maxVideoBytes, docFor, notFound, storeUpload }: RouteDeps,
  { uploads, unfurlFetch = pinnedFetch, unfurlLookup = (host) => dnsLookup(host, { all: true }) }: UploadRouteDeps,
): void {
  // --- images and videos. multipart/form-data with a `file` field, or the raw body with the type in Content-Type.
  api.post('/docs/:id/assets', async (c) => {
    const d = await docFor(c, c.req.param('id'))
    if (!d) return notFound(c)
    const contentType = baseType(c.req.header('content-type') ?? '')
    let mime = contentType
    let name: string | null = null
    let body: ReadableStream<Uint8Array> | null = null
    let declared: number | undefined
    if (contentType === 'multipart/form-data') {
      const file = (await c.req.formData()).get('file')
      if (!(file instanceof File)) return c.json({ error: '没有收到文件' }, 400)
      mime = baseType(file.type)
      name = fileName(file.name)
      body = file.stream()
    } else {
      name = fileName(c.req.header('x-file-name'))
      body = c.req.raw.body
      const len = c.req.header('content-length')
      declared = len === undefined ? undefined : Number(len)
    }
    const r = await storeUpload(c.get('user').id, d.doc.id, newAssetId(), mime, name, body, declared, true)
    if (!r.ok) return c.json({ error: r.error }, r.status)
    return c.json({ url: `/files/${r.id}`, id: r.id, mime, size: r.size, name })
  })

  // --- resumable uploads for large files. Create, then send the file in chunks with Content-Range; the last
  // chunk stores the file as an asset. A dropped connection resumes at the offset GET reports.
  const MAX_CHUNK_BYTES = 16 * 1024 * 1024
  api.post('/docs/:id/uploads', async (c) => {
    const d = await docFor(c, c.req.param('id'))
    if (!d) return notFound(c)
    const body = await c.req.json<{ name?: unknown; mime?: unknown; size?: unknown }>().catch(() => null)
    const mime = typeof body?.mime === 'string' ? baseType(body.mime) : ''
    const limit = uploadLimitOf(mime, maxVideoBytes)
    if (limit === null) return c.json({ error: '不支持的文件类型' }, 415)
    const size = typeof body?.size === 'number' ? body.size : NaN
    if (!Number.isSafeInteger(size) || size <= 0) return c.json({ error: '没有收到文件' }, 400)
    if (size > limit) return c.json({ error: `${kindLabel(mime)}超过 ${sizeLabel(limit)}` }, 413)
    const name = typeof body?.name === 'string' ? body.name.slice(0, 255) || null : null
    const r = await uploads.create({ docId: d.doc.id, userId: c.get('user').id, mime, name, size })
    return c.json({ uploadId: r.id, offset: 0 })
  })

  type ChunkStep =
    | { kind: 'more'; offset: number }
    | { kind: 'done'; url: string; id: string; mime: string; size: number; name: string | null }
    | { kind: 'failed'; status: 400 | 413 | 415; error: string }

  api.put('/uploads/:uploadId', async (c) => {
    const user = c.get('user')
    const id = c.req.param('uploadId')
    const record = uploads.get(id, user.id)
    if (!record) return notFound(c)
    const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(c.req.header('content-range') ?? '')
    if (!m) return c.json({ error: '分片的 Content-Range 不正确' }, 400)
    const start = Number(m[1])
    const end = Number(m[2])
    if (Number(m[3]) !== record.size || end < start || end >= record.size) return c.json({ error: '分片范围不正确' }, 400)
    const declared = Number(c.req.header('content-length') ?? NaN)
    if (Number.isFinite(declared) && declared > MAX_CHUNK_BYTES) return c.json({ error: '分片超过 16MB' }, 413)
    const bytes = new Uint8Array(await c.req.arrayBuffer())
    if (bytes.byteLength > MAX_CHUNK_BYTES) return c.json({ error: '分片超过 16MB' }, 413)
    if (bytes.byteLength !== end - start + 1) return c.json({ error: '分片长度与 Content-Range 不符' }, 400)
    try {
      const step = await uploads.append<ChunkStep>(record.id, start, bytes, async (r: UploadRecord): Promise<ChunkStep> => {
        if (r.offset < r.size) return { kind: 'more', offset: r.offset }
        if (!r.result) {
          const body = Readable.toWeb(createReadStream(uploads.path(r.id))) as unknown as ReadableStream<Uint8Array>
          const stored = await storeUpload(user.id, r.docId, newAssetId(), r.mime, r.name, body, r.size, true)
          if (!stored.ok) return { kind: 'failed', status: stored.status, error: stored.error }
          r.result = { url: `/files/${stored.id}`, id: stored.id, mime: r.mime, size: stored.size, name: r.name }
          await uploads.dropFile(r.id)
        }
        return { kind: 'done', ...r.result }
      })
      if (!step.ok) {
        // A chunk sent twice, or out of order: the client continues from the offset named here.
        const now = uploads.get(id, user.id)
        return c.json({ error: '分片位置不正确', offset: step.offset, ...(now?.result ? { url: now.result.url } : {}) }, 409)
      }
      const done = step.value
      if (done.kind === 'more') return c.json({ done: false, offset: done.offset })
      if (done.kind === 'failed') return c.json({ error: done.error }, done.status)
      return c.json({ done: true, url: done.url, id: done.id, mime: done.mime, size: done.size, name: done.name })
    } catch (err) {
      if (err instanceof UploadGone) return notFound(c)
      throw err
    }
  })

  api.get('/uploads/:uploadId', (c) => {
    const r = uploads.get(c.req.param('uploadId'), c.get('user').id)
    if (!r) return notFound(c)
    return c.json({ offset: r.offset, size: r.size, ...(r.result ? { url: r.result.url } : {}) })
  })

  // --- link cards: the title, description and picture of a web page. Private and loopback addresses are refused.
  api.post('/docs/:id/unfurl', async (c) => {
    const d = await docFor(c, c.req.param('id'))
    if (!d) return notFound(c)
    const body = await c.req.json<{ url?: unknown }>().catch(() => ({} as { url?: unknown }))
    try {
      const preview = await unfurl(typeof body.url === 'string' ? body.url.trim() : '', {
        fetch: unfurlFetch,
        lookup: unfurlLookup,
        storeImage: async (bytes, mime) => {
          const r = await storeUpload(c.get('user').id, d.doc.id, newAssetId(), mime, `og-image.${IMAGE_EXT[mime] ?? 'bin'}`, new Blob([bytes as BlobPart]).stream(), bytes.byteLength, true)
          return r.ok ? `/files/${r.id}` : ''
        },
      })
      return c.json(preview)
    } catch (err) {
      if (err instanceof UnfurlError) return c.json({ error: err.message }, 422)
      throw err
    }
  })
}
