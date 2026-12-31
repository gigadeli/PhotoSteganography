import { constants, deflateRawSync, deflateSync, inflateRawSync } from 'node:zlib'
import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { concat } from '../src/core/bytes.ts'
import { InflateError, inflateRaw, inflateZlib } from '../src/core/inflate.ts'
import { randomData, rng } from './helpers.ts'

/** 偏りと繰り返しがあり、いろいろな種類のブロックが現れるデータ */
function mixed(length: number, seed: number): Uint8Array {
  const next = rng(seed)
  const out = new Uint8Array(length)
  for (let i = 0; i < length; ) {
    const run = Math.min(length - i, 1 + Math.floor(next() ** 3 * 600))
    if (next() < 0.5 && i > 0) {
      const from = Math.floor(next() * i)
      for (let k = 0; k < run; k++) out[i + k] = out[from + k]
    } else {
      const spread = 1 + next() * 255
      for (let k = 0; k < run; k++) out[i + k] = next() * spread
    }
    i += run
  }
  return out
}

describe('inflate', () => {
  it('zlib が作った、あらゆる種類のブロックを展開できる', () => {
    const strategies = [constants.Z_DEFAULT_STRATEGY, constants.Z_FIXED, constants.Z_HUFFMAN_ONLY, constants.Z_RLE]
    for (const [i, length] of [0, 1, 2, 300, 5000, 70_000, 400_000].entries()) {
      for (const data of [mixed(length, i + 1), randomData(length, i + 1), new Uint8Array(length)]) {
        for (const strategy of strategies) {
          for (const level of [0, 1, 6, 9]) {
            expect(inflateRaw(deflateRawSync(data, { level, strategy }), length)).toEqual(data)
          }
        }
        expect(inflateZlib(deflateSync(data), length)).toEqual(data)
      }
    }
  })

  it('長さの過不足、末尾の余剰、切り詰めを拒否する', () => {
    const data = mixed(3000, 9)
    for (const level of [0, 6]) {
      const packed = deflateRawSync(data, { level })
      for (const length of [0, 2999, 3001]) expect(() => inflateRaw(packed, length)).toThrow(InflateError)
      expect(() => inflateRaw(concat(packed, Uint8Array.of(0)), 3000)).toThrow(InflateError)
      for (let cut = 0; cut < packed.length; cut += 17) {
        expect(() => inflateRaw(packed.subarray(0, cut), 3000)).toThrow(InflateError)
      }
      const zlib = deflateSync(data, { level })
      expect(() => inflateZlib(concat(zlib, zlib.subarray(-4)), 3000)).toThrow(InflateError)
      for (const at of [0, 1, zlib.length - 1]) {
        const bad = Uint8Array.from(zlib)
        bad[at] ^= 1
        expect(() => inflateZlib(bad, 3000)).toThrow(InflateError)
      }
    }
  })

  it('壊れた入力への判定が zlib と一致する', () => {
    const source = mixed(800, 5)
    const packed = deflateRawSync(source)
    const bytes = fc.oneof(
      fc.uint8Array({ maxLength: 60 }),
      fc.tuple(fc.nat(packed.length - 1), fc.integer({ min: 1, max: 255 })).map(([at, flip]) => {
        const bad = Uint8Array.from(packed)
        bad[at] ^= flip
        return bad
      }),
    )
    fc.assert(
      fc.property(bytes, (data) => {
        let expected: { buffer: Buffer; engine: { bytesWritten: number } } | undefined
        try {
          expected = inflateRawSync(data, { info: true, maxOutputLength: 1 << 20 }) as unknown as typeof expected
        } catch {
          // zlib も受け付けない
        }
        if (expected !== undefined && expected.engine.bytesWritten === data.length) {
          expect(inflateRaw(data, expected.buffer.length)).toEqual(new Uint8Array(expected.buffer))
        } else {
          expect(() => inflateRaw(data, expected?.buffer.length ?? 800)).toThrow(InflateError)
        }
      }),
      { numRuns: 5000 },
    )
  })
})
