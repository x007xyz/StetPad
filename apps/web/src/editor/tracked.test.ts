// @vitest-environment happy-dom
import { Editor } from '@tiptap/core'
import { afterEach, describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { addComment, blockText, content, insertBlock, listChanges, listComments, rawChars, trackedDelete, trackedInsert } from '@stetpad/crdt'
import { editorExtensions } from './extensions'
import { moveBlock } from './schema'
import { walk, walkRange } from './tracked'

let editor: Editor | undefined
afterEach(() => {
  editor?.destroy()
  editor = undefined
})

const flush = () => new Promise((r) => setTimeout(r, 0))

describe('tracked editor range walks and typing behavior', () => {
  it('walkRange matches full walk sliced to [from, to] across mixed blocks', () => {
    const ydoc = new Y.Doc()
    insertBlock(ydoc, 0, 'h1', 'Heading one', 'heading', { level: 1 })
    const p1 = insertBlock(ydoc, 1, 'p1', 'First paragraph text')
    blockText(p1).insert(6, 'bold ', { bold: {} })
    insertBlock(ydoc, 2, 'd1', '', 'divider')
    insertBlock(ydoc, 3, 'p2', 'Second paragraph')
    insertBlock(ydoc, 4, 'p3', 'Third paragraph with more words')

    editor = new Editor({
      element: document.createElement('div'),
      extensions: editorExtensions({ ydoc, docId: 'test', user: () => ({ author: 'Me', tracking: false }), placeholder: '' }),
    })

    const frag = content(ydoc)
    const pm = editor.state.doc
    const full = walk(frag, pm).chars
    const size = pm.content.size

    const ranges: [number, number][] = [
      [0, 0],
      [0, 5],
      [1, 12],
      [10, 35],
      [25, 55],
      [size - 10, size],
      [0, size],
    ]
    for (const [from, to] of ranges) {
      const expected = full.filter((c) => c.pos >= from && c.pos < to)
      expect(walkRange(frag, pm, from, to)).toEqual(expected)
    }
    ydoc.destroy()
  })

  it('preserves tracked insertions, deletions, and comment highlights while typing', async () => {
    const ydoc = new Y.Doc()
    const p1 = insertBlock(ydoc, 0, 'p1', 'Hello world')
    const p2 = insertBlock(ydoc, 1, 'p2', 'Second line')
    trackedInsert(ydoc, blockText(p1), 5, ' AI', { author: 'AI' })
    const chars = rawChars(blockText(p2)).slice(0, 6)
    addComment(ydoc, { ids: chars, quote: 'Second', blockId: 'p2' }, 'Me', 'Note')

    let tracking = false
    editor = new Editor({
      element: document.createElement('div'),
      extensions: editorExtensions({
        ydoc,
        docId: 'test',
        user: () => ({ author: 'Me', tracking }),
        placeholder: '',
      }),
    })

    // Type in paragraph 2 with tracking off — existing AI change and comment stay intact.
    const p2End = editor.state.doc.content.size - 1
    editor.commands.insertContentAt(p2End, '!')
    await flush()
    expect(listChanges(ydoc)).toHaveLength(1)
    expect(listChanges(ydoc)[0]!.inserted).toBe(' AI')
    expect(listComments(ydoc)[0]!.orphaned).toBe(false)

    // Enable tracking, insert and delete text.
    tracking = true
    editor.commands.insertContentAt(p2End + 1, ' tracked')
    await flush()
    expect(listChanges(ydoc).some((c) => c.author === 'Me' && c.inserted.includes('tracked'))).toBe(true)

    ydoc.destroy()
  })

  it('keeps footnote widgets and inline math working when editing outside and inside them', () => {
    const ydoc = new Y.Doc()
    insertBlock(ydoc, 0, 'p0', 'Plain paragraph')
    const p1 = insertBlock(ydoc, 1, 'p1', 'Has note and math')
    blockText(p1).format(4, 4, { footnote: { id: 'fn-1', note: 'My footnote' } })
    blockText(p1).insert(17, ' x^2', { math: true })

    const host = document.createElement('div')
    document.body.appendChild(host)
    editor = new Editor({
      element: host,
      extensions: editorExtensions({ ydoc, docId: 'test', user: () => ({ author: 'Me', tracking: false }), placeholder: '' }),
    })

    expect(host.querySelectorAll('.fn-num').length).toBe(1)
    expect(host.querySelectorAll('.math-view').length).toBe(1)

    // Typing in plain paragraph 0 must keep footnote widget and math widget intact.
    editor.commands.insertContentAt(1, 'Edited ')
    expect(host.querySelectorAll('.fn-num').length).toBe(1)
    expect(host.querySelectorAll('.math-view').length).toBe(1)

    host.remove()
    ydoc.destroy()
  })

  it('preserves changes and comments on displaced blocks after moveBlock', async () => {
    const ydoc = new Y.Doc()
    const p1 = insertBlock(ydoc, 0, 'p1', 'First paragraph')
    insertBlock(ydoc, 1, 'p2', 'Second paragraph')
    insertBlock(ydoc, 2, 'p3', 'Third paragraph')
    trackedInsert(ydoc, blockText(p1), 5, ' AI', { author: 'AI' })
    const chars = rawChars(blockText(p1)).slice(0, 5)
    addComment(ydoc, { ids: chars, quote: 'First', blockId: 'p1' }, 'Me', 'Keep me')

    editor = new Editor({
      element: document.createElement('div'),
      extensions: editorExtensions({ ydoc, docId: 'test', user: () => ({ author: 'Me', tracking: false }), placeholder: '' }),
    })

    // Move p2 (index 1) above p1 (index 0)
    const p2Pos = editor.state.doc.child(0).nodeSize
    editor.commands.setTextSelection(p2Pos + 1)
    expect(moveBlock(editor, -1)).toBe(true)
    await flush()

    expect(listChanges(ydoc)).toHaveLength(1)
    expect(listChanges(ydoc)[0]!.inserted).toBe(' AI')
    expect(listComments(ydoc)[0]!.orphaned).toBe(false)
    ydoc.destroy()
  })

  it('omits pending tracked deletions from rendered inline math widgets', () => {
    const ydoc = new Y.Doc()
    const p = insertBlock(ydoc, 0, 'p1', 'Formula: ')
    blockText(p).insert(9, 'a+b', { math: true })
    trackedDelete(ydoc, blockText(p), 10, 2, { author: 'AI' }) // delete '+b'

    const host = document.createElement('div')
    document.body.appendChild(host)
    editor = new Editor({
      element: host,
      extensions: editorExtensions({ ydoc, docId: 'test', user: () => ({ author: 'Me', tracking: false }), placeholder: '' }),
    })

    const mathEl = host.querySelector('.math-view')
    expect(mathEl).not.toBeNull()
    expect(mathEl!.textContent).toContain('a')
    expect(mathEl!.textContent).not.toContain('b')

    host.remove()
    ydoc.destroy()
  })

  it('keeps footnote marker pinned right after the footnote when typing or deleting immediately after it', () => {
    const ydoc = new Y.Doc()
    const p = insertBlock(ydoc, 0, 'p1', 'Has note tail')
    blockText(p).format(4, 4, { footnote: { id: 'fn-1', note: 'My footnote' } }) // 'note' at doc pos 5..9

    const host = document.createElement('div')
    document.body.appendChild(host)
    editor = new Editor({
      element: host,
      extensions: editorExtensions({ ydoc, docId: 'test', user: () => ({ author: 'Me', tracking: false }), placeholder: '' }),
    })

    // Type unmarked text immediately after 'note' (pos 9)
    editor.commands.insertContentAt(9, 'XY')
    const num1 = host.querySelector('.fn-num')
    expect(num1).not.toBeNull()
    expect(num1!.previousSibling?.textContent).toBe('note')

    // Delete starting at pos 9 ('XY')
    editor.commands.deleteRange({ from: 9, to: 11 })
    const num2 = host.querySelector('.fn-num')
    expect(num2).not.toBeNull()
    expect(num2!.previousSibling?.textContent).toBe('note')

    host.remove()
    ydoc.destroy()
  })

  it('repaints surviving comment highlights when deleting the first of two identical characters', async () => {
    const ydoc = new Y.Doc()
    const p = insertBlock(ydoc, 0, 'p1', 'aa')
    const firstChar = rawChars(blockText(p)).slice(0, 1)
    addComment(ydoc, { ids: firstChar, quote: 'a', blockId: 'p1' }, 'Me', 'Anchored to first a')

    const host = document.createElement('div')
    document.body.appendChild(host)
    editor = new Editor({
      element: host,
      extensions: editorExtensions({ ydoc, docId: 'test', user: () => ({ author: 'Me', tracking: false }), placeholder: '' }),
    })

    expect(host.querySelectorAll('.cm').length).toBe(1)

    // Delete the first 'a' (pos 1..2). Yjs retains the first 'a' item id for the surviving 'a'.
    editor.commands.deleteRange({ from: 1, to: 2 })
    await flush()

    expect(listComments(ydoc)[0]!.orphaned).toBe(false)
    expect(host.querySelectorAll('.cm').length).toBe(1)

    host.remove()
    ydoc.destroy()
  })
})
