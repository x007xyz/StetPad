import { expect, it, vi } from 'vitest'

const { addListener } = vi.hoisted(() => ({ addListener: vi.fn() }))
vi.mock('wxt/browser', () => ({
  browser: {
    runtime: { getManifest: () => ({ name: 'Stetpad Web Clipper' }), onInstalled: { addListener: vi.fn() }, onMessage: { addListener } },
    storage: { local: {
      get: vi.fn(async () => ({
        'stetpad.profiles': { local: { id: 'local', mode: 'local', baseUrl: 'http://127.0.0.1:8787', token: 'clp_test' } },
      })),
      set: vi.fn(),
    } },
    action: { setBadgeText: vi.fn(), setBadgeBackgroundColor: vi.fn(), setTitle: vi.fn() },
  },
}))

it('reports the created document when the follow-up AI run cannot start', async () => {
  vi.stubGlobal('defineBackground', (entry: () => void) => entry())
  const fetchMock = vi.fn(async (url: string) => {
    if (url.endsWith('/api/clipper/ping')) return Response.json({ service: 'stetpad', mode: 'local' })
    if (url.endsWith('/api/import/create')) return Response.json({ id: 'doc-1' })
    if (url.endsWith('/api/docs/doc-1/runs')) return Response.json({ error: '没有可用的模型，请先在设置里配置密钥' }, { status: 400 })
    return Response.json({ error: 'unexpected' }, { status: 500 })
  })
  vi.stubGlobal('fetch', fetchMock)
  try {
    await import('../entrypoints/background')
    const result = await addListener.mock.calls[0]![0]({
      type: 'stetpad:clip',
      payload: {
        profileId: 'local', workflow: 'create', sourceKind: 'article', title: 'Clip', url: 'https://example.com',
        note: '', localizeImages: false, asSuggestion: false, runAiAfterCreate: true,
        blocks: [{ type: 'paragraph', delta: [{ insert: 'Body' }] }],
      },
    })
    expect(result).toMatchObject({
      ok: true,
      result: { workflow: 'create', docId: 'doc-1', aiError: '没有可用的模型，请先在设置里配置密钥' },
    })
    expect(result.result.runId).toBeUndefined()
    expect(fetchMock.mock.calls.filter(([url]) => url.endsWith('/api/import/create'))).toHaveLength(1)
  } finally {
    vi.unstubAllGlobals()
  }
})
