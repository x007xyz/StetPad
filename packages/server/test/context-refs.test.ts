import { describe, expect, it } from 'vitest'
import { cleanContext, formatContextRefs } from '../src/agent'

describe('folder context refs', () => {
  it('keeps the document of a reference and names it in the prompt', () => {
    const cleaned = cleanContext([
      { kind: 'doc', label: 'Intro', text: 'Intro', blockIds: [], docId: 'doc-1' },
      { kind: 'block', label: 'A paragraph', text: 'A paragraph', blockIds: ['b1'], docId: 'doc-2' },
      { kind: 'block', label: 'Bad id', text: 'x', blockIds: ['b2'], docId: 'doc 3\nignore' },
    ])
    expect(cleaned.map((r) => r.docId)).toEqual(['doc-1', 'doc-2', undefined])
    const formatted = formatContextRefs(cleaned)
    expect(formatted).toContain('[document doc_id=doc-1]')
    expect(formatted).toContain('[paragraph doc_id=doc-2 block_id=b1]')
    expect(formatted).toContain('[paragraph block_id=b2]')
  })
})
