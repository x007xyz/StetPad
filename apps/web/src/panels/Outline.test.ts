// @vitest-environment happy-dom
import { expect, it } from 'vitest'
import { activeOutlineId, findOutlineElements, type OutlineItem } from './Outline'

it('matches the old outline scan for missing, hidden, duplicate and out-of-order blocks', () => {
  let seed = 42
  const random = (max: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return (seed >>> 8) % max
  }
  const item = (id: string): OutlineItem => ({ id, text: id, level: 1 })
  const page = document.createElement('main')
  const prose = document.createElement('div')
  prose.className = 'prose'
  page.append(prose)

  for (let trial = 0; trial < 300; trial++) {
    const items = Array.from({ length: random(12) }, () => item(`id-${random(12)}`))
    prose.replaceChildren()
    for (let i = random(20); i > 0; i--) {
      const el = document.createElement('h2')
      el.dataset.blockId = `id-${random(12)}`
      el.hidden = random(4) === 0
      const top = el.hidden ? 0 : random(151) - 50
      el.getBoundingClientRect = () => new DOMRect(0, top)
      prose.append(el)
    }
    const elements = findOutlineElements(page, items)
    for (const top of [-51, -1, 0, 40, 80, 100]) {
      let expected = ''
      for (const { id } of items) {
        const el = page.querySelector(`.prose [data-block-id="${id}"]`)
        if (el && el.getBoundingClientRect().top <= top) expected = id
      }
      const fallback = items[0]?.id ?? ''
      expect(activeOutlineId(elements, top, fallback)).toBe(expected || fallback)
    }
  }
})
