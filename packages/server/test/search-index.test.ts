import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Store, sqliteSql, type Sql } from '../src/db'

const empty = new Uint8Array()

describe('search index', () => {
  const dirs: string[] = []
  const sqls: Sql[] = []
  const open = async (dir?: string): Promise<{ dir: string; sql: Sql; store: Store }> => {
    dir ??= mkdtempSync(join(tmpdir(), 'aiw-fts-'))
    if (!dirs.includes(dir)) dirs.push(dir)
    const sql = await sqliteSql(dir)
    sqls.push(sql)
    const store = new Store(sql)
    await store.init()
    return { dir, sql, store }
  }
  afterEach(async () => {
    for (const s of sqls.splice(0)) await s.close().catch(() => {})
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
  })
  const titles = async (store: Store, q: string) => (await store.searchDocs('local', q)).map((h) => h.title)

  it('follows creates, renames, text changes, trash and deletes', async () => {
    const { store } = await open()
    await store.ensureLocalUser()
    const a = await store.createDoc('local', 'Quarterly Plan', empty)
    const b = await store.createDoc('local', 'Notes', empty)
    await store.setDocText(b.id, '第二季度的计划草稿 with Quarterly numbers')
    expect(await titles(store, 'quarterly')).toEqual(['Quarterly Plan', 'Notes'])
    expect(await titles(store, '季度的计')).toEqual(['Notes'])

    await store.renameDoc(a.id, 'Yearly Plan')
    expect(await titles(store, 'quarterly')).toEqual(['Notes'])
    expect(await titles(store, 'yearly')).toEqual(['Yearly Plan'])

    await store.setDocText(b.id, 'nothing here')
    expect(await titles(store, 'quarterly')).toEqual([])

    await store.trashDoc(a.id)
    expect(await titles(store, 'yearly')).toEqual([])
    await store.deleteDoc(b.id)
    expect(await titles(store, 'nothing')).toEqual([])
    // Two-character queries are shorter than a trigram and still match by scanning.
    await store.createDoc('local', '季度', empty)
    expect(await titles(store, '季度')).toEqual(['季度'])
  })

  it('checks index hits against the text, for characters the index does not tell apart', async () => {
    const { store } = await open()
    await store.ensureLocalUser()
    await store.createDoc('local', 'x\uFFFEyz', empty)
    await store.createDoc('local', 'x\uFFFDyz', empty)
    expect(await titles(store, 'x\uFFFDyz')).toEqual(['x\uFFFDyz'])
  })

  it('indexes documents already in a database from before the index', async () => {
    const { dir, sql, store } = await open()
    await store.ensureLocalUser()
    const doc = await store.createDoc('local', 'Old Title', empty)
    await store.setDocText(doc.id, 'Body from an older release')
    await sql.exec('drop trigger doc_fts1_ai; drop trigger doc_fts1_au; drop trigger doc_fts1_ad; drop table doc_fts1; drop table doc_fts1_ids')
    await sql.close()
    sqls.length = 0

    const again = await open(dir)
    expect(await titles(again.store, 'older release')).toEqual(['Old Title'])
    const plan = await again.sql.all<{ detail: string }>(`explain query plan select rowid from doc_fts1 where doc_fts1 match '"older"'`)
    expect(plan.map((r) => r.detail).join(' ')).toContain('VIRTUAL TABLE INDEX')
  })

  it('keeps finding documents after VACUUM renumbers rowids', async () => {
    const { sql, store } = await open()
    await store.ensureLocalUser()
    const docs = []
    for (let i = 0; i < 20; i++) docs.push(await store.createDoc('local', `doc ${i} marker${i % 2 ? 'odd' : 'even'}`, empty))
    for (const d of docs.filter((_, i) => i % 2 === 0)) await store.deleteDoc(d.id)
    await sql.exec('vacuum')
    await store.renameDoc(docs[1]!.id, 'renamed after vacuum')
    expect((await titles(store, 'markerodd')).sort()).toEqual(docs.filter((_, i) => i % 2 && i !== 1).map((d) => d.title).sort())
    expect(await titles(store, 'renamed after')).toEqual(['renamed after vacuum'])
    expect(await titles(store, 'markereven')).toEqual([])
  })
})
