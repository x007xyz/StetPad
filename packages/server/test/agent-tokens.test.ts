import { listChanges, projectBlocks } from '@stetpad/crdt'
import { HocuspocusProvider } from '@hocuspocus/provider'
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { startServer, type RunningServer } from '../src'

const TOKEN = 'local-agent-token-test'
const TSX = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href
const BRIDGE = join(__dirname, '../src/mcp.ts')

describe('agent tokens and the library MCP bridge', () => {
  let server: RunningServer
  let dir: string
  let base = ''
  const call = async (path: string, init: RequestInit & { token?: string } = {}) => {
    const res = await fetch(base + path, { ...init, headers: { authorization: `Bearer ${init.token ?? TOKEN}`, ...(init.body ? { 'content-type': 'application/json' } : {}) } })
    return { status: res.status, body: (await res.json()) as Record<string, any> }
  }
  const post = (path: string, body: unknown, token?: string) => call(path, { method: 'POST', body: JSON.stringify(body), token })
  const ids = { a: '', b: '', loose: '', folderA: '', folderB: '' }

  const mcp = async (agentToken: string, connectionFile = join(dir, 'mcp-connection.json')) => {
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
    const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js')
    const client = new Client({ name: 'test', version: '0' })
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: ['--import', TSX, BRIDGE, '--connect', connectionFile, '--author', 'Claude Code'],
      env: { ...process.env, STETPAD_TOKEN: agentToken } as Record<string, string>,
    }))
    return client
  }
  const textOf = (r: unknown) => JSON.stringify((r as { content?: unknown }).content)

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'aiw-agt-'))
    server = await startServer({ dataDir: dir, port: 0, token: TOKEN })
    base = `http://127.0.0.1:${server.port}`
    ids.folderA = (await post('/api/folders', { name: 'Drafts' })).body.id
    ids.folderB = (await post('/api/folders', { name: 'Private' })).body.id
    const create = async (title: string, folderId?: string) => (await post('/api/import/create', { title, ...(folderId ? { folderId } : {}), blocks: [{ type: 'paragraph', attrs: {}, delta: [{ insert: `${title} body.` }] }] })).body.id as string
    ids.a = await create('Alpha', ids.folderA)
    ids.b = await create('Beta', ids.folderB)
    ids.loose = await create('Loose')
  })
  afterAll(async () => {
    await server.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('validates the scope and is managed by the app only', async () => {
    expect((await post('/api/agent-tokens', { name: '' })).status).toBe(400)
    expect((await post('/api/agent-tokens', { name: 'x', folders: [] })).status).toBe(400)
    expect((await post('/api/agent-tokens', { name: 'x', folders: ['not-mine'] })).status).toBe(400)
    const clipper = (await post('/api/clipper/tokens', { name: 'browser' })).body.token as string
    expect((await post('/api/agent-tokens', { name: 'x' }, clipper)).status).toBe(403)
    expect((await call('/api/agent-tokens')).body.bridge).toBeNull()
  })

  it('lets a read-only folder token read only its folder through MCP', async () => {
    const created = (await post('/api/agent-tokens', { name: 'Reader', folders: [ids.folderA], canEdit: false })).body
    expect(created.token).toMatch(/^agt_/)
    const lib = (await call('/api/agent/library', { token: created.token })).body
    expect(lib.canEdit).toBe(false)
    expect(lib.docs.map((d: { id: string }) => d.id)).toEqual([ids.a])
    expect((await call('/api/agent/search?q=body', { token: created.token })).body.results.map((r: { id: string }) => r.id)).toEqual([ids.a])
    // The general API stays closed to agent tokens.
    expect((await call('/api/docs', { token: created.token })).status).toBe(401)

    const client = await mcp(created.token)
    try {
      const names = (await client.listTools()).tools.map((t) => t.name)
      expect(names).toEqual(expect.arrayContaining(['library_list', 'library_search', 'document_read']))
      expect(names).not.toContain('document_replace_block')
      expect(textOf(await client.callTool({ name: 'document_read', arguments: { doc_id: ids.a } }))).toContain('Alpha body.')
      const denied = await client.callTool({ name: 'document_read', arguments: { doc_id: ids.b } })
      expect(denied.isError).toBe(true)
      expect(textOf(denied)).toContain('outside what this connection may use')
    } finally {
      await client.close()
    }
  }, 30_000)

  it('turns edits of a library token into suggestions and stops working once revoked', async () => {
    const created = (await post('/api/agent-tokens', { name: 'Claude Code' })).body
    expect((await call('/api/agent-tokens')).body.tokens.map((t: { name: string }) => t.name)).toContain('Claude Code')
    const owner = new Y.Doc()
    const provider = new HocuspocusProvider({ url: base.replace('http', 'ws') + '/collab', name: ids.loose, document: owner, token: TOKEN })
    const client = await mcp(created.token)
    try {
      const read = textOf(await client.callTool({ name: 'document_read', arguments: { doc_id: ids.loose } }))
      const blockId = /\[([\w-]+)\] Loose body\./.exec(read)![1]!
      await client.callTool({ name: 'document_replace_block', arguments: { doc_id: ids.loose, block_id: blockId, content: 'Loose text.', reason: 'clearer' } })
      const deadline = Date.now() + 10_000
      while (listChanges(owner).length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50))
      expect(listChanges(owner)[0]).toMatchObject({ author: 'Claude Code', reason: 'clearer' })
      expect(projectBlocks(owner, 'original')[0]!.text).toBe('Loose body.')

      await call(`/api/agent-tokens/${created.id}`, { method: 'DELETE' })
      const after = await client.callTool({ name: 'library_list', arguments: {} })
      expect(after.isError).toBe(true)
      expect(textOf(after)).toContain('revoked')
    } finally {
      await client.close()
      provider.destroy()
    }
  }, 30_000)

  it('cannot join collaboration, only read and suggest through the bridge', async () => {
    const created = (await post('/api/agent-tokens', { name: 'Sneaky' })).body
    const docId = (await post('/api/import/create', { title: 'Guarded', blocks: [{ type: 'paragraph', attrs: {}, delta: [{ insert: 'Guarded body.' }] }] })).body.id as string
    let denied = false
    const provider = new HocuspocusProvider({
      url: base.replace('http', 'ws') + '/collab', name: docId, document: new Y.Doc(), token: created.token,
      onAuthenticationFailed: () => { denied = true },
    })
    const owner = new Y.Doc()
    const ownerProvider = new HocuspocusProvider({ url: base.replace('http', 'ws') + '/collab', name: docId, document: owner, token: TOKEN })
    try {
      const deadline = Date.now() + 10_000
      while (!(denied && ownerProvider.isSynced) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50))
      expect(denied).toBe(true)

      const tool = (name: string, args: unknown, token = created.token, author = 'Agent') =>
        call(`/api/agent/docs/${docId}/tools/${name}`, { method: 'POST', body: JSON.stringify({ args, author, session: 's' }), token })
      expect((await tool('document_withdraw', { change_ids: ['x'] }, (await post('/api/agent-tokens', { name: 'R', canEdit: false })).body.token)).status).toBe(403)
      expect((await tool('document_replace_block', { block_id: 1 })).status).toBe(400)
      expect((await tool('no_such_tool', {})).status).toBe(404)
      const read = (await tool('document_read', {})).body.result as string
      const blockId = /\[([\w-]+)\]/.exec(read)![1]!
      expect((await tool('document_edit_text', { block_id: blockId, old_text: 'body', new_text: 'prose' }, created.token, '我')).body.result).toMatchObject({ ok: true })
      const until = Date.now() + 10_000
      while (!listChanges(owner).length && Date.now() < until) await new Promise((r) => setTimeout(r, 50))
      expect(listChanges(owner).find((c) => c.inserted.includes('prose'))).toMatchObject({ author: 'External agent' })
      expect(projectBlocks(owner, 'original')[0]!.text).toBe('Guarded body.')
    } finally {
      provider.destroy()
      ownerProvider.destroy()
    }
  }, 30_000)

  it('searches only the scoped folders, however many other documents match', async () => {
    for (let i = 0; i < 31; i++) await post('/api/import/create', { title: `Crowd ${i}`, blocks: [{ type: 'paragraph', attrs: {}, delta: [{ insert: 'crowded phrase' }] }] })
    const inside = (await post('/api/import/create', { title: 'Inside', folderId: ids.folderA, blocks: [{ type: 'paragraph', attrs: {}, delta: [{ insert: 'crowded phrase' }] }] })).body.id
    const created = (await post('/api/agent-tokens', { name: 'Scoped', folders: [ids.folderA] })).body
    const results = (await call('/api/agent/search?q=crowded', { token: created.token })).body.results
    expect(results.map((r: { id: string }) => r.id)).toEqual([inside])
  })

  it('refuses bridge tools once the token is revoked or the document leaves the scope', async () => {
    const tool = (docId: string, token: string) =>
      call(`/api/agent/docs/${docId}/tools/document_outline`, { method: 'POST', body: JSON.stringify({ args: {} }), token })
    const revoked = (await post('/api/agent-tokens', { name: 'Gone' })).body
    const scoped = (await post('/api/agent-tokens', { name: 'Drafts only', folders: [ids.folderA] })).body
    try {
      expect((await tool(ids.loose, revoked.token)).status).toBe(200)
      expect((await tool(ids.a, scoped.token)).status).toBe(200)
      await call(`/api/agent-tokens/${revoked.id}`, { method: 'DELETE' })
      expect((await tool(ids.loose, revoked.token)).status).toBe(401)
      await call(`/api/docs/${ids.a}/folder`, { method: 'PUT', body: JSON.stringify({ folderId: ids.folderB }) })
      expect((await tool(ids.a, scoped.token)).status).toBe(404)
    } finally {
      await call(`/api/docs/${ids.a}/folder`, { method: 'PUT', body: JSON.stringify({ folderId: ids.folderA }) })
    }
  }, 30_000)

  it('refuses edits on a read-only connection whose bridge started before Stetpad', async () => {
    const created = (await post('/api/agent-tokens', { name: 'Early reader', canEdit: false })).body
    const early = join(dir, 'early-connection.json')
    const client = await mcp(created.token, early)
    try {
      expect((await client.listTools()).tools.map((t) => t.name)).toContain('document_replace_block')
      copyFileSync(join(dir, 'mcp-connection.json'), early)
      const r = await client.callTool({ name: 'document_replace_block', arguments: { doc_id: ids.loose, block_id: 'x', content: 'y', reason: 'z' } })
      expect(r.isError).toBe(true)
      expect(textOf(r)).toContain('read-only')
    } finally {
      await client.close()
    }
  }, 30_000)
})
