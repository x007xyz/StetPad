/** A short notice in the corner of the page, isolated from the page's styles. */
export function showToast(text: string, tone: 'ok' | 'warn' | 'error' = 'ok'): void {
  const host = document.createElement('div')
  host.style.cssText = 'position:fixed;z-index:2147483647;right:20px;bottom:20px;'
  const root = host.attachShadow({ mode: 'closed' })
  const box = document.createElement('div')
  const color = tone === 'ok' ? '#2b8a3e' : tone === 'warn' ? '#a15c00' : '#D63F2A'
  box.style.cssText = `font:13px/1.4 system-ui,sans-serif;color:#fff;background:#1f1f1f;border-left:4px solid ${color};`
    + 'padding:10px 14px;border-radius:8px;box-shadow:0 4px 16px rgba(0,0,0,.25);max-width:320px;'
  box.textContent = text
  root.appendChild(box)
  document.documentElement.appendChild(host)
  setTimeout(() => host.remove(), 3500)
}
