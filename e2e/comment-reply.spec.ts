import { expect, test } from '@playwright/test'

test('sends comment replies by click or Enter without submitting mention autocomplete', async ({ page, request }) => {
  const response = await request.post('/api/import/create', {
    headers: { Authorization: 'Bearer dev' },
    data: { title: 'Comment replies', blocks: [{ type: 'paragraph', attrs: {}, delta: [{ insert: 'Review this sentence.' }] }] },
  })
  await expect(response).toBeOK()
  const { id } = await response.json()
  await page.route(`**/api/docs/${id}/comments/*/notify`, (route) => route.fulfill({ json: { ai: false } }))
  await page.goto(`/?token=dev#/d/${id}`)

  const editor = page.locator('.ProseMirror')
  await expect(editor).toHaveText('Review this sentence.')
  await editor.click()
  await editor.press('Home')
  await editor.press('Shift+End')
  const bubble = page.locator('.bubble')
  await bubble.getByRole('button', { name: '评论', exact: true }).click()
  const comment = bubble.getByRole('combobox', { name: '评论', exact: true })
  await comment.fill('Please review.')
  await comment.press('Enter')

  const thread = page.locator('.comments > ul > li')
  const reply = thread.getByRole('combobox', { name: '回复' })
  const send = thread.getByRole('button', { name: '发送', exact: true })
  const replies = thread.locator('.reply .answer')
  await expect(send).toBeDisabled()
  await reply.fill('   ')
  await expect(send).toBeDisabled()
  await reply.press('Enter')
  await expect(replies).toHaveCount(0)

  await reply.fill(' Looks good. ')
  await send.click()
  await expect(replies).toHaveText(['Looks good.'])
  await expect(reply).toBeEmpty()
  await expect(send).toBeDisabled()

  await reply.fill('Could @a')
  const option = thread.getByRole('option', { name: /AI 助手/ })
  await expect(option).toBeVisible()
  await reply.press('Enter')
  await expect(reply).toHaveValue('Could @AI ')
  await expect(option).toBeHidden()
  await expect(replies).toHaveCount(1)
  await page.keyboard.insertText('check this?')
  await reply.press('Enter')
  await expect(replies).toHaveText(['Looks good.', 'Could @AI check this?'])
  await expect(replies.last().locator('.mention-ai')).toHaveText('@AI')
  await expect(reply).toBeEmpty()
})
