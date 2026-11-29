import * as Y from 'yjs'
import { mergeReplacement } from './replacement'
import {
  ATOM_BLOCK_TYPES,
  blockIdOf,
  blocks,
  blockText,
  blockTexts,
  changes,
  content,
  elementId,
  forEachBlock,
  forEachBlockText,
  idKey,
  mergeClientRanges,
  rangesOverlap,
  rawChars,
  type ChangeRecord,
  type CharId,
  type ClientRanges,
} from './doc'
import { footnotesOf, type FootnoteBlockLike, type FootnoteInfo } from './footnotes'

/**
 * Tracked changes as id sets.
 *
 * A change record lists the Yjs item ids it inserted (`ins`) and the ids it
 * proposes to delete (`del`). Text proposed for deletion stays in the document
 * until the change is accepted, so it keeps its identity. Nothing is stored as
 * a text format: a range format would also cover text that someone else
 * inserts into the range concurrently, and overlapping formats overwrite each
 * other (both verified against Yjs 13.6, see test/yjs-formats.test.ts).
 *
 * Accepting or rejecting only writes `decision` on the record. Physical
 * removal is done by `compact`, which must run on a single replica per
 * document (the server). Without that split, one replica accepting a
 * replacement while another rejects it deletes both the old and the new text.
 */

export type Decision = 'accept' | 'reject'
export type Status = 'pending' | Decision
type Range = [client: number, clock: number, len: number]

export interface Meta {
  author: string
  runId?: string
  reason?: string
}

export const newChangeId = (): string => globalThis.crypto.randomUUID()

export function ensureRecord(doc: Y.Doc, id: string, meta: Meta): ChangeRecord {
  const all = changes(doc)
  const existing = all.get(id)
  if (existing) return existing
  const rec: ChangeRecord = new Y.Map()
  all.set(id, rec)
  rec.set('author', meta.author)
  if (meta.runId) rec.set('runId', meta.runId)
  if (meta.reason) rec.set('reason', meta.reason)
  rec.set('createdAt', Date.now())
  rec.set('ins', new Y.Array<Range>())
  rec.set('del', new Y.Array<Range>())
  return rec
}

function addRange(rec: ChangeRecord, side: 'ins' | 'del', range: Range): void {
  ;(rec.get(side) as Y.Array<Range>).push([range])
}

/** Collapse a list of ids into ranges of consecutive clocks. */
function toRanges(ids: CharId[]): Range[] {
  const out: Range[] = []
  for (const id of ids) {
    const last = out[out.length - 1]
    if (last && last[0] === id.client && last[1] + last[2] === id.clock) last[2]++
    else out.push([id.client, id.clock, 1])
  }
  return out
}

const statusOf = (rec: ChangeRecord, settledOnly: boolean): Status => {
  if (rec.get('replacement') && rec.get('decision') === 'accept' && !rec.get('settled')) return 'pending'
  return ((settledOnly ? rec.get('settled') : (rec.get('settled') ?? rec.get('decision'))) as
    | Decision
    | undefined) ?? 'pending'
}

export interface Index {
  ins: Map<string, string[]>
  del: Map<string, string[]>
  status: Map<string, Status>
  /** True when at least one change record is pending. */
  hasPending: boolean
  /** True when at least one pending insertion range exists. */
  hasPendingIns: boolean
  /** True when at least one active (pending or hiding) range is indexed. */
  hasEntries: boolean
  /** Per-client merged sorted intervals for O(log R) item overlap checks. */
  clientRanges: ClientRanges
}

/**
 * Per-item lookup of the changes that touch it.
 */
const indexCache = new WeakMap<Y.Doc, { all?: Index; settled?: Index }>()

function computeIndex(doc: Y.Doc, settledOnly: boolean): Index {
  const all = changes(doc)
  const idx: Index = {
    ins: new Map(),
    del: new Map(),
    status: new Map(),
    hasPending: false,
    hasPendingIns: false,
    hasEntries: false,
    clientRanges: new Map(),
  }
  if (all.size === 0) return idx
  const rawRanges = new Map<number, [number, number][]>()
  all.forEach((rec, id) => {
    const status = statusOf(rec, settledOnly)
    idx.status.set(id, status)
    const settled = rec.get('settled') as Decision | undefined
    for (const side of ['ins', 'del'] as const) {
      if ((settled === 'accept' && side === 'ins') || (settled === 'reject' && side === 'del')) continue
      const arr = rec.get(side) as Y.Array<Range> | undefined
      if (!arr || arr.length === 0) continue
      for (const [client, clock, len] of arr.toArray()) {
        if (len <= 0) continue
        idx.hasEntries = true
        if (status === 'pending') {
          idx.hasPending = true
          if (side === 'ins') idx.hasPendingIns = true
        }
        let pairs = rawRanges.get(client)
        if (!pairs) {
          pairs = []
          rawRanges.set(client, pairs)
        }
        pairs.push([clock, clock + len])
        for (let i = 0; i < len; i++) {
          const k = idKey(client, clock + i)
          const list = idx[side].get(k)
          if (list) list.push(id)
          else idx[side].set(k, [id])
        }
      }
    }
  })
  idx.clientRanges = mergeClientRanges(rawRanges)
  return idx
}

export function buildIndex(doc: Y.Doc, settledOnly = false): Index {
  if ((doc as { _transaction?: unknown })._transaction != null) {
    return computeIndex(doc, settledOnly)
  }
  let entry = indexCache.get(doc)
  if (!entry) {
    entry = {}
    indexCache.set(doc, entry)
    changes(doc).observeDeep(() => {
      entry!.all = undefined
      entry!.settled = undefined
    })
  }
  const hit = settledOnly ? entry.settled : entry.all
  if (hit) return hit
  const built = computeIndex(doc, settledOnly)
  if (settledOnly) entry.settled = built
  else entry.all = built
  return built
}

export interface Classified {
  /** Hidden in every view: a rejected insertion or an accepted deletion. */
  removed: boolean
  /** Pending changes that inserted this item. */
  ins: string[]
  /** Pending changes that propose deleting this item. */
  del: string[]
}

export function classify(idx: Index, id: CharId): Classified {
  const k = idKey(id.client, id.clock)
  const out: Classified = { removed: false, ins: [], del: [] }
  for (const c of idx.ins.get(k) ?? []) {
    const s = idx.status.get(c)
    if (s === 'reject') out.removed = true
    else if (s === 'pending') out.ins.push(c)
  }
  for (const c of idx.del.get(k) ?? []) {
    const s = idx.status.get(c)
    if (s === 'accept') out.removed = true
    else if (s === 'pending') out.del.push(c)
  }
  return out
}

export interface CharView extends CharId, Classified {
  ch: string
  /** Where the character is right now. */
  text: Y.Text
  index: number
}

export function viewText(doc: Y.Doc, text: Y.Text, idx = buildIndex(doc)): CharView[] {
  return rawChars(text).map((c, index) => ({ ...c, ...classify(idx, c), text, index }))
}

/** Every character of a block, across all of its text nodes. */
export function viewBlock(doc: Y.Doc, el: Y.XmlElement, idx = buildIndex(doc)): CharView[] {
  return blockTexts(el).flatMap((t) => viewText(doc, t, idx))
}

const inRevised = (c: Classified): boolean => !c.removed && c.del.length === 0
const inOriginal = (c: Classified): boolean => !c.removed && c.ins.length === 0

function projectText(text: Y.Text, idx: Index, keep: (c: Classified) => boolean): string {
  let out = ''
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let item: any = (text as any)._start
  if (!idx.hasEntries) {
    while (item) {
      if (!item.deleted && typeof item.content?.str === 'string') out += item.content.str
      item = item.right
    }
    return out
  }
  while (item) {
    if (!item.deleted && typeof item.content?.str === 'string') {
      const s: string = item.content.str
      const client: number = item.id.client
      const clock: number = item.id.clock
      if (!rangesOverlap(idx.clientRanges, client, clock, s.length)) {
        out += s
      } else {
        for (let i = 0; i < s.length; i++) {
          if (keep(classify(idx, { client, clock: clock + i }))) out += s[i]!
        }
      }
    }
    item = item.right
  }
  return out
}

export const revisedText = (doc: Y.Doc, text: Y.Text, idx = buildIndex(doc)): string =>
  projectText(text, idx, inRevised)

export const originalText = (doc: Y.Doc, text: Y.Text, idx = buildIndex(doc)): string =>
  projectText(text, idx, inOriginal)

export interface BlockProjection {
  blockId: string
  text: string
}

function projectDoc(doc: Y.Doc, keep: (c: Classified) => boolean): BlockProjection[] {
  const idx = buildIndex(doc)
  const out: BlockProjection[] = []
  for (const el of blocks(doc)) {
    if (!keep(classify(idx, elementId(el)))) continue
    const text = viewBlock(doc, el, idx).filter(keep).map((c) => c.ch).join('')
    out.push({ blockId: blockIdOf(el), text })
  }
  return out
}

/** The document with every pending change accepted. */
export const revisedDoc = (doc: Y.Doc): BlockProjection[] => projectDoc(doc, inRevised)
/** The document with every pending change rejected. */
export const originalDoc = (doc: Y.Doc): BlockProjection[] => projectDoc(doc, inOriginal)

export interface PendingChange {
  id: string
  author: string
  runId?: string
  reason?: string
  inserted: string
  deleted: string
  insertedBlocks: string[]
  deletedBlocks: string[]
}

/**
 * Pending changes, derived from the items that still exist. A record whose
 * items are all gone does not appear, so the list never needs repairing.
 */
export function listChanges(doc: Y.Doc): PendingChange[] {
  const recs = changes(doc)
  if (recs.size === 0) return []
  const idx = buildIndex(doc)
  if (!idx.hasPending) return []
  const found = new Map<string, PendingChange>()
  const get = (id: string): PendingChange => {
    let c = found.get(id)
    if (!c) {
      const rec = recs.get(id)!
      c = {
        id,
        author: rec.get('author') as string,
        runId: rec.get('runId') as string | undefined,
        reason: rec.get('reason') as string | undefined,
        inserted: '',
        deleted: '',
        insertedBlocks: [],
        deletedBlocks: [],
      }
      found.set(id, c)
    }
    return c
  }
  forEachBlock(doc, (el) => {
    const b = classify(idx, elementId(el))
    if (b.removed) return
    for (const id of b.ins) get(id).insertedBlocks.push(blockIdOf(el))
    for (const id of b.del) get(id).deletedBlocks.push(blockIdOf(el))
    forEachBlockText(el, (text) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let item: any = (text as any)._start
      while (item) {
        if (!item.deleted && typeof item.content?.str === 'string') {
          const client: number = item.id.client
          const clock: number = item.id.clock
          const s: string = item.content.str
          if (rangesOverlap(idx.clientRanges, client, clock, s.length)) {
            for (let i = 0; i < s.length; i++) {
              const c = classify(idx, { client, clock: clock + i })
              if (c.removed) continue
              const ch = s[i]!
              for (const id of c.ins) get(id).inserted += ch
              for (const id of c.del) get(id).deleted += ch
            }
          }
        }
        item = item.right
      }
    })
  })
  return [...found.values()]
}

/** Delete the characters at the given Y.Text indices (any order). */
function deleteIndices(text: Y.Text, indices: number[]): void {
  const sorted = [...new Set(indices)].sort((a, b) => b - a)
  let i = 0
  while (i < sorted.length) {
    let j = i
    while (j + 1 < sorted.length && sorted[j + 1] === sorted[j]! - 1) j++
    text.delete(sorted[j]!, j - i + 1)
    i = j + 1
  }
}

export interface TrackOptions {
  /** Reuse a record, e.g. to make a deletion and an insertion one replacement. */
  changeId?: string
}

/** Insert text and record it as a pending insertion. Returns the change id. */
export function trackedInsert(
  doc: Y.Doc,
  text: Y.Text,
  index: number,
  str: string,
  meta: Meta,
  opts: TrackOptions = {},
): string | null {
  if (!str) return null
  const id = opts.changeId ?? newChangeId()
  doc.transact(() => {
    const clock = Y.getState(doc.store, doc.clientID)
    text.insert(index, str)
    addRange(ensureRecord(doc, id, meta), 'ins', [doc.clientID, clock, str.length])
  })
  return id
}

/**
 * Propose deleting the given characters.
 * - the author's own pending insertions are simply removed (the suggestion shrinks)
 * - text that is already pending deletion is left as it is
 * - everything else stays in the document and is listed in the record
 */
export function trackDeleteChars(
  doc: Y.Doc,
  chars: CharView[],
  meta: Meta,
  opts: TrackOptions = {},
): string | null {
  if (chars.length === 0) return opts.changeId ?? null
  const id = opts.changeId ?? newChangeId()
  let used = false
  doc.transact(() => {
    const own = new Map<Y.Text, number[]>()
    const mark: CharId[] = []
    for (const c of chars) {
      if (c.removed || c.del.length > 0) continue
      const ownInsert = c.ins.some((ch) => changes(doc).get(ch)?.get('author') === meta.author)
      if (ownInsert) own.set(c.text, [...(own.get(c.text) ?? []), c.index])
      else mark.push({ client: c.client, clock: c.clock })
    }
    if (mark.length > 0) {
      const rec = ensureRecord(doc, id, meta)
      for (const r of toRanges(mark)) addRange(rec, 'del', r)
      used = true
    }
    for (const [text, indices] of own) deleteIndices(text, indices)
  })
  return used || opts.changeId ? id : null
}

/** Propose deleting `len` characters at `index` of one text node. */
export function trackedDelete(
  doc: Y.Doc,
  text: Y.Text,
  index: number,
  len: number,
  meta: Meta,
  opts: TrackOptions = {},
): string | null {
  if (len <= 0) return null
  return trackDeleteChars(doc, viewText(doc, text).slice(index, index + len), meta, opts)
}

/** A deletion and an insertion that are accepted or rejected together. */
export function trackedReplace(
  doc: Y.Doc,
  text: Y.Text,
  index: number,
  len: number,
  str: string,
  meta: Meta,
): string {
  const id = newChangeId()
  doc.transact(() => {
    // Insert first: it sits after the range, so the range indices stay valid.
    trackedInsert(doc, text, index + len, str, meta, { changeId: id })
    trackedDelete(doc, text, index, len, meta, { changeId: id })
  })
  return id
}

export interface TypingContext {
  author: string
  /** True when this author's edits are recorded as suggestions. */
  tracking: boolean
}

/**
 * What the editor does when a person types.
 * Tracking on: extends the author's own pending insertion to the left, or starts one.
 * Tracking off: text typed strictly inside a pending insertion joins it; otherwise plain.
 */
export function typeText(
  doc: Y.Doc,
  text: Y.Text,
  index: number,
  str: string,
  ctx: TypingContext,
): void {
  if (!str) return
  doc.transact(() => {
    const view = viewText(doc, text)
    const left = view[index - 1]
    const right = view[index]
    const recs = changes(doc)
    let join: string | undefined
    if (ctx.tracking) {
      join = left?.ins.find((c) => recs.get(c)?.get('author') === ctx.author)
    } else if (left && right) {
      join = left.ins.find((c) => right.ins.includes(c))
    }
    if (join || ctx.tracking) {
      trackedInsert(doc, text, index, str, { author: ctx.author }, { changeId: join })
    } else {
      text.insert(index, str)
    }
  })
}

/**
 * What the editor does when a person deletes.
 * Tracking off: removes the text, except text that is pending deletion or
 * already decided, which is not editable.
 */
export function removeText(
  doc: Y.Doc,
  text: Y.Text,
  index: number,
  len: number,
  ctx: TypingContext,
): void {
  if (len <= 0) return
  if (ctx.tracking) {
    trackedDelete(doc, text, index, len, { author: ctx.author })
    return
  }
  doc.transact(() => {
    const view = viewText(doc, text).slice(index, index + len)
    const victims: number[] = []
    view.forEach((c, i) => {
      if (!c.removed && c.del.length === 0) victims.push(index + i)
    })
    deleteIndices(text, victims)
  })
}

/** Propose a new block. */
export function trackedInsertBlock(
  doc: Y.Doc,
  index: number,
  blockId: string,
  str: string,
  meta: Meta,
  opts: TrackOptions & {
    type?: string
    attrs?: Record<string, unknown>
    delta?: { insert: string; attributes?: Record<string, unknown> }[]
  } = {},
): string {
  const id = opts.changeId ?? newChangeId()
  const type = opts.type ?? 'paragraph'
  doc.transact(() => {
    const frag = content(doc)
    const el = new Y.XmlElement(type)
    frag.insert(Math.min(index, frag.length), [el])
    el.setAttribute('blockId', blockId)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    for (const [k, v] of Object.entries(opts.attrs ?? {})) el.setAttribute(k, v as any)
    if (opts.delta?.length || str || !ATOM_BLOCK_TYPES.has(type)) {
      const t = new Y.XmlText()
      el.insert(0, [t])
      if (opts.delta?.length) t.applyDelta(opts.delta)
      else if (str) t.insert(0, str)
    }
    const e = elementId(el)
    addRange(ensureRecord(doc, id, meta), 'ins', [e.client, e.clock, 1])
  })
  return id
}

/** Propose deleting a block. The block stays editable until the change is accepted. */
export function trackedDeleteBlock(
  doc: Y.Doc,
  el: Y.XmlElement,
  meta: Meta,
  opts: TrackOptions = {},
): string | null {
  const idx = buildIndex(doc)
  const c = classify(idx, elementId(el))
  if (c.removed || c.del.length > 0) return null
  const id = opts.changeId ?? newChangeId()
  doc.transact(() => {
    const e = elementId(el)
    addRange(ensureRecord(doc, id, meta), 'del', [e.client, e.clock, 1])
  })
  return id
}

/**
 * Accept or reject a change. Physical removal waits for `compact`.
 * Replacement acceptance stays pending until the server rebases and settles it.
 */
export function decide(doc: Y.Doc, changeId: string, decision: Decision): boolean {
  const rec = changes(doc).get(changeId)
  if (!rec || rec.get('settled')) return false
  rec.set('decision', decision)
  return true
}

/** What a change looked like when it was decided. Kept because compaction deletes the text. */
export interface DecidedChange {
  id: string
  author: string
  runId?: string
  reason?: string
  inserted: string
  deleted: string
  insertedBlocks: string[]
  deletedBlocks: string[]
  decision: Decision
  at: number
}

const decidedLog = (doc: Y.Doc): Y.Map<DecidedChange> => doc.getMap('decidedLog')

export function listDecided(doc: Y.Doc): DecidedChange[] {
  return [...decidedLog(doc).values()].sort((a, b) => a.at - b.at)
}

/** Decide the given pending changes and keep a readable snapshot of each in the log. */
export function decideAndLog(
  doc: Y.Doc,
  pending: PendingChange[],
  ids: string[],
  decision: Decision,
): void {
  const byId = new Map(pending.map((c) => [c.id, c]))
  let lookup: ReturnType<typeof indexPhysicalBlockText> | undefined
  const blockText = (blockId: string): string => (lookup ??= indexPhysicalBlockText(doc)).text(blockId) ?? ''
  doc.transact(() => {
    for (const id of ids) {
      if (!decide(doc, id, decision)) continue
      // Decisions change visibility immediately, but do not change the indexed ranges or blocks.
      if (lookup) lookup.idx.status.set(id, statusOf(changes(doc).get(id)!, false))
      const c = byId.get(id)
      if (!c) continue
      const entry: DecidedChange = {
        id,
        author: c.author,
        inserted: c.inserted,
        deleted: c.deleted,
        insertedBlocks: c.insertedBlocks.map(blockText),
        deletedBlocks: c.deletedBlocks.map(blockText),
        decision,
        at: Date.now(),
      }
      if (c.runId) entry.runId = c.runId
      if (c.reason) entry.reason = c.reason
      decidedLog(doc).set(id, entry)
    }
  })
}

/**
 * Make decisions permanent and physically remove what they hide.
 * Must run on exactly one replica per document. Idempotent, so it also cleans
 * up items that reach the server after their change was settled.
 */
export function compact(doc: Y.Doc): void {
  doc.transact(() => {
    changes(doc).forEach((rec) => {
      const d = rec.get('decision')
      if (d === 'accept' && !rec.get('settled')) mergeReplacement(doc, rec)
      if (d && !rec.get('settled')) rec.set('settled', d)
    })
    const idx = buildIndex(doc, true)
    const frag = content(doc)
    const els = blocks(doc)
    for (let i = frag.length - 1; i >= 0; i--) {
      const node = frag.get(i)
      if (!(node instanceof Y.XmlElement) || !els.includes(node)) continue
      if (classify(idx, elementId(node)).removed) {
        frag.delete(i, 1)
        continue
      }
      for (const text of blockTexts(node)) {
        const victims: number[] = []
        rawChars(text).forEach((c, k) => {
          if (classify(idx, c).removed) victims.push(k)
        })
        deleteIndices(text, victims)
      }
    }
  }, 'compactor')
}

/** Add items to a change. Used by the editor binding, which learns ids after the fact. */
export function addToChange(
  doc: Y.Doc,
  changeId: string,
  side: 'ins' | 'del',
  ids: CharId[],
  meta: Meta,
): void {
  if (ids.length === 0) return
  doc.transact(() => {
    const rec = ensureRecord(doc, changeId, meta)
    for (const r of toRanges(ids)) addRange(rec, side, r)
  })
}

export interface RichBlock {
  blockId: string
  type: string
  attrs: Record<string, unknown>
  text: string
  /** Rich text runs (text plus formatting marks) for the same projection. */
  delta: { insert: string; attributes?: Record<string, unknown> }[]
  /** Pending state of the block itself. */
  state: 'plain' | 'ins' | 'del'
}

export type Projection = 'revised' | 'original' | 'physical'

function sameAttrs(a: Record<string, unknown> | undefined, b: Record<string, unknown> | undefined): boolean {
  if (a === b) return true
  if (!a && !b) return true
  return JSON.stringify(a ?? {}) === JSON.stringify(b ?? {})
}

function projectDelta(doc: Y.Doc, el: Y.XmlElement, idx: Index, keep: (c: Classified) => boolean): RichBlock['delta'] {
  const delta: RichBlock['delta'] = []
  forEachBlockText(el, (t) => {
    if (!idx.hasEntries) {
      for (const op of t.toDelta() as { insert: unknown; attributes?: Record<string, unknown> }[]) {
        if (typeof op.insert !== 'string' || !op.insert) continue
        const last = delta[delta.length - 1]
        if (last && sameAttrs(last.attributes, op.attributes)) last.insert += op.insert
        else delta.push(op.attributes ? { insert: op.insert, attributes: op.attributes } : { insert: op.insert })
      }
      return
    }
    const view = viewText(doc, t, idx)
    let i = 0
    for (const op of t.toDelta() as { insert: unknown; attributes?: Record<string, unknown> }[]) {
      if (typeof op.insert !== 'string') continue
      let run = ''
      for (const ch of op.insert) {
        for (let k = 0; k < ch.length; k++) {
          const c = view[i++]
          if (c && keep(c)) run += ch[k]
        }
      }
      if (!run) continue
      const last = delta[delta.length - 1]
      if (last && sameAttrs(last.attributes, op.attributes)) last.insert += run
      else delta.push(op.attributes ? { insert: run, attributes: op.attributes } : { insert: run })
    }
  })
  return delta
}

export interface HeadingProjection {
  blockId: string
  level: number
  text: string
}

/** Revised headings without projecting non-heading blocks or formatting deltas. */
export function revisedHeadings(doc: Y.Doc): HeadingProjection[] {
  let idx: Index | undefined
  const out: HeadingProjection[] = []
  forEachBlock(doc, (el) => {
    if (el.nodeName !== 'heading') return
    idx ??= buildIndex(doc)
    if (idx.hasEntries && !inRevised(classify(idx, elementId(el)))) return
    let text = ''
    forEachBlockText(el, (t) => {
      text += projectText(t, idx!, inRevised)
    })
    out.push({
      blockId: blockIdOf(el),
      level: Number(el.getAttribute('level')) || 1,
      text,
    })
  })
  return out
}

function hasFootnoteFormat(text: Y.Text): boolean {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let item: any = (text as any)._start
  while (item) {
    if (!item.deleted && item.content instanceof Y.ContentFormat && item.content.key === 'footnote' && item.content.value != null) {
      return true
    }
    item = item.right
  }
  return false
}

/** Revised footnotes without projecting blocks that carry no footnote format. */
export function revisedFootnotes(doc: Y.Doc): FootnoteInfo[] {
  let idx: Index | undefined
  const withNotes: FootnoteBlockLike[] = []
  forEachBlock(doc, (el) => {
    let hasNote = false
    forEachBlockText(el, (t) => {
      if (!hasNote && hasFootnoteFormat(t)) hasNote = true
    })
    if (!hasNote) return
    idx ??= buildIndex(doc)
    if (idx.hasEntries && !inRevised(classify(idx, elementId(el)))) return
    withNotes.push({ delta: projectDelta(doc, el, idx, inRevised) })
  })
  return withNotes.length ? footnotesOf(withNotes) : []
}

const inPhysical = (c: Classified): boolean => !c.removed

function indexPhysicalBlockText(doc: Y.Doc) {
  const idx = buildIndex(doc)
  const byId = new Map<string, Y.XmlElement[]>()
  for (const el of blocks(doc)) {
    const id = blockIdOf(el)
    const matches = byId.get(id)
    if (matches) matches.push(el)
    else byId.set(id, [el])
  }
  const text = (id: string): string | undefined => {
    const el = byId.get(id)?.find((candidate) => inPhysical(classify(idx, elementId(candidate))))
    return el && projectDelta(doc, el, idx, inPhysical).map((d) => d.insert).join('')
  }
  return { idx, text }
}

/** Physical text by block ID, valid until the next document mutation. */
export const physicalBlockTextLookup = (doc: Y.Doc): ((id: string) => string | undefined) =>
  indexPhysicalBlockText(doc).text

/** Blocks of one projection, with type, attributes and formatting. */
export function projectBlocks(doc: Y.Doc, mode: Projection): RichBlock[] {
  const idx = buildIndex(doc)
  const keep = mode === 'revised' ? inRevised : mode === 'original' ? inOriginal : inPhysical
  const out: RichBlock[] = []
  for (const el of blocks(doc)) {
    const bc = classify(idx, elementId(el))
    if (!keep(bc)) continue
    const delta = projectDelta(doc, el, idx, keep)
    const { blockId: _b, ...attrs } = el.getAttributes() as Record<string, unknown>
    out.push({
      blockId: blockIdOf(el),
      type: el.nodeName,
      attrs,
      text: delta.map((d) => d.insert).join(''),
      delta,
      state: bc.del.length ? 'del' : bc.ins.length ? 'ins' : 'plain',
    })
  }
  return out
}

/** Pending change ids that touch a block (its text or the block itself). */
export function changesInBlock(doc: Y.Doc, el: Y.XmlElement): string[] {
  const idx = buildIndex(doc)
  const ids = new Set<string>()
  const b = classify(idx, elementId(el))
  for (const id of [...b.ins, ...b.del]) ids.add(id)
  for (const c of viewBlock(doc, el, idx)) {
    if (c.removed) continue
    for (const id of [...c.ins, ...c.del]) ids.add(id)
  }
  return [...ids]
}
