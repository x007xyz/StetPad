import { blockText, cloneDoc, commentIndex, commentOnBlock, content, findBlock, idKey, insertBlock, listChanges, listComments, projectBlocks, trackedDelete, trackedInsert, trackedReplace, viewBlock } from '@stetpad/crdt'
import { describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { applyBlocks } from '../src/content'

const fixture = () => {
  const doc = new Y.Doc()
  insertBlock(doc, 0, 'a', '', 'paragraph', {}, [{ insert: 'old A' }])
  insertBlock(doc, 1, 'b', '', 'paragraph', {}, [{ insert: 'settled B' }])
  const target = projectBlocks(doc, 'revised')
  return { doc, target }
}

describe('full version restore', () => {
  const commentFixture = () => {
    const doc = new Y.Doc()
    const text = 'Stable anchor. Original tail.'
    const block = insertBlock(doc, 0, 'a', text)
    return { doc, text, block, target: projectBlocks(doc, 'revised'), saved: cloneDoc(doc) }
  }

  it('keeps the highlight and quote when the commented text survives', () => {
    const { doc, text, block, target, saved } = commentFixture()
    const quote = 'Stable anchor.'
    const id = commentOnBlock(doc, 'a', quote, 'Me', 'Keep this')!
    blockText(block).insert(text.length, ' Edited.')

    applyBlocks(doc, target, undefined, saved)

    expect(projectBlocks(doc, 'revised')).toEqual(target)
    expect(listComments(doc)).toMatchObject([{ id, quote, blockId: 'a', orphaned: false }])
    const anchors = commentIndex(doc)
    const highlight = viewBlock(doc, block).filter((c) => anchors.get(idKey(c.client, c.clock))?.includes(id))
    expect(highlight.map((c) => c.ch).join('')).toBe(quote)
  })

  it('orphans a comment on text deleted by the restore', () => {
    const { doc, text, block, target, saved } = commentFixture()
    const quote = 'Edited.'
    blockText(block).insert(text.length, ` ${quote}`)
    const id = commentOnBlock(doc, 'a', quote, 'Me', 'Remove this')!
    expect(listComments(doc)).toMatchObject([{ id, blockId: 'a', orphaned: false }])

    applyBlocks(doc, target, undefined, saved)

    expect(projectBlocks(doc, 'revised')).toEqual(target)
    expect(listComments(doc)).toMatchObject([{ id, quote, blockId: null, orphaned: true }])
  })

  it('keeps the saved occurrence when an identical commented sentence was added before it', () => {
    const { doc, block, target, saved } = commentFixture()
    const quote = 'Stable anchor.'
    const kept = commentOnBlock(doc, 'a', quote, 'Me', 'Original')!
    blockText(block).insert(0, `${quote} `)
    const removed = commentOnBlock(doc, 'a', quote, 'Me', 'Duplicate')!

    applyBlocks(doc, target, undefined, saved)

    expect(projectBlocks(doc, 'revised')).toEqual(target)
    expect(listComments(doc)).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: kept, blockId: 'a', orphaned: false }),
      expect.objectContaining({ id: removed, blockId: null, orphaned: true }),
    ]))
  })

  it('restores marks and text across text nodes without detaching inner anchors', () => {
    const { doc, block } = commentFixture()
    const first = blockText(block)
    first.format(0, 6, { bold: true })
    const second = new Y.XmlText()
    block.push([second])
    second.insert(0, ' Second node.')
    const target = projectBlocks(doc, 'revised')
    const saved = cloneDoc(doc)
    const id = commentOnBlock(doc, 'a', 'Original tail. Second', 'Me', 'Keep this')!
    first.format(0, 6, { bold: null, italic: true })
    first.insert(0, 'Lead: ')
    first.insert(first.length, 'x')
    second.insert(0, 'y')
    second.delete(second.length - 1, 1)

    applyBlocks(doc, target, undefined, saved)

    expect(projectBlocks(doc, 'revised')).toEqual(target)
    expect(listComments(doc)).toMatchObject([{ id, blockId: 'a', orphaned: false }])
  })

  it('restores an empty paragraph and leaves its deleted text orphaned', () => {
    const doc = new Y.Doc()
    const block = insertBlock(doc, 0, 'empty')
    const target = projectBlocks(doc, 'revised')
    blockText(block).insert(0, 'Added later')
    const id = commentOnBlock(doc, 'empty', 'Added later', 'Me', 'Remove this')!

    applyBlocks(doc, target)

    expect(projectBlocks(doc, 'revised')).toEqual(target)
    expect(listComments(doc)).toMatchObject([{ id, blockId: null, orphaned: true }])
  })

  it('preserves unchanged words when restoring a version without saved CRDT state', () => {
    const { doc, text, block, target } = commentFixture()
    const id = commentOnBlock(doc, 'a', 'Stable anchor.', 'Me', 'Keep this')!
    blockText(block).insert(text.length, ' Edited.')

    applyBlocks(doc, target)

    expect(projectBlocks(doc, 'revised')).toEqual(target)
    expect(listComments(doc)).toMatchObject([{ id, blockId: 'a', orphaned: false }])
  })
})

describe('partial version restore', () => {
  it('clears suggestions only on selected blocks, including a change shared with another block', () => {
    const { doc, target } = fixture()
    const changeId = trackedReplace(doc, blockText(findBlock(doc, 'a')!), 0, 5, 'suggested A', { author: 'AI' })
    const text = blockText(findBlock(doc, 'b')!)
    trackedInsert(doc, text, 9, 'suggested B', { author: 'AI' }, { changeId })
    trackedDelete(doc, text, 0, 9, { author: 'AI' }, { changeId })
    const b = findBlock(doc, 'b')
    applyBlocks(doc, target, ['a'])
    expect(findBlock(doc, 'b')).toBe(b)
    expect(projectBlocks(doc, 'original').map((x) => x.text)).toEqual(['old A', 'settled B'])
    expect(projectBlocks(doc, 'revised').map((x) => x.text)).toEqual(['old A', 'suggested B'])
    expect(listChanges(doc)).toMatchObject([{ id: changeId, inserted: 'suggested B', deleted: 'settled B' }])
  })

  it('appends a selected block that no longer exists', () => {
    const { doc, target } = fixture()
    content(doc).delete(0, 1)
    applyBlocks(doc, target, ['a'])
    expect(projectBlocks(doc, 'revised').map((x) => x.blockId)).toEqual(['b', 'a'])
    expect(projectBlocks(doc, 'original')[1]!.text).toBe('old A')
  })

  it('leaves the document unchanged for block IDs absent from the version', () => {
    const { doc, target } = fixture()
    trackedReplace(doc, blockText(findBlock(doc, 'b')!), 0, 9, 'suggested B', { author: 'AI' })
    const before = Y.encodeStateAsUpdate(doc)
    applyBlocks(doc, target, ['missing'])
    expect(Y.encodeStateAsUpdate(doc)).toEqual(before)
  })

  it('keeps empty selections as full restores', () => {
    const { doc, target } = fixture()
    trackedReplace(doc, blockText(findBlock(doc, 'b')!), 0, 9, 'suggested B', { author: 'AI' })
    applyBlocks(doc, target, [])
    expect(listChanges(doc)).toEqual([])
    expect(projectBlocks(doc, 'revised').map((x) => x.text)).toEqual(['old A', 'settled B'])
  })
})
