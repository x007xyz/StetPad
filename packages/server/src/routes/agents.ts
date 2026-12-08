import { randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { Hono } from 'hono'
import { z } from 'zod'
import type { Adapters } from '../adapters'
import type { ServerConfig } from '../app'
import type { BridgeSessions } from '../bridge-sessions'
import { BRIDGE_TOOLS } from '../bridge-tools'
import { addToClaude, bridgeLaunch, claudeAddArgs, codexBlock, codexConfigFile, type ConnectTarget, installSkill, skillDest, TARGET_LABEL, writeCodexConfig } from '../connect'
import type { AgentScope, DocRow, Store, User } from '../db'
import { parseStoredAgents } from '../external'
import type { Api, Env, RouteDeps } from './context'
import { backfillSearchText } from './library'

export type AgentAccess = ReturnType<typeof agentAccess>

/** Who an external agent's token belongs to, and which documents it covers. */
export function agentAccess(store: Store) {
  /** Whether an agent token's scope covers a document. */
  const inScope = (scope: AgentScope, doc: DocRow): boolean =>
    (!scope.folders || (!!doc.folder_id && scope.folders.includes(doc.folder_id))) && (!scope.docs || scope.docs.includes(doc.id))

  /** Tokens of running external agents, each covering the one document it was started on. Never stored. */
  const runTokens = new Map<string, { user: User; scope: AgentScope }>()
  const agentByToken = async (token: string): Promise<{ user: User; scope: AgentScope } | null> =>
    token.startsWith('agr_') ? runTokens.get(token) ?? null : store.userByAgentToken(token)

  return { inScope, runTokens, agentByToken }
}

/** External agents: MCP tokens and one-click connect, ACP runs, and the API their MCP bridge calls. */
export function registerAgentRoutes(
  app: Hono<Env>,
  api: Api,
  { store, external, docFor, notFound }: RouteDeps,
  { access, adapters, bridge, localToken, connectionFile, port, config }: {
    access: AgentAccess
    adapters: Adapters
    bridge: BridgeSessions
    localToken: string
    /** Where bridges find this server. */
    connectionFile: string
    port: () => number
    config: Pick<ServerConfig, 'mcpCommand' | 'homeDir' | 'skillDir'>
  },
): void {
  const { inScope, runTokens, agentByToken } = access
  // --- external agent (MCP) tokens: managed from the app only
  /** The scope in a token request: every document, or folders the user owns. A string is the error. */
  const agentScope = async (userId: string, body: { folders?: unknown; canEdit?: unknown }): Promise<{ folders: string[] | null; canEdit: boolean } | string> => {
    const canEdit = body.canEdit !== false
    if (body.folders === null || body.folders === undefined) return { folders: null, canEdit }
    if (!Array.isArray(body.folders) || !body.folders.every((f) => typeof f === 'string')) return '文件夹格式不正确'
    const own = new Set((await store.listFolders(userId)).map((f) => f.id))
    const folders = [...new Set(body.folders as string[])].filter((f) => own.has(f))
    return folders.length ? { folders, canEdit } : '请至少选择一个文件夹'
  }
  api.get('/agent-tokens', async (c) => {
    if (c.get('token') !== localToken) return c.json({ error: 'forbidden' }, 403)
    return c.json({
      tokens: await store.listAgentTokens(c.get('user').id),
      bridge: config.mcpCommand ? { ...config.mcpCommand, connectionFile } : null,
    })
  })
  api.post('/agent-tokens', async (c) => {
    if (c.get('token') !== localToken) return c.json({ error: 'forbidden' }, 403)
    const body = await c.req.json<{ name?: unknown; folders?: unknown; canEdit?: unknown }>().catch(() => null)
    if (!body || typeof body !== 'object') return c.json({ error: 'bad request' }, 400)
    if (typeof body.name !== 'string' || !body.name.trim()) return c.json({ error: '请填写名称' }, 400)
    const scope = await agentScope(c.get('user').id, body)
    if (typeof scope === 'string') return c.json({ error: scope }, 400)
    return c.json(await store.createAgentToken(c.get('user').id, { name: body.name, ...scope }))
  })
  // One click: a token, the skill, and the MCP registration in the agent's own config.
  api.post('/agent-connect', async (c) => {
    if (c.get('token') !== localToken) return c.json({ error: 'forbidden' }, 403)
    if (!config.mcpCommand) return c.json({ error: '只有桌面应用能连接外部 Agent' }, 501)
    const body = await c.req.json<{ target?: unknown; folders?: unknown; canEdit?: unknown }>().catch(() => null)
    if (!body || (body.target !== 'claude' && body.target !== 'codex')) return c.json({ error: '不支持这个 Agent' }, 400)
    const target = body.target as ConnectTarget
    const scope = await agentScope(c.get('user').id, body)
    if (typeof scope === 'string') return c.json({ error: scope }, 400)
    const home = config.homeDir ?? homedir()
    const created = await store.createAgentToken(c.get('user').id, { name: TARGET_LABEL[target], ...scope })
    const launch = bridgeLaunch({ ...config.mcpCommand, connectionFile }, created.token, TARGET_LABEL[target])
    let skill: string | null = null
    if (config.skillDir) {
      try {
        skill = skillDest(target, home)
        if (!installSkill(config.skillDir, skill)) skill = null
      } catch (err) {
        console.error('installing the agent skill failed', err)
        skill = null
      }
    }
    if (target === 'claude') {
      const added = await addToClaude(launch)
      if (added.ok) return c.json({ id: created.id, skill, mcp: 'claude' })
      // Claude Code's CLI is missing or failed: the user runs the command themselves.
      return c.json({ id: created.id, skill, mcp: null, manual: { kind: 'command', args: ['claude', ...claudeAddArgs(launch)] }, reason: added.output.slice(0, 300) })
    }
    const file = codexConfigFile(home)
    try {
      writeCodexConfig(file, launch)
      return c.json({ id: created.id, skill, mcp: file })
    } catch (err) {
      return c.json({ id: created.id, skill, mcp: null, manual: { kind: 'toml', text: codexBlock(launch) }, reason: err instanceof Error ? err.message : String(err) })
    }
  })
  api.delete('/agent-tokens/:id', async (c) => {
    if (c.get('token') !== localToken) return c.json({ error: 'forbidden' }, 403)
    const id = c.req.param('id')
    await store.deleteAgentToken(c.get('user').id, id)
    await bridge.drop((tokenId) => tokenId === id)
    return c.json({ ok: true })
  })

  // --- external agents (ACP): the user's own agent edits this document through MCP
  api.post('/docs/:id/external-runs', async (c) => {
    const d = await docFor(c, c.req.param('id'))
    if (!d) return notFound(c)
    const body = await c.req.json<{ agent: string; prompt: string }>().catch(() => null)
    if (!body || typeof body !== 'object') return c.json({ error: 'bad request' }, 400)
    const { agent: agentId, prompt } = body
    if (!config.mcpCommand) return c.json({ error: '这个安装没有配置外部 Agent 的桥接程序' }, 501)
    if (!prompt?.trim()) return c.json({ error: '请输入指令' }, 400)
    const userAgents = parseStoredAgents(await store.getSetting(c.get('user').id, 'external-agents'))
    const runToken = 'agr_' + randomBytes(24).toString('base64url')
    const tokenId = 'run:' + randomBytes(8).toString('hex')
    runTokens.set(runToken, { user: c.get('user'), scope: { tokenId, folders: null, docs: [d.doc.id], canEdit: true } })
    const endRun = (): void => {
      runTokens.delete(runToken)
      void bridge.drop((t) => t === tokenId)
    }
    try {
      const id = await external.start(agentId, prompt.trim(), d.doc.id, {
        ...config.mcpCommand,
        args: [...config.mcpCommand.args, '--url', `http://127.0.0.1:${port()}`, '--token', runToken, '--doc', d.doc.id],
      }, userAgents, endRun)
      return c.json({ id })
    } catch (err) {
      endRun()
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 409)
    }
  })
  api.get('/external-runs/:eid', (c) => {
    const run = external.get(c.req.param('eid'))
    return run ? c.json(run) : notFound(c)
  })
  api.post('/external-runs/:eid/cancel', (c) => c.json({ cancelled: external.cancel(c.req.param('eid')) }))
  // One-click download of an ACP adapter; GET /models reports progress.
  api.post('/external-agents/:id/install', (c) => {
    if (c.get('token') !== localToken) return c.json({ error: 'forbidden' }, 403)
    const id = c.req.param('id')
    try {
      adapters.install(id)
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400)
    }
    return c.json(adapters.status(id))
  })

  // --- the MCP bridge of an external agent: only what its token's scope covers. Mounted before /api.
  const agentApi = new Hono<{ Variables: { agent: { user: User; scope: AgentScope } } }>()
  agentApi.use('*', async (c, next) => {
    const header = c.req.header('authorization') ?? ''
    const found = await agentByToken(header.startsWith('Bearer ') ? header.slice(7) : '')
    if (!found) return c.json({ error: 'unauthorized' }, 401)
    c.set('agent', found)
    await next()
  })
  agentApi.get('/library', async (c) => {
    const { user, scope } = c.get('agent')
    const docs = (await store.listDocs(user.id)).filter((d) => inScope(scope, d))
    const folders = (await store.listFolders(user.id)).filter(
      (f) => (!scope.folders || scope.folders.includes(f.id)) && (!scope.docs || docs.some((d) => d.folder_id === f.id)),
    )
    return c.json({
      canEdit: scope.canEdit,
      folders: folders.map((f) => ({ id: f.id, name: f.name })),
      docs: docs.map((d) => ({ id: d.id, title: d.title, folderId: d.folder_id, updatedAt: d.updated_at })),
    })
  })
  agentApi.get('/search', async (c) => {
    const { user, scope } = c.get('agent')
    const q = (c.req.query('q') ?? '').trim()
    if (!q) return c.json({ results: [] })
    await backfillSearchText(store, user.id)
    const hits = (await store.searchDocs(user.id, q, 'doc', scope.docs ? 1000 : 30, scope.folders)).filter((h) => !scope.docs || scope.docs.includes(h.id))
    return c.json({ results: hits.slice(0, 20).map((h) => ({ id: h.id, title: h.title, folderId: h.folder_id, snippet: h.snippet })) })
  })
  // The bridge's document tools run here, on the server's replica: edits can only be suggestions.
  agentApi.post('/docs/:id/tools/:name', async (c) => {
    const { user, scope } = c.get('agent')
    const doc = await store.getDoc(c.req.param('id'))
    if (!doc || doc.user_id !== user.id || !inScope(scope, doc)) return c.json({ error: 'not found' }, 404)
    const tool = BRIDGE_TOOLS.find((t) => t.name === c.req.param('name'))
    if (!tool) return c.json({ error: 'unknown tool' }, 404)
    if (tool.edits && !scope.canEdit) return c.json({ error: 'read-only' }, 403)
    const body = await c.req.json<{ args?: unknown; author?: unknown; session?: unknown }>().catch(() => null)
    const args = z.object(tool.shape).safeParse(body?.args ?? {})
    if (!args.success) return c.json({ error: args.error.message }, 400)
    const named = typeof body?.author === 'string' ? body.author.trim().slice(0, 60) : ''
    // The desktop user's own suggestions carry the name '我'; an agent can't take it and withdraw them.
    const author = named && named !== '我' ? named : 'External agent'
    const session = typeof body?.session === 'string' ? body.session.slice(0, 64) : ''
    const tools = await bridge.tools(scope.tokenId, session, doc.id, author)
    return c.json({ result: tool.run(tools, args.data) })
  })
  app.route('/api/agent', agentApi)
}
