import { expect, test } from '@playwright/test'
import { createRequire } from 'node:module'

const require = createRequire(new URL('../packages/server/package.json', import.meta.url))
const { commentOnBlock, insertBlock, projectBlocks } = require('@stetpad/crdt')
const { HocuspocusProvider } = require('@hocuspocus/provider')
const Y = require('yjs')

test('keeps unsent replies per thread when switching panel tabs', async ({ baseURL, page, request }) => {
  const response = await request.post('/api/docs', {
    headers: { Authorization: 'Bearer dev' },
    data: { title: 'Reply drafts' },
  })
  expect(response.ok()).toBe(true)
  const { id } = await response.json()
  const doc = new Y.Doc()
  const provider = new HocuspocusProvider({ url: baseURL!.replace('http', 'ws') + '/collab', name: id, document: doc, token: 'dev' })

  try {
    await expect.poll(() => projectBlocks(doc, 'physical').length).toBe(1)
    insertBlock(doc, 1, 'reply-fixture', 'The draft has an opening and a conclusion.')
    commentOnBlock(doc, 'reply-fixture', 'opening', 'Reviewer', 'Can we clarify the opening?')
    commentOnBlock(doc, 'reply-fixture', 'conclusion', 'Reviewer', 'Can we shorten the conclusion?')
    await expect.poll(() => provider.hasUnsyncedChanges).toBe(false)

    await page.addInitScript(() => localStorage.setItem('aiw.lang', 'zh'))
    await page.goto(`/?token=dev#/d/${id}`)
    const comments = page.getByRole('button', { name: /^评论(?:\s*\d+)?$/ })
    const changes = page.getByRole('button', { name: '修订', exact: true })
    await comments.click()

    const opening = page.getByRole('listitem').filter({ hasText: 'Can we clarify the opening?' })
    const conclusion = page.getByRole('listitem').filter({ hasText: 'Can we shorten the conclusion?' })
    const openingReply = opening.getByRole('combobox', { name: '回复' })
    const conclusionReply = conclusion.getByRole('combobox', { name: '回复' })
    const openingDraft = 'I will clarify the opening.'
    const conclusionDraft = 'I will shorten the conclusion.'
    await openingReply.fill(openingDraft)
    await conclusionReply.fill(conclusionDraft)

    await changes.click()
    await expect(openingReply).toBeHidden()
    await comments.click()
    await expect(openingReply).toHaveValue(openingDraft)
    await expect(conclusionReply).toHaveValue(conclusionDraft)

    await openingReply.press('Enter')
    await expect(opening.getByText(openingDraft, { exact: true })).toBeVisible()
    await changes.click()
    await comments.click()
    await expect(openingReply).toHaveValue('')
    await expect(conclusionReply).toHaveValue(conclusionDraft)
  } finally {
    provider.destroy()
    doc.destroy()
  }
})
