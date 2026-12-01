import { expect, test, type Page } from '@playwright/test'

const headers = { Authorization: 'Bearer dev' }
const editor = (page: Page) => page.locator('[contenteditable="true"]').first()

async function countCachedUpdates(page: Page, docId: string): Promise<number> {
  return page.evaluate(
    (name) =>
      new Promise<number>((resolve) => {
        const req = indexedDB.open(name)
        req.onerror = () => resolve(0)
        req.onsuccess = () => {
          const db = req.result
          if (!db.objectStoreNames.contains('updates')) {
            db.close()
            return resolve(0)
          }
          const tx = db.transaction('updates', 'readonly')
          const count = tx.objectStore('updates').count()
          count.onsuccess = () => {
            const n = count.result
            db.close()
            resolve(n)
          }
          count.onerror = () => {
            db.close()
            resolve(0)
          }
        }
      }),
    `aiw-${docId}`,
  )
}

async function waitForCachedUpdates(page: Page, docId: string, minExclusive = 0) {
  await expect
    .poll(() => countCachedUpdates(page, docId), { timeout: 10_000 })
    .toBeGreaterThan(minExclusive)
}

async function createDocWithMarkdown(
  request: Parameters<Parameters<typeof test>[1]>[0]['request'],
  title: string,
  markdown: string,
  folderId?: string,
): Promise<string> {
  const preview = await request.post('/api/import/preview', {
    headers,
    multipart: {
      file: {
        name: `${title}.md`,
        mimeType: 'text/markdown',
        buffer: Buffer.from(markdown, 'utf8'),
      },
    },
  })
  expect(preview.ok()).toBeTruthy()
  const { blocks } = (await preview.json()) as { blocks: unknown[] }
  const created = await request.post('/api/import/create', {
    headers,
    data: { title, blocks, ...(folderId ? { folderId } : {}) },
  })
  expect(created.ok()).toBeTruthy()
  const { id } = (await created.json()) as { id: string }
  return id
}

test('opens a cached document while the collab socket is down and syncs offline edits on reconnect', async ({ page, request }) => {
  const docId = await createDocWithMarkdown(
    request,
    'Cached offline doc',
    'Cached body survives a collab outage.',
  )

  let collabBlocked = false
  await page.routeWebSocket(/\/collab/, (ws) => {
    if (collabBlocked) {
      ws.close({ code: 1011, reason: 'collab down' })
      return
    }
    ws.connectToServer()
  })

  await page.goto(`/?token=dev#/d/${docId}`)
  await expect(editor(page)).toContainText('Cached body survives a collab outage.')
  await expect(page.locator('.sync')).toContainText('已同步')
  await waitForCachedUpdates(page, docId)

  collabBlocked = true

  await page.reload()
  await expect(page.getByRole('textbox', { name: '文档标题', exact: true })).toHaveValue('Cached offline doc')
  await expect(editor(page)).toBeVisible({ timeout: 5_000 })
  await expect(editor(page)).toContainText('Cached body survives a collab outage.')
  await expect(page.getByText('正在打开文档…')).toHaveCount(0)
  await expect(page.locator('.sync')).not.toContainText('已同步')

  const beforeEditUpdates = await countCachedUpdates(page, docId)
  await editor(page).click()
  await page.keyboard.press('End')
  await page.keyboard.insertText(' Edited offline.')
  await expect(editor(page)).toContainText('Cached body survives a collab outage. Edited offline.')
  await waitForCachedUpdates(page, docId, beforeEditUpdates)

  await page.reload()
  await expect(editor(page)).toBeVisible({ timeout: 5_000 })
  await expect(editor(page)).toContainText('Cached body survives a collab outage. Edited offline.')

  collabBlocked = false
  await expect(page.locator('.sync')).toContainText('已同步', { timeout: 15_000 })

  await expect
    .poll(async () => {
      const res = await request.get(`/api/docs/${docId}/export?format=md`, { headers })
      return res.text()
    }, { timeout: 10_000 })
    .toContain('Edited offline.')
})

test('does not open an uncached document empty while the collab socket is down', async ({ page, request }) => {
  const docId = await createDocWithMarkdown(
    request,
    'Uncached server doc',
    'Server-only content never cached locally.',
  )

  let collabBlocked = true
  await page.routeWebSocket(/\/collab/, (ws) => {
    if (collabBlocked) {
      ws.close({ code: 1011, reason: 'collab down' })
      return
    }
    ws.connectToServer()
  })

  await page.goto(`/?token=dev#/d/${docId}`)
  await expect(page.getByRole('textbox', { name: '文档标题', exact: true })).toHaveValue('Uncached server doc')
  await expect(page.getByText('正在打开文档…')).toBeVisible()
  await page.waitForTimeout(800)
  await expect(editor(page)).toHaveCount(0)

  // Reloading a second time must still stay on loading even though y-indexeddb wrote an empty initial state.
  await page.reload()
  await expect(page.getByText('正在打开文档…')).toBeVisible()
  await page.waitForTimeout(800)
  await expect(editor(page)).toHaveCount(0)

  collabBlocked = false
  await expect(editor(page)).toContainText('Server-only content never cached locally.', { timeout: 15_000 })
})

test('opens cached documents and keeps uncached documents loading in folder view while collab is down', async ({ page, request }) => {
  const folderRes = await request.post('/api/folders', { headers, data: { name: 'Offline cache folder' } })
  expect(folderRes.ok()).toBeTruthy()
  const { id: folderId } = (await folderRes.json()) as { id: string }

  try {
    const cachedId = await createDocWithMarkdown(request, 'Folder cached doc', 'Folder cached text.', folderId)
    const uncachedId = await createDocWithMarkdown(request, 'Folder uncached doc', 'Folder uncached text.', folderId)

    let collabBlocked = false
    await page.routeWebSocket(/\/collab/, (ws) => {
      if (collabBlocked) {
        ws.close({ code: 1011, reason: 'collab down' })
        return
      }
      ws.connectToServer()
    })

    // Populate IndexedDB only for cachedId.
    await page.goto(`/?token=dev#/d/${cachedId}`)
    await expect(editor(page)).toContainText('Folder cached text.')
    await waitForCachedUpdates(page, cachedId)

    collabBlocked = true

    await page.goto(`/?token=dev#/f/${folderId}`)
    const cachedSection = page.locator(`section[data-doc-id="${cachedId}"]`)
    const uncachedSection = page.locator(`section[data-doc-id="${uncachedId}"]`)

    await expect(cachedSection.locator('[contenteditable="true"]')).toContainText('Folder cached text.', { timeout: 5_000 })
    await expect(uncachedSection.getByText('正在打开文档…')).toBeVisible()
    await page.waitForTimeout(800)
    await expect(uncachedSection.locator('[contenteditable="true"]')).toHaveCount(0)

    collabBlocked = false
    await expect(uncachedSection.locator('[contenteditable="true"]')).toContainText('Folder uncached text.', { timeout: 15_000 })
  } finally {
    await request.delete(`/api/folders/${folderId}`, { headers })
  }
})
