import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { startServer, type RunningServer } from '../src'
import { Store, sqliteSql, type Sql } from '../src/db'

describe('database compaction', () => {
  let server: RunningServer
  let dir: string
  let sql: Sql
  let store: Store
  const call = async (path: string, method = 'GET') => {
    const res = await fetch(`http://127.0.0.1:${server.port}/api${path}`, { method, headers: { authorization: `Bearer ${server.token}` } })
    return (await res.json()) as { bytes: number; freeBytes: number }
  }
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'aiw-storage-'))
    sql = await sqliteSql(dir)
    store = new Store(sql)
    await store.init()
    server = await startServer({ dataDir: dir, port: 0, sql, assetGc: false })
  })
  afterAll(async () => {
    await server.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('reports free space left by deletions and gives it back when compacting', async () => {
    const doc = await store.createDoc('u', 'Big history', new Uint8Array())
    for (let i = 0; i < 40; i++) {
      await store.addVersion({ documentId: doc.id, state: new Uint8Array(64 * 1024).fill(i), content: {}, author: 'u', wordCount: 0, trigger: 'manual' })
    }
    await sql.run('delete from versions where document_id = ?', [doc.id])
    const before = await call('/storage')
    expect(before.freeBytes).toBeGreaterThan(1024 * 1024)
    const after = await call('/storage/compact', 'POST')
    expect(after.freeBytes).toBe(0)
    expect(after.bytes).toBeLessThan(before.bytes - 1024 * 1024)
    // The size counts the write-ahead log, which compacting truncates.
    expect(before.bytes).toBeGreaterThan(before.freeBytes)
    expect(await store.getDoc(doc.id)).toBeTruthy()
  })
})
