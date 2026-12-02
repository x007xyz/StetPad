import { type KeyboardEvent, type PointerEvent as ReactPointerEvent, useLayoutEffect, useRef, useState } from 'react'
import { clampPanelWidth, MAX_PANEL_WIDTH, MIN_PANEL_WIDTH } from './panelWidth'

const DEFAULT_PANEL_WIDTH = 340

/**
 * The width of the document's side panel: dragged or set from the keyboard, saved in localStorage, and kept
 * within the room the layout leaves next to the page. Measures nothing while the layout is narrow.
 */
export function usePanelResize(narrow: boolean, missing: boolean) {
  const layoutRef = useRef<HTMLDivElement>(null)
  const editorAreaRef = useRef<HTMLDivElement>(null)
  const pageRef = useRef<HTMLElement>(null)
  const [available, setAvailable] = useState(Infinity)
  const availableWidth = (): number => {
    const layout = layoutRef.current
    const editorArea = editorAreaRef.current
    const page = pageRef.current
    if (!layout || !editorArea || !page) return Infinity
    return layout.clientWidth - (editorArea.clientWidth - page.clientWidth)
  }
  const [panelW, setPanelW] = useState(() => {
    try { return clampPanelWidth(Number(localStorage.getItem('aiw.panelW')), Infinity) } catch { return DEFAULT_PANEL_WIDTH }
  })
  const displayedPanelW = clampPanelWidth(panelW, available)
  useLayoutEffect(() => {
    if (narrow || !layoutRef.current || !pageRef.current) return
    const update = (): void => setAvailable(availableWidth())
    const observer = new ResizeObserver(update)
    observer.observe(layoutRef.current)
    observer.observe(pageRef.current)
    update()
    return () => observer.disconnect()
  }, [narrow, missing])
  const commitPanelWidth = (width: number): void => {
    setPanelW(width)
    try { localStorage.setItem('aiw.panelW', String(width)) } catch { /* ignore */ }
  }
  const resizeFromKeyboard = (e: KeyboardEvent<HTMLDivElement>): void => {
    let width: number
    switch (e.key) {
      case 'ArrowLeft': width = displayedPanelW + 16; break
      case 'ArrowRight': width = displayedPanelW - 16; break
      case 'Home': width = MIN_PANEL_WIDTH; break
      case 'End': width = MAX_PANEL_WIDTH; break
      default: return
    }
    e.preventDefault()
    const next = clampPanelWidth(width, availableWidth())
    if (next !== displayedPanelW) commitPanelWidth(next)
  }
  const startResize = (e: ReactPointerEvent<HTMLDivElement>): void => {
    e.preventDefault()
    const startX = e.clientX
    const startW = displayedPanelW
    let w = startW
    const move = (ev: PointerEvent): void => {
      w = clampPanelWidth(startW + (startX - ev.clientX), availableWidth())
      setPanelW(w)
    }
    const up = (): void => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      document.body.style.userSelect = ''
      commitPanelWidth(clampPanelWidth(w, availableWidth()))
    }
    document.body.style.userSelect = 'none'
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }
  const resetPanelWidth = (): void => {
    setPanelW(DEFAULT_PANEL_WIDTH)
    try { localStorage.removeItem('aiw.panelW') } catch { /* ignore */ }
  }
  return { layoutRef, editorAreaRef, pageRef, available, displayedPanelW, resizeFromKeyboard, startResize, resetPanelWidth }
}
