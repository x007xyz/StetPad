import { expect, test, type APIRequestContext, type Page } from '@playwright/test'

const headers = { Authorization: 'Bearer dev' }
const title = 'Export error draft'

async function openDocument(page: Page, request: APIRequestContext) {
  const response = await request.post('/api/docs', { headers, data: { title } })
  await expect(response).toBeOK()
  const { id } = await response.json()
  await page.goto(`/?token=dev#/d/${id}`)
  await expect(page.getByRole('textbox', { name: /^(文档标题|Document title)$/ })).toHaveValue(title)
  return id as string
}

const cases = [
  { format: 'Markdown', menu: 'Export', item: 'Markdown', lang: 'en', method: 'GET', path: '/export', toast: 'Failed to export the document. Please try again.' },
  { format: 'Word on a narrow screen', menu: '更多', item: '导出 Word', lang: 'zh', method: 'POST', path: '/export', toast: '文档导出失败，请重试。' },
  { format: 'document package', menu: '导出', item: '文档包（含图片、视频和全部版本）', lang: 'zh', method: 'GET', path: '/package', toast: '文档导出失败，请重试。' },
]

for (const { format, menu, item, lang, method, path, toast } of cases) {
  test(`shows an error toast when exporting ${format} returns 500`, async ({ page, request }) => {
    if (menu === '更多') await page.setViewportSize({ width: 390, height: 844 })
    await page.addInitScript((language) => localStorage.setItem('aiw.lang', language), lang)
    const id = await openDocument(page, request)
    const errors: string[] = []
    page.on('pageerror', (error) => errors.push(error.message))

    const matches = (url: URL) => url.pathname === `/api/docs/${id}${path}`
    await page.route(matches, (route) => route.request().method() === method
      ? route.fulfill({ status: 500, contentType: 'text/plain', body: 'Internal Server Error' })
      : route.fallback())
    await page.getByRole('button', { name: menu, exact: true }).click()
    const responsePromise = page.waitForResponse((res) => matches(new URL(res.url())) && res.request().method() === method)
    await page.getByRole('menuitem', { name: item, exact: true }).click()

    expect((await responsePromise).status()).toBe(500)
    await expect(page.getByRole('alert').getByText(toast, { exact: true })).toBeVisible()
    expect(errors).toEqual([])
  })
}
