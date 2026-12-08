import { safeHref, safeImageSrc, type Block, type InlineDelta } from '@stetpad/clip'
import type { AutoClipPost } from '../types'

const TWEET = 'article[data-testid="tweet"]'

/** The post whose bookmark button `target` is, or null for any other click. */
export function bookmarkedArticle(target: EventTarget | null): Element | null {
  const el = target as Element | null
  if (!el || typeof el.closest !== 'function') return null
  const button = el.closest('[data-testid="bookmark"]')
  return button ? button.closest(TWEET) : null
}

/** Resolves once X shows the post as bookmarked, or false if it doesn't (signed out, request failed). */
export function waitForBookmarked(article: Element, timeoutMs = 4000): Promise<boolean> {
  return new Promise((resolve) => {
    const started = Date.now()
    const tick = () => {
      if (article.querySelector('[data-testid="removeBookmark"]')) return resolve(true)
      if (Date.now() - started > timeoutMs) return resolve(false)
      setTimeout(tick, 150)
    }
    tick()
  })
}

/** The quoted post inside `article`, if any: X renders it as a clickable card with its own author line. */
function quotedCard(article: Element): Element | null {
  return Array.from(article.querySelectorAll('[role="link"]')).find((el) => el.querySelector('[data-testid="User-Name"]')) ?? null
}

function outside(scope: Element | null) {
  return (el: Element) => !scope || !scope.contains(el)
}

function authorOf(root: Element, skip: (el: Element) => boolean): { name: string; handle: string } {
  const line = Array.from(root.querySelectorAll('[data-testid="User-Name"]')).find(skip)
  if (!line) return { name: '', handle: '' }
  const texts = Array.from(line.querySelectorAll('span'))
    .map((s) => (s.textContent ?? '').trim())
    .filter(Boolean)
  // The handle follows the display name, which may itself look like a handle.
  const handle = texts.findLast((t) => /^@\w+$/.test(t)) ?? ''
  const name = texts.find((t) => t !== handle && t !== '·') ?? ''
  return { name, handle }
}

function pushRun(out: InlineDelta[], text: string, href?: string): void {
  if (!text) return
  const last = out[out.length - 1]
  const lastHref = (last?.attributes?.link as { href?: string } | undefined)?.href
  if (last && lastHref === href) last.insert += text
  else out.push(href ? { insert: text, attributes: { link: { href } } } : { insert: text })
}

/** The text of a post as inline runs; emoji images become their characters and t.co links their full URL. */
function textRuns(root: Element, base: string): InlineDelta[] {
  const out: InlineDelta[] = []
  const walk = (node: Node, href?: string) => {
    for (const child of Array.from(node.childNodes)) {
      if (child.nodeType === 3) {
        pushRun(out, child.textContent ?? '', href)
        continue
      }
      if (child.nodeType !== 1) continue
      const el = child as Element
      const tag = el.tagName.toLowerCase()
      if (tag === 'img') pushRun(out, el.getAttribute('alt') ?? '', href)
      else if (tag === 'br') pushRun(out, '\n', href)
      else if (tag === 'a') {
        const link = safeHref(el.getAttribute('href'), base) ?? undefined
        const label = (el.textContent ?? '').replace(/…$/, '')
        // X hides the rest of a shortened link's URL in the label.
        if (link && new URL(link).hostname === 't.co' && /^https?:\/\/\S+$/.test(label)) pushRun(out, label, safeHref(label) ?? link)
        else walk(el, link ?? href)
      } else walk(el, href)
    }
  }
  walk(root)
  return out
}

/** Splits runs into one paragraph per line, dropping blank lines. */
function paragraphs(runs: InlineDelta[], type = 'paragraph'): Block[] {
  const blocks: Block[] = []
  let cur: InlineDelta[] = []
  const flush = () => {
    if (cur.some((r) => r.insert.trim())) blocks.push({ type, attrs: {}, delta: cur })
    cur = []
  }
  for (const run of runs) {
    const lines = run.insert.split('\n')
    lines.forEach((line, i) => {
      if (i > 0) flush()
      if (line) cur.push({ ...run, insert: line })
    })
  }
  flush()
  return blocks
}

function plainText(runs: InlineDelta[]): string {
  return runs.map((r) => r.insert).join('').replace(/\s+/g, ' ').trim()
}

function largeImage(src: string): string {
  try {
    const u = new URL(src)
    if (u.hostname === 'pbs.twimg.com' && u.searchParams.has('name')) u.searchParams.set('name', 'large')
    return u.toString()
  } catch {
    return src
  }
}

function mediaBlocks(root: Element, skip: (el: Element) => boolean, base: string): Block[] {
  const blocks: Block[] = []
  for (const img of Array.from(root.querySelectorAll('[data-testid="tweetPhoto"] img')).filter(skip)) {
    const src = safeImageSrc(img.getAttribute('src'), base)
    if (src) blocks.push({ type: 'image', attrs: { src: largeImage(src), alt: img.getAttribute('alt') ?? '', caption: '' }, delta: [] })
  }
  for (const video of Array.from(root.querySelectorAll('video[poster]')).filter(skip)) {
    const src = safeImageSrc(video.getAttribute('poster'), base)
    if (src) blocks.push({ type: 'image', attrs: { src, alt: '', caption: '视频' }, delta: [] })
  }
  return blocks
}

function textOf(root: Element, skip: (el: Element) => boolean): Element | undefined {
  return Array.from(root.querySelectorAll('[data-testid="tweetText"]')).find(skip)
}

/** Reads one post from X's page: author, time, text, images and the post it quotes. */
export function extractXPost(article: Element, base = 'https://x.com'): AutoClipPost | null {
  const quoted = quotedCard(article)
  const own = outside(quoted)
  const permalink = Array.from(article.querySelectorAll('a[href*="/status/"]'))
    .filter(own)
    .find((a) => a.querySelector('time'))
  const match = /^\/([^/]+)\/status\/(\d+)/.exec(new URL(permalink?.getAttribute('href') ?? '', base).pathname)
  if (!permalink || !match) return null
  const url = `https://x.com/${match[1]}/status/${match[2]}`
  const { name, handle } = authorOf(article, own)
  const textEl = textOf(article, own)
  const runs = textEl ? textRuns(textEl, base) : []
  const blocks = [...paragraphs(runs), ...mediaBlocks(article, own, base)]

  if (article.querySelector('[data-testid="tweet-text-show-more-link"]')) {
    blocks.push({ type: 'paragraph', attrs: {}, delta: [{ insert: '在 X 上查看全文', attributes: { link: { href: url } } }] })
  }
  if (quoted) {
    const q = authorOf(quoted, () => true)
    const qText = textOf(quoted, () => true)
    blocks.push({ type: 'quote', attrs: {}, delta: [{ insert: `引用 ${[q.name, q.handle].filter(Boolean).join(' ')}`.trim() }] })
    if (qText) blocks.push(...paragraphs(textRuns(qText, base), 'quote'))
    blocks.push(...mediaBlocks(quoted, () => true, base))
  }

  const who = name || handle || match[1]!
  const text = plainText(runs)
  const title = text ? `${who}：${text.length > 60 ? `${text.slice(0, 60)}…` : text}` : `${who} 的帖子`
  const time = Array.from(article.querySelectorAll('time[datetime]')).find(own)?.getAttribute('datetime') ?? undefined
  return {
    url,
    title,
    author: [name, handle].filter(Boolean).join(' ') || undefined,
    siteName: 'X',
    publishedAt: time,
    blocks: blocks.length ? blocks : [{ type: 'paragraph', attrs: {}, delta: [{ insert: url, attributes: { link: { href: url } } }] }],
  }
}
