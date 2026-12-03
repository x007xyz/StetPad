import type { Editor } from '@tiptap/core'
import type { Node as PMNode } from '@tiptap/pm/model'
import { type RefObject, useCallback, useRef } from 'react'
import type { useWorkspaceOptional } from '../Shell'
import type { DialogKind } from './AiDiagramDialog'
import { commitDrawio, findTopBlock } from './drawio'
import type { LinkCardAttrs } from './linkcard'
import { describeInBackground, insertImageAfter, replaceImageSrc } from './media'
import type { VideoEmbed } from './VideoEmbedDialog'

/** Where a dialog opened from the slash menu inserts, and the document it was taken from. */
type SavedAt = { pos: number; doc: PMNode }

/** The DocPage actions that put a diagram, image, video or link card into the editor. */
export function useBlockInserts(
  id: string,
  editorRef: RefObject<Editor | null>,
  workspace: ReturnType<typeof useWorkspaceOptional>,
) {
  const imageGenAt = useRef<SavedAt | null>(null)
  const linkAt = useRef<SavedAt | null>(null)
  const embedAt = useRef<SavedAt | null>(null)

  /** Inserts a generated diagram at the cursor, or replaces the source of the block in fix mode. */
  const insertDiagram = useCallback((kind: DialogKind, source: string, blockId?: string): void => {
    const ed = editorRef.current
    if (!ed) return
    if (kind === 'drawio') {
      // The preview is drawn by the block's node view once it is in the document.
      ed.chain().focus().insertContent([{ type: 'drawio', attrs: { xml: source } }, { type: 'paragraph' }]).run()
      return
    }
    const { doc, schema } = ed.state
    let at = -1
    if (blockId) doc.forEach((child, offset) => {
      if (at < 0 && child.type.name === 'codeBlock' && child.attrs.blockId === blockId) at = offset
    })
    if (at >= 0) {
      const block = doc.nodeAt(at)!
      // Same size, so the content positions below stay valid after the attribute change.
      let tr = ed.state.tr.setNodeMarkup(at, undefined, { ...block.attrs, language: kind })
      const from = at + 1
      const to = at + block.nodeSize - 1
      tr = source ? tr.replaceWith(from, to, schema.text(source)) : tr.delete(from, to)
      ed.view.dispatch(tr.scrollIntoView())
      return
    }
    ed.chain().focus().insertContent([
      { type: 'codeBlock', attrs: { language: kind }, content: source ? [{ type: 'text', text: source }] : undefined },
      { type: 'paragraph' },
    ]).run()
  }, [])

  /** Inserts a generated diagram as a new block right after the block with `blockId`. Falls back to the cursor. */
  const insertDiagramAfter = useCallback((blockId: string, kind: DialogKind, source: string): void => {
    const ed = editorRef.current
    if (!ed || !ed.isEditable) return
    const found = findTopBlock(ed.state.doc, blockId)
    if (!found) {
      insertDiagram(kind, source)
      return
    }
    const at = found.pos + found.node.nodeSize
    const node = kind === 'drawio'
      ? { type: 'drawio', attrs: { xml: source } }
      : { type: 'codeBlock', attrs: { language: kind }, content: source ? [{ type: 'text', text: source }] : undefined }
    ed.chain().insertContentAt(at, node).run()
  }, [insertDiagram])

  /** Saves the draw.io XML and its preview into the block, in one transaction. */
  const saveDrawio = useCallback((blockId: string, xml: string, preview: string): void => {
    const ed = editorRef.current
    if (!ed || !ed.isEditable) return
    if (!commitDrawio(ed, blockId, xml, preview)) workspace?.notify('找不到这个图，修改未保存到文档', { error: true })
  }, [])

  /** Inserts at the point the slash command left; if the document changed meanwhile, at the current selection. */
  const insertAiImage = useCallback((img: { url: string; alt: string }): void => {
    const ed = editorRef.current
    if (!ed) return
    const saved = imageGenAt.current
    imageGenAt.current = null
    const chain = ed.chain().focus()
    if (saved && ed.state.doc.eq(saved.doc)) chain.setTextSelection(saved.pos)
    chain.insertContent([{ type: 'image', attrs: { src: img.url, alt: img.alt } }, { type: 'paragraph' }]).run()
    // The alt is the prompt the image was made from; a model's description replaces it if it is still unchanged.
    describeInBackground(ed, id, img.url, img.alt)
  }, [])

  /** Like insertAiImage: at the slash command's line if the document has not changed since. */
  const insertVideoEmbed = useCallback((v: VideoEmbed): void => {
    const ed = editorRef.current
    if (!ed) return
    const saved = embedAt.current
    embedAt.current = null
    const chain = ed.chain().focus()
    if (saved && ed.state.doc.eq(saved.doc)) chain.setTextSelection(saved.pos)
    chain.insertContent([{ type: 'video', attrs: { src: v.src, kind: 'embed', title: v.title } }, { type: 'paragraph' }]).run()
  }, [])

  /** Swaps the file of an image block. The alt, caption and width stay. */
  const swapImage = useCallback((blockId: string, url: string): void => {
    const ed = editorRef.current
    if (!ed || !ed.isEditable) return
    if (!replaceImageSrc(ed, blockId, url)) workspace?.notify('找不到这张图片，修改未保存到文档', { error: true })
  }, [])

  /** Adds the edited picture as a new image after the original, and describes it in the background. */
  const addImageAfter = useCallback((blockId: string, url: string, alt: string): void => {
    const ed = editorRef.current
    if (!ed || !ed.isEditable) return
    if (!insertImageAfter(ed, blockId, url, alt)) workspace?.notify('找不到这张图片，未能插入', { error: true })
    else describeInBackground(ed, id, url, alt)
  }, [id])

  /** The URL dialog's card goes at the slash command's line, as the video embed does. */
  const insertLinkCard = useCallback((card: LinkCardAttrs): void => {
    const ed = editorRef.current
    if (!ed) return
    const saved = linkAt.current
    linkAt.current = null
    const chain = ed.chain().focus()
    if (saved && ed.state.doc.eq(saved.doc)) chain.setTextSelection(saved.pos)
    chain.insertContent([{ type: 'linkCard', attrs: { ...card } }, { type: 'paragraph' }]).run()
  }, [])

  return { imageGenAt, linkAt, embedAt, insertDiagram, insertDiagramAfter, saveDrawio, insertAiImage, insertVideoEmbed, swapImage, addImageAfter, insertLinkCard }
}
