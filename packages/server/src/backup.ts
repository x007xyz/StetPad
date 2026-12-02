import { mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { Sql } from './db'

/** Backup files are named by their UTC time, so sorting the names sorts them by age. */
const BACKUP_NAME = /^stetpad-\d{8}-\d{9}\.sqlite$/

function backupName(now: number): string {
  const iso = new Date(now).toISOString() // 2026-12-01T09:04:50.123Z
  return `stetpad-${iso.slice(0, 10).replace(/-/g, '')}-${iso.slice(11, 23).replace(/[:.]/g, '')}.sqlite`
}

/** The backup files in `dir`, newest first. */
export function listBackups(dir: string): string[] {
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return []
  }
  return names.filter((n) => BACKUP_NAME.test(n)).sort().reverse()
}

/** True when `dir` has no backup newer than `everyMs`. */
export function backupDue(dir: string, everyMs: number, now = Date.now()): boolean {
  const newest = listBackups(dir)[0]
  if (!newest) return true
  return now - statSync(join(dir, newest)).mtimeMs >= everyMs
}

/**
 * Copies the whole database into `dir` as one SQLite file, then keeps only the newest `keep` copies.
 * The copy is written under a temporary name first, so a crash never leaves a half-written backup.
 * Returns the new file, or null when the database cannot be backed up.
 */
export async function backupDatabase(sql: Sql, opts: { dir: string; keep: number; now?: number }): Promise<string | null> {
  if (!sql.backup) return null
  mkdirSync(opts.dir, { recursive: true })
  const file = join(opts.dir, backupName(opts.now ?? Date.now()))
  const partial = `${file}.partial`
  try {
    await sql.backup(partial)
    renameSync(partial, file)
  } finally {
    rmSync(partial, { force: true })
  }
  for (const old of listBackups(opts.dir).slice(Math.max(1, opts.keep))) rmSync(join(opts.dir, old), { force: true })
  for (const n of readdirSync(opts.dir)) if (n.endsWith('.sqlite.partial')) rmSync(join(opts.dir, n), { force: true })
  return file
}
