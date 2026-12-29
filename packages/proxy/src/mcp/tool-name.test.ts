import { describe, it, expect } from 'vitest'
import { isCallableName, isMalformedName } from './tool-name.js'

describe('isMalformedName', () => {
  it.each(['\n', '\r', '\t', '\0', '\u001b', '\u007f', '\u0085', '\u2028', '\u2029'])(
    'refuses the control character or separator %j wherever it stands',
    (char) => {
      expect(isMalformedName(`${char}delete`)).toBe(true)
      expect(isMalformedName(`del${char}ete`)).toBe(true)
      expect(isMalformedName(`delete${char}`)).toBe(true)
    },
  )

  it.each([' ', '\u00a0', '\u3000', '\ufeff'])(
    'refuses the whitespace %j at either end',
    (char) => {
      expect(isMalformedName(`${char}delete`)).toBe(true)
      expect(isMalformedName(`delete${char}`)).toBe(true)
      expect(isMalformedName(char)).toBe(true)
      expect(isMalformedName(`del${char}ete`)).toBe(false)
    },
  )

  it.each(['.', '..', './x', '../x', 'github/../x', 'github/./x', 'github/..', 'a/b/.'])(
    'refuses the dot segment in %j',
    (name) => {
      expect(isMalformedName(name)).toBe(true)
    },
  )

  it('accepts every other name', () => {
    for (const name of [
      'delete_x',
      'team/delete_x',
      '@scope/pkg',
      'admin.tools',
      '.hidden',
      'a/.b',
      'a..b',
      '...',
      'a b',
      '/',
      'überweisung',
      '送信',
      '🚀',
    ]) {
      expect(isMalformedName(name), name).toBe(false)
    }
  })
})

describe('isCallableName', () => {
  it('refuses an empty or malformed name and one longer than 1,024 characters', () => {
    expect(isCallableName('')).toBe(false)
    expect(isCallableName('team/delete_x')).toBe(true)
    expect(isCallableName('n'.repeat(1_024))).toBe(true)
    expect(isCallableName('n'.repeat(1_025))).toBe(false)
    expect(isCallableName(' delete_x')).toBe(false)
  })
})
