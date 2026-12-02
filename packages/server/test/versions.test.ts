import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Store, sqliteSql } from '../src/db'

describe('version thinning', () => {
  let dir: string
  let store: Store
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'aiw-versions-'))
    store = new Store(await sqliteSql(dir))
    await store.init()
  })
  afterAll(async () => {
    await store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('keeps unnamed manual and named versions while thinning old automatic versions', async () => {
    const doc = await store.createDoc('u', 'History', new Uint8Array())
    const hour = Math.floor(Date.now() / 3600_000) * 3600_000 - 48 * 3600_000
    const add = (trigger: string, createdAt: number, label?: string) => store.addVersion({
      documentId: doc.id, state: new Uint8Array(), content: {}, author: 'u', wordCount: 0, trigger, createdAt, label,
    })
    const manual = await add('manual', hour + 1000)
    const named = await add('auto', hour + 2000, 'Keep me')
    const olderAuto = await add('auto', hour + 3000)
    const newestAuto = await add('auto', hour + 4000)
    const recent = await add('auto', Date.now())
    const recentOlder = await add('auto', Date.now() - 1000)
    const previousHour = await add('auto', hour - 1000)

    await store.pruneVersions(doc.id)

    const ids = (await store.listVersions(doc.id)).map((v) => v.id)
    expect(ids).toContain(manual)
    expect(ids).toEqual(expect.arrayContaining([named, newestAuto, recent, recentOlder, previousHour]))
    expect(ids).not.toContain(olderAuto)
    expect(await store.pruneVersions(doc.id)).toBe(0)
  })

  it('keeps AI versions for 30 days, then one of each kind per day, and thins month-old automatic versions to one per day', async () => {
    const doc = await store.createDoc('u', 'Old history', new Uint8Array())
    const day = 24 * 3600_000
    const now = Math.floor(Date.now() / day) * day + 12 * 3600_000
    const add = (trigger: string, createdAt: number, label?: string) => store.addVersion({
      documentId: doc.id, state: new Uint8Array(), content: {}, author: 'u', wordCount: 0, trigger, createdAt, label,
    })
    const recentBefore = [await add('before-ai', now - 10 * day), await add('before-ai', now - 10 * day + 1000)]
    const oldDay = now - 40 * day
    const oldBeforeKept = await add('before-ai', oldDay + 2000)
    const oldBeforeDropped = await add('before-ai', oldDay + 1000)
    const oldAfterKept = await add('after-ai', oldDay + 1500)
    const oldAutoKept = await add('auto', oldDay + 3 * 3600_000)
    const oldAutoDropped = await add('auto', oldDay + 1 * 3600_000)
    const oldImport = [await add('import', oldDay + 100), await add('import', oldDay + 200)]
    const oldRestore = await add('restore', oldDay + 300)
    const oldNamed = await add('before-ai', oldDay + 400, 'Keep me')

    expect(await store.pruneVersions(doc.id, now)).toBe(2)
    const ids = (await store.listVersions(doc.id)).map((v) => v.id)
    expect(ids).toEqual(expect.arrayContaining([...recentBefore, oldBeforeKept, oldAfterKept, oldAutoKept, ...oldImport, oldRestore, oldNamed]))
    expect(ids).not.toContain(oldBeforeDropped)
    expect(ids).not.toContain(oldAutoDropped)
    expect(await store.documentsWithVersions()).toContain(doc.id)
  })

  it('keeps the version a restore replaced', async () => {
    const doc = await store.createDoc('u', 'Restored', new Uint8Array())
    const day = 24 * 3600_000
    const now = Math.floor(Date.now() / day) * day + 12 * 3600_000
    const add = (trigger: string, createdAt: number) => store.addVersion({
      documentId: doc.id, state: new Uint8Array(), content: {}, author: 'u', wordCount: 0, trigger, createdAt,
    })
    const oldDay = now - 40 * day
    const replaced = await add('after-ai', oldDay + 1000)
    const restore = await add('restore', oldDay + 2000)
    const newer = await add('after-ai', oldDay + 3000)

    expect(await store.pruneVersions(doc.id, now)).toBe(0)
    expect((await store.listVersions(doc.id)).map((v) => v.id)).toEqual(expect.arrayContaining([replaced, restore, newer]))
  })

  it('does nothing for a document without versions', async () => {
    const doc = await store.createDoc('u', 'Empty history', new Uint8Array())
    expect(await store.pruneVersions(doc.id)).toBe(0)
    expect(await store.listVersions(doc.id)).toEqual([])
  })
})

describe('AI event compaction', () => {
  let dir: string
  let store: Store
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'aiw-events-'))
    store = new Store(await sqliteSql(dir))
    await store.init()
  })
  afterAll(async () => {
    await store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const replay = async (runId: string) => (await store.eventsAfter(runId, 0)).map((e) => [e.type, JSON.parse(e.payload_json)])
  const text = async (runId: string) => (await store.eventsAfter(runId, 0))
    .filter((e) => e.type === 'text.delta').map((e) => JSON.parse(e.payload_json).text).join('')

  it('merges consecutive text pieces of finished runs and leaves the other events in order', async () => {
    const doc = await store.createDoc('u', 'Run history', new Uint8Array())
    const runId = await store.createRun({ documentId: doc.id, userId: 'u', instruction: 'go', scope: null, model: 'm' })
    const events: [string, unknown][] = [
      ['run.started', { runId }], ['text.delta', { text: 'Hel' }], ['text.delta', { text: 'lo' }],
      ['step.started', { tool: 'edit' }], ['step.finished', { tool: 'edit', ok: true }],
      ['text.delta', { text: ' wor' }], ['text.delta', { text: 'ld' }], ['text.delta', { text: '!' }],
      ['run.finished', { status: 'done' }],
    ]
    for (const [i, [type, payload]] of events.entries()) await store.addEvent(runId, i + 1, type, payload)
    await store.finishRun(runId, 'done', 'Hello world!', null)
    const before = await text(runId)

    expect(await store.compactRunEvents(Date.now() + 1000)).toBe(3)
    expect(await text(runId)).toBe(before)
    expect(await replay(runId)).toEqual([
      ['run.started', { runId }], ['text.delta', { text: 'Hello' }],
      ['step.started', { tool: 'edit' }], ['step.finished', { tool: 'edit', ok: true }],
      ['text.delta', { text: ' world!' }], ['run.finished', { status: 'done' }],
    ])
    expect((await store.eventsAfter(runId, 0)).map((e) => e.seq)).toEqual([1, 3, 4, 5, 8, 9])
    expect(await store.compactRunEvents(Date.now() + 1000)).toBe(0)
  })

  it('leaves running and recent runs alone', async () => {
    const doc = await store.createDoc('u', 'Live run', new Uint8Array())
    const running = await store.createRun({ documentId: doc.id, userId: 'u', instruction: 'go', scope: null, model: 'm' })
    const recent = await store.createRun({ documentId: doc.id, userId: 'u', instruction: 'go', scope: null, model: 'm' })
    await store.finishRun(recent, 'done', '', null)
    for (const id of [running, recent]) {
      await store.addEvent(id, 1, 'text.delta', { text: 'a' })
      await store.addEvent(id, 2, 'text.delta', { text: 'b' })
    }
    const cutoff = Date.now() - 3600_000
    expect(await store.compactRunEvents(cutoff)).toBe(0)
    expect(await store.compactRunEvents(Date.now() + 1000)).toBe(1)
    expect((await store.eventsAfter(running, 0)).length).toBe(2)
  })
})
