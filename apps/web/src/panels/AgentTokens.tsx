import { useEffect, useState } from 'react'
import { api, fmtTime, post } from '../api'
import { Button } from '../components/ui/button'
import { confirmAction } from '../components/confirm'
import { Select } from '../components/ui/select'
import { type Bridge, claudeCommand, codexToml, type ConnectTarget, mcpJson, shellQuote, TARGET_AUTHOR } from '../mcpConfig'

interface AgentToken {
  id: string
  name: string
  folders: string[] | null
  can_edit: boolean
  created_at: number
  last_used_at: number
}
interface Folder { id: string; name: string }
interface ConnectResult {
  skill: string | null
  /** 'claude' when registered through its CLI, the config file path for Codex, or null when the user must add it. */
  mcp: string | null
  manual?: { kind: 'command'; args: string[] } | { kind: 'toml'; text: string }
}

const PASTE_HINT: Record<ConnectTarget, string> = {
  claude: '在终端里运行这条命令，然后重新打开 Claude Code。里面的令牌只显示这一次。',
  codex: '把这段加到 ~/.codex/config.toml 里，然后重新打开 Codex。里面的令牌只显示这一次。',
  other: '把这段加到 Agent 的 MCP 配置文件里。里面的令牌只显示这一次。',
}

/** Settings section: tokens that let agents the user runs (Claude Code, Codex) use Stetpad over MCP. */
export function AgentTokensSection() {
  const [tokens, setTokens] = useState<AgentToken[]>([])
  const [bridge, setBridge] = useState<Bridge | null>(null)
  const [folders, setFolders] = useState<Folder[]>([])
  const [target, setTarget] = useState<ConnectTarget>('claude')
  const [allDocs, setAllDocs] = useState(true)
  const [picked, setPicked] = useState<string[]>([])
  const [canEdit, setCanEdit] = useState(true)
  const [created, setCreated] = useState<{ target: ConnectTarget; text: string } | null>(null)
  const [connected, setConnected] = useState<{ target: ConnectTarget; done: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [copied, setCopied] = useState(false)
  const [error, setError] = useState('')

  const load = async (): Promise<void> => {
    const r = await api<{ tokens: AgentToken[]; bridge: Bridge | null }>('/agent-tokens')
    setTokens(r.tokens ?? [])
    setBridge(r.bridge ?? null)
  }
  useEffect(() => {
    load().catch(() => {})
    api<Folder[]>('/folders').then((f) => Array.isArray(f) && setFolders(f.map(({ id, name }) => ({ id, name })))).catch(() => {})
  }, [])

  const folderName = (id: string): string => folders.find((f) => f.id === id)?.name ?? '已删除的文件夹'
  const scopeLabel = (t: AgentToken): string => (t.folders ?? []).map(folderName).join('、')

  const create = async (): Promise<void> => {
    setError('')
    setCopied(false)
    if (!bridge) return
    if (!allDocs && !picked.length) {
      setError('请至少选择一个文件夹')
      return
    }
    try {
      const res = await post<{ token: string }>('/agent-tokens', { name: TARGET_AUTHOR[target], folders: allDocs ? null : picked, canEdit })
      const platform = window.aiw?.platform ?? 'darwin'
      const text = target === 'claude' ? claudeCommand(bridge, res.token, platform) : target === 'codex' ? codexToml(bridge, res.token) : mcpJson(bridge, res.token)
      setCreated({ target, text })
      await load()
    } catch (err) {
      setError(err instanceof Error ? err.message : '生成失败')
    }
  }
  const connect = async (): Promise<void> => {
    setError('')
    setCopied(false)
    setCreated(null)
    setConnected(null)
    if (target === 'other') return
    if (!allDocs && !picked.length) {
      setError('请至少选择一个文件夹')
      return
    }
    setBusy(true)
    try {
      const res = await post<ConnectResult>('/agent-connect', { target, folders: allDocs ? null : picked, canEdit })
      const label = TARGET_AUTHOR[target]
      const skill = res.skill ? `，并装好了 Stetpad Skill` : ''
      if (res.mcp) setConnected({ target, done: `已连接 ${label}${skill}。重新打开 ${label} 后生效。` })
      else if (res.manual) {
        const platform = window.aiw?.platform ?? 'darwin'
        const text = res.manual.kind === 'command' ? res.manual.args.map((a) => shellQuote(a, platform)).join(' ') : res.manual.text
        setConnected({ target, done: `没能自动写入 ${label} 的配置${skill}。请按下面的说明手动添加。` })
        setCreated({ target, text })
      }
      await load()
    } catch (err) {
      setError(err instanceof Error ? err.message : '连接失败')
    } finally {
      setBusy(false)
    }
  }
  const revoke = async (t: AgentToken): Promise<void> => {
    if (!(await confirmAction({ title: `撤销"${t.name}"的连接？`, body: '撤销后，用这个连接的 Agent 就不能再读取或修改文档。', confirmLabel: '撤销', danger: true }))) return
    setError('')
    try {
      await api(`/agent-tokens/${t.id}`, { method: 'DELETE' })
      await load()
    } catch (err) {
      setError(err instanceof Error ? err.message : '撤销失败')
    }
  }

  return (
    <>
      <h3 className="sect">MCP 连接</h3>
      <p className="muted small">
        让在终端里运行的 Claude Code、Codex 等 Agent 读取 Stetpad 的文档并提修订建议。Agent 的修改都以修订建议出现，要你在 Stetpad 里接受；使用时 Stetpad 要保持打开。
      </p>
      {tokens.length > 0 && (
        <table className="usage">
          <thead><tr><th>名称</th><th>范围</th><th>权限</th><th>最近使用</th><th></th></tr></thead>
          <tbody>
            {tokens.map((t) => (
              <tr key={t.id}>
                <td>{t.name}</td>
                {t.folders ? <td translate="no">{scopeLabel(t)}</td> : <td>全部文档</td>}
                <td>{t.can_edit ? '可以提修订建议' : '只读'}</td>
                <td>{fmtTime(t.last_used_at)}</td>
                <td><Button variant="link" size="sm" onClick={() => void revoke(t)}>撤销</Button></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {!bridge ? (
        <p className="muted small">只有桌面应用能生成 MCP 连接。</p>
      ) : (
        <div className="agent-connect">
          <label>
            Agent
            <Select
              aria-label="Agent"
              value={target}
              onValueChange={(v) => setTarget(v as ConnectTarget)}
              options={[{ value: 'claude', label: 'Claude Code' }, { value: 'codex', label: 'Codex' }, { value: 'other', label: '其他 Agent' }]}
            />
          </label>
          <fieldset>
            <legend>能访问</legend>
            <label className="inline"><input type="radio" checked={allDocs} onChange={() => setAllDocs(true)} />全部文档</label>
            <label className="inline"><input type="radio" checked={!allDocs} disabled={!folders.length} onChange={() => setAllDocs(false)} />指定文件夹</label>
            {!allDocs && (
              <div className="agent-folders">
                {folders.map((f) => (
                  <label key={f.id} className="inline">
                    <input
                      type="checkbox"
                      checked={picked.includes(f.id)}
                      onChange={(e) => setPicked(e.target.checked ? [...picked, f.id] : picked.filter((p) => p !== f.id))}
                    />
                    <span translate="no">{f.name}</span>
                  </label>
                ))}
              </div>
            )}
          </fieldset>
          <fieldset>
            <legend>权限</legend>
            <label className="inline"><input type="radio" checked={canEdit} onChange={() => setCanEdit(true)} />可以提修订建议</label>
            <label className="inline"><input type="radio" checked={!canEdit} onChange={() => setCanEdit(false)} />只读</label>
          </fieldset>
          <div className="row wrap">
            {target !== 'other' && <Button variant="default" disabled={busy} onClick={() => void connect()}>一键连接</Button>}
            <Button onClick={() => { setConnected(null); void create() }}>{target === 'other' ? '生成连接' : '只生成配置'}</Button>
            {error && <span className="error">{error}</span>}
          </div>
        </div>
      )}
      {connected && <p className="small" style={{ marginTop: 8 }}>{connected.done}</p>}
      {created && (
        <div style={{ marginTop: 8 }}>
          <pre className="agent-snippet" translate="no">{created.text}</pre>
          <div className="row wrap">
            <Button onClick={() => { void navigator.clipboard.writeText(created.text); setCopied(true) }}>{copied ? '已复制' : '复制'}</Button>
            <span className="muted small">{PASTE_HINT[created.target]}</span>
          </div>
        </div>
      )}
    </>
  )
}
