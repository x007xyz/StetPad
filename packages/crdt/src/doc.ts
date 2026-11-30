import * as Y from 'yjs'

/**
 * Document layout inside one Y.Doc. The `content` fragment has the same shape
 * y-prosemirror produces (block elements holding one XmlText), so the editor
 * binding and this package read and write the same structure.
 */
export const content = (doc: Y.Doc): Y.XmlFragment => doc.getXmlFragment('content')

/** Every block type a document may hold. The server keeps only these, and both editors must render each one. */
export const BLOCK_TYPES = [
  'paragraph', 'heading', 'bulletItem', 'orderedItem', 'taskItem',
  'quote', 'callout', 'codeBlock', 'divider', 'image', 'video', 'drawio', 'table', 'file', 'linkCard',
] as const
/** Block types without text content. */
export const ATOM_BLOCK_TYPES: ReadonlySet<string> = new Set(['divider', 'image', 'video', 'drawio', 'table', 'file', 'linkCard'])

export type ChangeRecord = Y.Map<unknown>
export const changes = (doc: Y.Doc): Y.Map<ChangeRecord> => doc.getMap('changes')

export interface CharId {
  client: number
  clock: number
}

export interface RawChar extends CharId {
  ch: string
}

export const idKey = (client: number, clock: number): string => `${client}:${clock}`

/**
 * Every character of a Y.Text that has not been physically deleted, with the
 * Yjs item id of that character. Array position equals the Y.Text index.
 *
 * Reads Yjs item internals (`_start`, `right`, `id`, `content.str`), the same
 * fields y-prosemirror relies on. Ids are per UTF-16 code unit and never change.
 */
export function rawChars(text: Y.Text): RawChar[] {
  const out: RawChar[] = []
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let item: any = (text as any)._start
  while (item) {
    if (!item.deleted && typeof item.content?.str === 'string') {
      const s: string = item.content.str
      for (let i = 0; i < s.length; i++) {
        out.push({ ch: s[i]!, client: item.id.client, clock: item.id.clock + i })
      }
    }
    item = item.right
  }
  return out
}

/** Item id of a block element (its identity for block-level changes). */
export function elementId(el: Y.XmlElement): CharId {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const id = (el as any)._item.id
  return { client: id.client, clock: id.clock }
}

/** Iterate top-level block elements without allocating an intermediate array. */
export function forEachBlock(doc: Y.Doc, fn: (el: Y.XmlElement) => void): void {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let item: any = (content(doc) as any)._start
  while (item) {
    if (!item.deleted && item.content?.type instanceof Y.XmlElement) {
      fn(item.content.type)
    }
    item = item.right
  }
}

/** Iterate text children of a block without allocating an intermediate array. */
export function forEachBlockText(el: Y.XmlElement, fn: (text: Y.XmlText) => void): void {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let item: any = (el as any)._start
  while (item) {
    if (!item.deleted && item.content?.type instanceof Y.XmlText) {
      fn(item.content.type)
    }
    item = item.right
  }
}

/** Look up a Y.Item by (client, clock) in O(log N) without throwing on missing ids or GC structs. */
export function findStoreItem(store: Y.Doc['store'], client: number, clock: number): Y.Item | null {
  const structs = store.clients.get(client)
  if (!structs || structs.length === 0) return null
  const last = structs[structs.length - 1]!
  if (clock < structs[0]!.id.clock || clock >= last.id.clock + last.length) return null
  let lo = 0
  let hi = structs.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const s = structs[mid]!
    if (clock < s.id.clock) hi = mid - 1
    else if (clock >= s.id.clock + s.length) lo = mid + 1
    else return s instanceof Y.Item ? s : null
  }
  return null
}

/** Merged sorted half-open [start, end) intervals per client for O(log R) overlap checks. */
export type ClientRanges = Map<number, number[]>

/** Build per-client sorted merged intervals from raw [start, end) pairs. */
export function mergeClientRanges(raw: Map<number, [number, number][]>): ClientRanges {
  const out: ClientRanges = new Map()
  for (const [client, pairs] of raw) {
    pairs.sort((a, b) => a[0] - b[0])
    const flat: number[] = []
    for (const [start, end] of pairs) {
      if (flat.length && start <= flat[flat.length - 1]!) {
        if (end > flat[flat.length - 1]!) flat[flat.length - 1] = end
      } else {
        flat.push(start, end)
      }
    }
    out.set(client, flat)
  }
  return out
}

/** True when [clock, clock + len) for `client` overlaps any interval in `ranges`. */
export function rangesOverlap(ranges: ClientRanges, client: number, clock: number, len: number): boolean {
  const intervals = ranges.get(client)
  if (!intervals || len <= 0) return false
  const end = clock + len
  let lo = 0
  let hi = intervals.length >> 1
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (intervals[mid * 2 + 1]! <= clock) lo = mid + 1
    else hi = mid
  }
  return lo * 2 < intervals.length && intervals[lo * 2]! < end
}

export function blocks(doc: Y.Doc): Y.XmlElement[] {
  return content(doc)
    .toArray()
    .filter((n): n is Y.XmlElement => n instanceof Y.XmlElement)
}

/** The text nodes of a block. An empty paragraph made by the editor has none. */
export function blockTexts(el: Y.XmlElement): Y.XmlText[] {
  return el.toArray().filter((n): n is Y.XmlText => n instanceof Y.XmlText)
}

/** The first text node of a block, created if the block has none. */
export function blockText(el: Y.XmlElement): Y.XmlText {
  const existing = blockTexts(el)[0]
  if (existing) return existing
  const t = new Y.XmlText()
  el.insert(0, [t])
  return t
}

export const blockIdOf = (el: Y.XmlElement): string => String(el.getAttribute('blockId'))

export function findBlock(doc: Y.Doc, blockId: string): Y.XmlElement | undefined {
  return blocks(doc).find((el) => blockIdOf(el) === blockId)
}

/** Plain (untracked) block insertion. Returns the new element. */
export function insertBlock(
  doc: Y.Doc,
  index: number,
  blockId: string,
  text = '',
  type = 'paragraph',
  attrs: Record<string, unknown> = {},
  marks?: { insert: string; attributes?: Record<string, unknown> }[],
): Y.XmlElement {
  const frag = content(doc)
  const el = new Y.XmlElement(type)
  doc.transact(() => {
    frag.insert(Math.min(index, frag.length), [el])
    el.setAttribute('blockId', blockId)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v as any)
    if (!text && !marks?.length) return
    const t = new Y.XmlText()
    el.insert(0, [t])
    if (marks?.length) t.applyDelta(marks)
    else t.insert(0, text)
  })
  return el
}

/** Exchange all missing updates between two replicas. */
export function sync(a: Y.Doc, b: Y.Doc): void {
  Y.applyUpdate(b, Y.encodeStateAsUpdate(a, Y.encodeStateVector(b)))
  Y.applyUpdate(a, Y.encodeStateAsUpdate(b, Y.encodeStateVector(a)))
}

export function cloneDoc(doc: Y.Doc): Y.Doc {
  const c = new Y.Doc()
  Y.applyUpdate(c, Y.encodeStateAsUpdate(doc))
  return c
}

export const newBlockId = (): string => 'b_' + Math.random().toString(36).slice(2, 10)

export const blockIndex = (doc: Y.Doc, el: Y.XmlElement): number => content(doc).toArray().indexOf(el)
