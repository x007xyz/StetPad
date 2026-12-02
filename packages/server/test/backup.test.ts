import Database from 'better-sqlite3'
import { existsSync, mkdtempSync, readdirSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { startServer, type RunningServer } from '../src'
import { backupDatabase, backupDue, listBackups } from '../src/backup'
import { sqliteSql } from '../src/db'

const servers: RunningServer[] = []
afterAll(async () => {
  for (const s of servers) await s.close()
})
const tmp = (prefix: string) => mkdtempSync(join(tmpdir(), prefix))

describe('database backups', () => {
  it('backupNow writes a copy that opens and holds the documents', async () => {
    const dir = tmp('aiw-backup-')
    const server = await startServer({ dataDir: dir, port: 0, assetGc: false })
    servers.push(server)
    const res = await fetch(`http://127.0.0.1:${server.port}/api/docs`, {
      method: 'POST',
      headers: { authorization: `Bearer ${server.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Backed up' }),
    })
    expect(res.status).toBe(200)
    const file = await server.backupNow()
    expect(file).toBeTruthy()
    expect(file!.startsWith(join(dir, 'backups'))).toBe(true)
    const copy = new Database(file!, { readonly: true })
    try {
      expect(copy.prepare('select title from documents').all()).toEqual([{ title: 'Backed up' }])
    } finally {
      copy.close()
    }
  })

  it('keeps only the newest copies and clears leftover partial files', async () => {
    const data = tmp('aiw-backup-data-')
    const dir = join(data, 'out')
    const sql = await sqliteSql(data)
    try {
      await sql.exec('create table t(x)')
      const day = 86400_000
      const start = Date.UTC(2026, 0, 1)
      for (let i = 0; i < 4; i++) await backupDatabase(sql, { dir, keep: 2, now: start + i * day })
      writeFileSync(join(dir, 'stetpad-20250101-000000000.sqlite.partial'), '')
      writeFileSync(join(dir, 'notes.txt'), 'kept')
      await backupDatabase(sql, { dir, keep: 2, now: start + 4 * day })
      expect(listBackups(dir)).toEqual(['stetpad-20260105-000000000.sqlite', 'stetpad-20260104-000000000.sqlite'])
      expect(readdirSync(dir).sort()).toEqual(['notes.txt', 'stetpad-20260104-000000000.sqlite', 'stetpad-20260105-000000000.sqlite'])
    } finally {
      await sql.close()
    }
  })

  it('is due when there is no backup or the newest one is old enough', async () => {
    const data = tmp('aiw-backup-due-')
    const dir = join(data, 'backups')
    expect(backupDue(dir, 3600_000)).toBe(true)
    const sql = await sqliteSql(data)
    try {
      const file = (await backupDatabase(sql, { dir, keep: 7 }))!
      expect(backupDue(dir, 3600_000)).toBe(false)
      const twoHoursAgo = (Date.now() - 2 * 3600_000) / 1000
      utimesSync(file, twoHoursAgo, twoHoursAgo)
      expect(backupDue(dir, 3600_000)).toBe(true)
    } finally {
      await sql.close()
    }
  })

  it('backs up on close when a backup is due, and only then', async () => {
    const dir = tmp('aiw-backup-close-')
    await (await startServer({ dataDir: dir, port: 0, assetGc: false })).close()
    expect(listBackups(join(dir, 'backups'))).toHaveLength(1)
    await (await startServer({ dataDir: dir, port: 0, assetGc: false })).close()
    expect(listBackups(join(dir, 'backups'))).toHaveLength(1)
  })

  it('does nothing when backups are off', async () => {
    const dir = tmp('aiw-backup-off-')
    const server = await startServer({ dataDir: dir, port: 0, assetGc: false, backup: false })
    expect(await server.backupNow()).toBeNull()
    await server.close()
    expect(existsSync(join(dir, 'backups'))).toBe(false)
  })
})
