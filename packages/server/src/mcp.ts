import { HocuspocusProvider } from '@hocuspocus/provider'
import { readFileSync } from 'node:fs'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import * as Y from 'yjs'
import { z } from 'zod'
import { DocTools } from './tools'

/**
 * MCP server for external agents (Claude Code, Codex, Pi, DSH, ...).
 *
 * It joins one document as a collaborator and exposes the same tool layer
 * the built-in agent uses, so whatever an external agent writes arrives as
 * pending suggestions attributed to it. It can read and propose; it cannot
 * accept or reject.
 *
 *   One document, as the app starts it for an ACP agent:
 *     tsx src/mcp.ts --url http://127.0.0.1:8787 --token <token> --doc <id> [--author "Pi"]
 *   The library an agent token (`agt_...`, created in Settings) covers, for agents the user runs:
 *     STETPAD_TOKEN=agt_... mcp.mjs --connect <data dir>/mcp-connection.json [--author "Claude Code"]
 *
 * In library mode the app may be closed when the agent starts, so the server is looked up on each call.
 */
function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : undefined
}

const connectFile = arg('connect') ?? process.env.STETPAD_CONNECT
const fixedUrl = arg('url') ?? process.env.AIW_URL
const token = arg('token') ?? process.env.STETPAD_TOKEN ?? process.env.AIW_TOKEN
const onlyDoc = arg('doc') ?? process.env.AIW_DOC
const author = arg('author') ?? process.env.AIW_AUTHOR ?? 'External agent'
if (!token || (!fixedUrl && !connectFile) || (!onlyDoc && !token.startsWith('agt_'))) {
  console.error('usage: mcp --url <server> --token <token> --doc <document id> [--author <name>]\n       mcp --connect <connection file> [--author <name>]   (token in STETPAD_TOKEN)')
  process.exit(2)
}

const NOT_RUNNING = 'Stetpad is not running. Ask the user to open the Stetpad app, then try again.'
const serverUrl = (): string => {
  if (fixedUrl) return fixedUrl.replace(/\/$/, '')
  try {
    return String((JSON.parse(readFileSync(connectFile!, 'utf8')) as { url: string }).url).replace(/\/$/, '')
  } catch {
    throw new Error(NOT_RUNNING)
  }
}

async function agentApi<T>(path: string): Promise<T> {
  const res = await fetch(serverUrl() + '/api/agent' + path, { headers: { authorization: `Bearer ${token}` } }).catch(() => {
    throw new Error(NOT_RUNNING)
  })
  if (res.status === 401) throw new Error('The Stetpad token was revoked or is invalid. Ask the user to create a new connection in Stetpad Settings.')
  if (!res.ok) throw new Error(`Stetpad answered ${res.status}`)
  return (await res.json()) as T
}

interface Open { provider: HocuspocusProvider; tools: DocTools; used: number }
const open = new Map<string, Open>()
const MAX_OPEN = 8

/** A live connection to one document, joined as a collaborator. */
async function docTools(docId: string): Promise<DocTools> {
  const hit = open.get(docId)
  if (hit && provider_ok(hit)) {
    hit.used = Date.now()
    return hit.tools
  }
  hit?.provider.destroy()
  open.delete(docId)
  const doc = new Y.Doc()
  const provider = new HocuspocusProvider({ url: serverUrl().replace(/^http/, 'ws') + '/collab', name: docId, document: doc, token: token! })
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(onlyDoc ? 'timed out connecting to the document' : NOT_RUNNING)), 15_000)
      provider.on('synced', () => {
        clearTimeout(timer)
        resolve()
      })
      provider.on('authenticationFailed', () => {
        clearTimeout(timer)
        reject(new Error(onlyDoc ? 'access to the document was refused' : `No access to document ${docId}: it does not exist or is outside what this connection may use.`))
      })
    })
  } catch (err) {
    provider.destroy()
    throw err
  }
  const entry: Open = { provider, tools: new DocTools(doc, { author, runId: `mcp-${Date.now()}` }), used: Date.now() }
  open.set(docId, entry)
  if (open.size > MAX_OPEN) {
    const [oldest] = [...open.entries()].sort((a, b) => a[1].used - b[1].used)[0]!
    open.get(oldest)?.provider.destroy()
    open.delete(oldest)
  }
  return entry.tools
}
const provider_ok = (o: Open): boolean => o.provider.isSynced

if (onlyDoc) await docTools(onlyDoc)
/** Whether this connection may suggest edits; unknown until Stetpad answers once. */
let canEdit: boolean | undefined = onlyDoc ? true : await agentApi<{ canEdit: boolean }>('/library').then((l) => l.canEdit, () => undefined)
/** Read-only connections can't write, and the server would drop the edit silently: refuse up front. */
async function mayEdit(): Promise<void> {
  canEdit ??= (await agentApi<{ canEdit: boolean }>('/library')).canEdit
  if (!canEdit) throw new Error('This Stetpad connection is read-only. Ask the user to reconnect with permission to suggest changes.')
}

const server = new McpServer({ name: 'stetpad', version: '0.2.0' })
const text = (value: unknown) => ({
  content: [{ type: 'text' as const, text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }],
})
const failed = (err: unknown) => ({ isError: true, content: [{ type: 'text' as const, text: err instanceof Error ? err.message : String(err) }] })
const reason = z.string().optional().describe('One short sentence on why this change helps')
const NOTE = ' Blocks are written as `[block_id] content`; headings use #, lists use -, 1. or - [ ], quotes use >, code uses a fence with a language (```mermaid, ```drawio), math uses $$ lines, images use ![alt](src "caption"), videos use !video[title](src), attachments use !file[name](src), link cards use !link[title](url). Every edit becomes a pending suggestion for the user to accept or reject.'
const docIdShape = onlyDoc ? {} : { doc_id: z.string().describe('Document id from library_list or library_search') }

/** Registers a document tool; in library mode it takes the document id as `doc_id`. */
function docTool<S extends z.ZodRawShape>(name: string, description: string, shape: S, run: (tools: DocTools, a: z.infer<z.ZodObject<S>>) => unknown, edits = false): void {
  server.registerTool(name, { description, inputSchema: { ...docIdShape, ...shape } }, (async (a: Record<string, unknown>) => {
    try {
      if (edits) await mayEdit()
      const tools = await docTools(onlyDoc ?? String(a.doc_id))
      return text(run(tools, a as z.infer<z.ZodObject<S>>))
    } catch (err) {
      return failed(err)
    }
  }) as never)
}

if (!onlyDoc) {
  server.registerTool('library_list', { description: 'Folders and documents in Stetpad that this connection may use, with their ids.', inputSchema: {} }, async () => {
    try {
      return text(await agentApi('/library'))
    } catch (err) {
      return failed(err)
    }
  })
  server.registerTool('library_search', { description: 'Find documents containing a phrase. Returns ids, titles and a snippet.', inputSchema: { query: z.string() } }, async (a) => {
    try {
      return text(await agentApi('/search?q=' + encodeURIComponent(a.query)))
    } catch (err) {
      return failed(err)
    }
  })
}
docTool('document_outline', 'Headings and section sizes of the document.' + NOTE, {}, (t) => t.getOutline())
docTool('document_read', 'Read blocks by id, by range (from/to), or the whole document when no argument is given.', { block_ids: z.array(z.string()).optional(), from: z.string().optional(), to: z.string().optional() }, (t, a) => t.readBlocks(a))
docTool('document_search', 'Find blocks containing a phrase.', { query: z.string() }, (t, a) => t.searchDocument(a.query))
docTool('document_changes', 'Pending suggestions in the document.', {}, (t) => t.listChanges())
// Started before Stetpad (canEdit unknown): the edit tools are listed and check on use.
if (canEdit !== false) {
  docTool('document_replace_block', 'Propose new content for one block (the complete block).', { block_id: z.string(), content: z.string(), reason }, (t, a) => t.replaceBlock(a.block_id, a.content, a.reason), true)
  docTool('document_edit_text', 'Propose replacing a phrase that occurs exactly once in a block.', { block_id: z.string(), old_text: z.string(), new_text: z.string(), reason }, (t, a) => t.editText(a.block_id, a.old_text, a.new_text, a.reason), true)
  docTool('document_insert_blocks', 'Propose new blocks after a block (null inserts at the top).', { after_block_id: z.string().nullable(), blocks: z.array(z.string()).min(1), reason }, (t, a) => t.insertBlocks(a.after_block_id, a.blocks, a.reason), true)
  docTool('document_delete_block', 'Propose deleting a block.', { block_id: z.string(), reason }, (t, a) => t.deleteBlock(a.block_id, a.reason), true)
  docTool('document_add_footnote', 'Attach a footnote to a phrase that occurs exactly once in a block. The note is listed at the end of the document. Use it for footnotes, citations or sources.', { block_id: z.string(), phrase: z.string(), note: z.string() }, (t, a) => t.addFootnote(a.block_id, a.phrase, a.note), true)
  docTool('document_withdraw', 'Take back suggestions you made, by change id.', { change_ids: z.array(z.string()).min(1) }, (t, a) => t.withdrawChanges(a.change_ids), true)
}

await server.connect(new StdioServerTransport())
const stop = (): void => {
  for (const o of open.values()) o.provider.destroy()
  process.exit(0)
}
process.on('SIGINT', stop)
process.on('SIGTERM', stop)
process.stdin.on('close', stop)
