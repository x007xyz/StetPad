import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { BRIDGE_TOOLS } from './bridge-tools'

/**
 * MCP server for external agents (Claude Code, Codex, Pi, DSH, ...).
 *
 * It exposes the same tool layer the built-in agent uses. Stetpad runs every tool
 * on its own copy of the document, so whatever an external agent writes arrives as
 * pending suggestions attributed to it. It can read and propose; it cannot
 * accept or reject, and its token cannot write to the document directly.
 *
 *   One document, as the app starts it for an ACP agent:
 *     tsx src/mcp.ts --url http://127.0.0.1:8787 --token <run token> --doc <id> [--author "Pi"]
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
/** What Stetpad remembers this agent read, which its proposals are anchored to. */
const session = randomUUID()

const NOT_RUNNING = 'Stetpad is not running. Ask the user to open the Stetpad app, then try again.'
const READ_ONLY = 'This Stetpad connection is read-only. Ask the user to reconnect with permission to suggest changes.'
const serverUrl = (): string => {
  if (fixedUrl) return fixedUrl.replace(/\/$/, '')
  try {
    return String((JSON.parse(readFileSync(connectFile!, 'utf8')) as { url: string }).url).replace(/\/$/, '')
  } catch {
    throw new Error(NOT_RUNNING)
  }
}

async function agentApi<T>(path: string, body?: unknown, notFound = `Stetpad answered 404`): Promise<T> {
  const res = await fetch(serverUrl() + '/api/agent' + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  }).catch(() => {
    throw new Error(NOT_RUNNING)
  })
  if (res.status === 401) throw new Error(onlyDoc ? 'access to the document was refused' : 'The Stetpad token was revoked or is invalid. Ask the user to create a new connection in Stetpad Settings.')
  if (res.status === 403) throw new Error(READ_ONLY)
  if (res.status === 404) throw new Error(notFound)
  if (!res.ok) throw new Error(`Stetpad answered ${res.status}: ${((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? ''}`)
  return (await res.json()) as T
}

/** Whether this connection may suggest edits; unknown until Stetpad answers once. */
const canEdit: boolean | undefined = onlyDoc ? true : await agentApi<{ canEdit: boolean }>('/library').then((l) => l.canEdit, () => undefined)

const server = new McpServer({ name: 'stetpad', version: '0.3.0' })
const text = (value: unknown) => ({
  content: [{ type: 'text' as const, text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }],
})
const failed = (err: unknown) => ({ isError: true, content: [{ type: 'text' as const, text: err instanceof Error ? err.message : String(err) }] })
const docIdShape: z.ZodRawShape = onlyDoc ? {} : { doc_id: z.string().describe('Document id from library_list or library_search') }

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
// Started before Stetpad (canEdit unknown): the edit tools are listed and refused on use.
for (const tool of BRIDGE_TOOLS.filter((t) => !t.edits || canEdit !== false)) {
  server.registerTool(tool.name, { description: tool.description, inputSchema: { ...docIdShape, ...tool.shape } }, (async (a: Record<string, unknown>) => {
    const { doc_id, ...args } = a
    const docId = onlyDoc ?? String(doc_id)
    try {
      const missing = onlyDoc ? 'the document no longer exists' : `No access to document ${docId}: it does not exist or is outside what this connection may use.`
      const { result } = await agentApi<{ result: unknown }>(`/docs/${encodeURIComponent(docId)}/tools/${tool.name}`, { args, author, session }, missing)
      return text(result)
    } catch (err) {
      return failed(err)
    }
  }) as never)
}

await server.connect(new StdioServerTransport())
const stop = (): void => process.exit(0)
process.on('SIGINT', stop)
process.on('SIGTERM', stop)
process.stdin.on('close', stop)
