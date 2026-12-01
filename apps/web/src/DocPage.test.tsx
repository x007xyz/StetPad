// @vitest-environment happy-dom
import { act, type ComponentProps } from 'react'
import { createRoot } from 'react-dom/client'
import { insertBlock } from '@stetpad/crdt'
import { expect, it, vi } from 'vitest'
import type * as Y from 'yjs'
import { DocPage } from './DocPage'
import type { AiPanel } from './panels/Ai'
import { deferred } from './lib/deferred.test-utils'

const { start, idbHooks } = vi.hoisted(() => ({
  start: vi.fn(async (_req, _title, onStarted?: () => void) => { onStarted?.() }),
  idbHooks: { onCreate: null as null | ((name: string, doc: Y.Doc) => Promise<void>) },
}))
vi.mock('./Shell', () => ({ useWorkspaceOptional: () => null, SidebarToggle: () => null }))
vi.mock('@hocuspocus/provider', () => ({
  HocuspocusProvider: class {
    awareness = { clientID: 1, states: new Map(), getStates: () => new Map(), on() {}, off() {}, setLocalStateField() {} }
    destroy() {}
  },
}))
vi.mock('y-indexeddb', () => ({
  IndexeddbPersistence: class {
    whenSynced: Promise<unknown>
    constructor(name: string, doc: Y.Doc) {
      this.whenSynced = idbHooks.onCreate ? idbHooks.onCreate(name, doc).then(() => this) : new Promise(() => {})
    }
    destroy() {}
  },
}))
vi.mock('./panels/Ai', async (original) => {
  const mod = await original<typeof import('./panels/Ai')>()
  return { ...mod, AiPanel: (props: ComponentProps<typeof AiPanel>) => <>
    <button onClick={() => props.runs.selectChat('a')}>Chat A</button>
    <button onClick={() => props.runs.selectChat('b')}>Chat B</button>
    <button onClick={() => props.runs.selectChat(null)}>No Chat</button>
    <button onClick={() => props.setRefs((cur) => [...cur, {
      id: props.runs.chatId ?? 'unassigned', kind: 'text', label: `Reference ${props.runs.chatId}`, text: 'selected text', blockIds: [],
    }])}>Attach selection</button>
    <mod.AiPanel {...props} runs={{ ...props.runs, start }} />
  </> }
})

it('keeps references with their chat draft and clears only the sent chat', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('fetch', vi.fn((url: string) => Promise.resolve(Response.json(
    url.endsWith('/versions') ? []
      : url.endsWith('/models') ? { models: [{ id: 'test', label: 'Test model', verified: true }], presets: [], default: 'test' }
      : url.endsWith('/chats') ? { chats: [] }
        : url.includes('/runs?') ? { runs: [], knownRunIds: [], active: null }
          : { id: 'doc', title: 'Document' },
  ))))
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const click = async (label: string) => {
    const button = [...container.querySelectorAll('button')].find((b) => b.textContent === label || b.getAttribute('aria-label') === label)!
    expect(button).toBeDefined()
    await act(async () => button.click())
  }
  const chips = () => [...container.querySelectorAll('.ref-chip')].map((el) => el.textContent)
  const send = async (text: string) => {
    const area = container.querySelector('textarea')!
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(area, text)
    act(() => area.dispatchEvent(new Event('input', { bubbles: true })))
    await act(async () => area.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
  }
  try {
    await act(async () => root.render(<DocPage id="doc" />))
    await click('AI')
    await click('Chat A')
    await click('Attach selection')
    expect(chips()).toEqual(['Reference a'])
    await click('Chat B')
    expect(chips()).toEqual([])
    await send('')
    expect(start).not.toHaveBeenCalled()
    await click('Attach selection')
    await click('Chat A')
    expect(chips()).toEqual(['Reference a'])
    await send('Revise A')
    expect(start).toHaveBeenLastCalledWith(expect.objectContaining({ context: [expect.objectContaining({ id: 'a' })] }), expect.any(String), expect.any(Function))
    expect(chips()).toEqual([])
    await click('Chat B')
    expect(chips()).toEqual(['Reference b'])
    await send('Revise B')
    expect(start).toHaveBeenLastCalledWith(expect.objectContaining({ context: [expect.objectContaining({ id: 'b' })] }), expect.any(String), expect.any(Function))
    expect(chips()).toEqual([])
    await click('Chat A')
    expect(chips()).toEqual([])
  } finally {
    act(() => root.unmount())
    container.remove()
    localStorage.clear()
    vi.unstubAllGlobals()
  }
})

it.each([false, true])('moves references to the first chat (send in flight: %s)', async (sending) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => Promise.resolve(Response.json(
    url.endsWith('/versions') ? []
      : url.endsWith('/models') ? { models: [{ id: 'test', label: 'Test model', verified: true }], default: 'test' }
      : url.endsWith('/chats') ? init?.method === 'POST' ? { chat: { id: 'a', title: '', runs: 0 } } : { chats: [] }
        : url.includes('/runs') ? { runs: [], knownRunIds: [], active: null }
          : { id: 'first-chat-refs', title: 'Document' },
  ))))
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const click = async (label: string) => {
    const button = [...container.querySelectorAll('button')].find((b) => b.textContent === label || b.getAttribute('aria-label') === label)!
    await act(async () => button.click())
  }
  const chips = () => [...container.querySelectorAll('.ref-chip')].map((el) => el.textContent)
  const started = deferred<void>()
  try {
    await act(async () => root.render(<DocPage id="first-chat-refs" />))
    await click('AI')
    await click('Attach selection')
    expect(chips()).toEqual(['Reference null'])
    if (sending) {
      start.mockImplementationOnce(async (_req, _title, onStarted) => {
        await started.promise
        onStarted?.()
      })
      const area = container.querySelector('textarea')!
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(area, 'Revise first draft')
      act(() => area.dispatchEvent(new Event('input', { bubbles: true })))
      await click('发送')
      expect(start).toHaveBeenLastCalledWith(expect.objectContaining({ context: [expect.objectContaining({ id: 'unassigned' })] }), expect.any(String), expect.any(Function))
    }
    await click('新对话')
    expect(chips()).toEqual(['Reference null'])
    await click('Chat B')
    expect(chips()).toEqual([])
    await click('Chat A')
    expect(chips()).toEqual(['Reference null'])
    if (sending) {
      await act(async () => started.resolve())
      expect(chips()).toEqual([])
    }
    await click('No Chat')
    expect(chips()).toEqual([])
  } finally {
    act(() => root.unmount())
    container.remove()
    localStorage.clear()
    vi.unstubAllGlobals()
  }
})

it('opens a verified cached document without remote sync, and keeps uncached or missing documents closed', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const docFetch = (id: string, ok = true) => vi.fn((url: string) => {
    if (url.endsWith(`/docs/${id}`)) {
      return Promise.resolve(ok ? Response.json({ id, title: 'Document' }) : new Response('not found', { status: 404 }))
    }
    return Promise.resolve(Response.json(
      url.endsWith('/versions') ? []
        : url.endsWith('/models') ? { models: [], presets: [], default: null }
          : url.endsWith('/chats') ? { chats: [] }
            : { runs: [], knownRunIds: [], active: null },
    ))
  })

  const mountDoc = async (id: string, opts: { cached: boolean; httpOk?: boolean }) => {
    const syncGate = deferred<void>()
    idbHooks.onCreate = async (_name, doc) => {
      await syncGate.promise
      if (opts.cached) insertBlock(doc, 0, 'b_cached', '', 'paragraph', {}, [{ insert: 'Cached paragraph' }])
    }
    vi.stubGlobal('fetch', docFetch(id, opts.httpOk ?? true))
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    await act(async () => root.render(<DocPage id={id} />))
    await act(async () => syncGate.resolve())
    return {
      container,
      cleanup: () => {
        act(() => root.unmount())
        container.remove()
        idbHooks.onCreate = null
        localStorage.clear()
        vi.unstubAllGlobals()
      },
    }
  }

  // 1. Cached document with HTTP 200 opens in the editor even without Hocuspocus onSynced.
  const cached = await mountDoc('cached-doc', { cached: true, httpOk: true })
  try {
    expect(cached.container.textContent).not.toContain('正在打开文档…')
    expect(cached.container.querySelector('[contenteditable="true"]')?.textContent).toContain('Cached paragraph')
  } finally {
    cached.cleanup()
  }

  // 2. Uncached document stays on loading when IndexedDB has no blocks.
  const uncached = await mountDoc('uncached-doc', { cached: false, httpOk: true })
  try {
    expect(uncached.container.textContent).toContain('正在打开文档…')
    expect(uncached.container.querySelector('[contenteditable="true"]')).toBeNull()
  } finally {
    uncached.cleanup()
  }

  // 3. Cached document whose HTTP metadata fails (404) shows missing, never mounting the editor.
  const missing = await mountDoc('deleted-doc', { cached: true, httpOk: false })
  try {
    expect(missing.container.textContent).toContain('找不到这篇文档')
    expect(missing.container.querySelector('[contenteditable="true"]')).toBeNull()
  } finally {
    missing.cleanup()
  }
})
