
import * as Y from 'yjs'
import type { VersionContent } from '../collab'
import { applyBlocks } from '../content'
import type { Api, Ctx, RouteDeps } from './context'

const MAX_VERSION_LABEL_LENGTH = 200

export function registerVersionRoutes(api: Api, { store, agent, collab, docFor, notFound }: RouteDeps): void {
  api.get('/docs/:id/versions', async (c) => {
    const d = await docFor(c, c.req.param('id'))
    return d ? c.json(await store.listVersions(d.doc.id)) : notFound(c)
  })
  api.post('/docs/:id/versions', async (c) => {
    const d = await docFor(c, c.req.param('id'))
    if (!d) return notFound(c)
    const { label, trigger } = await c.req.json<{ label?: unknown; trigger?: string }>().catch(() => ({} as { label?: unknown; trigger?: string }))
    if (label !== undefined && typeof label !== 'string') return c.json({ error: '版本标签必须是字符串' }, 400)
    if (label && label.trim().length > MAX_VERSION_LABEL_LENGTH) return c.json({ error: '版本标签不能超过 200 字' }, 400)
    const id = await collab.snapshot(d.doc.id, trigger === 'reviewed' ? 'reviewed' : 'manual', c.get('user').email, label?.trim() || undefined)
    return c.json({ id })
  })
  const versionFor = async (c: Ctx, id: string) => {
    const v = await store.getVersion(id)
    return v && (await docFor(c, v.document_id)) ? v : null
  }
  api.get('/versions/:vid', async (c) => {
    const v = await versionFor(c, c.req.param('vid'))
    if (!v) return notFound(c)
    const { content_json, ...meta } = v
    return c.json({ ...meta, content: JSON.parse(content_json) as VersionContent })
  })
  api.patch('/versions/:vid', async (c) => {
    const v = await versionFor(c, c.req.param('vid'))
    if (!v) return notFound(c)
    const body = await c.req.json<{ label?: unknown }>().catch(() => null)
    if (!body || typeof body !== 'object') return c.json({ error: 'bad request' }, 400)
    if (body.label !== undefined && typeof body.label !== 'string') return c.json({ error: '版本标签必须是字符串' }, 400)
    if (body.label && body.label.trim().length > MAX_VERSION_LABEL_LENGTH) return c.json({ error: '版本标签不能超过 200 字' }, 400)
    await store.labelVersion(v.id, body.label?.trim() ?? '')
    return c.json({ ok: true })
  })
  api.post('/versions/:vid/restore', async (c) => {
    const v = await versionFor(c, c.req.param('vid'))
    if (!v) return notFound(c)
    if (agent.activeRun(v.document_id)) return c.json({ error: 'AI 任务运行中，暂不能恢复' }, 409)
    const who = c.get('user').email
    // The current text is saved first; restoring never discards history.
    await collab.snapshot(v.document_id, 'before-restore', who)
    const target = (JSON.parse(v.content_json) as VersionContent).revised
    const { blockIds } = await c.req.json<{ blockIds?: string[] }>().catch(() => ({} as { blockIds?: string[] }))
    const state = blockIds?.length ? null : await store.getVersionState(v.id)
    const saved = state?.length ? new Y.Doc() : undefined
    if (state && saved) Y.applyUpdate(saved, state)
    await collab.withDoc(v.document_id, (doc) => {
      applyBlocks(doc, target, blockIds, saved)
    })
    await collab.snapshot(v.document_id, 'restore', who)
    return c.json({ ok: true })
  })
}
