import { expect, it, vi } from 'vitest'

const { addListener, store } = vi.hoisted(() => ({ addListener: vi.fn(), store: new Map<string, unknown>() }))
vi.mock('wxt/browser', () => ({
  browser: {
    runtime: { getManifest: () => ({ name: 'Stetpad Web Clipper' }), onInstalled: { addListener: vi.fn() }, onMessage: { addListener } },
    storage: { local: {
      get: vi.fn(async (key: string) => (store.has(key) ? { [key]: store.get(key) } : {})),
      set: vi.fn(async (o: Record<string, unknown>) => { for (const [k, v] of Object.entries(o)) store.set(k, v) }),
    } },
    action: { setBadgeText: vi.fn(), setBadgeBackgroundColor: vi.fn(), setTitle: vi.fn() },
  },
}))

const post = {
  url: 'https://x.com/ada/status/123', title: 'Ada：Hello', author: 'Ada @ada', siteName: 'X', publishedAt: '2026-12-01T08:00:00.000Z',
  blocks: [{ type: 'paragraph', attrs: {}, delta: [{ insert: 'Hello' }] }],
}
const clip = { id: 'c1', title: post.title, url: post.url, site_name: 'X', read: false, type: 'post', source: '推特', topic_id: null, created_at: 1 }

async function setup(prefs: Record<string, unknown>, handler: (url: string, init?: RequestInit) => Response) {
  vi.resetModules()
  addListener.mockReset()
  store.clear()
  store.set('stetpad.profiles', { local: { id: 'local', mode: 'local', baseUrl: 'http://127.0.0.1:8787', token: 'clp_test' } })
  store.set('stetpad.prefs', prefs)
  vi.stubGlobal('defineBackground', (entry: () => void) => entry())
  const fetchMock = vi.fn(async (url: string, init?: RequestInit): Promise<Response> =>
    url.endsWith('/api/clipper/ping') ? Response.json({ service: 'stetpad', mode: 'local' }) : handler(url, init))
  vi.stubGlobal('fetch', fetchMock)
  await import('../entrypoints/background')
  return { fetchMock, send: (msg: unknown) => addListener.mock.calls[0]![0](msg, { tab: { id: 7 } }) }
}

it('saves a bookmarked post as a post in the last-used topic, and reports duplicates', async () => {
  let dup = false
  const { fetchMock, send } = await setup({ autoClip: { x: true }, topicId: 't1', localizeImages: false }, (url) => {
    if (url.endsWith('/api/library/clips')) return dup ? Response.json({ error: 'duplicate', clip }, { status: 409 }) : Response.json({ clip, replaced: null, omittedBlockCount: 0 })
    return Response.json({ error: 'unexpected' }, { status: 500 })
  })
  expect(await send({ type: 'stetpad:auto-clip', platform: 'x', post })).toEqual({ ok: true, result: { status: 'saved', omittedBlockCount: 0 } })
  const body = JSON.parse(String(fetchMock.mock.calls.find(([u]) => u.endsWith('/api/library/clips'))![1]?.body))
  expect(body).toMatchObject({ url: post.url, title: post.title, author: 'Ada @ada', siteName: 'X', type: 'post', topicId: 't1', processing: 'original', blocks: post.blocks })
  expect(fetchMock.mock.calls.some(([u]) => u.endsWith('/api/library/process'))).toBe(false)

  dup = true
  expect(await send({ type: 'stetpad:auto-clip', platform: 'x', post })).toEqual({ ok: true, result: { status: 'duplicate' } })
})

it('does nothing while the platform is off', async () => {
  const { fetchMock, send } = await setup({ autoClip: {} }, () => Response.json({ error: 'unexpected' }, { status: 500 }))
  expect(await send({ type: 'stetpad:auto-clip', platform: 'x', post })).toEqual({ ok: true, result: { status: 'disabled' } })
  expect(fetchMock).not.toHaveBeenCalled()
})

it('saves without a topic once the last-used one was deleted', async () => {
  const { fetchMock, send } = await setup({ autoClip: { x: true }, topicId: 'gone', localizeImages: false }, (url, init) => {
    if (url.endsWith('/api/library/clips')) {
      return JSON.parse(String(init?.body)).topicId ? Response.json({ error: 'not found' }, { status: 404 }) : Response.json({ clip, replaced: null, omittedBlockCount: 0 })
    }
    return Response.json({ error: 'unexpected' }, { status: 500 })
  })
  expect(await send({ type: 'stetpad:auto-clip', platform: 'x', post })).toMatchObject({ ok: true, result: { status: 'saved' } })
  expect(fetchMock.mock.calls.filter(([u]) => u.endsWith('/api/library/clips'))).toHaveLength(2)
  expect(store.get('stetpad.prefs')).toMatchObject({ topicId: '' })
})
