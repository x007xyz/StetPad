import { z } from 'zod'
import type { DocTools } from './tools'

/**
 * The document tools of the MCP bridge. The bridge lists them; the server runs them
 * on its own replica, so an external agent never writes to the document itself.
 */
export interface BridgeTool {
  name: string
  description: string
  shape: z.ZodRawShape
  /** Proposes changes; refused for read-only connections. */
  edits: boolean
  run: (tools: DocTools, args: any) => unknown
}

const reason = z.string().optional().describe('One short sentence on why this change helps')
const NOTE = ' Blocks are written as `[block_id] content`; headings use #, lists use -, 1. or - [ ], quotes use >, code uses a fence with a language (```mermaid, ```drawio), math uses $$ lines, images use ![alt](src "caption"), videos use !video[title](src), attachments use !file[name](src), link cards use !link[title](url). Every edit becomes a pending suggestion for the user to accept or reject.'

export const BRIDGE_TOOLS: BridgeTool[] = [
  { name: 'document_outline', description: 'Headings and section sizes of the document.' + NOTE, shape: {}, edits: false, run: (t) => t.getOutline() },
  { name: 'document_read', description: 'Read blocks by id, by range (from/to), or the whole document when no argument is given.', shape: { block_ids: z.array(z.string()).optional(), from: z.string().optional(), to: z.string().optional() }, edits: false, run: (t, a) => t.readBlocks(a) },
  { name: 'document_search', description: 'Find blocks containing a phrase.', shape: { query: z.string() }, edits: false, run: (t, a) => t.searchDocument(a.query) },
  { name: 'document_changes', description: 'Pending suggestions in the document.', shape: {}, edits: false, run: (t) => t.listChanges() },
  { name: 'document_replace_block', description: 'Propose new content for one block (the complete block).', shape: { block_id: z.string(), content: z.string(), reason }, edits: true, run: (t, a) => t.replaceBlock(a.block_id, a.content, a.reason) },
  { name: 'document_edit_text', description: 'Propose replacing a phrase that occurs exactly once in a block.', shape: { block_id: z.string(), old_text: z.string(), new_text: z.string(), reason }, edits: true, run: (t, a) => t.editText(a.block_id, a.old_text, a.new_text, a.reason) },
  { name: 'document_insert_blocks', description: 'Propose new blocks after a block (null inserts at the top).', shape: { after_block_id: z.string().nullable(), blocks: z.array(z.string()).min(1), reason }, edits: true, run: (t, a) => t.insertBlocks(a.after_block_id, a.blocks, a.reason) },
  { name: 'document_delete_block', description: 'Propose deleting a block.', shape: { block_id: z.string(), reason }, edits: true, run: (t, a) => t.deleteBlock(a.block_id, a.reason) },
  { name: 'document_add_footnote', description: 'Attach a footnote to a phrase that occurs exactly once in a block. The note is listed at the end of the document. Use it for footnotes, citations or sources.', shape: { block_id: z.string(), phrase: z.string(), note: z.string() }, edits: true, run: (t, a) => t.addFootnote(a.block_id, a.phrase, a.note) },
  { name: 'document_withdraw', description: 'Take back suggestions you made, by change id.', shape: { change_ids: z.array(z.string()).min(1) }, edits: true, run: (t, a) => t.withdrawChanges(a.change_ids) },
]
