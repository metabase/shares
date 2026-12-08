import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

// src/client/anchor.js.txt is a browser script with no exports: the content
// page includes its text. Load its functions the same way.
interface Anchor { exact: string; prefix?: string; suffix?: string; start?: number }
type Hit = { state: 'exact' | 'fuzzy'; start: number; end: number } | null
const src = readFileSync(join(import.meta.dirname, '../../src/client/anchor.js.txt'), 'utf8')
const { cmLocate, cmNorm } = new Function(`${src}\nreturn { cmLocate, cmNorm }`)() as {
  cmLocate: (text: string, a: Anchor) => Hit
  cmNorm: (text: string) => { s: string; map: number[] }
}

const found = (text: string, a: Anchor) => {
  const hit = cmLocate(text, a)
  return hit && { state: hit.state, text: text.slice(hit.start, hit.end), start: hit.start }
}

// the anchor that the page makes for a selection
const anchorOf = (text: string, exact: string, from = 0): Anchor => {
  const start = text.indexOf(exact, from)
  return { exact, prefix: text.slice(Math.max(0, start - 32), start), suffix: text.slice(start + exact.length, start + exact.length + 32), start }
}

const DOC = `Release plan

Goals
The new importer reads CSV files of any size and reports each bad row.
We ship the importer behind a flag in the first week.

Risks
The importer reads the whole file into memory before it reports each bad row.
Large files can stop the worker.`

describe('cmNorm', () => {
  it('makes one space of each run of white space and maps back to the text', () => {
    const n = cmNorm('a \n\t b c')
    expect(n.s).toBe('a b c')
    expect(n.map).toEqual([0, 1, 5, 6, 7, 8])
  })
})

describe('cmLocate', () => {
  it('finds the exact text', () => {
    expect(found(DOC, { exact: 'behind a flag' })).toEqual({ state: 'exact', text: 'behind a flag', start: DOC.indexOf('behind a flag') })
  })

  it('finds text whose white space differs from the page', () => {
    expect(found('one\n\n  two   three', { exact: 'one two\nthree' })).toEqual({ state: 'exact', text: 'one\n\n  two   three', start: 0 })
  })

  it('takes the place with the same text before and after it', () => {
    const second = DOC.lastIndexOf('reports each bad row')
    const a = anchorOf(DOC, 'reports each bad row', second)
    // the stored offset points at the first place: the context wins
    expect(found(DOC, { ...a, start: DOC.indexOf('reports each bad row') })!.start).toBe(second)
  })

  it('takes the place nearest to the stored offset when the context does not tell', () => {
    const text = 'x same y. x same y. x same y.'
    expect(found(text, { exact: 'same', start: 11 })!.start).toBe(12)
    expect(found(text, { exact: 'same' })!.start).toBe(2)
  })

  it('finds text that moved', () => {
    const a = anchorOf(DOC, 'Large files can stop the worker.')
    const moved = `Large files can stop the worker.\n\n${DOC.replace('\nLarge files can stop the worker.', '')}`
    expect(found(moved, a)).toEqual({ state: 'exact', text: 'Large files can stop the worker.', start: 0 })
  })

  it('finds text with a few edits as a fuzzy match', () => {
    const a = anchorOf(DOC, 'We ship the importer behind a flag in the first week.')
    const changed = DOC.replace('We ship the importer behind a flag in the first week.', 'We ship the importer behind a feature flag in the second week.')
    expect(found(changed, a)).toEqual({
      state: 'fuzzy', text: 'We ship the importer behind a feature flag in the second week.', start: changed.indexOf('We ship'),
    })
  })

  it('takes the fuzzy match nearest to the stored offset', () => {
    const text = 'The quick brown fox jumped. Filler filler filler. The quick brown fox jumped.'
    const second = text.lastIndexOf('The quick')
    expect(found(text, { exact: 'The quick brown fox jumps', start: second })!.start).toBe(second)
    expect(found(text, { exact: 'The quick brown fox jumps', start: 0 })!.start).toBe(0)
  })

  it('finds long text from its first and last part', () => {
    const para = Array.from({ length: 40 }, (_, i) => `Sentence number ${i} of the long paragraph.`).join(' ')
    const text = `Intro.\n\n${para.replace('Sentence number 20 of', 'Sentence 20, rewritten, of')}\n\nEnd.`
    const hit = found(text, { exact: para, start: 8 })!
    expect(hit.state).toBe('fuzzy')
    expect(hit.start).toBe(8)
    expect(hit.text.endsWith('Sentence number 39 of the long paragraph.')).toBe(true)
  })

  it('gives null for text that is not on the page', () => {
    const a = anchorOf(DOC, 'We ship the importer behind a flag in the first week.')
    expect(found(DOC.replace('We ship the importer behind a flag in the first week.\n', ''), a)).toBeNull()
    expect(found(DOC, { exact: 'A sentence about another subject.' })).toBeNull()
  })

  it('gives null for short text that is not there, also when near text is like it', () => {
    expect(found('The importer reads files.', { exact: 'reader' })).toBeNull()
    expect(found('The importer reads files.', { exact: '   ' })).toBeNull()
  })
})
