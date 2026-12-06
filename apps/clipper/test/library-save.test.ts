import { expect, it, vi } from 'vitest'

const { addListener, set } = vi.hoisted(() => ({ addListener: vi.fn(), set: vi.fn() }))
vi.mock('wxt/browser', () => ({
  browser: {
    runtime: { getManifest: () => ({ name: 'Stetpad Web Clipper' }), onInstalled: { addListener: vi.fn() }, onMessage: { addListener } },
    storage: { local: {
      get: vi.fn(async () => ({
        'stetpad.profiles': { local: { id: 'local', mode: 'local', baseUrl: 'http://127.0.0.1:8787', token: 'clp_test' } },
      })),
      set,
    } },
    action: { setBadgeText: vi.fn(), setBadgeBackgroundColor: vi.fn(), setTitle: vi.fn() },
  },
}))

const source = {
  tabId: 1, title: 'Clip', url: 'https://example.com/a', siteName: 'Example', localizeImages: false,
  blocks: [{ type: 'paragraph', attrs: {}, delta: [{ insert: 'Body' }] }],
}
const clip = { id: 'c1', title: 'Clip', url: 'https://example.com/a', site_name: 'Example', read: false, type: 'article', source: 'Example', topic_id: null, created_at: 1 }

async function setup(handler: (url: string, init?: RequestInit) => Response) {
  vi.resetModules()
  addListener.mockReset()
  vi.stubGlobal('defineBackground', (entry: () => void) => entry())
  const fetchMock = vi.fn(async (url: string, init?: RequestInit): Promise<Response> =>
    url.endsWith('/api/clipper/ping') ? Response.json({ service: 'stetpad', mode: 'local' }) : handler(url, init))
  vi.stubGlobal('fetch', fetchMock)
  await import('../entrypoints/background')
  return { fetchMock, send: (msg: unknown) => addListener.mock.calls[0]![0](msg) }
}

it('saves into the library with topic, type and note, and reports duplicates', async () => {
  let dup = false
  const { fetchMock, send } = await setup((url, init) => {
    if (url.endsWith('/api/library/clips') && dup) return Response.json({ error: 'duplicate', clip }, { status: 409 })
    if (url.endsWith('/api/library/clips')) return Response.json({ clip, replaced: null, omittedBlockCount: 0 })
    if (url.endsWith('/api/library/clips/c1') && init?.method === 'PATCH') return Response.json({ ok: true })
    return Response.json({ error: 'unexpected' }, { status: 500 })
  })
  const prepared = (await send({ type: 'stetpad:prepare', source, options: { body: 'original', summary: false } })).result
  expect(prepared).toMatchObject({ processing: 'original', blocks: source.blocks })
  const save = { source, prepared, topicId: 't1', type: 'video' as const, note: 'why' }
  expect(await send({ type: 'stetpad:save', save })).toMatchObject({ ok: true, result: { ok: true, clip: { id: 'c1' } } })
  const body = JSON.parse(String(fetchMock.mock.calls.find(([u]) => u.endsWith('/api/library/clips'))![1]?.body))
  expect(body).toMatchObject({ url: source.url, topicId: 't1', type: 'video', siteName: 'Example' })
  expect(body).not.toHaveProperty('tags')
  expect(body.replace).toBeUndefined()
  expect(fetchMock.mock.calls.some(([u, i]) => u.endsWith('/api/library/clips/c1') && JSON.parse(String(i?.body)).note === 'why')).toBe(true)
  expect(fetchMock.mock.calls.some(([u]) => /\/api\/(import|docs)\//.test(u))).toBe(false)

  dup = true
  expect(await send({ type: 'stetpad:save', save })).toMatchObject({ ok: true, result: { ok: false, duplicate: { id: 'c1' } } })
})

it('keeps the original content when AI processing fails', async () => {
  const { send } = await setup((url) =>
    url.endsWith('/api/library/process')
      ? Response.json({ error: '没有可用的模型，请先在设置里配置密钥' }, { status: 400 })
      : Response.json({ error: 'unexpected' }, { status: 500 }))
  const out = await send({ type: 'stetpad:prepare', source, options: { body: 'translate', lang: 'English', summary: true } })
  expect(out).toMatchObject({ ok: true, result: { aiError: '没有可用的模型，请先在设置里配置密钥', processing: 'original', blocks: source.blocks } })
})

it('uses the AI result and forgets a revoked token', async () => {
  const { send } = await setup((url) =>
    url.endsWith('/api/library/process')
      ? Response.json({ title: 'Translated', blocks: [{ type: 'paragraph', attrs: {}, delta: [{ insert: 'Hello' }] }], summary: 'Intro' })
      : Response.json({ error: 'unauthorized' }, { status: 401 }))
  const out = await send({ type: 'stetpad:prepare', source, options: { body: 'translate', lang: 'English', summary: true } })
  expect(out.result).toMatchObject({ title: 'Translated', summary: 'Intro', processing: 'translate:English' })
  const save = { source, prepared: out.result, note: '' }
  expect(await send({ type: 'stetpad:save', save })).toMatchObject({ ok: false, unauthorized: true, error: '连接已失效，请重新连接 Stetpad' })
  expect(set).toHaveBeenCalledWith({ 'stetpad.profiles': {} })
})

it('applies a chosen type when overwriting, keeping the existing note', async () => {
  const { fetchMock, send } = await setup((url, init) => {
    if (url.endsWith('/api/library/clips')) return Response.json({ clip: { ...clip, note: 'kept' }, replaced: 'c1', omittedBlockCount: 0 })
    if (url.endsWith('/api/library/clips/c1') && init?.method === 'PATCH') return Response.json({ ok: true })
    return Response.json({ error: 'unexpected' }, { status: 500 })
  })
  const prepared = (await send({ type: 'stetpad:prepare', source, options: { body: 'original', summary: false } })).result
  const save = { source, prepared, type: 'tool' as const, note: 'new', replace: 'c1' }
  expect(await send({ type: 'stetpad:save', save })).toMatchObject({ ok: true })
  const patch = fetchMock.mock.calls.find(([u, i]) => u.endsWith('/api/library/clips/c1') && i?.method === 'PATCH')
  expect(JSON.parse(String(patch![1]?.body))).toEqual({ type: 'tool' })
})
