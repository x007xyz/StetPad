
import { MAX_IMPORT_BLOCKS } from '@stetpad/clip'
import { blocks as yBlocks, insertBlock, newBlockId, newChangeId, projectBlocks, trackedInsertBlock } from '@stetpad/crdt'
import { createHash } from 'node:crypto'
import * as Y from 'yjs'
import { newAssetId, TooLargeError } from '../assets'
import { blocksToDocx, blocksToHtml, blocksToMarkdown, docFromBlocks, fileToBlocks, type Block, type SkippedPageReason } from '../content'
import type { DocRow } from '../db'
import { generateText } from 'ai'
import { resolveModel } from '../models'
import { diagramSource, parseRaster, prepareRenders, sanitizeSvg, wordSafeImage } from '../render'
import { packageInfo, packageStream, PACKAGE_MAX_BYTES, PackageError, preparePackage, receivePackage, type PackageContext } from '../package'
import type { Api, Ctx, RouteDeps } from './context'
import { sanitizeBlocks } from '../sanitize-blocks'
import { baseType, FILE_SRC, fileKind, IMAGE_TYPES, limitOfKind } from '../upload-types'

/** Owner of assets uploaded while previewing an import, until the import creates the document. */
const importAssetOwner = (userId: string): string => `import:${userId}`

export function registerTransferRoutes(api: Api, { store, collab, files, renderCache, maxVideoBytes, docFor, folderFor, notFound, storeUpload, readAsset, keysFor, resolveRole }: RouteDeps): void {
  api.post('/import/preview', async (c) => {
    const form = await c.req.formData()
    const file = form.get('file')
    if (!(file instanceof File)) return c.json({ error: '没有收到文件' }, 400)
    try {
      const userId = c.get('user').id
      const keys = await keysFor(userId)
      const visionId = await resolveRole(userId, 'vision')
      const ocr = visionId
        ? async (png: Uint8Array): Promise<string> =>
            (await generateText({ model: resolveModel(visionId, keys), messages: [{ role: 'user', content: [{ type: 'file', data: png, mediaType: 'image/png' }, { type: 'text', text: 'Transcribe all text on this page exactly. Output Markdown: use #/##/### for headings, - for bullets, blank lines between paragraphs. Output only the transcription.' }] }] })).text
        : undefined
      let omittedPageCount = 0
      let skippedPages: number[] = []
      let skippedPageReason: SkippedPageReason | undefined
      const docxImages = new Map<string, { id: string; data: Buffer; mime: string; storedSrc?: string | null }>()
      const docxImageSrcs = new Map<string, string>()
      const blocks = await fileToBlocks(file.name, new Uint8Array(await file.arrayBuffer()), {
        ocr,
        onOmittedPages: (count) => { omittedPageCount = count },
        onSkippedPages: (pages, reason) => { skippedPages = pages; skippedPageReason = reason },
        docxImageSrc: (data, mime) => {
          const type = baseType(mime)
          const assetMime = type === 'image/jpg' ? 'image/jpeg' : type
          const key = `${assetMime}:${createHash('sha256').update(data).digest('hex')}`
          const existing = docxImageSrcs.get(key)
          if (existing) return existing
          const id = newAssetId()
          const src = `/files/${id}`
          docxImageSrcs.set(key, src)
          docxImages.set(src, { id, data, mime: assetMime })
          return src
        },
      })
      const preview: Block[] = []
      let droppedImages = 0
      for (const block of blocks) {
        if (preview.length === MAX_IMPORT_BLOCKS) break
        const asset = block.type === 'image' && typeof block.attrs.src === 'string' ? docxImages.get(block.attrs.src) : undefined
        if (asset) {
          if (asset.storedSrc === undefined) {
            const stored = await storeUpload(userId, importAssetOwner(userId), asset.id, asset.mime, null, new Blob([asset.data as BlobPart]).stream(), asset.data.byteLength, true)
            asset.storedSrc = stored.ok ? `/files/${stored.id}` : null
          }
          if (asset.storedSrc === null) {
            droppedImages++
            continue
          }
          block.attrs.src = asset.storedSrc
        }
        preview.push(block)
      }
      if (preview.length === 0) return c.json({ error: '没有解析出任何内容' }, 422)
      const omittedBlockCount = blocks.length - droppedImages - preview.length
      const heading = blocks.find((b) => b.type === 'heading')
      const title = (heading?.delta.map((d) => d.insert).join('') || file.name.replace(/\.[^.]+$/, '')).slice(0, 80)
      return c.json({
        title, blocks: preview,
        ...(omittedBlockCount > 0 ? { omittedBlockCount } : {}),
        ...(omittedPageCount > 0 ? { omittedPageCount } : {}),
        ...(skippedPages.length > 0 ? { skippedPages, skippedPageReason } : {}),
      })
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : '解析失败' }, 422)
    }
  })
  api.post('/import/create', async (c) => {
    const body = await c.req.json<{ title?: unknown; blocks?: Block[]; folderId?: unknown }>().catch(() => null)
    if (!body || typeof body !== 'object' || !Array.isArray(body.blocks)) return c.json({ error: 'bad request' }, 400)
    const { title, blocks, folderId } = body
    if (title !== undefined && typeof title !== 'string') return c.json({ error: '文档标题必须是字符串' }, 400)
    if (folderId !== undefined && folderId !== null && typeof folderId !== 'string') return c.json({ error: '文件夹 ID 必须是字符串或 null' }, 400)
    const omittedBlockCount = Math.max(0, blocks.length - MAX_IMPORT_BLOCKS)
    if (omittedBlockCount > 0 && !c.get('token').startsWith('clp_')) {
      return c.json({ error: `导入内容超过 ${MAX_IMPORT_BLOCKS} 个段落，请拆分后重试。` }, 413)
    }
    const folder = folderId ? await folderFor(c, folderId) : null
    if (folderId && !folder) return notFound(c)
    const user = c.get('user')
    const clean = sanitizeBlocks(blocks)
    const doc = await store.createDoc(user.id, title?.trim() || '导入的文档', Y.encodeStateAsUpdate(docFromBlocks(clean)))
    const assetIds = new Set(clean.flatMap((b) => b.type === 'image' && typeof b.attrs.src === 'string' && FILE_SRC.test(b.attrs.src)
      ? [b.attrs.src.slice('/files/'.length)] : []))
    for (const id of assetIds) await store.claimAsset(id, importAssetOwner(user.id), doc.id)
    if (folder) await store.setDocFolder(doc.id, folder.folder.id)
    await collab.snapshot(doc.id, 'import', user.email)
    return c.json({
      ...doc,
      ...(folder ? { folder_id: folder.folder.id } : {}),
      ...(omittedBlockCount > 0 ? { omittedBlockCount } : {}),
    })
  })
  api.post('/docs/:id/clip', async (c) => {
    const d = await docFor(c, c.req.param('id'))
    if (!d) return notFound(c)
    const body = await c.req.json<{ blocks?: unknown[]; asSuggestion?: boolean; author?: unknown; reason?: unknown }>().catch(() => ({} as { blocks?: unknown[]; asSuggestion?: boolean; author?: unknown; reason?: unknown }))
    if (body.author !== undefined && typeof body.author !== 'string') return c.json({ error: '作者必须是字符串' }, 400)
    if (body.reason !== undefined && typeof body.reason !== 'string') return c.json({ error: '原因必须是字符串' }, 400)
    if (!Array.isArray(body.blocks) || body.blocks.length === 0) return c.json({ error: '没有可写入的内容' }, 400)
    const clean = sanitizeBlocks(body.blocks)
    if (clean.length === 0) return c.json({ error: '没有可写入的内容' }, 400)
    const asSuggestion = body.asSuggestion !== false
    const author = (body.author?.trim() || '网页剪藏').slice(0, 40)
    const reason = (body.reason?.trim() || '来自浏览器网页剪藏').slice(0, 120)

    let changeId: string | null = null
    let insertedCount = 0
    await collab.withDoc(d.doc.id, (doc) => {
      const existing = projectBlocks(doc, 'physical')
      const onlyBlank = existing.length === 1 && existing[0]!.type === 'paragraph' && existing[0]!.text === ''
      const toInsert = !onlyBlank && existing.length > 0 && clean[0]?.type !== 'divider'
        ? [{ type: 'divider', attrs: {}, delta: [] } as Block, ...clean]
        : clean
      const start = yBlocks(doc).length
      if (asSuggestion) {
        changeId = newChangeId()
        doc.transact(() => {
          toInsert.forEach((b, i) => {
            trackedInsertBlock(doc, start + i, newBlockId(), '', { author, reason }, {
              changeId: changeId!,
              type: b.type,
              attrs: b.attrs,
              delta: b.delta,
            })
          })
        })
      } else {
        doc.transact(() => {
          if (onlyBlank) {
            const frag = yBlocks(doc)
            if (frag.length === 1) doc.getXmlFragment('content').delete(0, 1)
          }
          const baseIndex = yBlocks(doc).length
          toInsert.forEach((b, i) => {
            insertBlock(doc, baseIndex + i, newBlockId(), '', b.type, b.attrs, b.delta)
          })
        })
      }
      insertedCount = toInsert.length
    })
    if (!asSuggestion) await collab.snapshot(d.doc.id, 'import', c.get('user').email)
    return c.json({ ok: true, docId: d.doc.id, changeId, blockCount: insertedCount })
  })
  /** One export for GET (no browser renders) and POST (`clientSvgs`: the browser's mermaid SVGs). */
  const exportDoc = async (c: Ctx, doc: DocRow, format: string, view: 'revised' | 'original', clientSvgs?: Record<string, string>, rasters?: Record<string, { png: Uint8Array; width: number; height: number }>) => {
    const blocks = await collab.withDoc(doc.id, (y) => projectBlocks(y, view))
    if (format === 'md') return c.text(blocksToMarkdown(blocks))
    if (format === 'html') {
      const { svg } = await prepareRenders(blocks, clientSvgs, { png: false, cache: renderCache.forDoc(doc.id) })
      let dataUris: Map<string, Promise<string | null>> | undefined
      const embedded = await Promise.all(blocks.map(async (block) => {
        const key = block.type === 'image' ? 'src'
          : block.type === 'drawio' ? 'preview'
            : block.type === 'linkCard' ? 'image'
              : block.type === 'video' ? 'poster' : null
        if (!key) return block
        const src = String(block.attrs[key] ?? '')
        dataUris ??= new Map()
        let pending = dataUris.get(src)
        if (!pending) {
          pending = readAsset(src).then((asset) => asset && IMAGE_TYPES.has(asset.mime)
            ? `data:${asset.mime};base64,${Buffer.from(asset.data).toString('base64')}` : null)
          dataUris.set(src, pending)
        }
        const dataUri = await pending
        return dataUri ? { ...block, attrs: { ...block.attrs, [key]: dataUri } } : block
      }))
      return c.html(blocksToHtml(embedded, doc.title, { renders: svg }))
    }
    if (format === 'docx') {
      const { png } = await prepareRenders(blocks, clientSvgs, { png: true, rasters, cache: renderCache.forDoc(doc.id) })
      const loadAsset = async (src: string) => {
        const a = await readAsset(src)
        return a && wordSafeImage(a)
      }
      const bytes = await blocksToDocx(blocks, doc.title, { loadAsset, renders: png })
      return c.body(bytes as unknown as ArrayBuffer, 200, { 'content-type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' })
    }
    if (format === 'json') {
      // Document package: content plus every version, for backup and moving between installs.
      const versions = []
      for (const v of await store.listVersions(doc.id)) versions.push({ ...v, content: JSON.parse((await store.getVersion(v.id))!.content_json) })
      return c.json({ format: 'stetpad-package', version: 1, title: doc.title, blocks, versions })
    }
    return c.json({ error: 'unknown format' }, 400)
  }
  const RENDER_LIMIT_BYTES = 10 * 1024 * 1024
  const MAX_RENDER_SVG_BYTES = 2 * 1024 * 1024
  api.get('/docs/:id/export', async (c) => {
    const d = await docFor(c, c.req.param('id'))
    if (!d) return notFound(c)
    return exportDoc(c, d.doc, c.req.query('format') ?? 'md', c.req.query('view') === 'original' ? 'original' : 'revised')
  })
  api.post('/docs/:id/export', async (c) => {
    const d = await docFor(c, c.req.param('id'))
    if (!d) return notFound(c)
    if (Number(c.req.header('content-length') ?? 0) > RENDER_LIMIT_BYTES + 1024 * 1024) return c.json({ error: '内容过大' }, 413)
    const body = await c.req.json<{ format?: string; view?: string; renders?: unknown; rasters?: unknown }>().catch(() => ({}) as { format?: string; view?: string; renders?: unknown; rasters?: unknown })
    // At most 200 renders are used; more than 10 MB of SVG is refused.
    const renders: Record<string, string> = {}
    let total = 0
    if (body.renders && typeof body.renders === 'object') {
      for (const [id, svg] of Object.entries(body.renders as Record<string, unknown>).slice(0, 200)) {
        if (typeof svg !== 'string') continue
        total += svg.length
        if (total > RENDER_LIMIT_BYTES) return c.json({ error: '图表内容过大' }, 413)
        renders[id] = svg
      }
    }
    const rasters: Record<string, { png: Uint8Array; width: number; height: number }> = {}
    if (body.rasters && typeof body.rasters === 'object') {
      for (const [id, v] of Object.entries(body.rasters as Record<string, unknown>).slice(0, 200)) {
        const r = parseRaster(v)
        if (!r) continue
        total += r.png.length
        if (total > RENDER_LIMIT_BYTES) return c.json({ error: '图表内容过大' }, 413)
        rasters[id] = r
      }
    }
    return exportDoc(c, d.doc, body.format ?? 'md', body.view === 'original' ? 'original' : 'revised', renders, rasters)
  })
  // The mermaid diagrams of a view, so the browser can draw them for an export (it renders them, then POSTs the export).
  api.get('/docs/:id/export/diagrams', async (c) => {
    const d = await docFor(c, c.req.param('id'))
    if (!d) return notFound(c)
    const view = c.req.query('view') === 'original' ? 'original' : 'revised'
    const blocks = await collab.withDoc(d.doc.id, (y) => projectBlocks(y, view))
    const diagrams = blocks
      .filter((b) => b.type === 'codeBlock' && b.blockId && String(b.attrs.language ?? '') === 'mermaid')
      .slice(0, 200)
      .map((b) => ({ blockId: b.blockId as string, source: diagramSource(b) }))
    return c.json({ diagrams })
  })
  // The browser's SVG of a diagram the editor drew (light theme), so a later GET export can include it. Keyed by document and source.
  api.put('/docs/:id/renders', async (c) => {
    const d = await docFor(c, c.req.param('id'))
    if (!d) return notFound(c)
    if (Number(c.req.header('content-length') ?? 0) > MAX_RENDER_SVG_BYTES + 64 * 1024) return c.json({ error: '图表内容过大' }, 413)
    const body = await c.req.json<{ source?: unknown; svg?: unknown }>().catch(() => ({}) as { source?: unknown; svg?: unknown })
    if (typeof body.source !== 'string' || !body.source.trim() || body.source.length > 100_000) return c.json({ error: '缺少图表源码' }, 400)
    const svg = typeof body.svg === 'string' ? sanitizeSvg(body.svg) : null
    if (!svg) return c.json({ error: '不是有效的 SVG' }, 400)
    await renderCache.forDoc(d.doc.id).put(body.source, svg)
    return c.json({ ok: true })
  })

  // --- document packages: a zip with the document, every version and the files it refers to (see package.ts)
  const packageCtx: PackageContext = {
    store,
    files,
    collab,
    kindOf: fileKind,
    limitOf: (kind) => limitOfKind(kind, maxVideoBytes),
    sanitize: sanitizeBlocks,
  }
  api.get('/docs/:id/package/info', async (c) => {
    const d = await docFor(c, c.req.param('id'))
    if (!d) return notFound(c)
    return c.json(await packageInfo(packageCtx, d.doc))
  })
  api.get('/docs/:id/package', async (c) => {
    const d = await docFor(c, c.req.param('id'))
    if (!d) return notFound(c)
    const videos = c.req.query('videos') !== '0'
    const filename = `${d.doc.title || '文档'}.stetpad`
    return new Response(packageStream(packageCtx, d.doc, videos), {
      headers: {
        'content-type': 'application/zip',
        'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
        'cache-control': 'no-store',
      },
    })
  })
  api.post('/import/package', async (c) => {
    const user = c.get('user')
    const folderId = c.req.query('folderId') || null
    const folder = folderId ? await folderFor(c, folderId) : null
    if (folderId && !folder) return notFound(c)
    let received: Awaited<ReturnType<typeof receivePackage>>
    try {
      received = await receivePackage(c.req.raw.body, PACKAGE_MAX_BYTES)
    } catch (err) {
      if (err instanceof TooLargeError) return c.json({ error: '文档包超过 4GB' }, 413)
      return c.json({ error: '不是有效的文档包' }, 422)
    }
    let prepared: Awaited<ReturnType<typeof preparePackage>> | null = null
    let created = false
    try {
      prepared = await preparePackage(packageCtx, received.path)
      const doc = await store.createDoc(user.id, prepared.title || '导入的文档', prepared.state)
      created = true
      for (const a of prepared.assets) await store.addAssetRecord(doc.id, { id: a.id, mime: a.mime, size: a.size, name: a.name, sha256: a.sha256 })
      for (const v of prepared.versions) await store.addVersion({ documentId: doc.id, ...v })
      if (folder) await store.setDocFolder(doc.id, folder.folder.id)
      await collab.snapshot(doc.id, 'import', user.email)
      // `dropped` lists the package's files that did not come across, so the client can say so.
      return c.json({ ...(folder ? { ...doc, folder_id: folder.folder.id } : doc), dropped: prepared.dropped })
    } catch (err) {
      if (!created) await prepared?.discard()
      if (err instanceof PackageError) return c.json({ error: err.message }, 422)
      throw err
    } finally {
      await received.remove()
    }
  })
}
