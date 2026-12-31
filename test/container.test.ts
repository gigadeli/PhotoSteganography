import { describe, expect, it } from 'vitest'
import { deflateSync } from 'fflate'
import {
  DEFAULT_MAX_UNPACKED,
  MAX_FILES,
  MAX_NAME_BYTES,
  packContainer,
  unpackContainer,
} from '../src/core/container.ts'
import type { StegoFile } from '../src/core/container.ts'
import { StegoError } from '../src/core/errors.ts'

const bytes = (...values: number[]) => new Uint8Array(values)
const utf8 = (text: string) => new TextEncoder().encode(text)

function file(name: string, data: Uint8Array): StegoFile {
  return { name, data }
}

function expectCode(fn: () => unknown, code: string): void {
  let error: unknown
  try {
    fn()
  } catch (caught) {
    error = caught
  }
  expect(error).toBeInstanceOf(StegoError)
  expect((error as StegoError).code).toBe(code)
}

function expectNoData(fn: () => unknown): void {
  expectCode(fn, 'no-data')
}

function expectSameFiles(actual: StegoFile[], expected: StegoFile[]): void {
  expect(actual.map((item) => item.name)).toEqual(expected.map((item) => item.name))
  expect(actual.length).toBe(expected.length)
  for (let i = 0; i < expected.length; i++) {
    expect(Array.from(actual[i].data)).toEqual(Array.from(expected[i].data))
  }
}

function rawContainer(files: { nameBytes: Uint8Array; data: Uint8Array }[]): Uint8Array {
  const parts: number[] = [files.length & 255, (files.length >>> 8) & 255]
  for (const item of files) {
    const nameLength = item.nameBytes.length
    parts.push(nameLength & 255, (nameLength >>> 8) & 255, ...item.nameBytes)
    const size = item.data.length
    parts.push(size & 255, (size >>> 8) & 255, (size >>> 16) & 255, (size >>> 24) & 255)
  }
  for (const item of files) parts.push(...item.data)
  return new Uint8Array(parts)
}

function pseudoRandomBytes(length: number): Uint8Array {
  const out = new Uint8Array(length)
  let state = 0x12345678
  for (let i = 0; i < length; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    out[i] = state >>> 24
  }
  return out
}

describe('packContainer', () => {
  it('定数が設計どおり', () => {
    expect(MAX_FILES).toBe(1000)
    expect(MAX_NAME_BYTES).toBe(255)
    expect(DEFAULT_MAX_UNPACKED).toBe(256 * 1024 * 1024)
  })

  it('0 B を含む複数ファイルを往復できる', () => {
    const files = [
      file('empty.txt', new Uint8Array(0)),
      file('one.bin', bytes(42)),
      file('zeros.bin', new Uint8Array(257)),
      file('末尾.txt', bytes(1, 2, 3)),
    ]
    const packed = packContainer(files)
    expect(packed.unpackedLength).toBeGreaterThan(0)
    const unpacked = unpackContainer(packed.stored, packed.compressed, packed.unpackedLength)
    expectSameFiles(unpacked, files)
  })

  it('日本語や絵文字、空白や記号を含む名前をそのまま格納する', () => {
    const files = [
      file('日本語のファイル.txt', utf8('にほんご')),
      file('😀🎉.png', bytes(1, 1)),
      file('  ../a\\b?c:*.txt ', new Uint8Array(0)),
      file('...', bytes(9)),
      file('\uFEFFbom.txt', bytes(7)),
    ]
    const packed = packContainer(files)
    const unpacked = unpackContainer(packed.stored, packed.compressed, packed.unpackedLength)
    expectSameFiles(unpacked, files)
  })

  it('繰り返しの多いデータは圧縮される', () => {
    const files = [file('repeat.txt', new Uint8Array(10_000).fill(65))]
    const packed = packContainer(files)
    expect(packed.compressed).toBe(true)
    expect(packed.stored.length).toBeLessThan(packed.unpackedLength)
    const unpacked = unpackContainer(packed.stored, true, packed.unpackedLength)
    expectSameFiles(unpacked, files)
  })

  it('縮まないランダムデータは非圧縮で格納する', () => {
    const data = pseudoRandomBytes(4096)
    const files = [file('random.bin', data)]
    const packed = packContainer(files)
    expect(packed.compressed).toBe(false)
    expect(packed.stored.length).toBe(packed.unpackedLength)
    const unpacked = unpackContainer(packed.stored, false, packed.unpackedLength)
    expectSameFiles(unpacked, files)
  })

  it('1000 個は受理し 1001 個は limit', () => {
    const files: StegoFile[] = []
    for (let i = 0; i < MAX_FILES; i++) files.push(file(`f${i}.txt`, bytes(i & 255)))
    const packed = packContainer(files)
    const unpacked = unpackContainer(packed.stored, packed.compressed, packed.unpackedLength)
    expectSameFiles(unpacked, files)

    files.push(file('over.txt', bytes(1)))
    expectCode(() => packContainer(files), 'limit')
  })

  it('ファイル 0 個は input', () => {
    expectCode(() => packContainer([]), 'input')
  })

  it('名前 255 B は受理し 256 B 以上は limit', () => {
    const ascii255 = 'a'.repeat(255)
    const japanese255 = 'あ'.repeat(85)
    const emoji253 = `😀${'a'.repeat(1)}${'😀'.repeat(62)}` // 4 + 1 + 248 = 253 B
    for (const name of [ascii255, japanese255, emoji253]) {
      expect(utf8(name).length).toBeLessThanOrEqual(255)
      const files = [file(name, bytes(1, 2))]
      const packed = packContainer(files)
      expectSameFiles(unpackContainer(packed.stored, packed.compressed, packed.unpackedLength), files)
    }

    expectCode(() => packContainer([file('a'.repeat(256), bytes(1))]), 'limit')
    expectCode(() => packContainer([file('あ'.repeat(86), bytes(1))]), 'limit')
    expectCode(() => packContainer([file('😀'.repeat(64), bytes(1))]), 'limit')
  })

  it('空の名前や不正なサロゲートは input', () => {
    expectCode(() => packContainer([file('', new Uint8Array(0))]), 'input')
    expectCode(() => packContainer([file('\uD800', bytes(1))]), 'input')
    expectCode(() => packContainer([file('ok\uDC00', bytes(1))]), 'input')
    const validPair = file('😀.txt', bytes(1))
    const packed = packContainer([validPair])
    expectSameFiles(unpackContainer(packed.stored, packed.compressed, packed.unpackedLength), [validPair])
  })

  it('管理情報を含む総長が maxUnpacked を超えたら limit(連結前に検査)', () => {
    const files = [file('a', new Uint8Array(6)), file('b', new Uint8Array(4))]
    const total = 2 + (2 + 1 + 4 + 6) + (2 + 1 + 4 + 4)
    const packed = packContainer(files, total)
    expect(packed.unpackedLength).toBe(total)
    expectSameFiles(unpackContainer(packed.stored, packed.compressed, packed.unpackedLength), files)
    expectCode(() => packContainer(files, total - 1), 'limit')
  })
})

describe('unpackContainer', () => {
  it('Buffer を渡しても、返す data は共有しない', () => {
    const packed = packContainer([file('one.bin', bytes(11, 22, 33))])
    const buffer = Buffer.from(packed.stored)
    unpackContainer(buffer, false, packed.unpackedLength)[0].data.fill(0)
    expect(new Uint8Array(buffer)).toEqual(packed.stored)
  })

  it('圧縮ストリームの後ろの余分なバイトを拒否する', () => {
    const packed = packContainer([file('a.txt', new Uint8Array(1000).fill(65))])
    expect(packed.compressed).toBe(true)
    expectNoData(() => unpackContainer(Uint8Array.of(...packed.stored, 0), true, packed.unpackedLength))
  })

  it('返す data は格納バッファと共有しない', () => {
    const files = [file('one.bin', bytes(11, 22, 33))]
    const packed = packContainer(files)
    expect(packed.compressed).toBe(false)
    const unpacked = unpackContainer(packed.stored, false, packed.unpackedLength)
    const storedBefore = packed.stored.slice()
    unpacked[0].data[0] ^= 0xff
    expect(Array.from(packed.stored)).toEqual(Array.from(storedBefore))
    packed.stored.fill(0)
    expect(Array.from(unpacked[0].data)).toEqual([11 ^ 0xff, 22, 33])
  })

  it('切り詰めたコンテナは no-data', () => {
    const files = [file('a.txt', bytes(1, 2, 3))]
    for (const compressible of [false, true]) {
      const actual = compressible ? [file('a.txt', new Uint8Array(1000).fill(65))] : files
      const packed = packContainer(actual)
      expect(packed.compressed).toBe(compressible)
      for (let cut = 1; cut <= Math.min(packed.stored.length, 4); cut++) {
        expectNoData(() =>
          unpackContainer(
            packed.stored.subarray(0, packed.stored.length - cut),
            compressible,
            packed.unpackedLength,
          ),
        )
      }
    }
  })

  it('1 バイト改変した構造は no-data', () => {
    const files = [file('a', bytes(1, 2, 3))]
    const packed = packContainer(files)
    expect(packed.compressed).toBe(false)
    const badCount = packed.stored.slice()
    badCount[0] = 0
    expectNoData(() => unpackContainer(badCount, false, packed.unpackedLength))
    const badSize = packed.stored.slice()
    badSize[5] = 4
    expectNoData(() => unpackContainer(badSize, false, packed.unpackedLength))

    const compressed = packContainer([file('a', new Uint8Array(1000).fill(65))])
    expect(compressed.compressed).toBe(true)
    const mutated = compressed.stored.slice()
    mutated[0] ^= 0xff
    expectNoData(() => unpackContainer(mutated, true, compressed.unpackedLength))
  })

  it('count が 0 または 1000 超は no-data', () => {
    const zero = rawContainer([])
    expectNoData(() => unpackContainer(zero, false, zero.length))
    const over = bytes(0xe9, 0x03) // 1001
    expectNoData(() => unpackContainer(over, false, over.length))
    const max = bytes(0xff, 0xff)
    expectNoData(() => unpackContainer(max, false, max.length))
  })

  it('名前長 0 または 255 超は no-data', () => {
    const zero = bytes(1, 0, 0, 0, 0, 0, 0, 0)
    expectNoData(() => unpackContainer(zero, false, zero.length))
    const tooLong = new Uint8Array(2 + 2 + 256 + 4)
    tooLong[0] = 1
    tooLong[2] = 0
    tooLong[3] = 1 // 256
    tooLong.fill(0x61, 4, 4 + 256)
    expectNoData(() => unpackContainer(tooLong, false, tooLong.length))
  })

  it('不正な UTF-8 の名前は no-data、BOM は保持する', () => {
    const invalid = [
      rawContainer([{ nameBytes: bytes(0xff, 0xfe), data: bytes(1) }]),
      rawContainer([{ nameBytes: bytes(0xc0, 0xaf), data: bytes(1) }]),
      rawContainer([{ nameBytes: bytes(0xed, 0xa0, 0x80), data: bytes(1) }]),
    ]
    for (const raw of invalid) expectNoData(() => unpackContainer(raw, false, raw.length))

    const bom = rawContainer([{ nameBytes: bytes(0xef, 0xbb, 0xbf, 0x41), data: new Uint8Array(0) }])
    const files = unpackContainer(bom, false, bom.length)
    expect(files.map((item) => item.name)).toEqual(['\uFEFFA'])
  })

  it('記述子の途中切れは no-data', () => {
    const cases: Uint8Array[] = [
      new Uint8Array(0),
      bytes(1),
      bytes(1, 0),
      bytes(1, 0, 3, 0, 0x61, 0x62),
      bytes(1, 0, 1, 0, 0x61, 0, 0),
      bytes(1, 0, 1),
    ]
    for (const raw of cases) expectNoData(() => unpackContainer(raw, false, raw.length))
    // 2 つ目の記述子の名前長が途中切れ
    const secondCut = rawContainer([
      { nameBytes: bytes(0x61), data: new Uint8Array(0) },
      { nameBytes: bytes(0x62), data: new Uint8Array(0) },
    ]).subarray(0, 7)
    expectNoData(() => unpackContainer(secondCut, false, secondCut.length))
  })

  it('記述子の総長と展開後の長さと引数が一致しなければ no-data', () => {
    const valid = rawContainer([{ nameBytes: bytes(0x61), data: bytes(1, 2) }])
    expect(Array.from(unpackContainer(valid, false, valid.length)[0].data)).toEqual([1, 2])
    expectNoData(() => unpackContainer(valid, false, valid.length + 1))
    expectNoData(() => unpackContainer(valid, false, valid.length - 1))

    const shortData = rawContainer([{ nameBytes: bytes(0x61), data: bytes(1) }])
    shortData[5] = 2 // サイズだけ 2 にする
    expectNoData(() => unpackContainer(shortData, false, shortData.length))

    const extraData = rawContainer([{ nameBytes: bytes(0x61), data: bytes(1, 2) }])
    extraData[5] = 1 // サイズだけ 1 にする
    expectNoData(() => unpackContainer(extraData, false, extraData.length))
  })

  it('圧縮の展開長が引数と一致しなければ no-data(不足も超過も)', () => {
    const compressed = packContainer([file('a.txt', new Uint8Array(1000).fill(65))])
    expect(compressed.compressed).toBe(true)
    expectNoData(() => unpackContainer(compressed.stored, true, compressed.unpackedLength - 1))
    expectNoData(() => unpackContainer(compressed.stored, true, compressed.unpackedLength + 1))
    const ok = unpackContainer(compressed.stored, true, compressed.unpackedLength)
    expect(ok[0].data.length).toBe(1000)
  })

  it('fflate の例外も no-data に包む', () => {
    const garbage = bytes(0xff, 0xff, 0xff, 0xff)
    expectNoData(() => unpackContainer(garbage, true, 10))
    const truncated = deflateSync(new Uint8Array(1000)).subarray(0, 2)
    expectNoData(() => unpackContainer(truncated, true, 1000))
    const malformed = rawContainer([{ nameBytes: bytes(0x61), data: bytes(1) }])
    malformed[5] = 2 // サイズ不一致のコンテナを圧縮して渡す
    const deflatedMalformed = deflateSync(malformed)
    expectNoData(() => unpackContainer(deflatedMalformed, true, malformed.length))
  })

  it('展開後の長さが不足または超過する圧縮データは no-data', () => {
    const under = deflateSync(new Uint8Array(10))
    expectNoData(() => unpackContainer(under, true, 100))
    expectNoData(() => unpackContainer(under, true, 11))
    // deflate の無圧縮ブロックでもバッファ超過を検出できる
    const storedBlock = deflateSync(new Uint8Array(1000), { level: 0 })
    expectNoData(() => unpackContainer(storedBlock, true, 10))
  })

  it('展開爆弾は小さい unpackedLength で no-data になり出力を確保しすぎない', () => {
    const bomb = deflateSync(new Uint8Array(2_000_000))
    expect(bomb.length).toBeLessThan(2000)
    expectNoData(() => unpackContainer(bomb, true, 1024))
    expectNoData(() => unpackContainer(bomb, true, 0))
  })

  it('unpackedLength が不正な値なら no-data', () => {
    const raw = rawContainer([{ nameBytes: bytes(0x61), data: new Uint8Array(0) }])
    for (const length of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 0x1_0000_0000]) {
      expectNoData(() => unpackContainer(raw, false, length))
      expectNoData(() => unpackContainer(raw, true, length))
    }
    // 展開率の上限を超える宣言は大きなバッファを確保せずに拒否する
    const small = deflateSync(new Uint8Array(10))
    expectNoData(() => unpackContainer(small, true, 1_000_000_000))
  })
})
