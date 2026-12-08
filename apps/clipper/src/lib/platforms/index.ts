/** A site whose "save" action (bookmark, favorite) can clip the post into the library. */
export interface AutoClipPlatform {
  id: string
  label: string
  /** Match patterns the platform's script runs on; asked for as optional host permissions. */
  origins: string[]
  /** The unlisted script that watches the page for saves. */
  script: string
}

export const AUTO_CLIP_PLATFORMS: AutoClipPlatform[] = [
  { id: 'x', label: 'X', origins: ['https://x.com/*', 'https://twitter.com/*'], script: 'x-bookmark.js' },
]

export const autoClipScriptId = (p: AutoClipPlatform) => `stetpad-auto-clip-${p.id}`
