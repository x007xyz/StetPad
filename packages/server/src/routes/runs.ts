import { type CommentView, listComments } from '@stetpad/crdt'
import { streamSSE } from 'hono/streaming'
import { AgentRuntime, cleanContext, contextNote } from '../agent'
import { AI_MENTION, handleAiMention } from '../mentions'
import type { Api, Ctx, RouteDeps } from './context'

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/** The built-in agent's runs and chats, and @AI in comments. */
export function registerRunRoutes(api: Api, { store, agent, collab, docFor, folderFor, notFound, defaultModelFor }: RouteDeps): void {
  // --- AI mentions: a comment that says @AI asks the AI to act on it
  api.post('/docs/:id/comments/:cid/notify', async (c) => {
    const d = await docFor(c, c.req.param('id'))
    if (!d) return notFound(c)
    const user = c.get('user')
    const body = await c.req.json<{ reply?: unknown }>().catch(() => ({} as { reply?: unknown }))
    if (body.reply !== undefined && !(Number.isInteger(body.reply) && (body.reply as number) >= 0)) return c.json({ error: 'bad reply' }, 400)
    const reply = body.reply as number | undefined
    const commentId = c.req.param('cid')
    // The client writes the comment locally and asks right after, so the server may not have it yet.
    const readComment = (): Promise<CommentView | null> =>
      collab.withDoc(d.doc.id, (doc) => listComments(doc).find((x) => x.id === commentId) ?? null)
    let comment = await readComment()
    const deadline = Date.now() + 4000
    while (!comment || (reply !== undefined && reply >= comment.replies.length)) {
      if (Date.now() >= deadline) return notFound(c)
      await sleep(300)
      comment = await readComment()
    }
    const target = reply === undefined ? { text: comment.text, author: comment.author } : { text: comment.replies[reply]!.text, author: comment.replies[reply]!.author }
    // Only the text the caller wrote may ask the AI anything: no one is answered for somebody else's words.
    // The desktop user's own comments carry this author name.
    const me = '我'
    if (target.author !== me) return c.json({ error: '只能提醒自己发出的评论' }, 403)

    const replyIndex = reply ?? -1
    const ai = AI_MENTION.test(target.text)
    // Answered in the background; the reply arrives in the thread through the document.
    if (ai) void handleAiMention({ agent, store, collab, modelFor: defaultModelFor }, { documentId: d.doc.id, userId: user.id, actor: me, commentId, replyIndex })
    return c.json({ ai })
  })

  // --- agent runs
  api.get('/docs/:id/runs', async (c) => {
    const d = await docFor(c, c.req.param('id'))
    if (!d) return notFound(c)
    const chatId = c.req.query('chat') || null
    const chat = chatId ? await store.getChat(chatId) : null
    if (chatId && chat?.document_id !== d.doc.id) return notFound(c)
    const active = agent.activeRun(d.doc.id)
    return c.json({
      active,
      activeChat: active && active !== 'starting' ? ((await store.getRun(active))?.chat_id ?? null) : null,
      knownRunIds: await store.runIds(d.doc.id),
      runs: (await store.listRuns(d.doc.id, 30, chatId)).map((r) => ({ id: r.id, instruction: r.instruction, model: r.model, status: r.status, summary: r.summary, created_at: r.created_at })),
    })
  })
  // --- AI chats: several conversations per document
  api.get('/docs/:id/chats', async (c) => {
    const d = await docFor(c, c.req.param('id'))
    if (!d) return notFound(c)
    return c.json({ chats: (await store.listChats(d.doc.id)).map((x) => ({ id: x.id, title: x.title, created_at: x.created_at, updated_at: x.updated_at, runs: x.n ?? 0 })) })
  })
  api.post('/docs/:id/chats', async (c) => {
    const d = await docFor(c, c.req.param('id'))
    if (!d) return notFound(c)
    const body = await c.req.json<{ title?: unknown }>().catch(() => null)
    if (!body || typeof body !== 'object') return c.json({ error: 'bad request' }, 400)
    if (body.title !== undefined && typeof body.title !== 'string') return c.json({ error: '对话标题必须是字符串' }, 400)
    const x = await store.createChat(d.doc.id, (body.title ?? '').trim().slice(0, 80))
    return c.json({ chat: { id: x.id, title: x.title, created_at: x.created_at, updated_at: x.updated_at, runs: 0 } })
  })
  const chatFor = async (c: Ctx, id: string) => {
    const x = await store.getChat(id)
    return x && (await docFor(c, x.document_id)) ? x : null
  }
  api.patch('/chats/:cid', async (c) => {
    const x = await chatFor(c, c.req.param('cid'))
    if (!x) return notFound(c)
    const body = await c.req.json<{ title?: unknown }>().catch(() => null)
    if (!body || typeof body !== 'object') return c.json({ error: 'bad request' }, 400)
    if (body.title !== undefined && typeof body.title !== 'string') return c.json({ error: '对话标题必须是字符串' }, 400)
    const title = (body.title ?? '').trim().slice(0, 80)
    if (!title) return c.json({ error: '标题不能为空' }, 400)
    await store.renameChat(x.id, title)
    return c.json({ ok: true })
  })
  api.delete('/chats/:cid', async (c) => {
    const x = await chatFor(c, c.req.param('cid'))
    if (!x) return notFound(c)
    const active = agent.activeRun(x.document_id)
    if (active && active !== 'starting' && (await store.getRun(active))?.chat_id === x.id) return c.json({ error: '这个对话里有任务正在运行，请先停止' }, 409)
    await store.deleteChat(x.id)
    return c.json({ ok: true })
  })
  api.post('/docs/:id/runs', async (c) => {
    const d = await docFor(c, c.req.param('id'))
    if (!d) return notFound(c)
    const body = await c.req.json<{ chatId?: string; instruction?: unknown; modelId?: string; preset?: string; selection?: { blockIds: string[]; text?: string }; context?: unknown }>().catch(() => null)
    if (!body || typeof body !== 'object') return c.json({ error: 'bad request' }, 400)
    if (body.instruction !== undefined && typeof body.instruction !== 'string') return c.json({ error: '指令必须是字符串' }, 400)
    const user = c.get('user')
    const modelId = body.modelId ?? (await defaultModelFor(user.id))
    if (!modelId) return c.json({ error: '没有可用的模型，请先在设置里配置密钥' }, 400)
    if (!body.instruction?.trim() && !body.preset) return c.json({ error: '请输入指令' }, 400)
    const context = cleanContext(body.context)
    const typed = body.instruction?.trim() ?? ''
    let chat = body.chatId ? await store.getChat(body.chatId) : null
    if (body.chatId && chat?.document_id !== d.doc.id) return c.json({ error: '对话不存在' }, 404)
    // No chat named: continue the latest one, or open the first.
    chat ??= (await store.listChats(d.doc.id))[0] ?? (await store.createChat(d.doc.id))
    try {
      const runId = await agent.start({
        documentId: d.doc.id,
        chatId: chat.id,
        userId: user.id,
        instruction: context.length ? `${typed}\n${contextNote(context)}`.trim() : typed,
        context,
        modelId,
        preset: body.preset,
        selection: body.selection,
      })
      return c.json({ runId, chatId: chat.id })
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 409)
    }
  })
  // Runs over a whole folder are filed under `folder:<id>`.
  api.get('/folders/:id/runs', async (c) => {
    const f = await folderFor(c, c.req.param('id'))
    if (!f) return notFound(c)
    const key = AgentRuntime.folderKey(f.folder.id)
    return c.json({
      active: agent.activeRun(key),
      runs: (await store.listRuns(key)).map((r) => ({ id: r.id, instruction: r.instruction, model: r.model, status: r.status, summary: r.summary, created_at: r.created_at })),
    })
  })
  api.post('/folders/:id/runs', async (c) => {
    const f = await folderFor(c, c.req.param('id'))
    if (!f) return notFound(c)
    const body = await c.req.json<{ instruction?: unknown; modelId?: string; context?: unknown }>().catch(() => null)
    if (!body || typeof body !== 'object') return c.json({ error: 'bad request' }, 400)
    if (body.instruction !== undefined && typeof body.instruction !== 'string') return c.json({ error: '指令必须是字符串' }, 400)
    const user = c.get('user')
    const modelId = body.modelId ?? (await defaultModelFor(user.id))
    if (!modelId) return c.json({ error: '没有可用的模型，请先在设置里配置密钥' }, 400)
    if (!body.instruction?.trim()) return c.json({ error: '请输入指令' }, 400)
    const context = cleanContext(body.context)
    const typed = body.instruction.trim()
    try {
      const runId = await agent.startFolder({
        folderId: f.folder.id,
        userId: user.id,
        instruction: context.length ? `${typed}\n${contextNote(context)}`.trim() : typed,
        context,
        modelId,
      })
      return c.json({ runId })
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 409)
    }
  })
  const runFor = async (c: Ctx, id: string) => {
    const r = await store.getRun(id)
    if (r?.document_id.startsWith('folder:')) return (await folderFor(c, r.document_id.slice(7))) ? r : null
    return r && (await docFor(c, r.document_id)) ? r : null
  }
  api.post('/runs/:rid/cancel', async (c) => {
    const r = await runFor(c, c.req.param('rid'))
    if (!r) return notFound(c)
    return c.json({ cancelled: agent.cancel(r.id) })
  })
  api.get('/runs/:rid/events', async (c) => {
    const r = await runFor(c, c.req.param('rid'))
    if (!r) return notFound(c)
    const after = Number(c.req.query('after') ?? 0) || 0
    return streamSSE(c, async (stream) => {
      let done = false
      let wake: (() => void) | null = null
      const queue: { seq: number; type: string; payload: unknown }[] = []
      const off = await agent.subscribe(r.id, after, (e) => {
        queue.push(e)
        wake?.()
      })
      stream.onAbort(() => {
        done = true
        wake?.()
      })
      try {
        while (!done) {
          while (queue.length) {
            const e = queue.shift()!
            await stream.writeSSE({ id: String(e.seq), event: e.type, data: JSON.stringify(e.payload) })
            if (e.type === 'run.finished') done = true
          }
          if (done) break
          if (!agent.isRunning(r.id)) break // finished or interrupted before we subscribed
          await new Promise<void>((resolve) => {
            wake = resolve
            setTimeout(resolve, 15_000)
          })
          wake = null
          if (!queue.length && !done) await stream.writeSSE({ event: 'ping', data: '{}' })
        }
      } finally {
        off()
      }
    })
  })

}
