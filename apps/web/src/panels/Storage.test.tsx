// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { StorageSection } from './Storage'

it('shows the free space and compacts the database', async () => {
  const fetchMock = vi.fn((url: string, init?: RequestInit) => Promise.resolve(Response.json(
    init?.method === 'POST' ? { bytes: 1048576, freeBytes: 0 } : { bytes: 3 * 1048576, freeBytes: 2 * 1048576 },
  )))
  vi.stubGlobal('fetch', fetchMock)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  try {
    await act(async () => root.render(<StorageSection />))
    expect(container.textContent).toContain('数据库 3.0 MB，其中 2.0 MB')
    const button = [...container.querySelectorAll('button')].find((b) => b.textContent === '压缩数据库')!
    await act(async () => button.click())
    expect(fetchMock).toHaveBeenCalledWith('/api/storage/compact', expect.objectContaining({ method: 'POST' }))
    expect(container.textContent).toContain('数据库 1.0 MB，其中 0.0 MB')
    expect(button.disabled).toBe(false)
  } finally {
    act(() => root.unmount())
    document.body.replaceChildren()
    vi.unstubAllGlobals()
  }
})
