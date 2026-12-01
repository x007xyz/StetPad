import { expect, test, type Download, type Page } from '@playwright/test'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'

const require = createRequire(new URL('../packages/server/package.json', import.meta.url))
const { strFromU8, unzipSync } = require('fflate')

const headers = { Authorization: 'Bearer dev' }
const unique = (title: string) => `${title} ${Math.random().toString(36).slice(2, 8)}`
const editor = (page: Page) => page.locator('.ProseMirror')
const sidebar = (page: Page) => page.getByRole('complementary', { name: '侧栏' })
const titleInput = (page: Page) => page.getByRole('textbox', { name: '文档标题', exact: true })
const panelButton = (page: Page, name: string) => page.getByRole('group', { name: '侧边面板' }).getByRole('button', { name: new RegExp(`^${name}`) })

async function showPanel(page: Page, name: string) {
  const button = panelButton(page, name)
  if ((await button.getAttribute('aria-pressed')) !== 'true') await button.click()
  await expect(button).toHaveAttribute('aria-pressed', 'true')
}

async function createDoc(page: Page, title: string) {
  await sidebar(page).getByRole('button', { name: '新建文档', exact: true }).first().click()
  await expect(titleInput(page)).toHaveValue('未命名文档')
  await titleInput(page).fill(title)
  await titleInput(page).press('Enter')
  await expect(sidebar(page).getByRole('button', { name: title, exact: true })).toBeVisible()
  await editor(page).click()
}

async function startTracking(page: Page) {
  const button = page.getByRole('button', { name: '修订模式', exact: true })
  await button.click()
  await expect(button).toHaveAttribute('aria-pressed', 'true')
}

async function exportAs(page: Page, item: string): Promise<Download> {
  await page.getByRole('button', { name: '导出', exact: true }).click()
  const download = page.waitForEvent('download')
  await page.getByRole('menuitem', { name: item, exact: true }).click()
  return download
}

const downloadText = async (download: Download) => readFile((await download.path())!, 'utf8')
const downloadZip = async (download: Download) => unzipSync(new Uint8Array(await readFile((await download.path())!)))

async function selectText(page: Page, text: string) {
  await editor(page).evaluate((root, needle) => {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const at = node.textContent!.indexOf(needle)
      if (at < 0) continue
      const range = document.createRange()
      range.setStart(node, at)
      range.setEnd(node, at + needle.length)
      const selection = getSelection()!
      selection.removeAllRanges()
      selection.addRange(range)
      return
    }
    throw new Error(`text not found: ${needle}`)
  }, text)
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('aiw.lang', 'zh'))
})

test('opens a document from the home list, the sidebar and a deep link', async ({ page, browser, request }) => {
  const title = unique('Opening flow')
  const response = await request.post('/api/import/create', {
    headers,
    data: {
      title,
      blocks: [
        { type: 'heading', attrs: { level: 1 }, delta: [{ insert: 'Opening heading' }] },
        { type: 'paragraph', attrs: {}, delta: [{ insert: 'Body text that must load.' }] },
      ],
    },
  })
  await expect(response).toBeOK()
  const { id } = await response.json()

  await page.goto('/?token=dev')
  await expect(page.getByRole('heading', { name: '我的文档' })).toBeVisible()
  await page.getByRole('main').getByRole('button', { name: new RegExp(`^${title}`) }).click()
  await expect(page).toHaveURL(new RegExp(`#/d/${id}$`))
  await expect(titleInput(page)).toHaveValue(title)
  await expect(editor(page).locator('h1')).toHaveText('Opening heading')
  await expect(editor(page).locator('p')).toHaveText('Body text that must load.')

  await page.getByRole('button', { name: 'Stetpad', exact: true }).click()
  await expect(page.getByRole('heading', { name: '我的文档' })).toBeVisible()
  await sidebar(page).getByRole('button', { name: title, exact: true }).click()
  await expect(editor(page).locator('p')).toHaveText('Body text that must load.')

  const fresh = await browser.newPage()
  await fresh.goto(`/?token=dev#/d/${id}`)
  await expect(titleInput(fresh)).toHaveValue(title)
  await expect(editor(fresh).locator('h1')).toHaveText('Opening heading')
  await fresh.close()
})

test('edits headings, marks and lists, undoes a mistake, and keeps the result after reload', async ({ page }) => {
  const title = unique('Editing flow')
  await page.goto('/?token=dev')
  await createDoc(page, title)
  await page.keyboard.type('# Editing heading')
  await page.keyboard.press('Enter')
  await page.keyboard.type('Plain then ')
  await page.keyboard.press('ControlOrMeta+b')
  await page.keyboard.type('bold')
  await page.keyboard.press('ControlOrMeta+b')
  await page.keyboard.type(' words.')
  await page.keyboard.press('Enter')
  await page.keyboard.type('- first item')
  await page.keyboard.press('Enter')
  await page.keyboard.type('second item')

  const check = async () => {
    await expect(editor(page).locator('h1')).toHaveText('Editing heading')
    await expect(editor(page).locator('p strong')).toHaveText('bold')
    await expect(editor(page).locator('p')).toContainText('Plain then bold words.')
    await expect(editor(page).locator('.bullet')).toHaveText(['first item', 'second item'])
  }
  await check()
  await page.reload()
  await expect(titleInput(page)).toHaveValue(title)
  await check()

  await editor(page).locator('.bullet').last().click()
  await page.keyboard.press('End')
  await page.keyboard.type(' typo')
  await expect(editor(page).locator('.bullet').last()).toHaveText('second item typo')
  await page.keyboard.press('ControlOrMeta+z')
  await check()

  const markdown = await downloadText(await exportAs(page, 'Markdown'))
  expect(markdown).toContain('# Editing heading')
  expect(markdown).toContain('Plain then **bold** words.')
  expect(markdown).toMatch(/- first item\n- second item/)
})

test('tracks edits in revision mode and exports the original and revised text', async ({ page }) => {
  const title = unique('Revision flow')
  await page.goto('/?token=dev')
  await createDoc(page, title)
  await page.keyboard.type('Original sentence.')
  await startTracking(page)
  await editor(page).click()
  await page.keyboard.press('ControlOrMeta+End')
  await page.keyboard.type(' Added clause.')

  await showPanel(page, '修订')
  const changes = page.locator('.panel')
  await expect(changes.getByRole('button', { name: '接受这条修订' })).toHaveCount(1)
  await expect(changes).toContainText('Added clause.')

  expect(await downloadText(await exportAs(page, 'Markdown（按原文）'))).not.toContain('Added clause.')
  expect(await downloadText(await exportAs(page, 'Markdown（按修改稿）'))).toContain('Original sentence. Added clause.')

  await page.reload()
  await showPanel(page, '修订')
  await page.getByRole('button', { name: '接受这条修订' }).click()
  await expect(page.getByRole('button', { name: '接受这条修订' })).toHaveCount(0)
  await expect(editor(page)).toHaveText('Original sentence. Added clause.')

  await startTracking(page)
  await editor(page).click()
  await page.keyboard.press('ControlOrMeta+End')
  await page.keyboard.type(' Rejected tail.')
  await expect(page.getByRole('button', { name: '拒绝这条修订' })).toHaveCount(1)
  await page.getByRole('button', { name: '拒绝这条修订' }).click()
  await expect(editor(page)).toHaveText('Original sentence. Added clause.')
  await page.reload()
  await expect(editor(page)).toHaveText('Original sentence. Added clause.')
  expect(await downloadText(await exportAs(page, 'Markdown'))).toContain('Original sentence. Added clause.')
})

test('adds, replies to, resolves, reopens and deletes a comment', async ({ page }) => {
  const title = unique('Comment flow')
  await page.route('**/api/docs/*/comments/*/notify', (route) => route.fulfill({ json: { ai: false } }))
  await page.goto('/?token=dev')
  await createDoc(page, title)
  await page.keyboard.type('Keep this sentence. Question this claim.')
  await selectText(page, 'Question this claim.')
  const bubble = page.locator('.bubble')
  await bubble.getByRole('button', { name: '评论', exact: true }).click()
  await bubble.getByRole('combobox', { name: '评论', exact: true }).fill('Needs a source.')
  await bubble.getByRole('combobox', { name: '评论', exact: true }).press('Enter')

  const thread = page.locator('.comments > ul > li')
  await expect(thread).toHaveCount(1)
  await expect(thread.locator('.quote-of')).toHaveText('Question this claim.')
  await expect(thread.locator('.change-body .answer')).toHaveText('Needs a source.')
  await expect(editor(page).locator('.cm')).toHaveText('Question this claim.')
  await expect(panelButton(page, '评论')).toContainText('1')

  await thread.getByRole('combobox', { name: '回复' }).fill('Added a citation.')
  await thread.getByRole('button', { name: '发送', exact: true }).click()
  await expect(thread.locator('.reply .answer')).toHaveText(['Added a citation.'])

  await page.reload()
  await showPanel(page, '评论')
  await expect(thread.locator('.change-body .answer')).toHaveText('Needs a source.')
  await expect(thread.locator('.reply .answer')).toHaveText(['Added a citation.'])
  await expect(editor(page).locator('.cm')).toHaveText('Question this claim.')

  await thread.getByRole('button', { name: '解决', exact: true }).click()
  await expect(page.getByText('0 条未解决')).toBeVisible()
  await expect(thread).toHaveCount(0)
  await page.getByRole('checkbox', { name: '显示已解决' }).check()
  await expect(thread).toHaveClass(/resolved/)
  await thread.getByRole('button', { name: '重新打开', exact: true }).click()
  await expect(page.getByText('1 条未解决')).toBeVisible()

  await thread.getByRole('button', { name: '删除', exact: true }).click()
  await expect(thread).toHaveCount(0)
  await expect(page.getByText('还没有评论。', { exact: false })).toBeVisible()
  await expect(editor(page).locator('.cm')).toHaveCount(0)
  await page.reload()
  await expect(editor(page)).toHaveText('Keep this sentence. Question this claim.')
  await expect(editor(page).locator('.cm')).toHaveCount(0)
})

test('exports HTML, Word and a document package that imports back', async ({ page }) => {
  const title = unique('Export flow')
  await page.goto('/?token=dev')
  await createDoc(page, title)
  await page.keyboard.type('# Export heading')
  await page.keyboard.press('Enter')
  await page.keyboard.type('Exported ')
  await page.keyboard.press('ControlOrMeta+b')
  await page.keyboard.type('strong')
  await page.keyboard.press('ControlOrMeta+b')
  await page.keyboard.type(' body.')
  await expect(editor(page).locator('p strong')).toHaveText('strong')

  const html = await exportAs(page, 'HTML')
  expect(html.suggestedFilename()).toBe(`${title}.html`)
  const htmlText = await downloadText(html)
  expect(htmlText).toMatch(/<h1[^>]*>Export heading<\/h1>/)
  expect(htmlText).toContain('<strong>strong</strong>')

  const word = await exportAs(page, 'Word')
  expect(word.suggestedFilename()).toBe(`${title}.docx`)
  const documentXml = strFromU8((await downloadZip(word))['word/document.xml'])
  expect(documentXml).toContain('Export heading')
  expect(documentXml).toMatch(/<w:b\/>.*?strong/s)

  const sourceHash = new URL(page.url()).hash
  const pack = await exportAs(page, '文档包（含图片、视频和全部版本）')
  expect(pack.suggestedFilename()).toBe(`${title}.stetpad`)
  await page.getByRole('button', { name: 'Stetpad', exact: true }).click()
  await expect(page.getByRole('heading', { name: '我的文档' })).toBeVisible()
  await page.getByRole('main').locator('input[type="file"]').setInputFiles({ name: `${title}.stetpad`, mimeType: 'application/octet-stream', buffer: await readFile((await pack.path())!) })
  await expect(titleInput(page)).toHaveValue(title)
  await expect(editor(page).locator('h1')).toHaveText('Export heading')
  await expect(editor(page).locator('p strong')).toHaveText('strong')
  expect(new URL(page.url()).hash).not.toBe(sourceHash)
})
