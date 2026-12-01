import { expect, test } from '@playwright/test'
import { once } from 'node:events'
import { createServer, type Server } from 'node:http'

const headers = { Authorization: 'Bearer dev' }

type Message = { role: string; content?: unknown; tool_calls?: unknown[] }

/** Plays the model: reads the document, proposes two edits, then summarizes. */
function fakeModel(log: Message[][]): Server {
  return createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    const body = JSON.parse(Buffer.concat(chunks).toString() || '{}') as { model?: string; messages?: Message[] }
    const messages = body.messages ?? []
    log.push(messages)
    const toolResults = messages.filter((m) => m.role === 'tool').map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
    const base = { id: 'fake', object: 'chat.completion.chunk', created: 0, model: body.model ?? 'writer' }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const send = (delta: unknown, finish: string | null = null) => res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`)
    const call = (index: number, name: string, args: unknown) =>
      send({ ...(index === 0 ? { role: 'assistant' } : {}), tool_calls: [{ index, id: `call_${name}_${index}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] })
    if (toolResults.length === 0) {
      call(0, 'read_blocks', {})
      send({}, 'tool_calls')
    } else if (toolResults.length === 1) {
      // read_blocks lists one block per line as `[id] text`.
      const lines = [...toolResults[0]!.matchAll(/^\[(\S+)\] (.*)$/gm)]
      const blockOf = (text: string) => lines.find((m) => m[2]!.includes(text))?.[1] ?? ''
      call(0, 'edit_text', { block_id: blockOf('Teh first'), old_text: 'Teh', new_text: 'The', reason: 'Fix a typo' })
      call(1, 'edit_text', { block_id: blockOf('quikc'), old_text: 'quikc', new_text: 'quick', reason: 'Fix a typo' })
      send({}, 'tool_calls')
    } else {
      send({ role: 'assistant', content: '改好了两处拼写。' })
      send({}, 'stop')
    }
    res.end('data: [DONE]\n\n')
  })
}

test('AI proposes revisions that are accepted and rejected one by one', async ({ page, request }) => {
  const log: Message[][] = []
  const upstream = fakeModel(log)
  upstream.listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  const { port } = upstream.address() as { port: number }
  try {
    await expect(await request.put('/api/settings', {
      headers,
      data: { model: 'custom-fake:writer', customProviders: [{ id: 'fake', name: 'Fake', baseURL: `http://127.0.0.1:${port}/v1`, models: [{ id: 'writer' }], apiKey: 'sk-fake' }] },
    })).toBeOK()
    const created = await request.post('/api/import/create', {
      headers,
      data: {
        title: 'AI revision flow',
        blocks: [
          { type: 'paragraph', attrs: {}, delta: [{ insert: 'Teh first sentence.' }] },
          { type: 'paragraph', attrs: {}, delta: [{ insert: 'A quikc second one.' }] },
        ],
      },
    })
    await expect(created).toBeOK()
    const { id } = await created.json()

    await page.addInitScript(() => localStorage.setItem('aiw.lang', 'zh'))
    await page.goto(`/?token=dev#/d/${id}`)
    const editor = page.locator('.ProseMirror')
    await expect(editor.locator('p').first()).toHaveText('Teh first sentence.')

    await page.getByRole('button', { name: 'AI', exact: true }).click()
    const input = page.getByPlaceholder(/让 AI 修改这篇文档/)
    await input.fill('改正拼写错误')
    await input.press('Enter')
    await expect(page.getByText('改好了两处拼写。')).toBeVisible()

    // Suggestions only: the original text stays until someone decides.
    await expect(editor.locator('.tc-ins')).toHaveText(['The', 'quick'])
    await expect(editor.locator('.tc-del')).toHaveText(['Teh', 'quikc'])

    await page.getByRole('button', { name: '修订', exact: true }).click()
    const accept = page.getByRole('button', { name: '接受这条修订' })
    const reject = page.getByRole('button', { name: '拒绝这条修订' })
    await expect(accept).toHaveCount(2)
    await accept.first().click()
    await expect(accept).toHaveCount(1)
    await reject.first().click()
    await expect(accept).toHaveCount(0)

    await expect(editor.locator('p')).toHaveText(['The first sentence.', 'A quikc second one.'])
    await expect(editor.locator('.tc-ins, .tc-del')).toHaveCount(0)
    await page.reload()
    await expect(page.locator('.ProseMirror p')).toHaveText(['The first sentence.', 'A quikc second one.'])
    expect(log).toHaveLength(3)
  } finally {
    await new Promise<void>((resolve) => upstream.close(() => resolve()))
  }
})
