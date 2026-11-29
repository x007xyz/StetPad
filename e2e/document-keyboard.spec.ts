import { expect, test, type APIRequestContext, type Page } from '@playwright/test'

async function openDocument(page: Page, request: APIRequestContext, lang: 'en' | 'zh' = 'zh', folderId?: string) {
  const response = await request.post('/api/import/create', {
    headers: { Authorization: 'Bearer dev' },
    data: {
      title: 'Keyboard accessibility',
      folderId,
      blocks: [
        { type: 'paragraph', delta: [{ insert: 'Annotated text', attributes: { footnote: { id: 'fn-1', note: 'Reference text' } } }] },
      ],
    },
  })
  await expect(response).toBeOK()
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.addInitScript((locale) => localStorage.setItem('aiw.lang', locale), lang)
  await page.goto(folderId ? `/?token=dev#/f/${folderId}` : `/?token=dev#/d/${(await response.json()).id}`)
  await expect(page.locator('.fn-num')).toBeVisible()
}

test('the inline footnote is reachable by Tab and returns focus when dismissed', async ({ page, request }) => {
  await openDocument(page, request, 'en')
  const marker = page.locator('.fn-num')
  const popover = page.getByRole('dialog', { name: 'Footnote 1' })
  const edit = popover.getByRole('button', { name: 'Edit', exact: true })
  const reference = page.locator('.fn-list').getByRole('button', { name: 'Reference text' })
  await reference.focus()
  await page.keyboard.press('Shift+Tab')
  await expect(marker).toBeFocused()
  await expect(marker).toHaveAccessibleName('Footnote 1')
  await page.keyboard.press('Tab')
  await expect(page.locator('.ProseMirror > p')).not.toHaveAttribute('data-indent', /.+/)
  await expect(reference).toBeFocused()
  await page.keyboard.press('Shift+Tab')
  await expect(marker).toBeFocused()
  await expect(popover).toBeHidden()
  await page.keyboard.press('Enter')
  await expect(edit).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(popover.getByRole('button', { name: 'Delete footnote' })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(popover).toBeHidden()
  await expect(marker).toBeFocused()

  await page.keyboard.press('Space')
  await expect(edit).toBeFocused()
  await page.keyboard.press('Enter')
  const note = popover.getByRole('textbox', { name: 'Footnote text' })
  await expect(note).toBeFocused()
  await note.fill('')
  await expect(popover.getByRole('button', { name: 'Save' })).toBeDisabled()
  await note.fill('Updated reference')
  await page.keyboard.press('Tab')
  await page.keyboard.press('Tab')
  await page.keyboard.press('Enter')
  await expect(popover.getByText('Updated reference')).toBeVisible()
  await expect(edit).toBeFocused()
  await page.keyboard.press('Tab')
  await page.keyboard.press('Enter')
  await expect(popover).toBeHidden()
  await expect(marker).toHaveCount(0)
  await expect(page.locator('.ProseMirror')).toBeFocused()
})

test('markers in the folder editor are visible but not interactive', async ({ page, request }) => {
  const headers = { Authorization: 'Bearer dev' }
  const folder = await request.post('/api/folders', {
    headers,
    data: { name: 'Footnote folder' },
  })
  await expect(folder).toBeOK()
  const { id } = await folder.json()
  try {
    await openDocument(page, request, 'zh', id)
    const marker = page.locator('.fn-num')
    await expect(marker).toHaveText('[1]')
    await expect(marker).not.toHaveAttribute('role', 'button')
    await expect(marker).not.toHaveAttribute('tabindex', '0')
  } finally {
    await expect(await request.delete(`/api/folders/${id}`, { headers })).toBeOK()
  }
})

test('Escape closes a footnote without stealing focus from the AI composer', async ({ page, request }) => {
  await openDocument(page, request)
  await page.getByRole('button', { name: 'AI', exact: true }).last().click()
  const composer = page.getByPlaceholder(/^让 AI 修改这篇文档/)
  await expect(composer).toBeVisible()

  await page.locator('.fn-num').focus()
  await page.keyboard.press('Enter')
  const popover = page.getByRole('dialog', { name: '脚注 1' })
  await expect(popover.getByRole('button', { name: '编辑', exact: true })).toBeFocused()
  await composer.focus()
  await page.keyboard.type('@')
  const mentions = page.getByRole('listbox', { name: '引用评论或段落' })
  await expect(mentions).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(mentions).toBeHidden()
  await expect(popover).toBeHidden()
  await expect(composer).toBeFocused()
})

test('the panel separator resizes with arrows and saves the width', async ({ page, request }) => {
  await openDocument(page, request)
  const panel = page.getByRole('complementary', { name: '面板', exact: true })
  const separator = panel.getByRole('separator')
  await page.getByRole('button', { name: 'AI', exact: true }).last().focus()
  await page.keyboard.press('Tab')
  await expect(separator).toBeFocused()
  await expect(panel).toHaveCSS('width', '340px')
  await page.keyboard.press('ArrowLeft')
  await expect(panel).toHaveCSS('width', '356px')
  await expect(separator).toHaveAttribute('aria-valuenow', '356')
  await page.keyboard.press('ArrowRight')
  await expect(panel).toHaveCSS('width', '340px')
  await page.keyboard.press('Home')
  await expect(panel).toHaveCSS('width', '300px')
  await page.keyboard.press('ArrowRight')
  await expect(separator).toHaveAttribute('aria-valuenow', '300')
  await page.keyboard.press('End')
  const max = await separator.getAttribute('aria-valuemax')
  await expect(panel).toHaveCSS('width', `${max}px`)
  await page.reload()
  await expect(panel).toHaveCSS('width', `${max}px`)
})

test('footnote hover and pin and panel dragging and reset still work', async ({ page, request }) => {
  await openDocument(page, request)
  const marker = page.locator('.fn-num')
  const popover = page.getByRole('dialog', { name: '脚注 1' })
  const panel = page.getByRole('complementary', { name: '面板', exact: true })
  const separator = panel.getByRole('separator')
  await marker.hover()
  await expect(popover).toBeVisible()
  await separator.hover()
  await expect(popover).toBeHidden()
  await marker.click()
  await separator.hover()
  await expect(popover).toBeVisible()
  await page.getByRole('textbox', { name: '文档标题' }).click()
  await expect(popover).toBeHidden()

  const box = (await separator.boundingBox())!
  const x = box.x + box.width / 2
  const y = box.y + box.height / 2
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x - 93, y)
  await page.mouse.up()
  await expect(panel).toHaveCSS('width', '433px')
  await separator.dblclick()
  await expect(panel).toHaveCSS('width', '340px')
})
