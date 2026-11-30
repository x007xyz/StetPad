import { strFromU8, unzipSync } from 'fflate'
import { DOMParser } from 'linkedom'
import { expect, it } from 'vitest'
import { blocksToDocx, type Block } from '../src/content'

const block = (insert: string, type = 'orderedItem', indent = 0): Block => ({
  type, attrs: { indent }, delta: [{ insert }],
})

async function exportNumbering(blocks: Block[]) {
  const files = unzipSync(await blocksToDocx(blocks, 'Lists'))
  const xml = (part: string) => new DOMParser().parseFromString(strFromU8(files[`word/${part}.xml`]!), 'text/xml')
  const paragraphs = [...xml('document').getElementsByTagName('w:p')].map((p) => {
    const numbering = p.getElementsByTagName('w:numPr')[0]
    return {
      numId: numbering?.getElementsByTagName('w:numId')[0]?.getAttribute('w:val'),
      level: numbering?.getElementsByTagName('w:ilvl')[0]?.getAttribute('w:val'),
    }
  })
  return { paragraphs, numbering: xml('numbering') }
}

it('restarts separated ordered lists and keeps each multilevel list together', async () => {
  const { paragraphs, numbering } = await exportNumbering([
    block('Parent A'), block('Child A1', 'orderedItem', 1), block('Child A2', 'orderedItem', 1),
    block('Parent B'), block('Child B1', 'orderedItem', 1),
    block('Between lists', 'paragraph'),
    block('Parent C'), block('Child C1', 'orderedItem', 1), block('Parent D'),
  ])
  const first = paragraphs[0]!.numId
  const second = paragraphs[6]!.numId
  expect(second).not.toBe(first)
  expect(paragraphs.map((p) => p.numId)).toEqual([
    first, first, first, first, first, undefined, second, second, second,
  ])
  expect(paragraphs.map((p) => p.level)).toEqual(['0', '1', '1', '0', '1', undefined, '0', '1', '0'])
  const concrete = [...numbering.getElementsByTagName('w:num')].filter((n) => [first, second].includes(n.getAttribute('w:numId')!))
  expect(concrete).toHaveLength(2)
  const abstractIds = concrete.map((n) => n.getElementsByTagName('w:abstractNumId')[0]!.getAttribute('w:val'))
  expect(abstractIds[1]).toBe(abstractIds[0])
  for (const num of concrete) {
    const levels = [...num.getElementsByTagName('w:lvlOverride')]
    for (const level of ['0', '1']) {
      const override = levels.find((l) => l.getAttribute('w:ilvl') === level)
      expect(override?.getElementsByTagName('w:startOverride')[0]?.getAttribute('w:val')).toBe('1')
    }
  }
})

it('breaks numbering at the indent of a bullet or task without breaking its parent list', async () => {
  const { paragraphs } = await exportNumbering([
    block('Parent A'), block('Child A1', 'orderedItem', 1), block('Nested bullet', 'bulletItem', 2),
    block('Child A2', 'orderedItem', 1), block('Sibling bullet', 'bulletItem', 1),
    block('New child 1', 'orderedItem', 1), block('New child 2', 'orderedItem', 1),
    block('Parent B'), block('Top-level task', 'taskItem'), block('New parent'),
  ])
  const parent = paragraphs[0]!.numId
  const bullet = paragraphs[2]!.numId
  const newChild = paragraphs[5]!.numId
  const newParent = paragraphs[9]!.numId
  expect(new Set([parent, bullet, newChild, newParent]).size).toBe(4)
  expect(paragraphs.map((p) => p.numId)).toEqual([
    parent, parent, bullet, parent, bullet, newChild, newChild, parent, bullet, newParent,
  ])
})

it('preserves a parent list across an indented paragraph', async () => {
  const { paragraphs } = await exportNumbering([
    block('Parent A'), block('Child A', 'orderedItem', 1),
    block('Indented note', 'paragraph', 1),
    block('New child', 'orderedItem', 1), block('Parent B'),
  ])
  const parent = paragraphs[0]!.numId
  const newChild = paragraphs[3]!.numId
  expect(paragraphs[4]!.numId).toBe(parent)
  expect(newChild).not.toBe(parent)
  expect(paragraphs.map((p) => p.numId)).toEqual([parent, parent, undefined, newChild, parent])
})
