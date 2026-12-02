// @vitest-environment happy-dom
import { act, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { deferred } from '../lib/deferred.test-utils'
import { Settings } from './Settings'

vi.mock('../components/ui/dialog', () => ({
  Dialog: ({ children }: { children: ReactNode }) => children,
  DialogContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}))
vi.mock('../components/ui/select', () => ({
  Select: ({ value, onValueChange, options, 'aria-label': aria }: { value: string; onValueChange: (v: string) => void; options: { value: string; label: string }[]; 'aria-label'?: string }) => (
    <select aria-label={aria} value={value} onChange={(e) => onValueChange(e.target.value)}>
      {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
    </select>
  ),
}))
vi.mock('./Providers', () => ({
  Providers: ({ onClose, onChanged }: { onClose: () => void; onChanged: () => void }) => (
    <div data-testid="providers-mock">
      <button type="button" onClick={onChanged}>模拟提供方保存</button>
      <button type="button" onClick={onClose}>关闭提供方</button>
    </div>
  ),
}))

const setInputValue = (el: HTMLTextAreaElement | HTMLSelectElement, value: string): void => {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLSelectElement.prototype
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value)
  el.dispatchEvent(new Event('input', { bubbles: true }))
  el.dispatchEvent(new Event('change', { bubbles: true }))
}
it('keeps the latest preferences when saving overlaps the initial load', async () => {
  const a = deferred<Response>()
  const b = deferred<Response>()
  const requests = [a, b]
  vi.stubGlobal('fetch', vi.fn((url: string, init: RequestInit) => {
    if (url === '/api/settings' && init.method !== 'PUT') return requests.shift()!.promise
    if (url === '/api/models') return Promise.resolve(Response.json({ models: [], default: null }))
    if (url === '/api/model-roles') return Promise.resolve(Response.json({ roles: [] }))
    if (url === '/api/clipper/tokens') return Promise.resolve(Response.json({ tokens: [] }))
    if (url === '/api/usage') return Promise.resolve(Response.json({ days: [], totals: {}, today: 0 }))
    return Promise.resolve(Response.json({}))
  }))
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  try {
    await act(async () => root.render(<Settings onClose={vi.fn()} />))
    await act(async () => [...document.querySelectorAll('button')].find((b) => b.textContent === '保存')!.click())
    expect(requests).toHaveLength(0)
    await act(async () => b.resolve(Response.json({ preferences: 'B' })))
    expect(document.querySelector('textarea')?.value).toBe('B')
    await act(async () => a.resolve(Response.json({ preferences: 'A' })))
    expect(document.querySelector('textarea')?.value).toBe('B')
  } finally {
    act(() => root.unmount())
    document.body.replaceChildren()
    vi.unstubAllGlobals()
  }
})

it('keeps unsaved drafts when generating and revoking clipper tokens', async () => {
  let tokens: { id: string; name: string; created_at: number; last_used_at: number }[] = []
  let settingsGets = 0
  vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    if (url === '/api/models') {
      return Promise.resolve(Response.json({
        default: 'openai:gpt-4',
        models: [
          { id: 'openai:gpt-4', label: 'GPT-4', provider: 'openai', verified: true },
          { id: 'anthropic:claude-3', label: 'Claude 3', provider: 'anthropic', verified: true },
        ],
        providerList: [
          { id: 'openai', name: 'OpenAI', status: 'ready' },
          { id: 'anthropic', name: 'Anthropic', status: 'ready' },
        ],
      }))
    }
    if (url === '/api/settings' && method === 'GET') {
      settingsGets++
      return Promise.resolve(Response.json({ preferences: 'Saved preference' }))
    }
    if (url === '/api/model-roles') {
      return Promise.resolve(Response.json({
        roles: [{
          key: 'vision',
          label: '识图',
          value: '',
          effective: 'openai:gpt-4',
          options: [
            { id: 'openai:gpt-4', label: 'GPT-4' },
            { id: 'anthropic:claude-3', label: 'Claude 3' },
          ],
        }],
      }))
    }
    if (url === '/api/usage') return Promise.resolve(Response.json({ days: [], totals: {}, today: 0 }))
    if (url === '/api/clipper/tokens' && method === 'GET') return Promise.resolve(Response.json({ tokens }))
    if (url === '/api/clipper/tokens' && method === 'POST') {
      tokens = [{ id: 'tok-1', name: '手动连接', created_at: 1700000000000, last_used_at: 0 }]
      return Promise.resolve(Response.json({ token: 'secret-tok-1' }))
    }
    if (url === '/api/clipper/tokens/tok-1' && method === 'DELETE') {
      tokens = []
      return Promise.resolve(Response.json({ ok: true }))
    }
    return Promise.resolve(Response.json({}))
  }))
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  try {
    await act(async () => root.render(<Settings onClose={vi.fn()} />))
    const textarea = document.querySelector('textarea')!
    const providerSelect = document.querySelector<HTMLSelectElement>('select[aria-label="默认提供方"]')!
    const modelSelect = document.querySelector<HTMLSelectElement>('select[aria-label="默认模型"]')!
    const visionSelect = document.querySelector<HTMLSelectElement>('select[aria-label="识图"]')!
    expect(textarea.value).toBe('Saved preference')
    expect(settingsGets).toBe(1)

    await act(async () => {
      setInputValue(textarea, 'Unsaved draft preference')
      setInputValue(providerSelect, 'anthropic')
      setInputValue(visionSelect, 'anthropic:claude-3')
    })
    expect(textarea.value).toBe('Unsaved draft preference')
    expect(modelSelect.value).toBe('anthropic:claude-3')
    expect(visionSelect.value).toBe('anthropic:claude-3')

    const genBtn = [...document.querySelectorAll('button')].find((b) => b.textContent === '生成连接码')!
    await act(async () => genBtn.click())

    expect(document.querySelector<HTMLInputElement>('input[aria-label="插件连接码"]')?.value).toMatch(/^stetpad1:/)
    expect(document.body.textContent).toContain('手动连接')
    expect(textarea.value).toBe('Unsaved draft preference')
    expect(providerSelect.value).toBe('anthropic')
    expect(modelSelect.value).toBe('anthropic:claude-3')
    expect(visionSelect.value).toBe('anthropic:claude-3')
    expect(settingsGets).toBe(1)

    const revokeBtn = [...document.querySelectorAll('button')].find((b) => b.textContent === '撤销')!
    await act(async () => revokeBtn.click())

    expect(document.body.textContent).not.toContain('手动连接')
    expect(textarea.value).toBe('Unsaved draft preference')
    expect(providerSelect.value).toBe('anthropic')
    expect(modelSelect.value).toBe('anthropic:claude-3')
    expect(visionSelect.value).toBe('anthropic:claude-3')
    expect(settingsGets).toBe(1)
  } finally {
    act(() => root.unmount())
    document.body.replaceChildren()
    vi.unstubAllGlobals()
  }
})

it('keeps unsaved drafts when providers change while refreshing models and provider defaults', async () => {
  let serverModels = {
    default: 'openai:gpt-4',
    models: [
      { id: 'openai:gpt-4', label: 'GPT-4', provider: 'openai', verified: true },
      { id: 'anthropic:claude-3', label: 'Claude 3', provider: 'anthropic', verified: true },
    ],
    providerList: [
      { id: 'openai', name: 'OpenAI', status: 'ready' },
      { id: 'anthropic', name: 'Anthropic', status: 'ready' },
    ],
  }
  let serverRoles = [{
    key: 'vision',
    label: '识图',
    value: '',
    effective: 'openai:gpt-4',
    options: [
      { id: 'openai:gpt-4', label: 'GPT-4' },
      { id: 'anthropic:claude-3', label: 'Claude 3' },
    ],
  }]
  vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    if (url === '/api/models') return Promise.resolve(Response.json(serverModels))
    if (url === '/api/settings' && method === 'GET') return Promise.resolve(Response.json({ preferences: 'Saved preference' }))
    if (url === '/api/model-roles') return Promise.resolve(Response.json({ roles: serverRoles }))
    if (url === '/api/usage') return Promise.resolve(Response.json({ days: [], totals: {}, today: 0 }))
    if (url === '/api/clipper/tokens') return Promise.resolve(Response.json({ tokens: [] }))
    return Promise.resolve(Response.json({}))
  }))
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  try {
    await act(async () => root.render(<Settings onClose={vi.fn()} />))
    const textarea = document.querySelector('textarea')!
    const providerSelect = document.querySelector<HTMLSelectElement>('select[aria-label="默认提供方"]')!
    const modelSelect = document.querySelector<HTMLSelectElement>('select[aria-label="默认模型"]')!
    const visionSelect = document.querySelector<HTMLSelectElement>('select[aria-label="识图"]')!

    await act(async () => {
      setInputValue(textarea, 'Unsaved draft preference')
      setInputValue(providerSelect, 'anthropic')
      setInputValue(visionSelect, 'anthropic:claude-3')
    })

    await act(async () => [...document.querySelectorAll('button')].find((b) => b.textContent === '管理提供方…')!.click())

    // Provider added without changing server default: new model appears, drafts stay intact.
    serverModels = {
      default: 'openai:gpt-4',
      models: [
        ...serverModels.models,
        { id: 'deepseek:deepseek-chat', label: 'DeepSeek', provider: 'deepseek', verified: true },
      ],
      providerList: [
        ...serverModels.providerList,
        { id: 'deepseek', name: 'DeepSeek', status: 'ready' },
      ],
    }
    serverRoles = [{
      ...serverRoles[0]!,
      options: [...serverRoles[0]!.options, { id: 'deepseek:deepseek-chat', label: 'DeepSeek' }],
    }]

    const triggerChanged = [...document.querySelectorAll('button')].find((b) => b.textContent === '模拟提供方保存')!
    await act(async () => triggerChanged.click())

    expect(document.body.textContent).toContain('3 个提供方可用，3 个模型已启用')
    expect(textarea.value).toBe('Unsaved draft preference')
    expect(providerSelect.value).toBe('anthropic')
    expect(modelSelect.value).toBe('anthropic:claude-3')
    expect(visionSelect.value).toBe('anthropic:claude-3')

    // Provider dialog explicitly changes the default model: default picks up the new server default,
    // while unrelated drafts (preferences, vision role) stay intact.
    serverModels = { ...serverModels, default: 'deepseek:deepseek-chat' }
    await act(async () => triggerChanged.click())

    expect(providerSelect.value).toBe('deepseek')
    expect(modelSelect.value).toBe('deepseek:deepseek-chat')
    expect(textarea.value).toBe('Unsaved draft preference')
    expect(visionSelect.value).toBe('anthropic:claude-3')
  } finally {
    act(() => root.unmount())
    document.body.replaceChildren()
    vi.unstubAllGlobals()
  }
})

it('refreshes saved settings after clicking 保存', async () => {
  let savedPrefs = 'Initial'
  vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    if (url === '/api/models') return Promise.resolve(Response.json({ models: [], default: null }))
    if (url === '/api/settings' && method === 'PUT') {
      const body = JSON.parse(String(init?.body ?? '{}'))
      savedPrefs = String(body.preferences).trim()
      return Promise.resolve(Response.json({ ok: true }))
    }
    if (url === '/api/settings' && method === 'GET') return Promise.resolve(Response.json({ preferences: savedPrefs }))
    if (url === '/api/model-roles') return Promise.resolve(Response.json({ roles: [] }))
    if (url === '/api/usage') return Promise.resolve(Response.json({ days: [], totals: {}, today: 0 }))
    if (url === '/api/clipper/tokens') return Promise.resolve(Response.json({ tokens: [] }))
    return Promise.resolve(Response.json({}))
  }))
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  try {
    await act(async () => root.render(<Settings onClose={vi.fn()} />))
    const textarea = document.querySelector('textarea')!
    await act(async () => setInputValue(textarea, '  Keep active voice  '))
    await act(async () => [...document.querySelectorAll('button')].find((b) => b.textContent === '保存')!.click())
    expect(textarea.value).toBe('Keep active voice')
    expect(document.body.textContent).toContain('已保存')
  } finally {
    act(() => root.unmount())
    document.body.replaceChildren()
    vi.unstubAllGlobals()
  }
})

it('warns when saved keys are stored in plain text', async () => {
  for (const keysEncrypted of [false, true]) {
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      if (url === '/api/models') return Promise.resolve(Response.json({ models: [], default: null, keysEncrypted }))
      if (url === '/api/model-roles') return Promise.resolve(Response.json({ roles: [] }))
      if (url === '/api/clipper/tokens') return Promise.resolve(Response.json({ tokens: [] }))
      if (url === '/api/usage') return Promise.resolve(Response.json({ days: [], totals: {}, today: 0 }))
      return Promise.resolve(Response.json({}))
    }))
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    try {
      await act(async () => root.render(<Settings onClose={vi.fn()} />))
      expect(document.body.textContent?.includes('明文')).toBe(!keysEncrypted)
    } finally {
      act(() => root.unmount())
      document.body.replaceChildren()
      vi.unstubAllGlobals()
    }
  }
})
