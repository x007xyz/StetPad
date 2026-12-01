import { expect, test } from '@playwright/test'

test('the app page runs under its Content-Security-Policy without violations', async ({ page, request }) => {
  const response = await request.post('/api/import/create', {
    headers: { Authorization: 'Bearer dev' },
    data: {
      title: 'CSP',
      blocks: [
        { type: 'paragraph', attrs: {}, delta: [{ insert: 'Formula ' }, { insert: 'x^2', attributes: { math: true } }] },
        { type: 'codeBlock', attrs: { language: 'math' }, delta: [{ insert: '\\int_0^1 x\\,dx' }] },
        { type: 'codeBlock', attrs: { language: 'mermaid' }, delta: [{ insert: 'graph TD\n  A --> B' }] },
      ],
    },
  })
  await expect(response).toBeOK()
  const { id } = await response.json()

  await page.addInitScript(() => {
    const seen: string[] = []
    ;(window as unknown as { cspViolations: string[] }).cspViolations = seen
    document.addEventListener('securitypolicyviolation', (e) => seen.push(`${e.effectiveDirective} ${e.blockedURI}`))
  })
  const main = await page.goto(`/?token=dev#/d/${id}`)
  expect(main?.headers()['content-security-policy']).toContain("script-src 'self'")

  await expect(page.locator('.ProseMirror')).toContainText('Formula')
  await expect(page.locator('.ProseMirror .katex').first()).toBeVisible()
  await expect(page.locator('.diagram-preview svg').first()).toBeVisible()
  await page.getByRole('button', { name: '设置' }).first().click()
  await page.keyboard.press('Escape')

  expect(await page.evaluate(() => (window as unknown as { cspViolations: string[] }).cspViolations)).toEqual([])
  // An injected inline script is refused.
  expect(await page.evaluate(() => {
    const s = document.createElement('script')
    s.textContent = 'window.__cspProbe = true'
    document.head.append(s)
    return (window as unknown as { __cspProbe?: boolean }).__cspProbe ?? false
  })).toBe(false)
})
