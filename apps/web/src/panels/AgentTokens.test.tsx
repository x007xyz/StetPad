// @vitest-environment happy-dom
import { act, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { AgentTokensSection } from './AgentTokens'

vi.mock('../components/ui/select', () => ({
  Select: ({ value, onValueChange, options, 'aria-label': aria }: { value: string; onValueChange: (v: string) => void; options: { value: string; label: string }[]; 'aria-label'?: string }) => (
    <select aria-label={aria} value={value} onChange={(e) => onValueChange(e.target.value)}>
      {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
    </select>
  ),
}))
vi.mock('../components/confirm', () => ({ confirmAction: vi.fn(async () => true) }))

const bridge = { command: '/app/Stetpad', args: ['/app/mcp.mjs'], env: { ELECTRON_RUN_AS_NODE: '1' }, connectionFile: '/data/mcp-connection.json' }

afterEach(() => {
  vi.unstubAllGlobals()
  document.body.replaceChildren()
})

const render = async (node: ReactNode) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  await act(async () => root.render(node))
  return root
}
const button = (text: string) => [...document.querySelectorAll('button')].find((b) => b.textContent === text)!
const label = (text: string) => [...document.querySelectorAll('label')].find((l) => l.textContent === text)!.querySelector('input')!

it('creates a read-only connection limited to a folder and shows the Codex config once', async () => {
  const tokens: Record<string, unknown>[] = []
  const posted: unknown[] = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
    if (url === '/api/agent-tokens' && init.method === 'POST') {
      const body = JSON.parse(String(init.body))
      posted.push(body)
      tokens.push({ id: 't1', name: body.name, folders: body.folders, can_edit: body.canEdit, created_at: 1, last_used_at: 1 })
      return Response.json({ token: 'agt_secret' })
    }
    if (url === '/api/agent-tokens') return Response.json({ tokens, bridge })
    if (url === '/api/folders') return Response.json([{ id: 'f1', name: 'Drafts' }, { id: 'f2', name: 'Private' }])
    return Response.json({})
  }))
  const root = await render(<AgentTokensSection />)
  try {
    const select = document.querySelector('select[aria-label="Agent"]') as HTMLSelectElement
    await act(async () => {
      select.value = 'codex'
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await act(async () => label('指定文件夹').click())
    await act(async () => label('Drafts').click())
    await act(async () => label('只读').click())
    await act(async () => button('只生成配置').click())

    expect(posted).toEqual([{ name: 'Codex', folders: ['f1'], canEdit: false }])
    const snippet = document.querySelector('.agent-snippet')!.textContent!
    expect(snippet).toContain('[mcp_servers.stetpad]')
    expect(snippet).toContain('STETPAD_TOKEN = "agt_secret"')
    const row = document.querySelector('table.usage tbody tr')!.textContent!
    expect(row).toContain('Drafts')
    expect(row).toContain('只读')
  } finally {
    act(() => root.unmount())
  }
})

it('connects Claude Code in one click and falls back to a command when its CLI is missing', async () => {
  const results = [
    { skill: '/h/.claude/skills/stetpad', mcp: 'claude' },
    { skill: null, mcp: null, manual: { kind: 'command', args: ['claude', 'mcp', 'add', 'stetpad', '--', '/app/Stetpad', '--author', 'Claude Code'] } },
  ]
  const posted: unknown[] = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
    if (url === '/api/agent-connect') {
      posted.push(JSON.parse(String(init.body)))
      return Response.json(results.shift())
    }
    if (url === '/api/agent-tokens') return Response.json({ tokens: [], bridge })
    return Response.json([])
  }))
  const root = await render(<AgentTokensSection />)
  try {
    await act(async () => button('一键连接').click())
    expect(posted).toEqual([{ target: 'claude', folders: null, canEdit: true }])
    expect(document.body.textContent).toContain('已连接 Claude Code，并装好了 Stetpad Skill。重新打开 Claude Code 后生效。')
    await act(async () => button('一键连接').click())
    expect(document.body.textContent).toContain('没能自动写入 Claude Code 的配置。')
    expect(document.querySelector('.agent-snippet')!.textContent).toBe("claude mcp add stetpad -- /app/Stetpad --author 'Claude Code'")
  } finally {
    act(() => root.unmount())
  }
})

it('says connections need the desktop app when the server has no bridge', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => Response.json(url === '/api/agent-tokens' ? { tokens: [], bridge: null } : [])))
  const root = await render(<AgentTokensSection />)
  try {
    expect(document.body.textContent).toContain('只有桌面应用能生成 MCP 连接。')
    expect(document.querySelector('button')).toBeNull()
  } finally {
    act(() => root.unmount())
  }
})
