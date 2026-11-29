export const MIN_PANEL_WIDTH = 300
export const MAX_PANEL_WIDTH = 760

export function clampPanelWidth(width: number, available: number): number {
  const preferred = Number.isFinite(width) && width > 0 ? width : 340
  return Math.max(0, Math.min(MAX_PANEL_WIDTH, Math.max(MIN_PANEL_WIDTH, preferred), available - 360))
}
