import type { Block } from '@stetpad/clip'

export interface ExtractedPage {
  url: string
  title: string
  author?: string
  siteName?: string
  publishedAt?: string
  excerpt?: string
  articleBlocks: Block[]
  articleMarkdown: string
  selectionBlocks: Block[]
  selectionMarkdown: string
  hasSelection: boolean
}

export interface ClipperProfile {
  id: 'local'
  mode: 'local'
  baseUrl: string
  token: string
  email: string
}

export type BodyMode = 'original' | 'clean' | 'translate'

export interface ClipperPrefs {
  activeProfile: 'local'
  topicId: string
  localizeImages: boolean
  bodyMode: BodyMode
  lang: string
  summary: boolean
  modelId: string
  /** Platforms (by id) where saving a post, e.g. bookmarking on X, clips it automatically. */
  autoClip: Record<string, boolean>
}

export interface PendingPair {
  baseUrl: string
  code: string
  verifier: string
  startedAt: number
}

export interface TopicItem {
  id: string
  name: string
}

export type ClipType = 'article' | 'video' | 'tool' | 'post' | 'paper' | 'other'
export const CLIP_TYPES: { value: ClipType; label: string }[] = [
  { value: 'article', label: '文章' }, { value: 'video', label: '视频' }, { value: 'tool', label: '工具' },
  { value: 'post', label: '帖子' }, { value: 'paper', label: '论文' }, { value: 'other', label: '其他' },
]

/** A clip as the library API returns it. */
export interface LibraryClip {
  id: string
  title: string
  url: string
  site_name: string
  read: boolean
  type: ClipType
  source: string
  topic_id: string | null
  note?: string
  created_at: number
}

export interface ModelItem {
  id: string
  provider: string
  label: string
  verified: boolean
}

/** The page content the popup or context menu hands to the background script. */
export interface ClipSource {
  tabId: number
  title: string
  url: string
  author?: string
  siteName?: string
  publishedAt?: string
  blocks: Block[]
  localizeImages: boolean
}

/** Content ready to save, after image localization and optional AI processing. */
export interface PreparedClip {
  title: string
  blocks: Block[]
  summary?: string
  processing: string
  uploadedImages: number
  skippedImages: number
  /** Set when AI processing was asked for but failed; `blocks` is then the original content. */
  aiError?: string
}

export interface ProcessOptions {
  body: BodyMode
  lang?: string
  summary: boolean
  modelId?: string
}

export interface SaveClipRequest {
  source: ClipSource
  prepared: Omit<PreparedClip, 'uploadedImages' | 'skippedImages' | 'aiError'>
  topicId?: string
  /** Left out, Stetpad guesses it from the page. */
  type?: ClipType
  note: string
  /** Id of the clip with the same URL that this save may overwrite. */
  replace?: string
}

export type SaveClipResult =
  | { ok: true; clip: LibraryClip; replaced: string | null; omittedBlockCount: number; baseUrl: string }
  | { ok: false; duplicate: LibraryClip }

/** A post read from a platform page when the user saves it there. */
export interface AutoClipPost {
  url: string
  title: string
  author?: string
  siteName: string
  publishedAt?: string
  blocks: Block[]
}

export type AutoClipResult =
  | { status: 'saved'; omittedBlockCount: number }
  | { status: 'duplicate' }
  | { status: 'disabled' }
  | { status: 'unpaired' }
