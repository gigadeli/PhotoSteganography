import { createCipheriv } from 'node:crypto'
import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { fromBits, toBits } from '../src/core/bytes.ts'
import { open, passwordInput, seal, Stream } from '../src/core/crypto.ts'
import { keyedPositions, saltPositions, SALT_ELEMENTS } from '../src/core/layout.ts'

describe('Stream', () => {
  const key = Uint8Array.from({ length: 32 }, (_, i) => i)

  it('OpenSSL の ChaCha20 の鍵ストリームと一致する(内部の塊の境界を含む)', () => {
    const words = 40_000
    const expected = createCipheriv('chacha20', key, Buffer.alloc(16)).update(Buffer.alloc(words * 4))
    const stream = new Stream(key)
    for (let i = 0; i < words; i++) expect(stream.next()).toBe(expected.readUInt32LE(i * 4))
  })

  it('uniform は棄却つき剰余の定義と一致する', () => {
    const range = fc.oneof(
      fc.integer({ min: 1, max: 4294967295 }),
      fc.integer({ min: 2147483600, max: 2147483700 }),
      fc.constantFrom(1, 2, 3, 65536, 2147483648, 2147483649, 4294967295),
    )
    fc.assert(
      fc.property(range, (r) => {
        const actual = new Stream(key)
        const reference = new Stream(key)
        const limit = Number((2n ** 32n / BigInt(r)) * BigInt(r))
        for (let i = 0; i < 50; i++) {
          let v = reference.next()
          while (v >= limit) v = reference.next()
          expect(actual.uniform(r)).toBe(v % r)
        }
      }),
    )
  })
})

describe('配置', () => {
  it('salt の位置と鍵付きの位置は、全要素の分割になる', () => {
    const n = 5000
    const salt = saltPositions(1, 100, 50, n)
    expect(salt.length).toBe(SALT_ELEMENTS)
    const rest = keyedPositions(new Uint8Array(32), salt, n)
    const all = [...salt, ...rest].sort((a, b) => a - b)
    expect(all).toEqual(Array.from({ length: n }, (_, i) => i))
  })
})

describe('暗号の部品', () => {
  it('パスフレーズは NFC に正規化し、公開モードと衝突しない', () => {
    expect(passwordInput('が')).toEqual(passwordInput('が'.normalize('NFD')))
    expect([...passwordInput(null)]).toEqual([0])
    expect(passwordInput('\0')[0]).toBe(1)
    expect(() => passwordInput('')).toThrow('空')
    expect(() => passwordInput('\ud800')).toThrow()
  })

  it('改変した暗号文や関連データを受け付けない', () => {
    const key = new Uint8Array(32)
    const nonce = new Uint8Array(24)
    const sealed = seal(key, nonce, Uint8Array.of(1), Uint8Array.of(9, 8, 7))
    expect(sealed.length).toBe(3 + 16)
    expect([...open(key, nonce, Uint8Array.of(1), sealed)!]).toEqual([9, 8, 7])
    expect(open(key, nonce, Uint8Array.of(2), sealed)).toBeNull()
    sealed[0] ^= 1
    expect(open(key, nonce, Uint8Array.of(1), sealed)).toBeNull()
    expect(open(key, nonce, Uint8Array.of(1), new Uint8Array(5))).toBeNull()
  })

  it('ビット列は各バイトの最下位ビットから並ぶ', () => {
    expect([...toBits(Uint8Array.of(0b00000101))]).toEqual([1, 0, 1, 0, 0, 0, 0, 0])
    expect([...fromBits(toBits(Uint8Array.of(1, 128, 77)))]).toEqual([1, 128, 77])
  })
})
