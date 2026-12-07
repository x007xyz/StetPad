import { collectImageUrls } from '@stetpad/clip'
import { browser } from 'wxt/browser'
import { ApiError, exchangePair, isUnauthorized, patchClip, processClip, resolveProfile, saveClip } from '../src/lib/api'
import { syncAutoClipScripts } from '../src/lib/auto-clip'
import { clipOverflowNotice } from '../src/lib/i18n'
import { localizeBlockImages } from '../src/lib/images'
import { extractActiveTab } from '../src/lib/inject'
import { getPendingPair, getPrefs, getProfiles, removeProfile, savePrefs, saveProfile, setPendingPair } from '../src/lib/storage'
import type {
  AutoClipPost, AutoClipResult, ClipperProfile, ClipSource, LibraryClip, PreparedClip, ProcessOptions, SaveClipRequest, SaveClipResult,
} from '../src/lib/types'

const MENU_SELECTION = 'stetpad-clip-selection'
const MENU_PAGE = 'stetpad-clip-page'

let badgeTimer: ReturnType<typeof setTimeout> | undefined

function flashBadge(text: string, color: string, notice?: string): void {
  clearTimeout(badgeTimer)
  void browser.action.setBadgeText({ text })
  void browser.action.setBadgeBackgroundColor({ color })
  void browser.action.setTitle({ title: notice ?? browser.runtime.getManifest().name })
  if (notice) return
  badgeTimer = setTimeout(() => {
    void browser.action.setBadgeText({ text: '' })
  }, 3500)
}

async function profile(): Promise<ClipperProfile> {
  const raw = (await getProfiles()).local
  if (!raw) throw new Error('尚未连接到 Stetpad，请先在插件中完成配对')
  return resolveProfile(raw)
}

/** A revoked token is useless: forget it so the popup asks to pair again. */
async function forgetIfUnauthorized(err: unknown): Promise<void> {
  if (isUnauthorized(err)) await removeProfile('local')
}

/** Copies the page's images into Stetpad, then runs the AI processing the user asked for. AI failures keep the original. */
async function prepareClip(source: ClipSource, opts: ProcessOptions): Promise<PreparedClip> {
  const p = await profile()
  let blocks = source.blocks
  let uploadedImages = 0
  let skippedImages = 0
  if (source.localizeImages && collectImageUrls(blocks).length > 0) {
    const loc = await localizeBlockImages(blocks, { tabId: source.tabId, profile: p })
    ;({ blocks, uploadedImages, skippedImages } = loc)
  }
  const prepared: PreparedClip = { title: source.title, blocks, processing: 'original', uploadedImages, skippedImages }
  if (opts.body === 'original' && !opts.summary) return prepared
  try {
    const out = await processClip(p, { ...opts, title: source.title, blocks })
    return {
      ...prepared,
      title: out.title || source.title,
      // An introduction alone leaves the body as clipped, so long pages are not cut to the AI's block cap.
      blocks: opts.body !== 'original' && out.blocks.length ? out.blocks : blocks,
      summary: out.summary,
      processing: opts.body === 'translate' ? `translate:${opts.lang ?? ''}` : opts.body,
    }
  } catch (err) {
    if (isUnauthorized(err)) throw err
    return { ...prepared, aiError: err instanceof Error ? err.message : String(err) }
  }
}

async function storeClip(req: SaveClipRequest): Promise<SaveClipResult> {
  const p = await profile()
  const { source, prepared } = req
  try {
    const saved = await saveClip(p, {
      url: source.url,
      title: prepared.title,
      siteName: source.siteName,
      author: source.author,
      publishedAt: source.publishedAt,
      blocks: prepared.blocks,
      summary: prepared.summary,
      processing: prepared.processing,
      topicId: req.topicId || undefined,
      type: req.type,
      ...(req.replace ? { replace: req.replace } : {}),
    })
    // An overwrite keeps the note already written in Stetpad, and its type unless one was chosen.
    const patch: { note?: string; type?: string } = {}
    if (req.note.trim() && !(saved.replaced && saved.clip.note)) patch.note = req.note.trim()
    if (saved.replaced && req.type && req.type !== saved.clip.type) patch.type = req.type
    if (Object.keys(patch).length) await patchClip(p, saved.clip.id, patch)
    return { ok: true, ...saved, baseUrl: p.baseUrl }
  } catch (err) {
    if (err instanceof ApiError && err.status === 409) {
      const dup = (err.body as { clip?: LibraryClip } | undefined)?.clip
      if (dup) return { ok: false, duplicate: dup }
    }
    throw err
  }
}

/** Saves with the last-used topic; if that topic was deleted, saves without one and forgets it. */
async function storeInLastTopic(save: SaveClipRequest): Promise<SaveClipResult> {
  return storeClip(save).catch(async (err) => {
    if (!(err instanceof ApiError && err.status === 404 && save.topicId)) throw err
    await savePrefs({ topicId: '' })
    return storeClip({ ...save, topicId: undefined })
  })
}

/** A post the user just saved on a platform (e.g. bookmarked on X): its original text goes into the library. */
async function autoClip(platform: string, post: AutoClipPost, tabId: number | undefined): Promise<AutoClipResult> {
  const prefs = await getPrefs()
  if (!prefs.autoClip[platform]) return { status: 'disabled' }
  if (!(await getProfiles()).local) return { status: 'unpaired' }
  const source: ClipSource = {
    tabId: tabId ?? -1, title: post.title, url: post.url, author: post.author, siteName: post.siteName,
    publishedAt: post.publishedAt, blocks: post.blocks, localizeImages: prefs.localizeImages && tabId !== undefined,
  }
  const prepared = await prepareClip(source, { body: 'original', summary: false })
  const result = await storeInLastTopic({ source, prepared, topicId: prefs.topicId || undefined, type: 'post', note: '' })
  if (!result.ok) return { status: 'duplicate' }
  flashBadge('✓', '#2b8a3e')
  return { status: 'saved', omittedBlockCount: result.omittedBlockCount }
}

async function syncAutoClip(): Promise<void> {
  await syncAutoClipScripts((await getPrefs()).autoClip).catch((err) => console.error('auto-clip registration failed', err))
}

let pollingActive = false
async function pollPendingPair(): Promise<void> {
  if (pollingActive) return
  pollingActive = true
  try {
    for (let i = 0; i < 90; i++) {
      const pending = await getPendingPair()
      if (!pending) return
      try {
        const res = await exchangePair(pending.baseUrl, pending.code, pending.verifier)
        if (res.status === 'approved') {
          await saveProfile({
            id: 'local',
            mode: 'local',
            baseUrl: pending.baseUrl,
            token: res.token,
            email: res.user.email,
          })
          await savePrefs({ activeProfile: 'local' })
          await setPendingPair(null)
          flashBadge('✓', '#2b8a3e')
          return
        }
      } catch {
        // Ignore transient errors while waiting for user approval; 404/403 after expiry will clear on next tick.
      }
      await new Promise((r) => setTimeout(r, 1300))
    }
  } finally {
    pollingActive = false
  }
}

function registerContextMenus(): void {
  if (!browser.contextMenus) return
  void browser.contextMenus.removeAll().then(() => {
    browser.contextMenus.create({
      id: MENU_SELECTION,
      title: '剪藏选中内容到 Stetpad 资料库',
      contexts: ['selection'],
    })
    browser.contextMenus.create({
      id: MENU_PAGE,
      title: '剪藏当前网页到 Stetpad 资料库',
      contexts: ['page'],
    })
  })
}

/** Wraps a handler so the popup gets `{ ok, result }` or `{ ok: false, error, unauthorized }`. */
function reply<T>(run: () => Promise<T>) {
  return run()
    .then((result) => ({ ok: true as const, result }))
    .catch(async (err) => {
      await forgetIfUnauthorized(err)
      return { ok: false as const, error: err instanceof Error ? err.message : String(err), unauthorized: isUnauthorized(err) }
    })
}

export default defineBackground(() => {
  browser.runtime.onInstalled.addListener(() => {
    registerContextMenus()
  })
  void syncAutoClip()
  // Site access can be granted or taken back outside the popup (browser settings).
  browser.permissions?.onAdded?.addListener(() => void syncAutoClip())
  browser.permissions?.onRemoved?.addListener(() => void syncAutoClip())

  if (browser.contextMenus) {
    browser.contextMenus.onClicked.addListener((info, tab) => {
      if ((info.menuItemId !== MENU_SELECTION && info.menuItemId !== MENU_PAGE) || !tab?.id) return
      const tabId = tab.id
      void (async () => {
        try {
          if (!(await getProfiles()).local) {
            flashBadge('!', '#D63F2A', '尚未连接到 Stetpad，请先在插件中完成配对')
            return
          }
          const prefs = await getPrefs()
          const page = await extractActiveTab(tabId)
          const useSelection = info.menuItemId === MENU_SELECTION && page.hasSelection
          const blocks = useSelection ? page.selectionBlocks : page.articleBlocks
          if (blocks.length === 0) {
            flashBadge('!', '#D63F2A')
            return
          }
          const source: ClipSource = {
            tabId, title: page.title, url: page.url, author: page.author, siteName: page.siteName,
            publishedAt: page.publishedAt, blocks, localizeImages: prefs.localizeImages,
          }
          // The menu saves the original page; AI processing and overwrites need the popup.
          const prepared = await prepareClip(source, { body: 'original', summary: false })
          const result = await storeInLastTopic({ source, prepared, topicId: prefs.topicId || undefined, note: '' })
          if (!result.ok) flashBadge('!', '#a15c00', `资料库里已有这个网页：${result.duplicate.title}。要覆盖请从插件弹窗剪藏。`)
          else if (result.omittedBlockCount) flashBadge('!', '#a15c00', clipOverflowNotice(result.omittedBlockCount))
          else flashBadge('✓', '#2b8a3e')
        } catch (err) {
          console.error('context menu clip failed', err)
          await forgetIfUnauthorized(err)
          flashBadge('!', '#D63F2A', isUnauthorized(err) ? (err as Error).message : undefined)
        }
      })()
    })
  }

  browser.runtime.onMessage.addListener((msg: unknown, sender?: { tab?: { id?: number } }) => {
    if (!msg || typeof msg !== 'object') return undefined
    const m = msg as {
      type?: string; source?: ClipSource; options?: ProcessOptions; save?: SaveClipRequest; platform?: string; post?: AutoClipPost
    }
    if (m.type === 'stetpad:auto-clip' && m.platform && m.post) {
      const { platform, post } = m
      return reply(() => autoClip(platform, post, sender?.tab?.id))
    }
    if (m.type === 'stetpad:auto-clip-sync') return syncAutoClip().then(() => ({ ok: true }))
    if (m.type === 'stetpad:prepare' && m.source && m.options) {
      const { source, options } = m
      return reply(() => prepareClip(source, options))
    }
    if (m.type === 'stetpad:save' && m.save) {
      const save = m.save
      return reply(async () => {
        const result = await storeClip(save)
        if (result.ok) flashBadge('✓', '#2b8a3e')
        return result
      })
    }
    if (m.type === 'stetpad:poll-pair') {
      void pollPendingPair()
      return Promise.resolve({ ok: true })
    }
    return undefined
  })
})
