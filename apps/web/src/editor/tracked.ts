import {
  addToChange,
  buildCommentIndex,
  buildIndex,
  changes,
  classify,
  comments,
  extendCommentAnchor,
  content,
  elementId,
  idKey,
  newChangeId,
  rangesOverlap,
  rawChars,
  type CharId,
  type Classified,
} from '@stetpad/crdt'
import { Extension } from '@tiptap/core'
import type { Node as PMNode } from '@tiptap/pm/model'
import { Plugin, PluginKey, TextSelection, type EditorState, type Transaction } from '@tiptap/pm/state'
import { ReplaceStep } from '@tiptap/pm/transform'
import { Decoration, DecorationSet, type EditorView } from '@tiptap/pm/view'
import { ySyncPluginKey } from '@tiptap/y-tiptap'
import * as Y from 'yjs'

/**
 * Tracked changes in the editor.
 *
 * Changes live in the Y.Doc as sets of item ids (see @stetpad/crdt), not as
 * ProseMirror marks. This extension is the bridge:
 *  - draws them as decorations
 *  - when the user edits with tracking on, turns deletions into suggestions
 *    and records what was typed
 *  - keeps text that is pending deletion from being edited away
 *  - follows text whose ids change when a paragraph is split or joined
 */

export interface TrackedOptions {
  doc: Y.Doc
  /** `suggestOnly`: the server refuses anything from this user that removes existing content. */
  user: () => { author: string; tracking: boolean; suggestOnly?: boolean }
}

interface CharAt extends CharId {
  pos: number
  ch: string
}
interface ElAt extends CharId {
  pos: number
  size: number
}

/**
 * Walk the Yjs tree and the ProseMirror document side by side. The collab
 * binding keeps them the same shape, so a Yjs character maps to a position.
 */
export function walk(frag: Y.XmlFragment, pm: PMNode): { chars: CharAt[]; els: ElAt[] } {
  const chars: CharAt[] = []
  const els: ElAt[] = []
  const visit = (y: Y.XmlFragment | Y.XmlElement, node: PMNode, start: number): void => {
    if (node.inlineContent) {
      let off = 0
      for (const child of y.toArray()) {
        if (child instanceof Y.XmlText) {
          rawChars(child).forEach((c, i) => chars.push({ ...c, pos: start + off + i }))
          off += child.length
        } else {
          off += 1 // inline leaf
        }
      }
      return
    }
    let pos = start
    let i = 0
    for (const child of y.toArray()) {
      if (!(child instanceof Y.XmlElement) || i >= node.childCount) continue
      const n = node.child(i++)
      const id = elementId(child)
      els.push({ ...id, pos, size: n.nodeSize })
      visit(child, n, pos + 1)
      pos += n.nodeSize
    }
  }
  visit(frag, pm, 0)
  return { chars, els }
}

/**
 * Walk only the Yjs / ProseMirror subtrees overlapping [from, to).
 */
export function walkRange(frag: Y.XmlFragment, pm: PMNode, from: number, to: number): CharAt[] {
  const chars: CharAt[] = []
  if (from >= to) return chars
  const visit = (y: Y.XmlFragment | Y.XmlElement, node: PMNode, start: number): void => {
    if (node.inlineContent) {
      if (start + node.content.size <= from || start >= to) return
      let off = 0
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let item: any = (y as any)._start
      while (item) {
        if (!item.deleted) {
          const child = item.content?.type
          if (child instanceof Y.XmlText) {
            const len = child.length
            if (start + off + len > from && start + off < to) {
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              let tItem: any = (child as any)._start
              let tOff = 0
              while (tItem) {
                if (!tItem.deleted && typeof tItem.content?.str === 'string') {
                  const s: string = tItem.content.str
                  const itemStart = start + off + tOff
                  const itemEnd = itemStart + s.length
                  if (itemEnd > from && itemStart < to) {
                    const lo = Math.max(0, from - itemStart)
                    const hi = Math.min(s.length, to - itemStart)
                    for (let j = lo; j < hi; j++) {
                      chars.push({
                        ch: s[j]!,
                        client: tItem.id.client,
                        clock: tItem.id.clock + j,
                        pos: itemStart + j,
                      })
                    }
                  }
                  tOff += s.length
                }
                tItem = tItem.right
              }
            }
            off += len
          } else {
            off += 1 // inline leaf
          }
        }
        item = item.right
      }
      return
    }
    let pos = start
    let i = 0
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let item: any = (y as any)._start
    while (item && i < node.childCount) {
      if (!item.deleted && item.content?.type instanceof Y.XmlElement) {
        const n = node.child(i++)
        const end = pos + n.nodeSize
        if (end > from && pos < to) visit(item.content.type, n, pos + 1)
        pos = end
        if (pos >= to) break
      }
      item = item.right
    }
  }
  visit(frag, pm, 0)
  return chars
}

const key = new PluginKey<DecorationSet>('tracked')
const same = (a: CharId, b: CharId): boolean => a.client === b.client && a.clock === b.clock

function decorate(ydoc: Y.Doc, pm: PMNode): DecorationSet {
  const idx = buildIndex(ydoc)
  const cidx = buildCommentIndex(ydoc)
  if (!idx.hasEntries && cidx.map.size === 0) return DecorationSet.empty
  const decos: Decoration[] = []
  const recs = changes(ydoc)
  const authorOf = (id: string): string => String(recs.get(id)?.get('author') ?? '')

  const look = (c: Classified): { cls: string; change: string } | null => {
    if (c.removed) return { cls: 'tc-hidden', change: '' }
    if (c.ins.length && c.del.length) return { cls: 'tc-ins tc-del', change: c.del[0]! }
    if (c.del.length) return { cls: 'tc-del', change: c.del[0]! }
    if (c.ins.length) return { cls: 'tc-ins', change: c.ins[0]! }
    return null
  }

  let run: { from: number; to: number; cls: string; change: string } | null = null
  const flush = (): void => {
    if (!run) return
    decos.push(
      Decoration.inline(run.from, run.to, {
        class: run.cls,
        'data-change': run.change,
        'data-author': run.change ? authorOf(run.change) : '',
      }),
    )
    run = null
  }

  let cr: { from: number; to: number; ids: string } | null = null
  const done = (): void => {
    if (cr) decos.push(Decoration.inline(cr.from, cr.to, { class: 'cm', 'data-comment': cr.ids }))
    cr = null
  }

  const hasChanges = idx.hasEntries
  const hasComments = cidx.map.size > 0

  const visit = (y: Y.XmlFragment | Y.XmlElement, node: PMNode, start: number): void => {
    if (node.inlineContent) {
      let off = 0
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let item: any = (y as any)._start
      while (item) {
        if (!item.deleted) {
          const child = item.content?.type
          if (child instanceof Y.XmlText) {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            let tItem: any = (child as any)._start
            let tOff = 0
            while (tItem) {
              if (!tItem.deleted && typeof tItem.content?.str === 'string') {
                const s: string = tItem.content.str
                const client: number = tItem.id.client
                const clock: number = tItem.id.clock
                const hitChange = hasChanges && rangesOverlap(idx.clientRanges, client, clock, s.length)
                const hitComment = hasComments && rangesOverlap(cidx.ranges, client, clock, s.length)
                if (!hitChange && !hitComment) {
                  flush()
                  done()
                } else {
                  if (!hitChange) flush()
                  if (!hitComment) done()
                  const base = start + off + tOff
                  for (let j = 0; j < s.length; j++) {
                    const cPos = base + j
                    if (hitChange) {
                      const l = look(classify(idx, { client, clock: clock + j }))
                      if (run && l && run.to === cPos && run.cls === l.cls && run.change === l.change) {
                        run.to++
                      } else {
                        flush()
                        if (l) run = { from: cPos, to: cPos + 1, ...l }
                      }
                    }
                    if (hitComment) {
                      const ids = cidx.map.get(idKey(client, clock + j))?.join(' ')
                      if (cr && ids === cr.ids && cr.to === cPos) cr.to++
                      else {
                        done()
                        if (ids) cr = { from: cPos, to: cPos + 1, ids }
                      }
                    }
                  }
                }
                tOff += s.length
              }
              tItem = tItem.right
            }
            off += child.length
          } else {
            off += 1 // inline leaf
          }
        }
        item = item.right
      }
      return
    }
    let pos = start
    let i = 0
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let item: any = (y as any)._start
    while (item && i < node.childCount) {
      if (!item.deleted && item.content?.type instanceof Y.XmlElement) {
        const childEl = item.content.type
        const n = node.child(i++)
        if (hasChanges) {
          const id = elementId(childEl)
          if (rangesOverlap(idx.clientRanges, id.client, id.clock, 1)) {
            const c = classify(idx, id)
            const cls = c.removed ? 'tc-block-hidden' : c.del.length ? 'tc-block-del' : c.ins.length ? 'tc-block-ins' : ''
            if (cls) decos.push(Decoration.node(pos, pos + n.nodeSize, { class: cls }))
          }
        }
        visit(childEl, n, pos + 1)
        pos += n.nodeSize
      }
      item = item.right
    }
  }

  visit(content(ydoc), pm, 0)
  flush()
  done()
  return decos.length ? DecorationSet.create(pm, decos) : DecorationSet.empty
}

/**
 * Ranges within [from, to) that are pending deletion or removed, as the tracked
 * plugin decorates them. Sorted by start; the ranges do not overlap. Reads the
 * plugin state of `state`, so it is current for that state.
 */
export function hiddenRanges(state: EditorState, from: number, to: number): Array<[number, number]> {
  const set = key.getState(state)
  if (!set) return []
  const out: Array<[number, number]> = []
  for (const d of set.find(from, to)) {
    const cls = String((d as unknown as { type: { attrs?: Record<string, unknown> } }).type.attrs?.class ?? '')
    if (!/(^|\s)tc-(del|hidden)(\s|$)/.test(cls)) continue
    const a = Math.max(d.from, from)
    const b = Math.min(d.to, to)
    if (b > a) out.push([a, b])
  }
  out.sort((x, y) => x[0] - y[0])
  // Merge overlapping ranges so callers can walk them in order.
  const merged: Array<[number, number]> = []
  for (const r of out) {
    const last = merged[merged.length - 1]
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1])
    else merged.push([r[0], r[1]])
  }
  return merged
}

/** The Yjs identity of the text between two editor positions, for anchoring a comment. */
export function anchorBetween(ydoc: Y.Doc, pm: PMNode, from: number, to: number): { ids: CharId[]; quote: string; blockId: string | null } {
  const picked = walkRange(content(ydoc), pm, from, to)
  const $from = pm.resolve(from)
  return {
    ids: picked.map(({ client, clock }) => ({ client, clock })),
    quote: picked.map((c) => c.ch).join('').slice(0, 300),
    blockId: $from.depth >= 1 ? (($from.node(1).attrs.blockId as string | null) ?? null) : null,
  }
}

/** What a local edit leaves to do once the collab binding has written to Yjs. */
interface Followup {
  /** Pending characters and where each one ends up, so a new id can inherit its changes. */
  carry: { pos: number; ch: string; old: CharId; ins: string[]; del: string[]; comments: string[] }[]
  /** Ranges of the new document that this edit inserted. */
  inserted: { from: number; to: number }[]
  /** True when the edit overlapped an existing decoration and needs a post-sync repaint. */
  refresh?: boolean
}

const isRemote = (tr: Transaction): boolean => !!tr.getMeta(ySyncPluginKey)

export const Tracked = Extension.create<TrackedOptions>({
  name: 'tracked',
  // Run after the collaboration extension.
  priority: 10,

  addProseMirrorPlugins() {
    const { doc: ydoc, user } = this.options
    const frag = content(ydoc)
    const queue: Followup[] = []
    let view: EditorView | null = null
    let refreshQueued = false

    const refresh = (): void => {
      if (refreshQueued) return
      refreshQueued = true
      queueMicrotask(() => {
        refreshQueued = false
        if (view && !view.isDestroyed) view.dispatch(view.state.tr.setMeta(key, { refresh: true }))
      })
    }

    /** Runs after the binding has synced a local edit into Yjs. */
    const settle = (f: Followup): void => {
      if (!view) return
      const me = user()
      const idx = buildIndex(ydoc)
      let minPos = Infinity
      let maxPos = -Infinity
      for (const c of f.carry) {
        if (c.pos < minPos) minPos = c.pos
        if (c.pos + 1 > maxPos) maxPos = c.pos + 1
      }
      for (const r of f.inserted) {
        if (r.from - 1 < minPos) minPos = r.from - 1
        if (r.to + 1 > maxPos) maxPos = r.to + 1
      }
      if (minPos >= maxPos) return
      const docSize = view.state.doc.content.size
      const chars = walkRange(frag, view.state.doc, Math.max(0, minPos), Math.min(docSize, maxPos))
      const at = new Map(chars.map((c) => [c.pos, c]))
      const recs = changes(ydoc)
      const metaOf = (id: string) => ({ author: String(recs.get(id)?.get('author') ?? me.author) })
      let mutated = false

      // 1. Text that moved (paragraph split or join) got new ids. Re-attach its changes.
      const carried = new Set<number>()
      const add = new Map<string, CharId[]>() // `${side}:${changeId}` -> ids
      for (const c of f.carry) {
        const now = at.get(c.pos)
        if (!now || now.ch !== c.ch || same(now, c.old)) continue
        carried.add(now.pos)
        for (const [side, list] of [['ins', c.ins], ['del', c.del]] as const) {
          for (const id of list) {
            const k = `${side}:${id}`
            add.set(k, [...(add.get(k) ?? []), now])
          }
        }
      }
      for (const [k, ids] of add) {
        const [side, id] = k.split(':') as ['ins' | 'del', string]
        addToChange(ydoc, id, side, ids, metaOf(id))
        mutated = true
      }
      const anchors = new Map<string, CharId[]>()
      for (const c of f.carry) {
        const now = at.get(c.pos)
        if (!now || now.ch !== c.ch || same(now, c.old)) continue
        for (const id of c.comments) anchors.set(id, [...(anchors.get(id) ?? []), now])
      }
      for (const [id, ids] of anchors) {
        extendCommentAnchor(ydoc, id, ids)
        mutated = true
      }

      // 2. Record what was typed.
      const mine = (c: CharAt | undefined): string | undefined => {
        if (!c) return undefined
        const cl = classify(idx, c)
        return [...cl.ins, ...cl.del].find((id) => recs.get(id)?.get('author') === me.author)
      }
      for (const r of f.inserted) {
        const fresh = chars.filter(
          (c) => c.pos >= r.from && c.pos < r.to && !carried.has(c.pos) && classify(idx, c).ins.length === 0,
        )
        if (fresh.length === 0) continue
        const left = at.get(r.from - 1)
        const right = at.get(r.to)
        let join: string | undefined
        if (me.tracking) {
          join = mine(left) ?? mine(right)
        } else if (left && right) {
          // Not tracking: text typed strictly inside a pending insertion joins it.
          const l = classify(idx, left).ins
          join = classify(idx, right).ins.find((id) => l.includes(id))
          if (!join) continue
        } else {
          continue
        }
        addToChange(ydoc, join ?? newChangeId(), 'ins', fresh, join ? metaOf(join) : { author: me.author })
        mutated = true
      }
      const currentSet = key.getState(view.state)
      const touchesDeco = !!currentSet && currentSet !== DecorationSet.empty && f.inserted.some(
        (r) => currentSet.find(Math.max(0, r.from - 1), Math.min(docSize, r.to + 1)).length > 0,
      )
      if (mutated || f.refresh || touchesDeco) refresh()
    }

    /**
     * A deletion the user asked for, split into what really goes and what
     * stays in the document as a suggestion. Returns null to let the edit through.
     */
    const intercept = (tr: Transaction, state: EditorState): (() => void) | null => {
      if (tr.steps.length !== 1) return null
      const step = tr.steps[0]
      if (!(step instanceof ReplaceStep) || step.from >= step.to) return null
      const { from, to, slice } = step
      const me = user()
      const idx = buildIndex(ydoc)
      if (!me.tracking && !idx.hasEntries) return null
      const docSize = state.doc.content.size
      const around = walkRange(frag, state.doc, Math.max(0, from - 1), Math.min(docSize, to + 1))
      const range = around.filter((c) => c.pos >= from && c.pos < to)
      const recs = changes(ydoc)
      const ownInsert = (c: Classified): boolean =>
        c.ins.some((id) => recs.get(id)?.get('author') === me.author)

      const really: number[] = [] // positions to delete for real
      const suggest: CharAt[] = [] // characters that become a pending deletion
      let untouchable = 0
      for (const c of range) {
        const cl = classify(idx, c)
        if (cl.removed || cl.del.length > 0) untouchable++
        else if (!me.tracking || ownInsert(cl)) really.push(c.pos)
        else suggest.push(c)
      }
      if (suggest.length === 0 && untouchable === 0) return null

      const at = new Map(around.map((c) => [c.pos, c]))
      const mine = (c: CharAt | undefined): string | undefined => {
        if (!c) return undefined
        const cl = classify(idx, c)
        return [...cl.del, ...cl.ins].find((id) => recs.get(id)?.get('author') === me.author)
      }
      const changeId = mine(at.get(to)) ?? mine(at.get(from - 1)) ?? newChangeId()

      return () => {
        if (!view || view.state !== state) return
        if (suggest.length) addToChange(ydoc, changeId, 'del', suggest, { author: me.author })
        const next = state.tr
        // Delete from the end so earlier positions stay valid.
        const sorted = [...really].sort((a, b) => b - a)
        for (let i = 0; i < sorted.length; ) {
          let j = i
          while (j + 1 < sorted.length && sorted[j + 1] === sorted[j]! - 1) j++
          next.delete(sorted[j]!, sorted[i]! + 1)
          i = j + 1
        }
        const end = next.mapping.map(to, 1)
        const start = next.mapping.map(from, -1)
        let cursor: number
        if (slice.size > 0) {
          next.replace(end, end, slice)
          cursor = end + slice.size
        } else {
          const sel = state.selection
          cursor = sel.empty && sel.from === from ? end : start
        }
        next.setSelection(TextSelection.near(next.doc.resolve(Math.min(cursor, next.doc.content.size))))
        next.setMeta(key, { pass: true }).scrollIntoView()
        view.dispatch(next)
      }
    }

    const plugin: Plugin<DecorationSet> = new Plugin<DecorationSet>({
      key,
      state: {
        init: (_, state) => decorate(ydoc, state.doc),
        apply(tr, set, oldState, newState) {
          const meta = tr.getMeta(key) as { refresh?: boolean; pass?: boolean } | undefined
          if (meta?.refresh || (tr.docChanged && isRemote(tr))) return decorate(ydoc, newState.doc)
          if (!tr.docChanged) return set

          // A local edit. Yjs still matches the old document here.
          const idx = buildIndex(ydoc)
          const cidx = buildCommentIndex(ydoc)
          const me = user()
          const f: Followup = { carry: [], inserted: [] }
          // A block move is "delete here, insert the same content there". The
          // position map calls that text deleted; follow it to where it went.
          let move: { from: number; to: number; target: number } | null = null
          if (tr.steps.length === 2 && tr.steps.every((st) => st instanceof ReplaceStep)) {
            const [a, b] = tr.steps as unknown as [ReplaceStep, ReplaceStep]
            const delFirst = a.slice.size === 0 && a.from < a.to && b.from === b.to && b.slice.size === a.to - a.from
            const insFirst = b.slice.size === 0 && b.from < b.to && a.from === a.to && a.slice.size === b.to - b.from
            if (delFirst) move = { from: a.from, to: a.to, target: b.from }
            else if (insFirst) {
              // The deletion is in coordinates after the insertion: translate both to before/after.
              const delFrom = b.from >= a.from + a.slice.size ? b.from - a.slice.size : b.from
              move = { from: delFrom, to: delFrom + a.slice.size, target: tr.mapping.maps[1]!.map(a.from, -1) }
            }
          }
          if (idx.hasPending || cidx.map.size > 0) {
            // Only blocks touched by this transaction (or moved) can get new Yjs item ids.
            const oldSize = oldState.doc.content.size
            const spans: [number, number][] = []
            const pushBlockSpan = (a: number, b: number): void => {
              const $a = oldState.doc.resolve(Math.max(0, Math.min(a, oldSize)))
              const $b = oldState.doc.resolve(Math.max(0, Math.min(b, oldSize)))
              const start = $a.depth >= 1 ? $a.before(1) : Math.max(0, a)
              const end = $b.depth >= 1 ? $b.after(1) : Math.min(oldSize, b)
              if (end > start) spans.push([start, end])
            }
            if (move) {
              // Moving a block can cause y-prosemirror to recreate displaced sibling blocks with new ids.
              spans.push([0, oldSize])
            } else {
              tr.mapping.maps.forEach((map, i) => {
                const prev = tr.mapping.slice(0, i).invert()
                map.forEach((oldStart, oldEnd) => {
                  const a = prev.map(oldStart, -1)
                  const b = prev.map(oldEnd, 1)
                  pushBlockSpan(Math.min(a, b), Math.max(a, b))
                })
              })
            }
            spans.sort((a, b) => a[0] - b[0])
            const merged: [number, number][] = []
            for (const [s, e] of spans) {
              const last = merged[merged.length - 1]
              if (last && s <= last[1]) last[1] = Math.max(last[1], e)
              else merged.push([s, e])
            }
            for (const [s, e] of merged) {
              for (const c of walkRange(frag, oldState.doc, s, e)) {
                const cl = idx.hasPending ? classify(idx, c) : { removed: false, ins: [], del: [] }
                const cm = cidx.map.size ? (cidx.map.get(idKey(c.client, c.clock)) ?? []) : []
                if (cl.ins.length === 0 && cl.del.length === 0 && cm.length === 0) continue
                const entry = { ch: c.ch, old: c, ins: cl.ins, del: cl.del, comments: cm }
                if (move && c.pos >= move.from && c.pos < move.to) {
                  f.carry.push({ ...entry, pos: move.target + (c.pos - move.from) })
                  continue
                }
                const m = tr.mapping.mapResult(c.pos, 1)
                if (!m.deleted) f.carry.push({ ...entry, pos: m.pos })
              }
            }
          }
          tr.mapping.maps.forEach((map, i) => {
            const rest = tr.mapping.slice(i + 1)
            map.forEach((_a, _b, newStart, newEnd) => {
              if (newEnd > newStart) f.inserted.push({ from: rest.map(newStart, 1), to: rest.map(newEnd, -1) })
            })
          })
          // Moved text is not new text, even with tracking on.
          if (move) f.inserted = []
          const mapped = set === DecorationSet.empty ? set : set.map(tr.mapping, tr.doc)
          const prevSize = oldState.doc.content.size
          let touchedOldDeco = false
          if (set !== DecorationSet.empty) {
            tr.mapping.maps.forEach((map, i) => {
              if (touchedOldDeco) return
              const prevMap = tr.mapping.slice(0, i).invert()
              map.forEach((oldStart, oldEnd) => {
                if (touchedOldDeco) return
                const a = Math.max(0, prevMap.map(oldStart, -1) - 1)
                const b = Math.min(prevSize, prevMap.map(oldEnd, 1) + 1)
                if (set.find(Math.min(a, b), Math.max(a, b)).length > 0) touchedOldDeco = true
              })
            })
          }
          const needsSettle = f.carry.length > 0 || (f.inserted.length > 0 && (me.tracking || idx.hasPendingIns))
          if (needsSettle) {
            if (touchedOldDeco) f.refresh = true
            queue.push(f)
          } else if (touchedOldDeco) {
            refresh()
          }
          return mapped
        },
      },
      props: {
        decorations: (state) => plugin.getState(state),
      },
      filterTransaction(tr, state) {
        if (!tr.docChanged || isRemote(tr) || tr.getMeta(key) || view?.composing) return true
        const replacement = intercept(tr, state)
        if (!replacement && user().suggestOnly) {
          // Splitting, joining or moving a block re-creates its text underneath, which
          // counts as deleting it. A suggest-only user may add blocks but not reshape existing ones.
          const list = (doc: PMNode): [string, string][] => {
            const out: [string, string][] = []
            doc.forEach((n) => out.push([String(n.attrs.blockId), n.textContent]))
            return out
          }
          const before = list(state.doc)
          const after = list(tr.doc)
          // A split copies the block id onto the new half until ids are repaired, so match on id and text.
          const survives = before.every(([id, text]) => after.some(([i, t]) => i === id && (t === text || after.length === before.length)))
          const firstAt = (id: string): number => after.findIndex(([i]) => i === id)
          const inOrder = before.every(([id], k) => k === 0 || firstAt(before[k - 1]![0]) <= firstAt(id))
          if (!survives || !inOrder) return false
        }
        if (!replacement) return true
        queueMicrotask(replacement)
        return false
      },
      view(v) {
        view = v
        // Decisions, settlements and other people's suggestions.
        const onChanges = (): void => refresh()
        changes(ydoc).observeDeep(onChanges)
        comments(ydoc).observeDeep(onChanges)
        return {
          update() {
            if (queue.length === 0) return
            const pending = queue.splice(0)
            // After every plugin view has run, so the binding has written to Yjs.
            queueMicrotask(() => pending.forEach(settle))
          },
          destroy() {
            changes(ydoc).unobserveDeep(onChanges)
            comments(ydoc).unobserveDeep(onChanges)
            view = null
          },
        }
      },
    })
    return [plugin]
  },
})
