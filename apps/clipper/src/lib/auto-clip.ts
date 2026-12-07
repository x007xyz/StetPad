import { browser } from 'wxt/browser'
import { AUTO_CLIP_PLATFORMS, autoClipScriptId, type AutoClipPlatform } from './platforms'

/** On when the user turned it on and the site permission is still granted. */
export async function autoClipActive(p: AutoClipPlatform, enabled: Record<string, boolean>): Promise<boolean> {
  return !!enabled[p.id] && !!browser.permissions && (await browser.permissions.contains({ origins: p.origins }))
}

/** Registers the page script of each platform that is on, and removes the others. */
export async function syncAutoClipScripts(enabled: Record<string, boolean>): Promise<void> {
  if (!browser.scripting?.registerContentScripts) return
  const registered = new Set((await browser.scripting.getRegisteredContentScripts()).map((s) => s.id))
  for (const p of AUTO_CLIP_PLATFORMS) {
    const id = autoClipScriptId(p)
    const on = await autoClipActive(p, enabled)
    if (on && !registered.has(id)) {
      await browser.scripting.registerContentScripts([{ id, matches: p.origins, js: [p.script], runAt: 'document_idle', persistAcrossSessions: true }])
      // Tabs that were open before it was turned on get the script now.
      const tabs = await browser.tabs.query({ url: p.origins })
      await Promise.all(tabs.map((t) => t.id === undefined ? undefined
        : browser.scripting.executeScript({ target: { tabId: t.id }, files: [`/${p.script}` as never] }).catch(() => undefined)))
    } else if (!on && registered.has(id)) {
      await browser.scripting.unregisterContentScripts({ ids: [id] })
    }
  }
}
