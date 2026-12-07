import { parseHTML } from 'linkedom'
import { describe, expect, it } from 'vitest'
import { bookmarkedArticle, extractXPost } from '../src/lib/platforms/x'

const userName = (name: string, handle: string, status?: string) =>
  `<div data-testid="User-Name"><a href="/${handle}"><span>${name}</span></a><a href="/${handle}"><span>@${handle}</span></a>`
  + (status ? `<span>·</span><a href="/${handle}/status/${status}"><time datetime="2026-12-01T08:00:00.000Z">Dec 1</time></a>` : '') + '</div>'

function article(inner: string) {
  const { document } = parseHTML(`<!doctype html><html><body><article data-testid="tweet">${inner}</article></body></html>`)
  return { document, article: document.querySelector('article')! }
}

describe('X bookmark auto-clip', () => {
  it('reads author, time, text, links and full-size images of a post', () => {
    const { article: a } = article(
      userName('Ada', 'ada', '123')
      + '<div data-testid="tweetText"><span>Hello </span><img alt="👋" src="https://abs-0.twimg.com/emoji/v2/svg/1f44b.svg">'
      + '<span>\n\nSee </span><a href="/hashtag/stetpad">#stetpad</a><span> and </span>'
      + '<a href="https://t.co/abc"><span style="display:none">https://</span>example.com/docs<span style="display:none">/guide</span>…</a></div>'
      + '<div data-testid="tweetPhoto"><img src="https://pbs.twimg.com/media/AAA?format=jpg&amp;name=small"></div>'
      + '<div role="group"><button data-testid="bookmark"><svg></svg></button></div>',
    )
    const post = extractXPost(a)!
    expect(post).toMatchObject({
      url: 'https://x.com/ada/status/123', siteName: 'X', author: 'Ada @ada', publishedAt: '2026-12-01T08:00:00.000Z',
      title: 'Ada：Hello 👋 See #stetpad and https://example.com/docs/guide',
    })
    expect(post.blocks).toEqual([
      { type: 'paragraph', attrs: {}, delta: [{ insert: 'Hello 👋' }] },
      { type: 'paragraph', attrs: {}, delta: [
        { insert: 'See ' },
        { insert: '#stetpad', attributes: { link: { href: 'https://x.com/hashtag/stetpad' } } },
        { insert: ' and ' },
        { insert: 'https://example.com/docs/guide', attributes: { link: { href: 'https://example.com/docs/guide' } } },
      ] },
      { type: 'image', attrs: { src: 'https://pbs.twimg.com/media/AAA?format=jpg&name=large', alt: '', caption: '' }, delta: [] },
    ])
  })

  it('keeps the quoted post apart and links to the full text of a truncated one', () => {
    const { article: a } = article(
      userName('Ada', 'ada', '123')
      + '<div data-testid="tweetText"><span>My take</span></div>'
      + '<button data-testid="tweet-text-show-more-link">Show more</button>'
      + `<div role="link">${userName('Bob', 'bob')}<div data-testid="tweetText"><span>Original</span></div>`
      + '<div data-testid="tweetPhoto"><img src="https://pbs.twimg.com/media/BBB?format=png&amp;name=small"></div></div>',
    )
    const post = extractXPost(a)!
    expect(post.url).toBe('https://x.com/ada/status/123')
    expect(post.author).toBe('Ada @ada')
    expect(post.blocks.map((b) => [b.type, b.delta.map((d) => d.insert).join('') || b.attrs.src])).toEqual([
      ['paragraph', 'My take'],
      ['paragraph', '在 X 上查看全文'],
      ['quote', '引用 Bob @bob'],
      ['quote', 'Original'],
      ['image', 'https://pbs.twimg.com/media/BBB?format=png&name=large'],
    ])
  })

  it('needs a permalink, and only reacts to the bookmark button', () => {
    expect(extractXPost(article(userName('Ada', 'ada') + '<div data-testid="tweetText">x</div>').article)).toBeNull()
    const { document } = article(userName('Ada', 'ada', '1') + '<button data-testid="bookmark"><svg><path></path></svg></button><button data-testid="like"></button>')
    expect(bookmarkedArticle(document.querySelector('path'))).toBe(document.querySelector('article'))
    expect(bookmarkedArticle(document.querySelector('[data-testid="like"]'))).toBeNull()
  })

  it('tells a handle-like display name from the handle', () => {
    expect(extractXPost(article(userName('@example', 'ada', '1')).article)!.author).toBe('@example @ada')
  })

  it('titles a post without text after its author', () => {
    const { article: a } = article(userName('Ada', 'ada', '9') + '<div data-testid="tweetPhoto"><img src="https://pbs.twimg.com/media/C?name=small"></div>')
    expect(extractXPost(a)!.title).toBe('Ada 的帖子')
  })
})
