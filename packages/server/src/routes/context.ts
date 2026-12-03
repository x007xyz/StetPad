import type { Context, Hono } from 'hono'
import type { AgentRuntime } from '../agent'
import type { AssetFiles } from '../assets'
import type { Collab } from '../collab'
import type { DocRow, FolderRow, Store, User } from '../db'
import type { ExternalAgents } from '../external'
import type { ModelInfo, ModelScope, Role } from '../models'
import type { RenderCache } from '../render'
import type { SavedRoles } from '../roles'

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
  external: ExternalAgents
  files: AssetFiles
  renderCache: RenderCache
  /** fetch for image generation and probing image models; stubbed in tests. */
  imageFetch: typeof fetch
  maxVideoBytes: number
  /** The live document, if the caller owns it; null otherwise (the caller gets not found). */
  docFor: (c: Ctx, id: string) => Promise<{ doc: DocRow; access: Access } | null>
  /** The folder, if the caller owns it; null otherwise. */
  folderFor: (c: Ctx, id: string) => Promise<{ folder: FolderRow; access: Access } | null>
  notFound: (c: Ctx) => Response
  /** Deletes a document and everything stored for it. */
  purgeDoc: (id: string) => Promise<void>
  /** Validates and stores one uploaded file under `id`, deduplicating by content when `dedup` is set. */
  storeUpload: (
    userId: string,
    documentId: string,
    id: string,
    mime: string,
    name: string | null,
    body: ReadableStream<Uint8Array> | null,
    declared?: number,
    dedup?: boolean,
  ) => Promise<{ ok: true; id: string; size: number } | { ok: false; status: 400 | 413 | 415; error: string }>
  /** Bytes of an uploaded file named by its `/files/<id>` path. */
  readAsset: (src: string) => Promise<{ mime: string; data: Uint8Array } | null>
  /** Encrypts a model key for storage, when a keychain is available. */
  seal: (plain: string) => string
  /** Whether saved keys are encrypted at rest. */
  keysEncrypted: () => boolean
  /** The user's saved keys, providers and model settings. */
  keysFor: (userId: string) => Promise<ModelScope>
  savedRoles: (userId: string) => Promise<SavedRoles>
  /** The model a role resolves to now, or null when none is available. */
  resolveRole: (userId: string, role: Role) => Promise<string | null>
  defaultModelFor: (userId: string, models?: readonly ModelInfo[]) => Promise<string | undefined>
}
