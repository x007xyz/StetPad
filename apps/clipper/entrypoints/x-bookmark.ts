import { browser } from 'wxt/browser'
import { bookmarkedArticle, extractXPost, waitForBookmarked } from '../src/lib/platforms/x'
import { showToast } from '../src/lib/toast'
import type { AutoClipResult } from '../src/lib/types'

type Reply = { ok: true; result: AutoClipResult } | { ok: false; error: string }

/** Runs on x.com: bookmarking a post clips it into the Stetpad library. */
export default defineUnlistedScript(() => {
  const g = globalThis as { __stetpadXBookmark?: boolean }
  if (g.__stetpadXBookmark) return
  g.__stetpadXBookmark = true

  document.addEventListener('click', (e) => {
    const article = bookmarkedArticle(e.target)
    if (!article) return
    // Read it now: X may re-render the post once it is bookmarked.
    const post = extractXPost(article, location.origin)
    if (!post) return
    void (async () => {
      if (!(await waitForBookmarked(article))) return
      let reply: Reply
      try {
        reply = await browser.runtime.sendMessage({ type: 'stetpad:auto-clip', platform: 'x', post })
      } catch {
        return // The extension was reloaded or removed.
      }
      if (!reply.ok) return showToast(`剪藏到 Stetpad 失败：${reply.error}`, 'error')
      const r = reply.result
      if (r.status === 'saved') showToast(r.omittedBlockCount ? '已剪藏到 Stetpad 资料库（内容过长，有省略）' : '已剪藏到 Stetpad 资料库')
      else if (r.status === 'duplicate') showToast('Stetpad 资料库里已有这条帖子', 'warn')
      else if (r.status === 'unpaired') showToast('还没连接 Stetpad，打开剪藏插件连接后再收藏', 'warn')
    })()
  }, true)
})
