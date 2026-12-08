import { createHash, randomBytes } from 'node:crypto'
import type { Hono } from 'hono'
import type { ServerConfig } from '../app'
import type { User } from '../db'
import type { Api, Ctx, Env, RouteDeps } from './context'

/** Pairing of a browser clipper with the desktop app, and the clipper tokens it gets. */
export function registerClipperRoutes(
  app: Hono<Env>,
  api: Api,
  { store }: RouteDeps,
  { localUser, onPairRequest, isUntrustedWebOrigin }: { localUser: User; onPairRequest: ServerConfig['onPairRequest']; isUntrustedWebOrigin: (c: Ctx) => boolean },
): void {
  interface PendingPair {
    challenge: string
    deviceName: string
    createdAt: number
    token?: string
    user?: User
  }
  const PAIR_TTL_MS = 5 * 60_000
  const pendingPairs = new Map<string, PendingPair>()
  const prunePairs = (): void => {
    const cutoff = Date.now() - PAIR_TTL_MS
    for (const [k, v] of pendingPairs) if (v.createdAt < cutoff) pendingPairs.delete(k)
  }
  const validChallenge = (s: unknown): s is string => typeof s === 'string' && /^[A-Za-z0-9_-]{16,128}$/.test(s)

  app.get('/api/clipper/ping', (c) => {
    if (isUntrustedWebOrigin(c)) return c.text('forbidden', 403)
    // `mode` stays 'local' so browser extensions that read it keep working.
    return c.json({ service: 'stetpad', mode: 'local' })
  })
  app.post('/api/clipper/pair/start', async (c) => {
    if (isUntrustedWebOrigin(c)) return c.text('forbidden', 403)
    prunePairs()
    if (pendingPairs.size >= 200) return c.json({ error: '配对请求过多，请稍后再试' }, 429)
    const body = await c.req.json<{ challenge?: string; deviceName?: string }>().catch(() => ({} as { challenge?: string; deviceName?: string }))
    if (!validChallenge(body.challenge)) return c.json({ error: 'invalid challenge' }, 400)
    const code = randomBytes(16).toString('hex')
    const deviceName = (body.deviceName ?? '浏览器插件').trim().slice(0, 60) || '浏览器插件'
    pendingPairs.set(code, { challenge: body.challenge, deviceName, createdAt: Date.now() })
    return c.json({ code, mode: 'local' })
  })
  app.post('/api/clipper/pair/exchange', async (c) => {
    if (isUntrustedWebOrigin(c)) return c.text('forbidden', 403)
    prunePairs()
    const body = await c.req.json<{ code?: string; verifier?: string }>().catch(() => ({} as { code?: string; verifier?: string }))
    const code = typeof body.code === 'string' ? body.code : ''
    const verifier = typeof body.verifier === 'string' ? body.verifier : ''
    const entry = pendingPairs.get(code)
    if (!entry) return c.json({ error: '配对码无效或已过期' }, 404)
    const expected = createHash('sha256').update(verifier).digest('base64url')
    if (expected !== entry.challenge) return c.json({ error: 'verifier mismatch' }, 403)
    if (!entry.token) return c.json({ status: 'pending' }, 202)
    pendingPairs.delete(code)
    return c.json({ status: 'approved', token: entry.token, mode: 'local', user: entry.user })
  })
  app.post('/api/clipper/pair/request-local', async (c) => {
    if (isUntrustedWebOrigin(c)) return c.text('forbidden', 403)
    if (!onPairRequest) return c.json({ error: 'not available' }, 404)
    const body = await c.req.json<{ deviceName?: string }>().catch(() => ({} as { deviceName?: string }))
    const deviceName = body.deviceName?.trim().slice(0, 60)
    const allowed = await onPairRequest({ deviceName: deviceName || undefined })
    if (!allowed) return c.json({ error: '已拒绝连接' }, 403)
    const created = await store.createClipperToken(localUser!.id, deviceName || '浏览器插件')
    return c.json({ token: created.token, mode: 'local', user: localUser })
  })

  // --- browser clipper pairing & token management
  api.post('/clipper/pair/approve', async (c) => {
    if (c.get('token').startsWith('clp_')) return c.json({ error: 'forbidden' }, 403)
    prunePairs()
    const body = await c.req.json<{ code?: string; challenge?: string; deviceName?: string }>().catch(() => ({} as { code?: string; challenge?: string; deviceName?: string }))
    const code = typeof body.code === 'string' ? body.code : ''
    let entry = pendingPairs.get(code)
    if (!entry && /^[a-f0-9]{16,64}$/i.test(code) && validChallenge(body.challenge) && pendingPairs.size < 200) {
      entry = {
        challenge: body.challenge,
        deviceName: (body.deviceName ?? '浏览器插件').trim().slice(0, 60) || '浏览器插件',
        createdAt: Date.now(),
      }
      pendingPairs.set(code, entry)
    }
    if (!entry) return c.json({ error: '配对码已过期，请在插件中重试' }, 404)
    if (!entry.token) {
      const name = (body.deviceName?.trim() || entry.deviceName || '浏览器插件').slice(0, 60)
      const created = await store.createClipperToken(c.get('user').id, name)
      entry.token = created.token
      entry.user = c.get('user')
    }
    return c.json({ ok: true })
  })
  api.get('/clipper/tokens', async (c) => c.json({ tokens: await store.listClipperTokens(c.get('user').id) }))
  api.post('/clipper/tokens', async (c) => {
    if (c.get('token').startsWith('clp_')) return c.json({ error: 'forbidden' }, 403)
    const body = await c.req.json<{ name?: unknown }>().catch(() => ({} as { name?: unknown }))
    if (body.name !== undefined && typeof body.name !== 'string') return c.json({ error: '连接名称必须是字符串' }, 400)
    const created = await store.createClipperToken(c.get('user').id, body.name?.trim() || '手动连接')
    return c.json({ ...created, mode: 'local' })
  })
  api.delete('/clipper/tokens/:id', async (c) => {
    if (c.get('token').startsWith('clp_')) return c.json({ error: 'forbidden' }, 403)
    await store.deleteClipperToken(c.get('user').id, c.req.param('id'))
    return c.json({ ok: true })
  })

}
