import type { Context, Hono } from 'hono'
import type { AgentRuntime } from '../agent'
import type { Collab } from '../collab'
import type { DocRow, FolderRow, Store, User } from '../db'

/** What the caller may do with a document or folder. Only its owner can reach one. */
export type Access = 'owner'
export type Env = { Variables: { user: User; token: string } }

export type Api = Hono<Env>
export type Ctx = Context<Env>

/** What the route modules share with the server that registers them. */
export interface RouteDeps {
  store: Store
  agent: AgentRuntime
  collab: Collab
  /** The live document, if the caller owns it; null otherwise (the caller gets not found). */
  docFor: (c: Ctx, id: string) => Promise<{ doc: DocRow; access: Access } | null>
  /** The folder, if the caller owns it; null otherwise. */
  folderFor: (c: Ctx, id: string) => Promise<{ folder: FolderRow; access: Access } | null>
  notFound: (c: Ctx) => Response
  /** Deletes a document and everything stored for it. */
  purgeDoc: (id: string) => Promise<void>
}
