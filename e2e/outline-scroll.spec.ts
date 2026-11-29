import { expect, test } from '@playwright/test'

test('the pinned outline tracks the active heading when scrolling down and back up', async ({ page, request }) => {
  const doc = await request.post('/api/import/create', {
    headers: { Authorization: 'Bearer dev' },
    data: {
      title: 'Scrollable outline',
      blocks: Array.from({ length: 40 }, (_, i) => ({
        type: 'heading',
        attrs: { level: 2 },
        delta: [{ insert: i === 1 ? ' ' : `Section ${i + 1}` }],
      })),
    },
  })
  await expect(doc).toBeOK()
  await page.setViewportSize({ width: 1440, height: 768 })
  await page.addInitScript(() => localStorage.setItem('aiw.tocPinned', '1'))
  await page.goto(`/?token=dev#/d/${(await doc.json()).id}`)

  const outline = page.getByRole('navigation', { name: '目录' })
  const active = outline.locator('[aria-current="location"]')
  await expect(outline.getByRole('button')).toHaveCount(39)
  await expect(active).toHaveText('Section 1')

  for (const label of ['Section 20', 'Section 10', 'Section 1']) {
    await page.getByRole('heading', { name: label, exact: true }).evaluate((el) => {
      const scroller = el.closest('main')!
      scroller.scrollTop += el.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 55
    })
    await expect(active).toHaveText(label)
  }
})
