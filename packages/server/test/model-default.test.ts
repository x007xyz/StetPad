import { HocuspocusProvider } from '@hocuspocus/provider'
import { commentOnBlock, insertBlock, listComments } from '@stetpad/crdt'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'
import * as Y from 'yjs'
import { startServer, type RunningServer } from '../src'
import { providerKeyNames } from '../src/models'
import { stubAgentDiscovery } from './stub-agent-discovery'

stubAgentDiscovery()

const saved = 'custom-mock:saved'
const fallback = 'custom-mock:fallback'
const reply = 'Mock summary'
const requestedModels: string[] = []
const upstream = createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const { model } = JSON.parse(Buffer.concat(chunks).toString())
  requestedModels.push(model)
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  const chunk = { id: 'mock', object: 'chat.completion.chunk', created: 0, model }
  res.write(`data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: { role: 'assistant', content: reply }, finish_reason: null }] })}\n\n`)
  res.write(`data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`)
  res.end('data: [DONE]\n\n')
})
let server: RunningServer
let dir: string

const call = (path: string, method = 'GET', body?: unknown) => fetch(`http://127.0.0.1:${server.port}/api${path}`, {
  method,
  body: body === undefined ? undefined : JSON.stringify(body),
  headers: { authorization: `Bearer ${server.token}`, 'content-type': 'application/json' },
  signal: AbortSignal.timeout(4_000),
})

const post = async (path: string, body: unknown) => {
  const res = await call(path, 'POST', body)
  expect(res.status).toBe(200)
  return res.json()
}

beforeAll(async () => {
  upstream.listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  const { port } = upstream.address() as { port: number }
  dir = mkdtempSync(join(tmpdir(), 'aiw-model-default-'))
  server = await startServer({ dataDir: dir, port: 0 })
  expect((await call('/settings', 'PUT', {
    model: saved,
    disabledProviders: providerKeyNames().map((p) => p.provider),
    customProviders: [{ id: 'mock', name: 'Mock', baseURL: `http://127.0.0.1:${port}/v1`, models: [{ id: 'fallback' }, { id: 'saved' }] }],
  })).status).toBe(200)
  expect((await (await call('/models')).json()).default).toBe(saved)
  expect((await call('/settings', 'PUT', { disabledModels: [saved] })).status).toBe(200)
})

afterAll(async () => {
  await server?.close()
  await new Promise<void>((resolve) => upstream.close(() => resolve()))
  if (dir) rmSync(dir, { recursive: true, force: true })
})

async function runPath(scope: string) {
  const folder = scope === 'folder' ? await post('/folders', { name: 'Test folder' }) : null
  const doc = await post('/docs', { title: 'Test doc', folderId: folder?.id })
  return folder ? `/folders/${folder.id}/runs` : `/docs/${doc.id}/runs`
}

it.each(['document', 'folder'])('uses the advertised default for an implicit %s run', async (scope) => {
  const catalog = await call('/models')
  expect(catalog.status).toBe(200)
  expect((await catalog.json()).default).toBe(fallback)

  const before = requestedModels.length
  const { runId } = await post(await runPath(scope), { instruction: 'Summarize' })
  const events = await (await call(`/runs/${runId}/events`)).text()
  expect(events).toContain('"status":"done"')
  expect(events).toContain(`"model":"${fallback}"`)
  expect(requestedModels.slice(before)).toEqual(['fallback'])
})

it.each(['document', 'folder'])('rejects the explicitly disabled model for a %s run', async (scope) => {
  const before = requestedModels.length
  const res = await call(await runPath(scope), 'POST', { instruction: 'Summarize', modelId: saved })
  expect(res.status).toBe(409)
  expect(await res.json()).toEqual({ error: `model ${saved} is switched off` })
  expect(requestedModels).toHaveLength(before)
})

it('uses the same default for an @AI comment', async () => {
  const { id } = await post('/docs', { title: 'Test comment' })
  const document = new Y.Doc()
  const provider = new HocuspocusProvider({ url: `ws://127.0.0.1:${server.port}/collab`, name: id, document, token: server.token })
  try {
    await expect.poll(() => provider.synced).toBe(true)
    insertBlock(document, 1, 'test-block', 'Example text')
    const comment = commentOnBlock(document, 'test-block', 'Example', '我', '@AI Summarize')!
    const before = requestedModels.length
    expect(await post(`/docs/${id}/comments/${comment}/notify`, {})).toEqual({ ai: true })
    await expect.poll(() => listComments(document).find((c) => c.id === comment)?.replies[0]?.text).toBe(reply)
    expect(requestedModels.slice(before)).toEqual(['fallback'])
  } finally {
    provider.destroy()
    document.destroy()
  }
})
