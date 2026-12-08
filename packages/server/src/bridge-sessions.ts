import type { Collab } from './collab'
import { DocTools } from './tools'

interface Session { tools: DocTools; close: () => Promise<void>; used: number; tokenId: string }

const IDLE_MS = 15 * 60_000
const MAX = 32

/**
 * The document tools each MCP bridge works with, kept on the server's replica.
 * A session remembers what its agent last read, which its proposals are anchored to.
 */
export class BridgeSessions {
  private sessions = new Map<string, Promise<Session>>()

  constructor(private collab: Collab) {}

  async tools(tokenId: string, session: string, docId: string, author: string): Promise<DocTools> {
    const key = JSON.stringify([tokenId, session, docId, author])
    let s = this.sessions.get(key)
    if (!s) {
      s = this.collab.open(docId).then(({ doc, close }) => ({ tools: new DocTools(doc, { author, runId: `mcp-${session}` }), close, used: 0, tokenId }))
      this.sessions.set(key, s)
      s.catch(() => this.sessions.delete(key))
    }
    const live = await s
    live.used = Date.now()
    await this.sweep()
    return live.tools
  }

  /** Closes the sessions of a token, all of them by default. */
  async drop(match: (tokenId: string) => boolean = () => true): Promise<void> {
    for (const [key, s] of this.sessions) {
      const live = await s.catch(() => null)
      if (live && match(live.tokenId)) {
        this.sessions.delete(key)
        await live.close()
      }
    }
  }

  private async sweep(): Promise<void> {
    const live = (await Promise.all([...this.sessions].map(async ([key, s]) => [key, await s.catch(() => null)] as const)))
      .filter((e): e is readonly [string, Session] => !!e[1])
      .sort((a, b) => b[1].used - a[1].used)
    for (const [i, [key, s]] of live.entries()) {
      if (i < MAX && Date.now() - s.used < IDLE_MS) continue
      this.sessions.delete(key)
      await s.close()
    }
  }
}
