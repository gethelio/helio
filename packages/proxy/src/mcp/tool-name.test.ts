import { describe, it, expect } from 'vitest'
import { hasControlCharacter } from './tool-name.js'

describe('hasControlCharacter', () => {
  it.each(['\n', '\r', '\t', '\0', '\u001b', '\u007f', '\u0085', '\u2028', '\u2029'])(
    'finds %j wherever it stands',
    (char) => {
      expect(hasControlCharacter(`${char}delete`)).toBe(true)
      expect(hasControlCharacter(`del${char}ete`)).toBe(true)
      expect(hasControlCharacter(`delete${char}`)).toBe(true)
    },
  )

  it('accepts every other name', () => {
    for (const name of [
      'delete_x',
      'team/delete_x',
      'admin.tools',
      'a b',
      'überweisung',
      '送信',
      '🚀',
    ]) {
      expect(hasControlCharacter(name), name).toBe(false)
    }
  })
})
