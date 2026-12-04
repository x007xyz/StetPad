import { listChanges, projectBlocks } from '@stetpad/crdt'
import { HocuspocusProvider } from '@hocuspocus/provider'
import { mkdtempSync, rmSync } from 'node:fs'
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

  const mcp = async (agentToken: string) => {
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
    const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js')
    const client = new Client({ name: 'test', version: '0' })
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: ['--import', TSX, BRIDGE, '--connect', join(dir, 'mcp-connection.json'), '--author', 'Claude Code'],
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
})
