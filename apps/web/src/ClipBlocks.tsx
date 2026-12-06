import { safeImageSrc } from '@stetpad/clip'
import type { ReactNode } from 'react'
import type { ClipBlock } from './api'
import { cn } from './lib/utils'

const safeHref = (v: unknown): string | undefined => {
  const s = typeof v === 'string' ? v : typeof v === 'object' && v ? String((v as { href?: unknown }).href ?? '') : ''
  return /^(https?:|mailto:|#)/i.test(s) ? s : undefined
}
const safeSrc = (v: unknown): string => {
  const s = String(v ?? '')
  return /^\/files\/[\w-]+$/.test(s) || /^https:/i.test(s) ? s : ''
}

function Inline({ delta }: { delta: ClipBlock['delta'] }) {
  return (
    <>
      {delta.map((run, i) => {
        const a = run.attributes ?? {}
        let node: ReactNode = run.insert
        if (a.code) node = <code className="rounded bg-muted px-1 font-mono text-[0.9em]">{node}</code>
        if (a.bold) node = <strong>{node}</strong>
        if (a.italic) node = <em>{node}</em>
        if (a.strike) node = <s>{node}</s>
        if (a.underline) node = <u>{node}</u>
        const href = a.link ? safeHref(a.link) : undefined
        if (href) node = <a href={href} target="_blank" rel="noreferrer noopener" className="text-link underline underline-offset-2">{node}</a>
        return <span key={i}>{node}</span>
      })}
    </>
  )
}

const plain = (b: ClipBlock): string => b.delta.map((r) => r.insert).join('')

/** One block of a clip, read-only. */
export function ClipBlockView({ block: b }: { block: ClipBlock }) {
  const indent = Number(b.attrs.indent ?? 0)
  switch (b.type) {
    case 'heading': {
      const level = Math.min(6, Math.max(1, Number(b.attrs.level ?? 2)))
      const size = level === 1 ? 'text-2xl' : level === 2 ? 'text-xl' : level === 3 ? 'text-lg' : 'text-base'
      return <div role="heading" aria-level={level} className={cn('mt-5 mb-2 font-semibold', size)}><Inline delta={b.delta} /></div>
    }
    case 'quote': return <blockquote className="my-2 border-l-[3px] border-border pl-3 text-muted-foreground"><Inline delta={b.delta} /></blockquote>
    case 'callout': return <aside className="my-2 rounded-md bg-accent px-3 py-2"><Inline delta={b.delta} /></aside>
    case 'bulletItem': case 'orderedItem': case 'taskItem':
      return (
        <div className="my-0.5 flex gap-2" style={{ paddingLeft: `${indent * 1.5}em` }}>
          <span className="shrink-0 text-muted-foreground">{b.type === 'bulletItem' ? '•' : b.type === 'taskItem' ? (b.attrs.checked ? '☑' : '☐') : `${Number(b.attrs.start ?? 0) || '–'}.`}</span>
          <span className="min-w-0"><Inline delta={b.delta} /></span>
        </div>
      )
    case 'codeBlock': return <pre className="my-2 overflow-auto rounded-md bg-muted p-3 font-mono text-[13px]"><code>{plain(b)}</code></pre>
    case 'divider': return <hr className="my-4 border-border" />
    case 'image': {
      const src = safeImageSrc(String(b.attrs.src ?? ''))
      if (!src) return null
      return (
        <figure className="my-3">
          <img src={src} alt={String(b.attrs.alt ?? '')} className="max-w-full rounded" loading="lazy" />
          {b.attrs.caption ? <figcaption className="mt-1 text-center text-xs text-muted-foreground">{String(b.attrs.caption)}</figcaption> : null}
        </figure>
      )
    }
    case 'video': {
      const src = safeSrc(b.attrs.src)
      return src && b.attrs.kind !== 'embed'
        ? <video controls src={src} className="my-3 max-w-full rounded"><track kind="captions" /></video>
        : <p className="my-2 text-muted-foreground">[视频] {String(b.attrs.title ?? '')}</p>
    }
    case 'table': {
      let rows: string[][] = []
      try {
        const parsed: unknown = JSON.parse(String(b.attrs.rows ?? '[]'))
        if (Array.isArray(parsed)) rows = parsed.filter(Array.isArray).map((r) => r.map((c: unknown) => String(c ?? '')))
      } catch {
        // A malformed table shows nothing rather than breaking the page.
      }
      if (!rows.length) return null
      return (
        <div className="my-3 overflow-auto">
          <table className="border-collapse text-sm">
            <tbody>
              {rows.map((r, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: rows are static
                <tr key={i}>{r.map((c, j) => {
                  const Cell = i === 0 ? 'th' : 'td'
                  // biome-ignore lint/suspicious/noArrayIndexKey: cells are static
                  return <Cell key={j} className="border border-border px-2 py-1 text-left align-top">{c}</Cell>
                })}</tr>
              ))}
            </tbody>
          </table>
        </div>
      )
    }
    case 'linkCard': {
      const href = safeHref(b.attrs.url)
      return (
        <a href={href} target="_blank" rel="noreferrer noopener" className="my-2 block rounded-md border border-border px-3 py-2 hover:bg-accent">
          <span className="block text-sm font-medium">{String(b.attrs.title ?? b.attrs.url ?? '')}</span>
          {b.attrs.description ? <span className="block text-xs text-muted-foreground">{String(b.attrs.description)}</span> : null}
        </a>
      )
    }
    case 'file': return <p className="my-2">📎 <a href={safeSrc(b.attrs.src) || undefined} className="text-link underline">{String(b.attrs.name ?? '')}</a></p>
    default: {
      const text = plain(b)
      return text ? <p className="my-2 leading-7"><Inline delta={b.delta} /></p> : null
    }
  }
}
