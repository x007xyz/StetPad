import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import {
  addComment,
  blockIdOf,
  blocks,
  blockText,
  blockTexts,
  buildCommentIndex,
  buildIndex,
  changes,
  classify,
  comments,
  compact,
  decide,
  elementId,
  footnotesOf,
  idKey,
  insertBlock,
  listChanges,
  listComments,
  originalText,
  projectBlocks,
  rawChars,
  replyToComment,
  resolveComment,
  revisedFootnotes,
  revisedHeadings,
  revisedText,
  trackedDelete,
  trackedDeleteBlock,
  trackedInsert,
  trackedInsertBlock,
  viewText,
  type CommentView,
  type PendingChange,
} from '../src'

type Range = [number, number, number]

/** Reference full-scan implementation of listChanges (pre-optimization). */
function refListChanges(doc: Y.Doc): PendingChange[] {
  const idx = buildIndex(doc)
  const recs = changes(doc)
  const out = new Map<string, PendingChange>()
  const ensure = (id: string): PendingChange => {
    let p = out.get(id)
    if (!p) {
      const r = recs.get(id)!
      p = {
        id,
        author: String(r.get('author')),
        runId: r.get('runId') as string | undefined,
        reason: r.get('reason') as string | undefined,
        inserted: '',
        deleted: '',
        insertedBlocks: [],
        deletedBlocks: [],
      }
      out.set(id, p)
    }
    return p
  }
  const addUnique = (arr: string[], v: string) => {
    if (!arr.includes(v)) arr.push(v)
  }
  for (const el of blocks(doc)) {
    const bid = blockIdOf(el)
    const ecl = classify(idx, elementId(el))
    if (!ecl.removed) {
      for (const id of ecl.ins) {
        addUnique(ensure(id).insertedBlocks, bid)
      }
      for (const id of ecl.del) {
        addUnique(ensure(id).deletedBlocks, bid)
      }
    }
    for (const t of blockTexts(el)) {
      for (const c of rawChars(t)) {
        const cl = classify(idx, c)
        if (cl.removed) continue
        for (const id of cl.ins) {
          ensure(id).inserted += c.ch
        }
        for (const id of cl.del) {
          ensure(id).deleted += c.ch
        }
      }
    }
  }
  return [...out.values()]
}

/** Reference full-scan implementation of listComments (pre-optimization). */
function refListComments(doc: Y.Doc): CommentView[] {
  const idx = buildIndex(doc)
  const alive = new Map<string, string>()
  for (const el of blocks(doc)) {
    const bid = blockIdOf(el)
    for (const t of blockTexts(el)) {
      for (const c of rawChars(t)) {
        if (!classify(idx, c).removed) alive.set(idKey(c.client, c.clock), bid)
      }
    }
  }
  const out: CommentView[] = []
  comments(doc).forEach((c, id) => {
    let blockId: string | null = null
    for (const [client, clock, len] of (c.get('anchor') as Y.Array<Range>).toArray()) {
      for (let i = 0; i < len && !blockId; i++) {
        blockId = alive.get(idKey(client, clock + i)) ?? null
      }
    }
    out.push({
      id,
      author: String(c.get('author')),
      text: String(c.get('text')),
      createdAt: Number(c.get('createdAt')),
      resolved: !!c.get('resolved'),
      quote: String(c.get('quote') ?? ''),
      blockId,
      orphaned: blockId === null,
      replies: (c.get('replies') as Y.Array<{ author: string; text: string; createdAt: number }>).toArray(),
    })
  })
  return out.sort((a, b) => a.createdAt - b.createdAt)
}

describe('typing-path CRDT fast-path equivalence', () => {
  it('matches reference full-scan outputs across seeded random edits, changes, comments, headings, and footnotes', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            kind: fc.nat(11),
            target: fc.nat(12),
            offset: fc.nat(30),
            len: fc.integer({ min: 1, max: 4 }),
            level: fc.integer({ min: 1, max: 3 }),
            accept: fc.boolean(),
          }),
          { maxLength: 35 },
        ),
        (ops) => {
          const doc = new Y.Doc()
          insertBlock(doc, 0, 'h1', 'Title One', 'heading', { level: 1 })
          insertBlock(doc, 1, 'p1', 'Alpha beta gamma delta')
          const p2 = insertBlock(doc, 2, 'p2', 'Sentence with a footnote here')
          blockText(p2).format(9, 13, { footnote: { id: 'fn-init', note: 'Initial note' } })
          insertBlock(doc, 3, 'h2', '   ', 'heading', { level: 2 })
          insertBlock(doc, 4, 'h3', 'Section Two', 'heading', { level: 3 })

          const changeIds: string[] = []
          const commentIds: string[] = []

          for (const [i, op] of ops.entries()) {
            const all = blocks(doc)
            if (all.length === 0) break
            const el = all[op.target % all.length]!
            const text = blockText(el)
            const str = text.toString()
            const pos = op.offset % (str.length + 1)
            const cid = `c-${i}`
            const author = i % 2 === 0 ? 'AI' : 'Me'

            switch (op.kind) {
              case 0:
                trackedInsert(doc, text, pos, `ins${i}`, { author }, { changeId: cid })
                changeIds.push(cid)
                break
              case 1:
                if (str.length > 0) {
                  const delPos = op.offset % str.length
                  trackedDelete(doc, text, delPos, Math.min(op.len, str.length - delPos), { author }, { changeId: cid })
                  changeIds.push(cid)
                }
                break
              case 2:
                trackedInsertBlock(doc, op.target, `hb-${i}`, `Heading ${i}`, { author }, {
                  changeId: cid,
                  type: 'heading',
                  attrs: { level: op.level },
                })
                changeIds.push(cid)
                break
              case 3:
                trackedDeleteBlock(doc, el, { author }, { changeId: cid })
                changeIds.push(cid)
                break
              case 4: {
                const chars = rawChars(text)
                if (chars.length > 0) {
                  const start = op.offset % chars.length
                  const slice = chars.slice(start, start + op.len)
                  const id = addComment(doc, { ids: slice, quote: slice.map((c) => c.ch).join(''), blockId: blockIdOf(el) }, author, `comment ${i}`)
                  commentIds.push(id)
                }
                break
              }
              case 5:
                if (commentIds.length > 0) {
                  const id = commentIds[op.target % commentIds.length]!
                  resolveComment(doc, id, op.accept)
                }
                break
              case 6:
                if (commentIds.length > 0) {
                  const id = commentIds[op.target % commentIds.length]!
                  replyToComment(doc, id, author, `reply ${i}`)
                }
                break
              case 7:
                if (changeIds.length > 0) {
                  const id = changeIds[op.target % changeIds.length]!
                  decide(doc, id, op.accept ? 'accept' : 'reject')
                }
                break
              case 8:
                if (str.length > 0) {
                  const fPos = op.offset % str.length
                  const fLen = Math.min(op.len, str.length - fPos)
                  text.format(fPos, fLen, op.accept ? { footnote: { id: `fn-${i}`, note: `Note ${i}` } } : { footnote: null })
                }
                break
              case 9:
                text.insert(pos, `raw${i}`)
                break
              case 10:
                if (str.length > 0) {
                  const dPos = op.offset % str.length
                  text.delete(dPos, Math.min(op.len, str.length - dPos))
                }
                break
              case 11:
                compact(doc)
                break
            }
          }

          // 1. listChanges
          expect(listChanges(doc)).toEqual(refListChanges(doc))

          // 2. listComments
          expect(listComments(doc)).toEqual(refListComments(doc))

          // 3. revisedHeadings vs projectBlocks('revised')
          const refHeadings = projectBlocks(doc, 'revised')
            .filter((b) => b.type === 'heading')
            .map((b) => ({
              blockId: b.blockId,
              level: Number(b.attrs.level) || 1,
              text: b.text,
            }))
          expect(revisedHeadings(doc)).toEqual(refHeadings)

          // 4. revisedFootnotes vs footnotesOf(projectBlocks('revised'))
          expect(revisedFootnotes(doc)).toEqual(footnotesOf(projectBlocks(doc, 'revised')))

          // 5. revisedText / originalText vs viewText reference
          const idx = buildIndex(doc)
          for (const el of blocks(doc)) {
            for (const t of blockTexts(el)) {
              const v = viewText(doc, t, idx)
              expect(revisedText(doc, t, idx)).toEqual(v.filter((c) => !c.removed && c.del.length === 0).map((c) => c.ch).join(''))
              expect(originalText(doc, t, idx)).toEqual(v.filter((c) => !c.removed && c.ins.length === 0).map((c) => c.ch).join(''))
            }
          }

          doc.destroy()
        },
      ),
      { seed: 0x57e7f00d, numRuns: 100 },
    )
  })

  it('invalidates cached change and comment indexes on local edits, remote updates, and mid-transaction reads', () => {
    const a = new Y.Doc()
    const b = new Y.Doc()
    const p = insertBlock(a, 0, 'b1', 'Hello world')
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a))

    expect(buildIndex(a).hasEntries).toBe(false)
    expect(buildIndex(b).hasEntries).toBe(false)
    expect(buildCommentIndex(a).map.size).toBe(0)

    const cid = trackedInsert(a, blockText(p), 5, ' brave', { author: 'AI' })!
    expect(buildIndex(a).hasPending).toBe(true)
    expect(buildIndex(a).hasPendingIns).toBe(true)

    // Remote sync invalidates peer b's cache.
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a))
    expect(buildIndex(b).hasPending).toBe(true)
    expect(listChanges(b).map((c) => c.id)).toEqual([cid])

    // Mid-transaction reads reflect uncommitted mutations immediately.
    let midPending = true
    a.transact(() => {
      decide(a, cid, 'accept')
      midPending = buildIndex(a).hasPending
    })
    expect(midPending).toBe(false)
    expect(buildIndex(a).hasPending).toBe(false)

    // Comment index cache invalidates on add and resolve.
    const chars = rawChars(blockText(p)).slice(0, 5)
    const commentId = addComment(a, { ids: chars, quote: 'Hello', blockId: 'b1' }, 'Me', 'Check')
    expect(buildCommentIndex(a).map.size).toBe(5)
    resolveComment(a, commentId, true)
    expect(buildCommentIndex(a).map.size).toBe(0)
    expect(buildCommentIndex(a, true).map.size).toBe(5)

    a.destroy()
    b.destroy()
  })
})
