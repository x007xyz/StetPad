import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { join } from 'node:path'

export interface User { id: string; email: string }
export interface ClipperTokenRow { id: string; user_id: string; name: string; created_at: number; last_used_at: number }
/** `space_id` is a legacy column from the team-space era: it is always null for new rows and is no longer used for scoping. */
export interface DocRow { id: string; user_id: string; space_id: string | null; folder_id: string | null; title: string; created_at: number; updated_at: number }
/** A clipped web page in the resource library. Its body is a read-only document of kind 'clip'. */
export interface ClipRow {
  id: string; title: string; created_at: number; updated_at: number
  url: string; canonical_url: string; site_name: string; author: string; published_at: string
  summary: string; note: string; processing: string; topic_id: string | null
  /** Opened in the reader. */
  read: boolean
  type: ClipType
  /** The platform or site it came from, such as 知乎 or a site name. */
  source: string
  /** First picture of the page, for its card. */
  cover: string
  /** How many live documents took content from it. */
  used: number
}
export type ClipType = 'article' | 'video' | 'tool' | 'post' | 'paper' | 'other'
export interface ClipMeta {
  url: string; canonicalUrl: string; siteName?: string; author?: string; publishedAt?: string
  summary?: string; processing?: string; topicId?: string | null; type?: ClipType; source?: string; cover?: string
}
export interface ClipFilter { read?: boolean; used?: boolean; type?: ClipType; source?: string; topicId?: string; ids?: string[] }
/** A one-level subject of the resource library, separate from document folders. */
export interface TopicRow { id: string; name: string; created_at: number; n: number }
/** A single-level group of documents, owned by its creator. */
/** A long-lived token an external agent's MCP bridge uses. `folders` null: every document. */
export interface AgentTokenRow { id: string; name: string; folders: string[] | null; can_edit: boolean; created_at: number; last_used_at: number }
export interface AgentScope { tokenId: string; folders: string[] | null; canEdit: boolean; /** Only these documents (an external agent run). */ docs?: string[] }
export interface FolderRow { id: string; user_id: string; space_id: string | null; name: string; created_at: number }
export interface VersionRow {
  id: string; document_id: string; label: string | null; trigger: string; author: string
  word_count: number; created_at: number
}
export interface RunRow {
  id: string; document_id: string; user_id: string; instruction: string; model: string
  status: string; summary: string | null; usage_json: string | null; created_at: number; chat_id?: string | null
}
/** One conversation with the AI about a document. An empty title means "not named yet". */
export interface ChatRow { id: string; document_id: string; title: string; created_at: number; updated_at: number; n?: number }
/** A document in the trash, with when it was deleted (ms). */
export type TrashedDocRow = DocRow & { deleted_at: number }
/** Half-open UTF-16 offsets into the original display string. */
type MatchRange = [start: number, end: number]
/** One search hit. The snippet is empty when only the title matched. */
export interface SearchHit {
  id: string; title: string; space_id: string | null; folder_id: string | null; updated_at: number
  snippet: string; titleMatch: boolean; titleMatches: MatchRange[]; snippetMatches: MatchRange[]
}
type Bytes = Uint8Array
const SEARCH_TEXT_VERSION = 2

/** The few things the store needs from a database. `?` marks a parameter. */
export interface Sql {
  exec(sql: string): Promise<void>
  run(sql: string, params?: unknown[]): Promise<void>
  all<T>(sql: string, params?: unknown[]): Promise<T[]>
  close(): Promise<void>
  /** Runs the statements in one transaction: all of them take effect, or none. */
  batch?(steps: [sql: string, params?: unknown[]][]): Promise<void>
  /** Writes a consistent copy of the whole database to `file`. */
  backup?(file: string): Promise<void>
  /** Column types for the SQLite engine. */
  types: { blob: string; serial: string; int: string }
  /** The database file, when it is one. */
  file?: string
}

export async function sqliteSql(dataDir: string): Promise<Sql> {
  const { default: Database } = await import('better-sqlite3')
  mkdirSync(dataDir, { recursive: true })
  // The file was called ai-writer.sqlite before the rename to Stetpad. Move it (and its WAL files) so existing data is kept.
  const oldDb = join(dataDir, 'ai-writer.sqlite')
  const newDb = join(dataDir, 'stetpad.sqlite')
  if (!existsSync(newDb) && existsSync(oldDb)) {
    renameSync(oldDb, newDb)
    for (const suffix of ['-wal', '-shm']) {
      if (existsSync(oldDb + suffix)) renameSync(oldDb + suffix, newDb + suffix)
    }
  }
  const db = new Database(newDb)
  db.pragma('journal_mode = WAL')
  db.function('search_fold', { deterministic: true }, (value: string | null) => value === null ? null : foldSearchText(value))
  const bind = (p: unknown[] = []): unknown[] => p.map((v) => (v instanceof Uint8Array && !Buffer.isBuffer(v) ? Buffer.from(v) : v))
  return {
    types: { blob: 'blob', serial: 'integer primary key autoincrement', int: 'integer' },
    file: newDb,
    exec: async (sql) => void db.exec(sql),
    run: async (sql, params) => void db.prepare(sql).run(...bind(params)),
    all: async <T>(sql: string, params?: unknown[]) => db.prepare(sql).all(...bind(params)) as T[],
    close: async () => void db.close(),
    batch: async (steps) => db.transaction(() => {
      for (const [sql, params] of steps) db.prepare(sql).run(...bind(params))
    })(),
    backup: async (file) => void (await db.backup(file)),
  }
}

/** A short title taken from the first message of a chat. */
export function chatTitle(instruction: string): string {
  const t = instruction.replace(/\s+/g, ' ').trim()
  return t.length > 30 ? t.slice(0, 30) + '…' : t
}

function foldSearchText(text: string): string {
  return text.toLowerCase().replace(/ς/g, 'σ')
}

function* matchRanges(text: string, query: string): Generator<MatchRange> {
  const folded = foldSearchText(text)
  // Lowercasing can expand one character (e.g. İ to i + ◌̇); map back to whole source characters.
  let sourceStart = 0
  let sourceEnd = 0
  let foldedEnd = 0
  const advance = (): void => {
    sourceStart = sourceEnd
    const ch = String.fromCodePoint(text.codePointAt(sourceEnd)!)
    sourceEnd += ch.length
    foldedEnd += foldSearchText(ch).length
  }
  for (let at = folded.indexOf(query); at >= 0; at = folded.indexOf(query, at + query.length)) {
    const end = at + query.length
    if (folded.length === text.length) {
      yield [at, end]
    } else {
      while (foldedEnd <= at) advance()
      const start = sourceStart
      while (foldedEnd < end) advance()
      yield [start, sourceEnd]
    }
  }
}

function displayMatches(text: string, query: string): MatchRange[] {
  const ranges: MatchRange[] = []
  for (const range of matchRanges(text, query)) {
    const previous = ranges.at(-1)
    if (previous && range[0] < previous[1]) previous[1] = range[1]
    else ranges.push(range)
  }
  return ranges
}

function searchSnippet(text: string, query: string): Pick<SearchHit, 'snippet' | 'snippetMatches'> {
  const { value: first, done } = matchRanges(text, query).next()
  if (done) return { snippet: '', snippetMatches: [] }
  const start = Math.max(0, first[0] - 40)
  const end = Math.min(text.length, first[1] + 60)
  const excerpt = text.slice(start, end).trim()
  const compact = (part: string): string => part.replace(/\s+/g, ' ')
  const snippetMatches: MatchRange[] = []
  let snippet = start > 0 ? '…' : ''
  let copied = 0
  for (const [from, to] of displayMatches(excerpt, query)) {
    snippet += compact(excerpt.slice(copied, from))
    const displayStart = snippet.length
    snippet += compact(excerpt.slice(from, to))
    snippetMatches.push([displayStart, snippet.length])
    copied = to
  }
  snippet += compact(excerpt.slice(copied)) + (end < text.length ? '…' : '')
  return { snippet, snippetMatches }
}

/**
 * Storage. Every query goes through this class; the engine underneath is
 * SQLite, embedded in the desktop app.
 */
export class Store {
  private last = 0
  /** Whether the trigram index for search exists. SQLite builds without FTS5 search by scanning. */
  private fts = false
  constructor(private sql: Sql) {}

  /** Strictly increasing timestamps, so "latest" is never ambiguous. */
  private now(): number {
    this.last = Math.max(Date.now(), this.last + 1)
    return this.last
  }
  private async one<T>(sql: string, params?: unknown[]): Promise<T | null> {
    return (await this.sql.all<T>(sql, params))[0] ?? null
  }

  async init(): Promise<void> {
    const { blob, serial, int } = this.sql.types
    await this.sql.exec(`
      create table if not exists users(id text primary key, email text unique not null, pw_hash text, created_at ${int} not null);
      create table if not exists documents(id text primary key, user_id text not null, space_id text, title text not null, state ${blob}, created_at ${int} not null, updated_at ${int} not null);
      create table if not exists doc_updates(seq ${serial}, document_id text not null, data ${blob} not null);
      create index if not exists doc_updates_doc on doc_updates(document_id, seq);
      create table if not exists versions(id text primary key, document_id text not null, state ${blob} not null, content_json text not null, label text, trigger text not null, author text not null, word_count ${int} not null, created_at ${int} not null);
      create index if not exists versions_doc on versions(document_id, created_at);
      create table if not exists ai_runs(id text primary key, document_id text not null, user_id text not null, instruction text not null, scope_json text, model text not null, status text not null, summary text, usage_json text, created_at ${int} not null);
      create index if not exists runs_doc on ai_runs(document_id, created_at);
      create table if not exists ai_chats(id text primary key, document_id text not null, title text not null, created_at ${int} not null, updated_at ${int} not null);
      create index if not exists chats_doc on ai_chats(document_id, updated_at);
      create table if not exists ai_events(run_id text not null, seq ${int} not null, type text not null, payload_json text not null, created_at ${int} not null, primary key(run_id, seq));
      create table if not exists assets(id text primary key, document_id text not null, mime text not null, data ${blob} not null, created_at ${int} not null);
      create table if not exists usage_ledger(user_id text not null, day text not null, model text not null, input_tokens ${int} not null, output_tokens ${int} not null, runs ${int} not null, primary key(user_id, day, model));
      create table if not exists settings(user_id text not null, key text not null, value text not null, primary key(user_id, key));
      create table if not exists folders(id text primary key, user_id text not null, space_id text, name text not null, created_at ${int} not null);
      create table if not exists clipper_tokens(id text primary key, user_id text not null, name text not null, token_hash text unique not null, created_at ${int} not null, last_used_at ${int} not null);
      create table if not exists clip_meta(doc_id text primary key, user_id text not null, url text not null, canonical_url text not null, site_name text not null default '', author text not null default '', published_at text not null default '', summary text not null default '', note text not null default '', processing text not null default '', read_at ${int}, type text not null default 'article', source text not null default '', cover text not null default '', topic_id text, clipped_at ${int} not null);
      create unique index if not exists clip_meta_url on clip_meta(user_id, canonical_url);
      create table if not exists topics(id text primary key, user_id text not null, name text not null, created_at ${int} not null);
      create table if not exists clip_uses(doc_id text not null, clip_id text not null, created_at ${int} not null, primary key(doc_id, clip_id));
      create index if not exists clip_uses_clip on clip_uses(clip_id);
      create table if not exists agent_tokens(id text primary key, user_id text not null, name text not null, token_hash text unique not null, folders text, can_edit ${int} not null, created_at ${int} not null, last_used_at ${int} not null);
    `)
    // Columns added after the first release. Each statement fails harmlessly when the column exists.
    for (const stmt of [
      'alter table documents add column space_id text',
      'alter table documents add column folder_id text',
      'alter table ai_runs add column chat_id text',
      'create index if not exists runs_chat on ai_runs(chat_id, created_at)',
      // Asset bytes moved to the filesystem (storage 'fs'). Legacy rows keep storage null and their bytes in `data`.
      `alter table assets add column size ${int}`,
      'alter table assets add column name text',
      'alter table assets add column storage text',
      'alter table assets add column sha256 text',
      // Trash (soft delete) and the plain text kept for search.
      `alter table documents add column deleted_at ${int}`,
      'alter table documents add column text_content text',
      `alter table documents add column search_text_version ${int} not null default 0`,
      // 'doc': a document the user writes. 'clip': a read-only page in the resource library.
      "alter table documents add column kind text not null default 'doc'",
    ]) {
      await this.sql.exec(stmt).catch(() => {})
    }
    // After the column above exists, so the index can be built on it. Repeats are harmless.
    await this.sql.exec('create index if not exists assets_sha256 on assets(sha256)').catch(() => {})
    await this.migrateRunsToChats()
    this.fts = await this.initSearchIndex()
  }
  /**
   * A trigram index of the folded title and text, kept current by triggers. The ids table gives
   * each document a stable integer key, because VACUUM may renumber the documents table's rowids.
   * Bump the `doc_fts1` suffix when foldSearchText changes, so the index is rebuilt.
   */
  private async initSearchIndex(): Promise<boolean> {
    if (await this.one(`select 1 from sqlite_master where name = 'doc_fts1'`)) return true
    const fold = (col: string) => `search_fold(coalesce(${col}, ''))`
    const rid = (d: string) => `(select rid from doc_fts1_ids where doc_id = ${d}.id)`
    try {
      // One transaction, so an interrupted backfill leaves no partial index behind.
      await this.sql.exec(`
        begin;
        create table doc_fts1_ids(rid integer primary key, doc_id text not null unique);
        create virtual table doc_fts1 using fts5(title, body, tokenize = 'trigram case_sensitive 1', content = '', contentless_delete = 1);
        create trigger doc_fts1_ai after insert on documents begin
          insert into doc_fts1_ids(doc_id) values (new.id);
          insert into doc_fts1(rowid, title, body) values (${rid('new')}, ${fold('new.title')}, ${fold('new.text_content')});
        end;
        create trigger doc_fts1_au after update of title, text_content on documents begin
          update doc_fts1 set title = ${fold('new.title')}, body = ${fold('new.text_content')} where rowid = ${rid('new')};
        end;
        create trigger doc_fts1_ad after delete on documents begin
          delete from doc_fts1 where rowid = ${rid('old')};
          delete from doc_fts1_ids where doc_id = old.id;
        end;
        insert into doc_fts1_ids(doc_id) select id from documents;
        insert into doc_fts1(rowid, title, body) select m.rid, ${fold('d.title')}, ${fold('d.text_content')} from doc_fts1_ids m join documents d on d.id = m.doc_id;
        commit;
      `)
      return true
    } catch {
      await this.sql.exec('rollback').catch(() => {})
      return false
    }
  }
  /** Runs from before conversations existed go into one chat per document. Safe to repeat. */
  private async migrateRunsToChats(): Promise<void> {
    const docs = await this.sql.all<{ document_id: string }>('select distinct document_id from ai_runs where chat_id is null')
    for (const { document_id } of docs) {
      const first = await this.one<{ instruction: string; created_at: number }>('select instruction, created_at from ai_runs where document_id = ? and chat_id is null order by created_at limit 1', [document_id])
      const last = await this.one<{ created_at: number }>('select created_at from ai_runs where document_id = ? and chat_id is null order by created_at desc limit 1', [document_id])
      const id = randomUUID()
      await this.sql.run('insert into ai_chats(id, document_id, title, created_at, updated_at) values (?, ?, ?, ?, ?)',
        [id, document_id, chatTitle(first?.instruction ?? ''), first?.created_at ?? this.now(), last?.created_at ?? this.now()])
      await this.sql.run('update ai_runs set chat_id = ? where document_id = ? and chat_id is null', [id, document_id])
    }
  }
  close(): Promise<void> {
    return this.sql.close()
  }

  // --- the local user
  async ensureLocalUser(): Promise<User> {
    const u = await this.one<User>('select id, email from users where id = ?', ['local'])
    if (u) return u
    await this.sql.run('insert into users(id, email, created_at) values (?, ?, ?)', ['local', 'local@device', this.now()])
    return { id: 'local', email: 'local@device' }
  }

  // --- documents
  private static DOC = 'id, user_id, space_id, folder_id, title, created_at, updated_at'
  /** The user's documents that are not in the trash. */
  listDocs(userId: string): Promise<DocRow[]> {
    return this.sql.all<DocRow>(`select ${Store.DOC} from documents where user_id = ? and kind = 'doc' and deleted_at is null order by updated_at desc`, [userId])
  }
  /** A live (not trashed) document. Library clips are not documents here. */
  getDoc(id: string): Promise<DocRow | null> {
    return this.one<DocRow>(`select ${Store.DOC} from documents where id = ? and kind = 'doc' and deleted_at is null`, [id])
  }
  /** What a live row is, for code that serves both documents and clips (collaboration). */
  async liveKind(id: string): Promise<{ user_id: string; kind: 'doc' | 'clip' } | null> {
    return this.one('select user_id, kind from documents where id = ? and deleted_at is null', [id])
  }
  /** A document whether or not it is in the trash. For restore, purge and the collector. */
  getDocAny(id: string): Promise<(DocRow & { deleted_at: number | null }) | null> {
    return this.one(`select ${Store.DOC}, deleted_at from documents where id = ?`, [id])
  }
  /** Moves a document to the trash. Its content, versions and assets stay until it is purged. */
  async trashDoc(id: string): Promise<void> {
    await this.sql.run('update documents set deleted_at = ? where id = ?', [this.now(), id])
  }
  /** Takes a document out of the trash. A folder that no longer exists is dropped. */
  async restoreDoc(id: string): Promise<void> {
    await this.sql.run('update documents set deleted_at = null, updated_at = ? where id = ?', [this.now(), id])
    await this.sql.run('update documents set folder_id = null where id = ? and folder_id is not null and folder_id not in (select id from folders)', [id])
  }
  /** The user's trash: their deleted documents, newest deletion first. */
  listTrash(userId: string): Promise<TrashedDocRow[]> {
    return this.sql.all<TrashedDocRow>(`select ${Store.DOC}, deleted_at from documents where user_id = ? and kind = 'doc' and deleted_at is not null order by deleted_at desc`, [userId])
  }
  /** Ids of documents trashed before `cutoff` (ms): the auto-purge candidates. */
  async trashedBefore(cutoff: number): Promise<string[]> {
    return (await this.sql.all<{ id: string }>('select id from documents where deleted_at is not null and deleted_at < ?', [cutoff])).map((r) => r.id)
  }

  /** Size of the database file and how much of it is free pages that compacting would give back. */
  async storageInfo(): Promise<{ bytes: number; freeBytes: number }> {
    const one = async (pragma: string): Promise<number> => Number(Object.values((await this.one<Record<string, number>>(`pragma ${pragma}`)) ?? {})[0] ?? 0)
    const pageSize = await one('page_size')
    const wal = this.sql.file && existsSync(this.sql.file + '-wal') ? statSync(this.sql.file + '-wal').size : 0
    return { bytes: (await one('page_count')) * pageSize + wal, freeBytes: (await one('freelist_count')) * pageSize }
  }
  /** Rewrites the database without its free pages, so the file shrinks after deletions. */
  async compact(): Promise<void> {
    await this.sql.exec('vacuum')
    await this.sql.exec('pragma wal_checkpoint(truncate)')
  }

  // --- search and plain text
  /** The documents a user may read: their own. */
  private static SCOPE = 'user_id = ?'
  private static NEEDS_TEXT = '(text_content is null or search_text_version <> ?)'
  /** Stores the plain text of a document, as saved by the collaboration service. */
  setDocText(id: string, text: string): Promise<void> {
    return this.sql.run('update documents set text_content = ?, search_text_version = ? where id = ?', [text, SEARCH_TEXT_VERSION, id])
  }
  /** Fills missing or outdated plain text without replacing a value already written by the current extractor. */
  fillDocText(id: string, text: string): Promise<void> {
    return this.sql.run(
      `update documents set text_content = ?, search_text_version = ? where id = ? and ${Store.NEEDS_TEXT}`,
      [text, SEARCH_TEXT_VERSION, id, SEARCH_TEXT_VERSION],
    )
  }
  /** Live documents the user can read with missing or outdated search text. */
  async docsNeedingText(userId: string): Promise<string[]> {
    return (await this.sql.all<{ id: string }>(
      `select id from documents where ${Store.NEEDS_TEXT} and deleted_at is null and ${Store.SCOPE}`,
      [SEARCH_TEXT_VERSION, userId],
    )).map((r) => r.id)
  }
  /**
   * Live documents the user can read whose title or text contains `q` (case-insensitive substring).
   * Title matches first, then most recently updated. At most 30.
   */
  /** `folders`: only documents in these folders (an agent connection's scope); null searches everything. */
  async searchDocs(userId: string, q: string, kind: 'doc' | 'clip' = 'doc', limit = 30, folders: string[] | null = null): Promise<SearchHit[]> {
    const query = foldSearchText(q)
    if (!query || folders?.length === 0) return []
    const inFolders = folders ? ` and folder_id in (${folders.map(() => '?').join(', ')})` : ''
    const folderArgs = folders ?? []
    type Row = DocRow & { text_content: string | null; title_match: number }
    // Trigrams need at least three characters; shorter queries scan.
    const rows = this.fts && [...query].length >= 3 ? await this.sql.all<Row>(
      `select ${Store.DOC}, text_content, instr(search_fold(title), ?) > 0 as title_match
      from documents where id in (
        select m.doc_id from doc_fts1 f join doc_fts1_ids m on m.rid = f.rowid where doc_fts1 match ?
      ) and deleted_at is null and kind = ? and ${Store.SCOPE}${inFolders}
      -- The index can match characters it does not tell apart (U+FFFD..U+FFFF), so hits are checked against the text.
      and (instr(search_fold(title), ?) > 0 or instr(search_fold(text_content), ?) > 0)
      order by title_match desc, updated_at desc limit ${Math.max(1, Math.floor(limit))}`,
      [query, `"${query.replaceAll('"', '""')}"`, kind, userId, ...folderArgs, query, query],
    ) : await this.sql.all<Row>(
      `select * from (
        select ${Store.DOC}, text_content, instr(search_fold(title), ?) > 0 as title_match
        from documents where deleted_at is null and kind = ? and ${Store.SCOPE}${inFolders}
      ) where title_match or instr(search_fold(text_content), ?) > 0
      order by title_match desc, updated_at desc limit ${Math.max(1, Math.floor(limit))}`,
      [query, kind, userId, ...folderArgs, query],
    )
    return rows.map((row) => ({
      id: row.id, title: row.title, space_id: row.space_id, folder_id: row.folder_id, updated_at: row.updated_at,
      titleMatch: Boolean(row.title_match),
      titleMatches: row.title_match ? displayMatches(row.title, query) : [],
      ...searchSnippet(row.text_content ?? '', query),
    }))
  }

  async createDoc(userId: string, title: string, state: Bytes): Promise<DocRow> {
    const id = randomUUID()
    const now = this.now()
    await this.sql.run('insert into documents(id, user_id, title, state, created_at, updated_at) values (?, ?, ?, ?, ?, ?)', [id, userId, title, state, now, now])
    return { id, user_id: userId, space_id: null, folder_id: null, title, created_at: now, updated_at: now }
  }
  renameDoc(id: string, title: string): Promise<void> {
    return this.sql.run('update documents set title = ?, updated_at = ? where id = ?', [title, this.now(), id])
  }
  /**
   * Deletes the document. Its asset rows stay: whether a file is still in use is decided by the garbage
   * collector (gc.ts), which needs to see every document. Returns the ids of its filesystem assets so the
   * caller can run a targeted collection.
   */
  async deleteDoc(id: string): Promise<string[]> {
    const assetIds = await this.listAssetIds(id)
    await this.sql.run('delete from ai_events where run_id in (select id from ai_runs where document_id = ?)', [id])
    for (const t of ['ai_runs', 'ai_chats', 'versions', 'doc_updates']) await this.sql.run(`delete from ${t} where document_id = ?`, [id])
    await this.sql.run('delete from documents where id = ?', [id])
    for (const [t, col] of [['clip_meta', 'doc_id'], ['clip_uses', 'doc_id'], ['clip_uses', 'clip_id']]) {
      await this.sql.run(`delete from ${t} where ${col} = ?`, [id])
    }
    return assetIds
  }

  // --- resource library
  private static CLIP_USED = "(select count(*) from clip_uses u join documents ud on ud.id = u.doc_id where u.clip_id = d.id and ud.kind = 'doc' and ud.deleted_at is null)"
  private static CLIP = `d.id, d.title, d.created_at, d.updated_at, m.url, m.canonical_url, m.site_name, m.author, m.published_at,
    m.summary, m.note, m.processing, m.read_at, m.type, m.source, m.cover, m.topic_id, ${Store.CLIP_USED} as used`
  private static clipRow(r: Omit<ClipRow, 'read'> & { read_at: number | null }): ClipRow {
    const { read_at, ...rest } = r
    return { ...rest, read: read_at != null, used: Number(r.used) }
  }
  /** Stores a clip: a document of kind 'clip' (`state`, `text` for search) and its metadata. */
  async createClip(userId: string, title: string, state: Bytes, text: string, meta: ClipMeta): Promise<string> {
    const id = randomUUID()
    const now = this.now()
    const steps: [string, unknown[]][] = [
      ["insert into documents(id, user_id, title, state, created_at, updated_at, kind, text_content, search_text_version) values (?, ?, ?, ?, ?, ?, 'clip', ?, ?)",
        [id, userId, title, state, now, now, text, SEARCH_TEXT_VERSION]],
      [`insert into clip_meta(doc_id, user_id, url, canonical_url, site_name, author, published_at, summary, processing, type, source, cover, topic_id, clipped_at)
        values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, userId, meta.url, meta.canonicalUrl, meta.siteName ?? '', meta.author ?? '', meta.publishedAt ?? '', meta.summary ?? '',
          meta.processing ?? '', meta.type ?? 'article', meta.source ?? '', meta.cover ?? '', meta.topicId ?? null, now]],
    ]
    if (this.sql.batch) await this.sql.batch(steps)
    else for (const [q, p] of steps) await this.sql.run(q, p)
    return id
  }
  /** A re-clip of the same page: new title and page details. Note, topic, type and read state stay. */
  async replaceClipPage(id: string, title: string, meta: ClipMeta): Promise<void> {
    const now = this.now()
    await this.sql.run('update documents set title = ?, updated_at = ? where id = ?', [title, now, id])
    await this.sql.run('update clip_meta set url = ?, site_name = ?, author = ?, published_at = ?, summary = ?, processing = ?, source = ?, cover = ?, clipped_at = ? where doc_id = ?',
      [meta.url, meta.siteName ?? '', meta.author ?? '', meta.publishedAt ?? '', meta.summary ?? '', meta.processing ?? '', meta.source ?? '', meta.cover ?? '', now, id])
  }
  async getClip(userId: string, id: string): Promise<ClipRow | null> {
    const r = await this.one<Omit<ClipRow, 'read'> & { read_at: number | null }>(
      `select ${Store.CLIP} from documents d join clip_meta m on m.doc_id = d.id where d.id = ? and d.user_id = ? and d.deleted_at is null`, [id, userId])
    return r && Store.clipRow(r)
  }
  async clipByUrl(userId: string, canonicalUrl: string): Promise<ClipRow | null> {
    const r = await this.one<{ doc_id: string }>('select doc_id from clip_meta where user_id = ? and canonical_url = ?', [userId, canonicalUrl])
    return r && this.getClip(userId, r.doc_id)
  }
  /** Clips, newest first. `ids` limits the list (search results) and keeps their order. */
  async listClips(userId: string, f: ClipFilter = {}): Promise<ClipRow[]> {
    const where = ['d.user_id = ?', 'd.deleted_at is null']
    const params: unknown[] = [userId]
    if (f.read !== undefined) where.push(f.read ? 'm.read_at is not null' : 'm.read_at is null')
    if (f.used !== undefined) where.push(`${Store.CLIP_USED} ${f.used ? '>' : '='} 0`)
    if (f.type) { where.push('m.type = ?'); params.push(f.type) }
    if (f.source) { where.push('m.source = ?'); params.push(f.source) }
    if (f.topicId) { where.push('m.topic_id = ?'); params.push(f.topicId) }
    if (f.ids) {
      if (f.ids.length === 0) return []
      where.push(`d.id in (${f.ids.map(() => '?').join(', ')})`)
      params.push(...f.ids)
    }
    const rows = (await this.sql.all<Omit<ClipRow, 'read'> & { read_at: number | null }>(
      `select ${Store.CLIP} from documents d join clip_meta m on m.doc_id = d.id where ${where.join(' and ')} order by m.clipped_at desc`, params)).map(Store.clipRow)
    if (!f.ids) return rows
    const at = new Map(f.ids.map((id, i) => [id, i]))
    return rows.sort((a, b) => at.get(a.id)! - at.get(b.id)!)
  }
  /** Clips whose summary, note or source contain `q` (case-insensitive). Titles and bodies go through searchDocs. */
  async clipsMatchingMeta(userId: string, q: string, limit = 30): Promise<string[]> {
    const query = foldSearchText(q)
    if (!query) return []
    return (await this.sql.all<{ doc_id: string }>(
      `select m.doc_id from clip_meta m join documents d on d.id = m.doc_id where m.user_id = ? and d.deleted_at is null and (
        instr(search_fold(m.summary), ?) > 0 or instr(search_fold(m.note), ?) > 0
        or instr(search_fold(m.source), ?) > 0)
      order by m.clipped_at desc limit ?`, [userId, query, query, query, Math.max(1, Math.floor(limit))])).map((r) => r.doc_id)
  }
  async clipCounts(userId: string): Promise<{ total: number; unread: number }> {
    const r = await this.one<{ total: number; unread: number | null }>(
      'select count(*) as total, sum(case when m.read_at is null then 1 else 0 end) as unread from clip_meta m join documents d on d.id = m.doc_id where m.user_id = ? and d.deleted_at is null', [userId])
    return { total: Number(r?.total ?? 0), unread: Number(r?.unread ?? 0) }
  }
  /** Updates the metadata of a clip. Its body never changes. */
  async updateClip(id: string, patch: { title?: string; read?: boolean; type?: ClipType; topicId?: string | null; note?: string; summary?: string }): Promise<void> {
    if (patch.title !== undefined) await this.sql.run('update documents set title = ?, updated_at = ? where id = ?', [patch.title, this.now(), id])
    const cols: [string, unknown][] = []
    if (patch.read !== undefined) cols.push(['read_at', patch.read ? this.now() : null])
    if (patch.type !== undefined) cols.push(['type', patch.type])
    if (patch.topicId !== undefined) cols.push(['topic_id', patch.topicId])
    if (patch.note !== undefined) cols.push(['note', patch.note])
    if (patch.summary !== undefined) cols.push(['summary', patch.summary])
    if (cols.length) await this.sql.run(`update clip_meta set ${cols.map(([c]) => `${c} = ?`).join(', ')} where doc_id = ?`, [...cols.map(([, v]) => v), id])
  }
  /** Sources in the library with how many clips each has, most first. */
  async listSources(userId: string): Promise<{ name: string; n: number }[]> {
    return (await this.sql.all<{ name: string; n: number }>(
      `select m.source as name, count(*) as n from clip_meta m join documents d on d.id = m.doc_id
       where m.user_id = ? and d.deleted_at is null and m.source <> '' group by m.source order by n desc, m.source`, [userId])).map((r) => ({ name: r.name, n: Number(r.n) }))
  }
  listTopics(userId: string): Promise<TopicRow[]> {
    return this.sql.all(
      `select t.id, t.name, t.created_at, (select count(*) from clip_meta m join documents d on d.id = m.doc_id where m.topic_id = t.id and d.deleted_at is null) as n
       from topics t where t.user_id = ? order by t.created_at`, [userId])
  }
  getTopic(userId: string, id: string): Promise<{ id: string; name: string } | null> {
    return this.one('select id, name from topics where id = ? and user_id = ?', [id, userId])
  }
  async createTopic(userId: string, name: string): Promise<TopicRow> {
    const id = randomUUID()
    const now = this.now()
    await this.sql.run('insert into topics(id, user_id, name, created_at) values (?, ?, ?, ?)', [id, userId, name, now])
    return { id, name, created_at: now, n: 0 }
  }
  renameTopic(id: string, name: string): Promise<void> {
    return this.sql.run('update topics set name = ? where id = ?', [name, id])
  }
  /** Deleting a topic keeps its clips, without a topic. */
  async deleteTopic(id: string): Promise<void> {
    await this.sql.run('update clip_meta set topic_id = null where topic_id = ?', [id])
    await this.sql.run('delete from topics where id = ?', [id])
  }
  /** Records that a document took content from a clip. */
  addClipUse(docId: string, clipId: string): Promise<void> {
    return this.sql.run('insert into clip_uses(doc_id, clip_id, created_at) values (?, ?, ?) on conflict do nothing', [docId, clipId, this.now()])
  }
  /** The clips a document took content from. */
  async clipsUsedBy(userId: string, docId: string): Promise<ClipRow[]> {
    const ids = (await this.sql.all<{ clip_id: string }>('select clip_id from clip_uses where doc_id = ? order by created_at desc', [docId])).map((r) => r.clip_id)
    return this.listClips(userId, { ids })
  }
  /** The live documents that took content from a clip. */
  docsUsingClip(clipId: string): Promise<{ id: string; title: string }[]> {
    return this.sql.all("select d.id, d.title from clip_uses u join documents d on d.id = u.doc_id where u.clip_id = ? and d.kind = 'doc' and d.deleted_at is null order by u.created_at desc", [clipId])
  }
  /** Plain text of a clip, for AI search. */
  async clipText(id: string): Promise<string> {
    return (await this.one<{ text_content: string | null }>('select text_content from documents where id = ?', [id]))?.text_content ?? ''
  }

  // --- folders
  private static FOLDER = 'id, user_id, space_id, name, created_at'
  async createFolder(userId: string, name: string): Promise<FolderRow> {
    const id = randomUUID()
    const now = this.now()
    await this.sql.run('insert into folders(id, user_id, name, created_at) values (?, ?, ?, ?)', [id, userId, name, now])
    return { id, user_id: userId, space_id: null, name, created_at: now }
  }
  getFolder(id: string): Promise<FolderRow | null> {
    return this.one<FolderRow>(`select ${Store.FOLDER} from folders where id = ?`, [id])
  }
  listFolders(userId: string): Promise<FolderRow[]> {
    return this.sql.all<FolderRow>(`select ${Store.FOLDER} from folders where user_id = ? order by created_at`, [userId])
  }
  renameFolder(id: string, name: string): Promise<void> {
    return this.sql.run('update folders set name = ? where id = ?', [name, id])
  }
  /** Deleting a folder never deletes documents: they move to the root. */
  async deleteFolder(id: string): Promise<void> {
    await this.sql.run('update documents set folder_id = null where folder_id = ?', [id])
    await this.sql.run('delete from folders where id = ?', [id])
  }
  setDocFolder(docId: string, folderId: string | null): Promise<void> {
    return this.sql.run('update documents set folder_id = ? where id = ?', [folderId, docId])
  }
  /** The documents of a folder in reading order. */
  listFolderDocs(folderId: string): Promise<DocRow[]> {
    return this.sql.all<DocRow>(`select ${Store.DOC} from documents where folder_id = ? and kind = 'doc' and deleted_at is null order by created_at, id`, [folderId])
  }

  /**
   * A document is stored as a snapshot plus the updates made since. Updates
   * are appended as they happen, so a crash loses nothing that was acknowledged.
   */
  async loadState(id: string): Promise<{ state: Bytes | null; updates: Bytes[] }> {
    const row = await this.one<{ state: Bytes | null }>('select state from documents where id = ?', [id])
    const updates = await this.sql.all<{ data: Bytes }>('select data from doc_updates where document_id = ? order by seq', [id])
    return { state: row?.state ? new Uint8Array(row.state) : null, updates: updates.map((u) => new Uint8Array(u.data)) }
  }
  appendUpdate(id: string, update: Bytes): Promise<void> {
    return this.sql.run('insert into doc_updates(document_id, data) values (?, ?)', [id, update])
  }
  async lastUpdateSeq(id: string): Promise<number> {
    return Number((await this.one<{ n: number | null }>('select max(seq) as n from doc_updates where document_id = ?', [id]))?.n ?? 0)
  }
  /** Replace the snapshot and drop the updates it already contains. */
  async saveState(id: string, state: Bytes, upToSeq: number): Promise<void> {
    await this.sql.run('update documents set state = ?, updated_at = ? where id = ?', [state, this.now(), id])
    await this.sql.run('delete from doc_updates where document_id = ? and seq <= ?', [id, upToSeq])
  }

  // --- versions
  async addVersion(v: { documentId: string; state: Bytes; content: unknown; label?: string | null; trigger: string; author: string; wordCount: number; createdAt?: number }): Promise<string> {
    const id = randomUUID()
    await this.sql.run('insert into versions(id, document_id, state, content_json, label, trigger, author, word_count, created_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [id, v.documentId, v.state, JSON.stringify(v.content), v.label ?? null, v.trigger, v.author, v.wordCount, v.createdAt ?? this.now()])
    return id
  }
  /** The CRDT state saved with a version (null for versions without one). */
  async getVersionState(id: string): Promise<Bytes | null> {
    const r = await this.one<{ state: Bytes | null }>('select state from versions where id = ?', [id])
    return r?.state ? new Uint8Array(r.state) : null
  }
  private static VER = 'id, document_id, label, trigger, author, word_count, created_at'
  listVersions(documentId: string): Promise<VersionRow[]> {
    return this.sql.all<VersionRow>(`select ${Store.VER} from versions where document_id = ? order by created_at desc`, [documentId])
  }
  getVersion(id: string): Promise<(VersionRow & { content_json: string }) | null> {
    return this.one(`select ${Store.VER}, content_json from versions where id = ?`, [id])
  }
  labelVersion(id: string, label: string): Promise<void> {
    return this.sql.run('update versions set label = ? where id = ?', [label, id])
  }
  async latestVersionContent(documentId: string): Promise<string | null> {
    return (await this.one<{ content_json: string }>('select content_json from versions where document_id = ? order by created_at desc limit 1', [documentId]))?.content_json ?? null
  }
  /**
   * Thin out the versions the system made. Named versions and the ones a person made (manual, reviewed,
   * import, restore) are never removed. Automatic versions: all from the last day, then one per hour,
   * then one per day once older than 30 days. Before / after AI versions: all from the last 30 days,
   * then one of each per day. The newest version of each hour or day is the one kept. The version just
   * before a restore is also kept: when nothing changed since it, it stands in for the pre-restore copy.
   */
  async pruneVersions(documentId: string, now = Date.now()): Promise<number> {
    const rows = await this.sql.all<{ id: string; label: string | null; trigger: string; created_at: number }>(
      'select id, label, trigger, created_at from versions where document_id = ? order by created_at desc, rowid desc',
      [documentId],
    )
    const pruned = new Set(['auto', 'before-ai', 'after-ai'])
    const day = 24 * 3600_000
    const seen = new Set<string>()
    const remove: string[] = []
    for (const [i, r] of rows.entries()) {
      if (r.label || !pruned.has(r.trigger) || rows[i - 1]?.trigger === 'restore') continue
      const age = now - r.created_at
      let bucket: string
      if (r.trigger === 'auto') {
        if (age <= day) continue
        bucket = age > 30 * day ? `d${Math.floor(r.created_at / day)}` : `h${Math.floor(r.created_at / 3600_000)}`
      } else {
        if (age <= 30 * day) continue
        bucket = `d${Math.floor(r.created_at / day)}`
      }
      const key = `${r.trigger}:${bucket}`
      if (seen.has(key)) remove.push(r.id)
      else seen.add(key)
    }
    for (const id of remove) await this.sql.run('delete from versions where id = ?', [id])
    return remove.length
  }
  /** Documents that have at least one version. */
  async documentsWithVersions(): Promise<string[]> {
    return (await this.sql.all<{ document_id: string }>('select distinct document_id from versions')).map((r) => r.document_id)
  }

  /**
   * Merges the streamed text pieces of finished runs started before `before`: each run of consecutive
   * `text.delta` events becomes one event with the joined text, under the seq of its last piece.
   * Replaying the events gives the same messages. Returns how many events were removed.
   */
  async compactRunEvents(before: number): Promise<number> {
    const runs = await this.sql.all<{ run_id: string }>(
      `select e.run_id from ai_events e join ai_runs r on r.id = e.run_id
       where e.type = 'text.delta' and r.status <> 'running' and r.created_at < ?
       group by e.run_id having count(*) > 1`,
      [before],
    )
    let removed = 0
    for (const { run_id } of runs) {
      const events = await this.sql.all<{ seq: number; type: string; payload_json: string }>(
        'select seq, type, payload_json from ai_events where run_id = ? order by seq', [run_id])
      const steps: [string, unknown[]][] = []
      let group: { seq: number; text: string }[] = []
      const flush = (): void => {
        if (group.length > 1) {
          const last = group.at(-1)!
          steps.push(['update ai_events set payload_json = ? where run_id = ? and seq = ?', [JSON.stringify({ text: group.map((g) => g.text).join('') }), run_id, last.seq]])
          for (const g of group.slice(0, -1)) steps.push(['delete from ai_events where run_id = ? and seq = ?', [run_id, g.seq]])
          removed += group.length - 1
        }
        group = []
      }
      for (const e of events) {
        if (e.type !== 'text.delta') {
          flush()
          continue
        }
        let text = ''
        try {
          text = String((JSON.parse(e.payload_json) as { text?: unknown }).text ?? '')
        } catch {
          // An unreadable piece adds no text, as when it is replayed.
        }
        group.push({ seq: e.seq, text })
      }
      flush()
      if (this.sql.batch) await this.sql.batch(steps)
      else for (const [q, p] of steps) await this.sql.run(q, p)
    }
    return removed
  }

  // --- agent runs
  async createRun(r: { documentId: string; userId: string; instruction: string; scope: unknown; model: string; chatId?: string | null }): Promise<string> {
    const id = randomUUID()
    const now = this.now()
    await this.sql.run('insert into ai_runs(id, document_id, user_id, instruction, scope_json, model, status, created_at, chat_id) values (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [id, r.documentId, r.userId, r.instruction, JSON.stringify(r.scope ?? null), r.model, 'running', now, r.chatId ?? null])
    if (r.chatId) {
      await this.sql.run('update ai_chats set updated_at = ? where id = ?', [now, r.chatId])
      // The first message names the chat, unless the user already did.
      const t = chatTitle(r.instruction)
      if (t) await this.sql.run("update ai_chats set title = ? where id = ? and title = ''", [t, r.chatId])
    }
    return id
  }
  finishRun(id: string, status: string, summary: string, usage: unknown): Promise<void> {
    return this.sql.run('update ai_runs set status = ?, summary = ?, usage_json = ? where id = ?', [status, summary, JSON.stringify(usage ?? null), id])
  }
  getRun(id: string): Promise<RunRow | null> {
    return this.one<RunRow>('select * from ai_runs where id = ?', [id])
  }
  async listRuns(documentId: string, limit = 30, chatId?: string | null): Promise<RunRow[]> {
    const rows = chatId
      ? await this.sql.all<RunRow>('select * from ai_runs where document_id = ? and chat_id = ? order by created_at desc limit ?', [documentId, chatId, limit])
      : await this.sql.all<RunRow>('select * from ai_runs where document_id = ? order by created_at desc limit ?', [documentId, limit])
    return rows.reverse()
  }
  /** Ids of every run the document has, whichever chat it belongs to. */
  async runIds(documentId: string): Promise<string[]> {
    return (await this.sql.all<{ id: string }>('select id from ai_runs where document_id = ?', [documentId])).map((r) => r.id)
  }

  // --- AI chats (conversations)
  async createChat(documentId: string, title = ''): Promise<ChatRow> {
    const id = randomUUID()
    const now = this.now()
    await this.sql.run('insert into ai_chats(id, document_id, title, created_at, updated_at) values (?, ?, ?, ?, ?)', [id, documentId, title, now, now])
    return { id, document_id: documentId, title, created_at: now, updated_at: now, n: 0 }
  }
  listChats(documentId: string): Promise<ChatRow[]> {
    return this.sql.all<ChatRow>('select c.id, c.document_id, c.title, c.created_at, c.updated_at, (select count(*) from ai_runs r where r.chat_id = c.id) as n from ai_chats c where c.document_id = ? order by c.updated_at desc', [documentId])
  }
  getChat(id: string): Promise<ChatRow | null> {
    return this.one<ChatRow>('select id, document_id, title, created_at, updated_at from ai_chats where id = ?', [id])
  }
  renameChat(id: string, title: string): Promise<void> {
    return this.sql.run('update ai_chats set title = ? where id = ?', [title, id])
  }
  /** Removes the conversation and its messages. The document, and any change still waiting for review, are not touched. */
  async deleteChat(id: string): Promise<void> {
    await this.sql.run('delete from ai_events where run_id in (select id from ai_runs where chat_id = ?)', [id])
    await this.sql.run('delete from ai_runs where chat_id = ?', [id])
    await this.sql.run('delete from ai_chats where id = ?', [id])
  }
  addEvent(runId: string, seq: number, type: string, payload: unknown): Promise<void> {
    return this.sql.run('insert into ai_events(run_id, seq, type, payload_json, created_at) values (?, ?, ?, ?, ?)', [runId, seq, type, JSON.stringify(payload), this.now()])
  }
  eventsAfter(runId: string, seq: number): Promise<{ seq: number; type: string; payload_json: string }[]> {
    return this.sql.all('select seq, type, payload_json from ai_events where run_id = ? and seq > ? order by seq', [runId, seq])
  }
  /** Runs left "running" by a crash are marked interrupted at startup. */
  interruptStaleRuns(): Promise<void> {
    return this.sql.run("update ai_runs set status = 'interrupted' where status = 'running'")
  }

  // --- usage
  addUsage(userId: string, model: string, input: number, output: number): Promise<void> {
    const day = new Date().toISOString().slice(0, 10)
    return this.sql.run(
      'insert into usage_ledger(user_id, day, model, input_tokens, output_tokens, runs) values (?, ?, ?, ?, ?, 1) on conflict(user_id, day, model) do update set input_tokens = usage_ledger.input_tokens + excluded.input_tokens, output_tokens = usage_ledger.output_tokens + excluded.output_tokens, runs = usage_ledger.runs + 1',
      [userId, day, model, input, output])
  }
  usage(userId: string, days = 30): Promise<{ day: string; model: string; input_tokens: number; output_tokens: number; runs: number }[]> {
    const from = new Date(Date.now() - days * 86400_000).toISOString().slice(0, 10)
    return this.sql.all('select day, model, input_tokens, output_tokens, runs from usage_ledger where user_id = ? and day >= ? order by day desc, model', [userId, from])
  }
  /** Tokens the user has used today (UTC day), for the usage page. */
  async tokensToday(userId: string): Promise<number> {
    const day = new Date().toISOString().slice(0, 10)
    const rows = await this.sql.all<{ input_tokens: number; output_tokens: number }>('select input_tokens, output_tokens from usage_ledger where user_id = ? and day = ?', [userId, day])
    return rows.reduce((n, r) => n + r.input_tokens + r.output_tokens, 0)
  }

  // --- images
  async addAsset(documentId: string, mime: string, data: Bytes): Promise<string> {
    const id = randomBytes(24).toString('base64url')
    await this.sql.run('insert into assets(id, document_id, mime, data, created_at) values (?, ?, ?, ?, ?)', [id, documentId, mime, data, this.now()])
    return id
  }
  async getAsset(id: string): Promise<{ mime: string; data: Bytes } | null> {
    const r = await this.one<{ mime: string; data: Bytes }>('select mime, data from assets where id = ?', [id])
    return r ? { mime: r.mime, data: new Uint8Array(r.data) } : null
  }
  /** Metadata of an asset. `storage` is 'fs' for files on disk, 'db' for legacy rows whose bytes are in the table. */
  async getAssetMeta(id: string): Promise<{ id: string; document_id: string; mime: string; size: number; name: string | null; storage: 'fs' | 'db' } | null> {
    const r = await this.one<{ id: string; document_id: string; mime: string; size: unknown; name: string | null; storage: string | null }>(
      "select id, document_id, mime, coalesce(size, length(data)) as size, name, storage from assets where id = ?",
      [id],
    )
    if (!r) return null
    return { id: r.id, document_id: r.document_id, mime: r.mime, size: Number(r.size), name: r.name, storage: r.storage === 'fs' ? 'fs' : 'db' }
  }
  /** Bytes of a legacy asset whose data lives in the table. Null for filesystem assets and unknown ids. */
  async getAssetData(id: string): Promise<Bytes | null> {
    const r = await this.one<{ data: Bytes }>("select data from assets where id = ? and coalesce(storage, 'db') = 'db'", [id])
    return r ? new Uint8Array(r.data) : null
  }
  /** Ids of the filesystem assets of a document. */
  async listAssetIds(documentId: string): Promise<string[]> {
    return (await this.sql.all<{ id: string }>("select id from assets where document_id = ? and storage = 'fs'", [documentId])).map((r) => r.id)
  }
  /** Records an asset whose bytes were already written to disk under `id`. `sha256` enables per-user dedup. */
  async addAssetRecord(documentId: string, a: { id: string; mime: string; size: number; name: string | null; sha256?: string | null }): Promise<void> {
    await this.sql.run(
      "insert into assets(id, document_id, mime, data, created_at, size, name, storage, sha256) values (?, ?, ?, ?, ?, ?, ?, 'fs', ?)",
      [a.id, documentId, a.mime, new Uint8Array(0), this.now(), a.size, a.name, a.sha256 ?? null],
    )
  }
  claimAsset(id: string, from: string, documentId: string): Promise<void> {
    return this.sql.run('update assets set document_id = ? where id = ? and document_id = ?', [documentId, id, from])
  }
  /** A filesystem asset of one user's documents with these bytes, if any. The caller checks the file still exists. */
  async findAssetByHash(userId: string, sha256: string): Promise<{ id: string } | null> {
    return this.one<{ id: string }>(
      "select a.id from assets a join documents d on d.id = a.document_id where d.user_id = ? and a.sha256 = ? and a.storage = 'fs' limit 1",
      [userId, sha256],
    )
  }
  /** Marks an asset as recently used, so the collector's grace period starts again. */
  touchAsset(id: string): Promise<void> {
    return this.sql.run('update assets set created_at = ? where id = ?', [this.now(), id])
  }
  /** Assets created before `before` (ms): the collector's candidates. `storage` is 'db' for legacy rows. */
  listAssetCandidates(before: number): Promise<{ id: string; storage: string }[]> {
    return this.sql.all<{ id: string; storage: string }>("select id, coalesce(storage, 'db') as storage from assets where created_at < ?", [before])
  }
  /** The given assets, by id (missing ids are skipped). */
  /** These assets, optionally only those created (or last reused) before `before` (ms). */
  assetsByIds(ids: string[], before?: number): Promise<{ id: string; storage: string }[]> {
    if (ids.length === 0) return Promise.resolve([])
    const age = before === undefined ? '' : ' and created_at < ?'
    return this.sql.all<{ id: string; storage: string }>(
      `select id, coalesce(storage, 'db') as storage from assets where id in (${ids.map(() => '?').join(', ')})${age}`,
      before === undefined ? ids : [...ids, before],
    )
  }
  deleteAssetRow(id: string): Promise<void> {
    return this.sql.run('delete from assets where id = ?', [id])
  }
  /**
   * Every byte blob that can name an asset, one document at a time: its snapshot, its pending updates and its
   * versions (the saved state and the content JSON). Pages through document ids so memory stays bounded.
   */
  async *documentBytes(): AsyncGenerator<Uint8Array[]> {
    let after = ''
    for (;;) {
      const page = await this.sql.all<{ id: string }>('select id from documents where id > ? order by id limit 50', [after])
      if (page.length === 0) return
      for (const { id } of page) {
        after = id
        yield await this.docBytes(id)
      }
    }
  }
  /** The byte blobs of one document (see documentBytes). */
  async docBytes(id: string): Promise<Uint8Array[]> {
    const enc = new TextEncoder()
    const parts: Uint8Array[] = []
    const row = await this.one<{ state: Bytes | null }>('select state from documents where id = ?', [id])
    if (row?.state) parts.push(new Uint8Array(row.state))
    for (const u of await this.sql.all<{ data: Bytes }>('select data from doc_updates where document_id = ?', [id])) parts.push(new Uint8Array(u.data))
    for (const v of await this.sql.all<{ state: Bytes | null; content_json: string }>('select state, content_json from versions where document_id = ?', [id])) {
      if (v.state) parts.push(new Uint8Array(v.state))
      parts.push(enc.encode(v.content_json))
    }
    return parts
  }

  // --- settings
  async getSetting(userId: string, key: string): Promise<string | null> {
    return (await this.one<{ value: string }>('select value from settings where user_id = ? and key = ?', [userId, key]))?.value ?? null
  }
  setSetting(userId: string, key: string, value: string): Promise<void> {
    return this.sql.run('insert into settings(user_id, key, value) values (?, ?, ?) on conflict(user_id, key) do update set value = excluded.value', [userId, key, value])
  }
  /** Replaces a setting and overwrites the old value on disk, for secrets that were stored unprotected. */
  async replaceSettingSecurely(userId: string, key: string, value: string): Promise<void> {
    await this.sql.exec('pragma secure_delete = on')
    try {
      await this.setSetting(userId, key, value)
      // Copies the zeroed pages into the main file and empties the write-ahead log that held the old value.
      await this.sql.exec('pragma wal_checkpoint(truncate)')
    } finally {
      await this.sql.exec('pragma secure_delete = off')
    }
  }

  // --- browser clipper tokens
  private static hashToken(token: string): string {
    return createHash('sha256').update(token).digest('hex')
  }
  async createClipperToken(userId: string, name: string): Promise<{ id: string; token: string; name: string; created_at: number }> {
    const id = randomUUID()
    const token = 'clp_' + randomBytes(24).toString('base64url')
    const clean = name.trim().slice(0, 60) || '浏览器插件'
    const now = this.now()
    await this.sql.run(
      'insert into clipper_tokens(id, user_id, name, token_hash, created_at, last_used_at) values (?, ?, ?, ?, ?, ?)',
      [id, userId, clean, Store.hashToken(token), now, now],
    )
    return { id, token, name: clean, created_at: now }
  }
  async userByClipperToken(token: string): Promise<User | null> {
    if (!token.startsWith('clp_')) return null
    const row = await this.one<{ id: string; email: string; token_id: string }>(
      'select u.id, u.email, t.id as token_id from clipper_tokens t join users u on u.id = t.user_id where t.token_hash = ?',
      [Store.hashToken(token)],
    )
    if (!row) return null
    await this.sql.run('update clipper_tokens set last_used_at = ? where id = ?', [this.now(), row.token_id])
    return { id: row.id, email: row.email }
  }
  listClipperTokens(userId: string): Promise<ClipperTokenRow[]> {
    return this.sql.all<ClipperTokenRow>(
      'select id, user_id, name, created_at, last_used_at from clipper_tokens where user_id = ? order by created_at desc',
      [userId],
    )
  }
  deleteClipperToken(userId: string, id: string): Promise<void> {
    return this.sql.run('delete from clipper_tokens where id = ? and user_id = ?', [id, userId])
  }

  // --- external agent (MCP) tokens
  async createAgentToken(userId: string, opts: { name: string; folders: string[] | null; canEdit: boolean }): Promise<AgentTokenRow & { token: string }> {
    const id = randomUUID()
    const token = 'agt_' + randomBytes(24).toString('base64url')
    const name = opts.name.trim().slice(0, 60) || '外部 Agent'
    const now = this.now()
    await this.sql.run(
      'insert into agent_tokens(id, user_id, name, token_hash, folders, can_edit, created_at, last_used_at) values (?, ?, ?, ?, ?, ?, ?, ?)',
      [id, userId, name, Store.hashToken(token), opts.folders ? JSON.stringify(opts.folders) : null, opts.canEdit ? 1 : 0, now, now],
    )
    return { id, name, folders: opts.folders, can_edit: opts.canEdit, created_at: now, last_used_at: now, token }
  }
  async userByAgentToken(token: string): Promise<{ user: User; scope: AgentScope } | null> {
    if (!token.startsWith('agt_')) return null
    const row = await this.one<{ id: string; email: string; token_id: string; folders: string | null; can_edit: number }>(
      'select u.id, u.email, t.id as token_id, t.folders, t.can_edit from agent_tokens t join users u on u.id = t.user_id where t.token_hash = ?',
      [Store.hashToken(token)],
    )
    if (!row) return null
    await this.sql.run('update agent_tokens set last_used_at = ? where id = ?', [this.now(), row.token_id])
    return { user: { id: row.id, email: row.email }, scope: { tokenId: row.token_id, folders: row.folders ? (JSON.parse(row.folders) as string[]) : null, canEdit: !!Number(row.can_edit) } }
  }
  async listAgentTokens(userId: string): Promise<AgentTokenRow[]> {
    const rows = await this.sql.all<{ id: string; name: string; folders: string | null; can_edit: number; created_at: number; last_used_at: number }>(
      'select id, name, folders, can_edit, created_at, last_used_at from agent_tokens where user_id = ? order by created_at desc',
      [userId],
    )
    return rows.map((r) => ({ ...r, folders: r.folders ? (JSON.parse(r.folders) as string[]) : null, can_edit: !!Number(r.can_edit) }))
  }
  deleteAgentToken(userId: string, id: string): Promise<void> {
    return this.sql.run('delete from agent_tokens where id = ? and user_id = ?', [id, userId])
  }
}
