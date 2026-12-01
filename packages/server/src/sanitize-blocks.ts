import { isEmbedUrl, MAX_IMPORT_BLOCKS, safeHref, safeImageSrc, safeVideoSrc } from '@stetpad/clip'
import { BLOCK_TYPES, footnoteAttr } from '@stetpad/crdt'
import type { Block } from './content'
import { FILE_SRC } from './upload-types'

const trimmed = (v: unknown, max: number): string => (typeof v === 'string' ? v.slice(0, max) : '')
const ALLOWED_BLOCK_TYPES: ReadonlySet<string> = new Set(BLOCK_TYPES)
const ALLOWED_MARKS = new Set(['bold', 'italic', 'underline', 'strike', 'code', 'highlight', 'link', 'math', 'footnote'])
/** Blocks posted by the browser (pasted or imported there), reduced to the types, attributes and marks the editor knows. */
export function sanitizeBlocks(raw: unknown[]): Block[] {
  const out: Block[] = []
  for (const item of raw.slice(0, MAX_IMPORT_BLOCKS)) {
    if (!item || typeof item !== 'object') continue
    const b = item as Record<string, unknown>
    const type = typeof b.type === 'string' && ALLOWED_BLOCK_TYPES.has(b.type) ? b.type : 'paragraph'
    const rawAttrs = b.attrs && typeof b.attrs === 'object' ? (b.attrs as Record<string, unknown>) : {}
    const attrs: Record<string, unknown> = {}
    if (type === 'heading') attrs.level = Math.min(3, Math.max(1, Math.round(Number(rawAttrs.level) || 1)))
    else if (type === 'bulletItem' || type === 'orderedItem' || type === 'paragraph') {
      const indent = Number(rawAttrs.indent ?? 0)
      if (Number.isFinite(indent) && indent > 0) attrs.indent = Math.min(6, Math.round(indent))
    } else if (type === 'taskItem') {
      attrs.checked = !!rawAttrs.checked
      attrs.indent = Math.min(6, Math.max(0, Math.round(Number(rawAttrs.indent) || 0)))
    } else if (type === 'codeBlock') {
      attrs.language = typeof rawAttrs.language === 'string' ? rawAttrs.language.slice(0, 40) : ''
    } else if (type === 'image') {
      const src = safeImageSrc(typeof rawAttrs.src === 'string' ? rawAttrs.src : null)
      if (!src) continue
      attrs.src = src
      attrs.alt = typeof rawAttrs.alt === 'string' ? rawAttrs.alt.slice(0, 500) : ''
      attrs.caption = typeof rawAttrs.caption === 'string' ? rawAttrs.caption.slice(0, 500) : ''
      const w = Number(rawAttrs.width)
      if (Number.isFinite(w) && w >= 10 && w < 100) attrs.width = Math.round(w)
    } else if (type === 'video') {
      const rawSrc = typeof rawAttrs.src === 'string' ? rawAttrs.src : ''
      const kind = rawAttrs.kind === 'embed' ? 'embed' : 'file'
      const src = kind === 'embed' ? (isEmbedUrl(rawSrc) ? rawSrc : null) : safeVideoSrc(rawSrc)
      if (!src) continue
      attrs.src = src
      attrs.kind = kind
      attrs.title = typeof rawAttrs.title === 'string' ? rawAttrs.title.slice(0, 300) : ''
      attrs.caption = typeof rawAttrs.caption === 'string' ? rawAttrs.caption.slice(0, 500) : ''
      // Poster frame and subtitles: uploaded files of the document, or nothing.
      attrs.poster = typeof rawAttrs.poster === 'string' && kind === 'file' && FILE_SRC.test(rawAttrs.poster) ? rawAttrs.poster : ''
      attrs.captions = typeof rawAttrs.captions === 'string' && kind === 'file' && FILE_SRC.test(rawAttrs.captions) ? rawAttrs.captions : ''
    } else if (type === 'file') {
      const src = typeof rawAttrs.src === 'string' && FILE_SRC.test(rawAttrs.src) ? rawAttrs.src : null
      if (!src) continue
      attrs.src = src
      attrs.name = trimmed(rawAttrs.name, 255)
      attrs.mime = trimmed(rawAttrs.mime, 100)
      const size = Number(rawAttrs.size)
      attrs.size = Number.isFinite(size) && size >= 0 ? Math.round(size) : 0
    } else if (type === 'linkCard') {
      const url = typeof rawAttrs.url === 'string' && /^https?:\/\//i.test(rawAttrs.url) ? safeHref(rawAttrs.url.slice(0, 2048)) : null
      if (!url) continue
      attrs.url = url
      attrs.title = trimmed(rawAttrs.title, 300)
      attrs.description = trimmed(rawAttrs.description, 500)
      attrs.site = trimmed(rawAttrs.site, 100)
      attrs.image = typeof rawAttrs.image === 'string' && FILE_SRC.test(rawAttrs.image) ? rawAttrs.image : ''
    } else if (type === 'drawio') {
      if (typeof rawAttrs.xml !== 'string') continue
      attrs.xml = rawAttrs.xml
      if (typeof rawAttrs.preview === 'string') {
        const p = safeImageSrc(rawAttrs.preview)
        if (p) attrs.preview = p
      }
      if (typeof rawAttrs.caption === 'string') attrs.caption = rawAttrs.caption.slice(0, 500)
    } else if (type === 'table') {
      if (typeof rawAttrs.rows === 'string') attrs.rows = rawAttrs.rows
      else if (Array.isArray(rawAttrs.rows)) attrs.rows = JSON.stringify(rawAttrs.rows)
      else continue
    }

    const delta: Block['delta'] = []
    if (Array.isArray(b.delta)) {
      for (const run of b.delta) {
        if (!run || typeof run !== 'object') continue
        const r = run as Record<string, unknown>
        if (typeof r.insert !== 'string' || !r.insert) continue
        const rawMarks = r.attributes && typeof r.attributes === 'object' ? (r.attributes as Record<string, unknown>) : null
        let cleanMarks: Record<string, unknown> | undefined
        if (rawMarks) {
          for (const [k, v] of Object.entries(rawMarks)) {
            if (!ALLOWED_MARKS.has(k)) continue
            if (k === 'link') {
              const href = v && typeof v === 'object' ? safeHref(String((v as { href?: unknown }).href ?? '')) : null
              if (href) (cleanMarks ??= {}).link = { href }
            } else if (k === 'footnote') {
              const footnote = footnoteAttr(rawMarks)
              if (footnote) (cleanMarks ??= {}).footnote = footnote
            } else {
              // Inline math is `math: true`, as the importers write it; the other marks carry no attributes.
              (cleanMarks ??= {})[k] = k === 'math' ? true : {}
            }
          }
        }
        delta.push(cleanMarks ? { insert: r.insert, attributes: cleanMarks } : { insert: r.insert })
      }
    }
    out.push({ type, attrs, delta })
  }
  return out
}
