import type { AssetKind } from './assets'

/** Uploaded-file urls of this app. The id is unguessable. */
export const FILE_SRC = /^\/files\/[\w-]+$/
export const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/svg+xml'])
export const VIDEO_TYPES = new Set(['video/mp4', 'video/webm', 'video/quicktime', 'video/ogg'])
/** Office documents, archives and text. Served as downloads (PDFs inline), never run. Keep in sync with the web app. */
export const ATTACHMENT_TYPES = new Set([
  'application/pdf',
  'application/zip',
  'application/x-zip-compressed',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/vnd.ms-excel',
  'text/plain',
  'text/csv',
  'text/markdown',
  'application/json',
])
/** Subtitle files (WebVTT) made by transcription, or uploaded. */
export const TEXT_TYPES = new Set(['text/vtt'])
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024
export const MAX_ATTACHMENT_BYTES = 100 * 1024 * 1024
export const MAX_TEXT_BYTES = 5 * 1024 * 1024
export const KIND_LABEL: Record<AssetKind, string> = { image: '图片', video: '视频', file: '附件', text: '字幕' }
/** The kind of an upload's MIME type, or null when the server does not take it. */
export const fileKind = (mime: string): AssetKind | null =>
  IMAGE_TYPES.has(mime) ? 'image' : VIDEO_TYPES.has(mime) ? 'video' : ATTACHMENT_TYPES.has(mime) ? 'file' : TEXT_TYPES.has(mime) ? 'text' : null
/** Largest accepted upload of this kind, in bytes. */
export const limitOfKind = (kind: AssetKind, maxVideo: number): number =>
  kind === 'image' ? MAX_IMAGE_BYTES : kind === 'video' ? maxVideo : kind === 'text' ? MAX_TEXT_BYTES : MAX_ATTACHMENT_BYTES
/** Largest accepted upload of this type, in bytes; null when the type is not accepted. */
export const uploadLimitOf = (mime: string, maxVideo: number): number | null => {
  const kind = fileKind(mime)
  return kind ? limitOfKind(kind, maxVideo) : null
}
export const sizeLabel = (bytes: number): string =>
  bytes >= 1024 ** 3 ? `${bytes / 1024 ** 3}GB` : bytes >= 1024 ** 2 ? `${Math.round(bytes / 1024 ** 2)}MB` : `${bytes}B`
/** A multipart file name or an `x-file-name` header (URI-encoded), trimmed to 255 characters. */
export const fileName = (raw: string | undefined): string | null => {
  if (!raw) return null
  let name = raw
  try {
    name = decodeURIComponent(raw)
  } catch {
    // Not valid URI encoding: keep it as sent.
  }
  return name.slice(0, 255) || null
}
export const baseType = (raw: string): string => raw.split(';')[0]!.trim().toLowerCase()
export const kindLabel = (mime: string): string => {
  const kind = fileKind(mime)
  return kind ? KIND_LABEL[kind] : '文件'
}
