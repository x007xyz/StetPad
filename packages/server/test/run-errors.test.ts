import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { startServer, type RunningServer } from '../src'

const KEY = 'configured-provider-test-key'
const REASON = 'Provider rejected this account'
const extraSecrets = ['sk-unconfigured-test-key', 'mock-bearer-token', 'mock-query-token']
let message = ''
const upstream = createServer((_req, res) => {
  res.writeHead(401, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ error: { message } }))
})
let server: RunningServer
let dir: string

const call = (path: string, init: RequestInit = {}) => fetch(`http://127.0.0.1:${server.port}/api${path}`, {
  ...init,
  headers: { authorization: `Bearer ${server.token}`, 'content-type': 'application/json' },
  signal: AbortSignal.timeout(4_000),
})
const post = async (path: string, body: unknown) => {
  const res = await call(path, { method: 'POST', body: JSON.stringify(body) })
  expect(res.status).toBe(200)
  return res.json()
}

beforeAll(async () => {
  upstream.listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  const { port } = upstream.address() as { port: number }
  dir = mkdtempSync(join(tmpdir(), 'aiw-run-errors-'))
  server = await startServer({ dataDir: dir, port: 0 })
  const saved = await call('/settings', {
    method: 'PUT',
    body: JSON.stringify({
      customProviders: [{ id: 'mock', name: 'Mock', baseURL: `http://127.0.0.1:${port}/v1`, models: [{ id: 'chat' }], apiKey: KEY }],
    }),
  })
  expect(saved.status).toBe(200)
})

afterAll(async () => {
  await server.close()
  await new Promise<void>((resolve) => upstream.close(() => resolve()))
  rmSync(dir, { recursive: true, force: true })
})

async function runWith401(scope: string, providerMessage: string) {
  message = providerMessage
  const folder = scope === 'folder' ? await post('/folders', { name: 'Test folder' }) : null
  const doc = await post('/docs', { title: 'Test doc', folderId: folder?.id })
  const path = folder ? `/folders/${folder.id}/runs` : `/docs/${doc.id}/runs`
  const { runId, chatId } = await post(path, { instruction: 'Summarize', modelId: 'custom-mock:chat' })
  const events = await (await call(`/runs/${runId}/events`)).text()
  expect(events).toContain('event: run.finished')
  const response = await call(chatId ? `${path}?chat=${chatId}` : path)
  expect(response.status).toBe(200)
  const { runs } = await response.json()
  return { runId, runs, events }
}

it.each(['document', 'folder'])('persists a safe 401 reason for a %s run', async (scope) => {
  const reason = `${REASON}: ${KEY}; ${extraSecrets[0]}; Bearer ${extraSecrets[1]}; api_key=${extraSecrets[2]}`
  const { runId, runs, events } = await runWith401(scope, scope === 'document' ? reason + ' ' + 'x'.repeat(550) : reason)
  expect(runs).toEqual([expect.objectContaining({ id: runId, status: 'error', summary: expect.stringContaining(REASON) })])
  expect(events).toContain(REASON)
  for (const secret of [KEY, ...extraSecrets]) {
    expect(runs[0].summary).not.toContain(secret)
    expect(events).not.toContain(secret)
  }
  expect(runs[0].summary.length).toBeLessThanOrEqual(501)
})

it('keeps the generic failure message if the 401 has no usable reason', async () => {
  const { runId, runs } = await runWith401('document', ' \n ')
  expect(runs).toEqual([expect.objectContaining({ id: runId, status: 'error', summary: '运行出错。' })])
})
