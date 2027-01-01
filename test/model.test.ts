import * as fc from 'fast-check'
import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { METHOD, packContainer } from '../src/core/container.ts'
import { MODEL_MAX_BYTES, modelCompress, modelDecompress } from '../src/core/model.ts'
import { PRIMER } from '../src/core/primer.ts'
import { randomData } from './helpers.ts'

const utf8 = (text: string) => new TextEncoder().encode(text)
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex')
const sha256 = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex')

describe('文脈混合による圧縮', () => {
  it('どんなデータも、そのまま往復できる', () => {
    const samples = [new Uint8Array(0), Uint8Array.of(0), new Uint8Array(50_000), new Uint8Array(3000).fill(255), randomData(5000), utf8('日本語と English 🎉\n'.repeat(300))]
    for (const data of samples) expect(hex(modelDecompress(modelCompress(data), data.length))).toBe(hex(data))
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 60 }), fc.string({ maxLength: 40, unit: 'grapheme' }), (bytes, text) => {
        for (const data of [bytes, utf8(text)]) expect(hex(modelDecompress(modelCompress(data), data.length))).toBe(hex(data))
      }),
      { numRuns: 40 },
    )
  })

  it('壊れたデータや短すぎるデータでも、決めた長さで終わる', () => {
    for (const data of [new Uint8Array(0), randomData(30), new Uint8Array(100).fill(255)]) expect(modelDecompress(data, 500)).toHaveLength(500)
  })

  it('短い文章を大きく縮める', () => {
    expect(packContainer('来週の土曜日、みんなで動物園に行きませんか?').stored.length).toBeLessThan(25)
    expect(packContainer('Could you send me the address of the new office?').stored.length).toBeLessThan(30)
  })

  it('大きすぎるデータと、縮まないデータには使わない', () => {
    expect(packContainer([{ name: 'a', data: new Uint8Array(MODEL_MAX_BYTES) }]).method).toBe(METHOD.deflate)
    expect(packContainer([{ name: 'a', data: randomData(50_000) }]).method).toBe(METHOD.none)
  })

  // これが変わると、以前の版で埋め込んだ内容を取り出せなくなる
  it('学習用の文章と、圧縮の結果が変わっていない', () => {
    expect(sha256(PRIMER)).toBe('4441bab205119b84f1cf675adbb62241cc75e3d3da0d64d9af80a2cc262b7099')
    expect(hex(modelCompress(utf8('\0\0明日の午後七時、駅前の時計台で待っています。')))).toBe('fffa631fb1b90915f272186a7c')
    expect(sha256(modelCompress(utf8(Array.from(PRIMER.slice(0, 9000)).reverse().join(''))))).toBe('3ed16d5b2fca9b7017fafd14a9432c85532f44dbd68b58a33bca7fccc1a13031')
  })
})
