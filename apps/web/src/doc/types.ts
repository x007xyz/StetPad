export type View = 'inline' | 'side'
export type Tab = 'changes' | 'comments' | 'ai'
export type SyncStatus = 'connecting' | 'connected' | 'offline'
export type ExportFormat = 'md' | 'html' | 'package' | 'docx' | 'pdf'
export type ExportWhich = 'revised' | 'original'
export type UploadKind = 'video' | 'file'

/** A viewport position for a floating menu. */
export interface Floating {
  x: number
  y: number
}

/** The selection bubble: plain formatting tools, or one of its input forms. */
export type BubbleState = Floating & { custom: boolean; commenting?: boolean; ai?: boolean; footnote?: boolean }

/** The slash menu while it is open: the typed query, the highlighted item and where the "/" is. */
export type SlashState = Floating & { query: string; index: number; from: number; above: number }

export interface UploadProgress {
  name: string
  fraction: number
  index: number
  total: number
  kind: UploadKind
}

export interface LinkPromptState {
  blockId: string
  url: string
  x: number
  y: number
  busy: boolean
  error: string
}
