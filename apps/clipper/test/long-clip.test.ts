import { domToBlocks } from '@stetpad/clip'
import { parseHTML } from 'linkedom'
import { expect, it, vi } from 'vitest'
import { clipOverflowNotice } from '../src/lib/i18n'

const { addListener, addMenuListener, executeScript, setTitle } = vi.hoisted(() => ({
  addListener: vi.fn(), addMenuListener: vi.fn(), executeScript: vi.fn(), setTitle: vi.fn(),
}))
vi.mock('wxt/browser', () => ({
  browser: {
    runtime: { getManifest: () => ({ name: 'Stetpad Web Clipper' }), onInstalled: { addListener: vi.fn() }, onMessage: { addListener } },
    storage: { local: {
      get: vi.fn(async () => ({
        'stetpad.profiles': { local: { id: 'local', mode: 'local', baseUrl: 'http://127.0.0.1:8787', token: 'clp_test' } },
      })),
      set: vi.fn(),
    } },
    action: { setBadgeText: vi.fn(), setBadgeBackgroundColor: vi.fn(), setTitle },
    contextMenus: { onClicked: { addListener: addMenuListener } },
    scripting: { executeScript },
    i18n: { getUILanguage: () => 'en-US' },
  },
}))

it('saves the context-menu clip to the library and reports the omitted tail', async () => {
  vi.stubGlobal('defineBackground', (entry: () => void) => entry())
  const paragraphs = Array.from({ length: 2001 }, (_, i) => `Paragraph ${i + 1}`)
  const { document } = parseHTML(`<html><body>${paragraphs.map((p) => `<p>${p}</p>`).join('')}</body></html>`)
  const blocks = domToBlocks(document.body)
  expect(blocks).toHaveLength(2001)
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/api/clipper/ping')) return Response.json({ service: 'stetpad', mode: 'local' })
    const body = JSON.parse(init?.body as string)
    return Response.json({ clip: { id: 'clip', title: body.title }, replaced: null, omittedBlockCount: Math.max(0, body.blocks.length - 2000) })
  })
  vi.stubGlobal('fetch', fetchMock)
  vi.useFakeTimers()
  try {
    await import('../entrypoints/background')
    executeScript.mockResolvedValue([{ result: { url: 'https://example.com', title: 'Long page', articleBlocks: blocks, articleMarkdown: '' } }])
    addMenuListener.mock.calls[0]![0]({ menuItemId: 'stetpad-clip-page' }, { id: 1 })
    await vi.waitFor(() => expect(setTitle).toHaveBeenLastCalledWith({ title: '只保留了前 2000 个区块，已省略最后 1 个区块。' }))
    const call = fetchMock.mock.calls.find(([url]) => url.endsWith('/api/library/clips'))!
    expect(JSON.parse(call[1]?.body as string)).toMatchObject({ url: 'https://example.com', title: 'Long page', blocks })
  } finally {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})

it('uses the clipper UI language by default and provides an English translation', () => {
  expect(clipOverflowNotice(1)).toBe('只保留了前 2000 个区块，已省略最后 1 个区块。')
  expect(clipOverflowNotice(1, 'en')).toBe('Only the first 2000 blocks were kept. The last 1 block was omitted.')
})
