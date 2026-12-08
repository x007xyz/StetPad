import type { RefObject } from 'react'
import type { SLASH_ITEMS } from '../editor/schema'
import type { SlashState } from './types'

/** The "/" insert menu. */
export function SlashMenu({
  slash,
  items,
  listRef,
  setSlash,
  onPick,
}: {
  slash: SlashState
  items: typeof SLASH_ITEMS
  listRef: RefObject<HTMLDivElement | null>
  setSlash: (s: SlashState) => void
  onPick: (index: number) => void
}) {
  return (
    <div className="slash" style={{
      left: Math.min(slash.x, window.innerWidth - 296),
      // Open upward when the menu (max 340px) would run past the bottom of the window.
      ...(window.innerHeight - slash.y < 350 && slash.above > window.innerHeight - slash.y ? { bottom: window.innerHeight - slash.above } : { top: slash.y }),
    }} ref={listRef} onMouseDown={(e) => e.preventDefault()} role="listbox">
      {items.map((it, i) => (
        <button key={it.label} role="option" aria-selected={i === slash.index} onMouseEnter={() => setSlash({ ...slash, index: i })} onClick={() => onPick(i)}>
          <span>{it.label}</span>
          <span className="muted small">{it.hint}</span>
        </button>
      ))}
    </div>
  )
}
