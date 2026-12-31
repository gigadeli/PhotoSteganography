import { describe, expect, it } from 'vitest'
import * as fc from 'fast-check'
import { safeFileNames } from '../src/core/filename.ts'

const encoder = new TextEncoder()

const FORBIDDEN = /[\/\\<>:"|?*\u0000-\u001F\u007F-\u009F\u200E\u200F\u202A-\u202E\u2066-\u2069]/

const RESERVED = new Set<string>(['CON', 'PRN', 'AUX', 'NUL', 'CONIN$', 'CONOUT$'])
for (let i = 0; i <= 9; i++) {
  RESERVED.add(`COM${i}`)
  RESERVED.add(`LPT${i}`)
}
for (const digit of ['\u00B9', '\u00B2', '\u00B3']) {
  RESERVED.add(`COM${digit}`)
  RESERVED.add(`LPT${digit}`)
}

function collisionKey(name: string): string {
  return name.normalize('NFC').toLowerCase().toUpperCase().normalize('NFC')
}

function isReservedName(name: string): boolean {
  const dot = name.indexOf('.')
  const head = dot === -1 ? name : name.slice(0, dot)
  return RESERVED.has(head.replace(/ +$/, '').toUpperCase())
}

describe('safeFileNames', () => {
  it('パス区切りを _ に置換する', () => {
    expect(safeFileNames(['a/b\\c'])).toEqual(['a_b_c'])
    expect(safeFileNames(['../x', '..\\y'])).toEqual(['.._x', '.._y'])
  })

  it('Windows で禁止された文字を _ に置換する', () => {
    expect(safeFileNames(['<a>b:c"d|e?f*g'])).toEqual(['_a_b_c_d_e_f_g'])
  })

  it('制御文字と双方向制御文字をすべて _ に置換する', () => {
    const chars: string[] = []
    for (let cp = 0x00; cp <= 0x1f; cp++) chars.push(String.fromCodePoint(cp))
    chars.push(String.fromCodePoint(0x7f))
    for (let cp = 0x80; cp <= 0x9f; cp++) chars.push(String.fromCodePoint(cp))
    for (const cp of [0x200e, 0x200f]) chars.push(String.fromCodePoint(cp))
    for (let cp = 0x202a; cp <= 0x202e; cp++) chars.push(String.fromCodePoint(cp))
    for (let cp = 0x2066; cp <= 0x2069; cp++) chars.push(String.fromCodePoint(cp))
    const input = `x${chars.join('')}y`
    expect(safeFileNames([input])).toEqual([`x${'_'.repeat(chars.length)}y`])
  })

  it('末尾の空白とピリオドを除去する', () => {
    expect(safeFileNames(['a. ', 'b..  ', '...', ' . . '])).toEqual(['a', 'b', 'file', 'file (2)'])
    expect(safeFileNames(['a.b.'])).toEqual(['a.b'])
  })

  it('空や . や .. になる名前は file にし、衝突は連番にする', () => {
    expect(safeFileNames(['', '.', '..', '   ', '...'])).toEqual([
      'file',
      'file (2)',
      'file (3)',
      'file (4)',
      'file (5)',
    ])
  })

  it('Windows 予約名は拡張子や空白付きも先頭に _ を付ける', () => {
    const cases: [string, string][] = [
      ['CON', '_CON'],
      ['con', '_con'],
      ['CON.txt', '_CON.txt'],
      ['CON .txt', '_CON .txt'],
      ['CON   .txt', '_CON   .txt'],
      ['PRN', '_PRN'],
      ['AUX', '_AUX'],
      ['NUL', '_NUL'],
      ['COM0', '_COM0'],
      ['COM1.log', '_COM1.log'],
      ['COM9', '_COM9'],
      ['LPT0', '_LPT0'],
      ['LPT1.log', '_LPT1.log'],
      ['LPT9', '_LPT9'],
      ['COM\u00B9', '_COM\u00B9'],
      ['COM\u00B2.txt', '_COM\u00B2.txt'],
      ['COM\u00B3', '_COM\u00B3'],
      ['LPT\u00B9', '_LPT\u00B9'],
      ['LPT\u00B2.txt', '_LPT\u00B2.txt'],
      ['LPT\u00B3', '_LPT\u00B3'],
      ['CONIN$', '_CONIN$'],
      ['conout$.txt', '_conout$.txt'],
    ]
    for (const [input, expected] of cases) {
      expect(safeFileNames([input])).toEqual([expected])
    }
    for (const name of ['CONSOLE', 'COM10', 'LPT', 'CONIN', 'CONOUT', '_CON', 'comx.txt']) {
      expect(safeFileNames([name])).toEqual([name])
    }
  })

  it('大文字小文字や NFC/NFD の違いも衝突として連番にする', () => {
    expect(safeFileNames(['Photo.TXT', 'photo.txt'])).toEqual(['Photo.TXT', 'photo (2).txt'])
    expect(safeFileNames(['caf\u00E9.txt', 'cafe\u0301.txt'])).toEqual([
      'caf\u00E9.txt',
      'cafe\u0301 (2).txt',
    ])
    expect(safeFileNames(['archive.tar.gz', 'archive.tar.gz'])).toEqual([
      'archive.tar.gz',
      'archive.tar (2).gz',
    ])
    expect(safeFileNames(['a', 'a', 'a'])).toEqual(['a', 'a (2)', 'a (3)'])
  })

  it('連番の結果がほかの元の名前と衝突する場合は一意になるまで進める', () => {
    expect(safeFileNames(['a.txt', 'a.txt', 'a (2).txt'])).toEqual([
      'a.txt',
      'a (3).txt',
      'a (2).txt',
    ])
    expect(safeFileNames(['a', 'a', 'a (2)'])).toEqual(['a', 'a (3)', 'a (2)'])
    expect(safeFileNames(['x', 'x', 'x', 'x (2)'])).toEqual(['x', 'x (3)', 'x (4)', 'x (2)'])
  })

  it('長すぎる名前を UTF-8 255 B 以内に収め拡張子を残す', () => {
    const ascii = safeFileNames([`${'a'.repeat(300)}.txt`])
    expect(ascii).toEqual([`${'a'.repeat(251)}.txt`])
    expect(encoder.encode(ascii[0]).length).toBe(255)

    const japanese = safeFileNames([`${'あ'.repeat(100)}.txt`])
    expect(japanese).toEqual([`${'あ'.repeat(83)}.txt`])
    expect(encoder.encode(japanese[0]).length).toBe(253)

    const emoji = safeFileNames([`${'😀'.repeat(70)}.txt`])
    expect(emoji).toEqual([`${'😀'.repeat(62)}.txt`])
    expect(emoji[0].isWellFormed()).toBe(true)
    expect(emoji[0].length).toBe(62 * 2 + 4)
    expect(encoder.encode(emoji[0]).length).toBe(252)
  })

  it('長い拡張子は残さず、切り詰め後の末尾の空白とピリオドも除去する', () => {
    expect(safeFileNames([`${'a'.repeat(300)}.${'b'.repeat(30)}`])).toEqual(['a'.repeat(255)])
    expect(safeFileNames([`${'a'.repeat(254)}   bbb`])).toEqual(['a'.repeat(254)])
    expect(safeFileNames([`${'a'.repeat(254)}.${'b'.repeat(30)}`])).toEqual(['a'.repeat(254)])
  })

  it('切り詰め後の名前も一意で長さと拡張子を守る', () => {
    const names = [`${'a'.repeat(300)}.txt`, `${'a'.repeat(310)}.txt`]
    const result = safeFileNames(names)
    expect(result[0]).toBe(`${'a'.repeat(251)}.txt`)
    expect(result[1]).toBe(`${'a'.repeat(247)} (2).txt`)
    expect(new Set(result.map(collisionKey)).size).toBe(2)
    for (const name of result) {
      expect(encoder.encode(name).length).toBeLessThanOrEqual(255)
      expect(name.length).toBeLessThanOrEqual(255)
      expect(name.endsWith('.txt')).toBe(true)
    }
  })

  it('どんな入力でも出力は一意で禁止文字を含まず長さの上限を守る(プロパティ)', () => {
    const special = fc.constantFrom(
      '',
      '.',
      '..',
      '...',
      'CON',
      'con.txt',
      'CON .txt',
      'COM\u00B9.log',
      'LPT\u00B3',
      'a/b\\c',
      'a:b',
      '\u200e',
      'a\u0301.txt',
      '\u00E9.txt',
      '😀.txt',
      `${'x'.repeat(300)}.txt`,
    )
    const arbitraryString = fc
      .array(fc.integer({ min: 0, max: 0xffff }), { maxLength: 300 })
      .map((codes) => String.fromCharCode(...codes))
    const name = fc.oneof(special, arbitraryString)
    const names = fc.array(name, { maxLength: 10 })

    fc.assert(
      fc.property(names, (input) => {
        const output = safeFileNames(input)
        expect(output.length).toBe(input.length)
        const keys = new Set(output.map(collisionKey))
        expect(keys.size).toBe(output.length)
        for (const item of output) {
          expect(item.length).toBeGreaterThan(0)
          expect(item).not.toBe('.')
          expect(item).not.toBe('..')
          expect(FORBIDDEN.test(item)).toBe(false)
          expect(/[ .]$/.test(item)).toBe(false)
          expect(isReservedName(item)).toBe(false)
          expect(item.length).toBeLessThanOrEqual(255)
          expect(encoder.encode(item).length).toBeLessThanOrEqual(255)
        }
      }),
      { numRuns: 150 },
    )
  })
})
