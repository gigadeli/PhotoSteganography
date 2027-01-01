import { describe, expect, it } from 'vitest'
import { deflateSync } from 'fflate'
import {
  DEFAULT_MAX_UNPACKED,
  MAX_FILES,
  MAX_NAME_BYTES,
  METHOD,
  packContainer,
  unpackContainer,
} from '../src/core/container.ts'
import type { StegoFile } from '../src/core/container.ts'
import { StegoError } from '../src/core/errors.ts'

/** ファイルを入れたコンテナを展開する */
const unpackFiles = (...args: Parameters<typeof unpackContainer>) => unpackContainer(...args) as StegoFile[]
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
    const unpacked = unpackFiles(packed.stored, packed.method, packed.unpackedLength)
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
    const unpacked = unpackFiles(packed.stored, packed.method, packed.unpackedLength)
    expectSameFiles(unpacked, files)
  })

  it('繰り返しの多いデータは圧縮される', () => {
    const files = [file('repeat.txt', new Uint8Array(10_000).fill(65))]
    const packed = packContainer(files)
    expect(packed.method).not.toBe(METHOD.none)
    expect(packed.stored.length).toBeLessThan(packed.unpackedLength)
    const unpacked = unpackFiles(packed.stored, packed.method, packed.unpackedLength)
    expectSameFiles(unpacked, files)
  })

  it('縮まないランダムデータは非圧縮で格納する', () => {
    const data = pseudoRandomBytes(4096)
    const files = [file('random.bin', data)]
    const packed = packContainer(files)
    expect(packed.method).toBe(METHOD.none)
    expect(packed.stored.length).toBe(packed.unpackedLength)
    const unpacked = unpackFiles(packed.stored, METHOD.none, packed.unpackedLength)
    expectSameFiles(unpacked, files)
  })

  it('1000 個は受理し 1001 個は limit', () => {
    const files: StegoFile[] = []
    for (let i = 0; i < MAX_FILES; i++) files.push(file(`f${i}.txt`, bytes(i & 255)))
    const packed = packContainer(files)
    const unpacked = unpackFiles(packed.stored, packed.method, packed.unpackedLength)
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
      expectSameFiles(unpackFiles(packed.stored, packed.method, packed.unpackedLength), files)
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
    expectSameFiles(unpackFiles(packed.stored, packed.method, packed.unpackedLength), [validPair])
  })

  it('管理情報を含む総長が maxUnpacked を超えたら limit(連結前に検査)', () => {
    const files = [file('a', new Uint8Array(6)), file('b', new Uint8Array(4))]
    const total = 2 + (2 + 1 + 4 + 6) + (2 + 1 + 4 + 4)
    const packed = packContainer(files, total)
    expect(packed.unpackedLength).toBe(total)
    expectSameFiles(unpackFiles(packed.stored, packed.method, packed.unpackedLength), files)
    expectCode(() => packContainer(files, total - 1), 'limit')
  })
})

describe('unpackContainer', () => {
  it('Buffer を渡しても、返す data は共有しない', () => {
    const raw = rawContainer([{ nameBytes: utf8('one.bin'), data: bytes(11, 22, 33) }])
    const buffer = Buffer.from(raw)
    unpackFiles(buffer, METHOD.none, raw.length)[0].data.fill(0)
    expect(new Uint8Array(buffer)).toEqual(raw)
  })

  it('圧縮ストリームの後ろの余分なバイトを拒否する', () => {
    const raw = rawContainer([{ nameBytes: utf8('a.txt'), data: new Uint8Array(1000).fill(65) }])
    expectNoData(() => unpackFiles(Uint8Array.of(...deflateSync(raw), 0), METHOD.deflate, raw.length))
  })

  it('返す data は格納バッファと共有しない', () => {
    const raw = rawContainer([{ nameBytes: utf8('one.bin'), data: bytes(11, 22, 33) }])
    const unpacked = unpackFiles(raw, METHOD.none, raw.length)
    const before = raw.slice()
    unpacked[0].data[0] ^= 0xff
    expect(Array.from(raw)).toEqual(Array.from(before))
    raw.fill(0)
    expect(Array.from(unpacked[0].data)).toEqual([11 ^ 0xff, 22, 33])
  })

  it('切り詰めたコンテナは no-data', () => {
    const raw = rawContainer([{ nameBytes: utf8('a.txt'), data: new Uint8Array(1000).fill(65) }])
    for (const [stored, method] of [[raw, METHOD.none], [deflateSync(raw), METHOD.deflate]] as const) {
      for (let cut = 1; cut <= 4; cut++) {
        expectNoData(() => unpackFiles(stored.subarray(0, stored.length - cut), method, raw.length))
      }
    }
  })

  it('1 バイト改変した構造は no-data', () => {
    const raw = rawContainer([{ nameBytes: utf8('a'), data: bytes(1, 2, 3) }])
    const badCount = raw.slice()
    badCount[0] = 2
    expectNoData(() => unpackFiles(badCount, METHOD.none, raw.length))
    const badSize = raw.slice()
    badSize[5] = 4
    expectNoData(() => unpackFiles(badSize, METHOD.none, raw.length))

    const long = rawContainer([{ nameBytes: utf8('a'), data: new Uint8Array(1000).fill(65) }])
    const mutated = deflateSync(long)
    mutated[0] ^= 0xff
    expectNoData(() => unpackFiles(mutated, METHOD.deflate, long.length))
  })

  it('count が 1000 超と、中身のない文章は no-data', () => {
    const zero = rawContainer([])
    expectNoData(() => unpackFiles(zero, METHOD.none, zero.length))
    const over = bytes(0xe9, 0x03) // 1001
    expectNoData(() => unpackFiles(over, METHOD.none, over.length))
    const max = bytes(0xff, 0xff)
    expectNoData(() => unpackFiles(max, METHOD.none, max.length))
  })

  it('名前長 0 または 255 超は no-data', () => {
    const zero = bytes(1, 0, 0, 0, 0, 0, 0, 0)
    expectNoData(() => unpackFiles(zero, METHOD.none, zero.length))
    const tooLong = new Uint8Array(2 + 2 + 256 + 4)
    tooLong[0] = 1
    tooLong[2] = 0
    tooLong[3] = 1 // 256
    tooLong.fill(0x61, 4, 4 + 256)
    expectNoData(() => unpackFiles(tooLong, METHOD.none, tooLong.length))
  })

  it('不正な UTF-8 の名前は no-data、BOM は保持する', () => {
    const invalid = [
      rawContainer([{ nameBytes: bytes(0xff, 0xfe), data: bytes(1) }]),
      rawContainer([{ nameBytes: bytes(0xc0, 0xaf), data: bytes(1) }]),
      rawContainer([{ nameBytes: bytes(0xed, 0xa0, 0x80), data: bytes(1) }]),
    ]
    for (const raw of invalid) expectNoData(() => unpackFiles(raw, METHOD.none, raw.length))

    const bom = rawContainer([{ nameBytes: bytes(0xef, 0xbb, 0xbf, 0x41), data: new Uint8Array(0) }])
    const files = unpackFiles(bom, METHOD.none, bom.length)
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
    for (const raw of cases) expectNoData(() => unpackFiles(raw, METHOD.none, raw.length))
    // 2 つ目の記述子の名前長が途中切れ
    const secondCut = rawContainer([
      { nameBytes: bytes(0x61), data: new Uint8Array(0) },
      { nameBytes: bytes(0x62), data: new Uint8Array(0) },
    ]).subarray(0, 7)
    expectNoData(() => unpackFiles(secondCut, METHOD.none, secondCut.length))
  })

  it('記述子の総長と展開後の長さと引数が一致しなければ no-data', () => {
    const valid = rawContainer([{ nameBytes: bytes(0x61), data: bytes(1, 2) }])
    expect(Array.from(unpackFiles(valid, METHOD.none, valid.length)[0].data)).toEqual([1, 2])
    expectNoData(() => unpackFiles(valid, METHOD.none, valid.length + 1))
    expectNoData(() => unpackFiles(valid, METHOD.none, valid.length - 1))

    const shortData = rawContainer([{ nameBytes: bytes(0x61), data: bytes(1) }])
    shortData[5] = 2 // サイズだけ 2 にする
    expectNoData(() => unpackFiles(shortData, METHOD.none, shortData.length))

    const extraData = rawContainer([{ nameBytes: bytes(0x61), data: bytes(1, 2) }])
    extraData[5] = 1 // サイズだけ 1 にする
    expectNoData(() => unpackFiles(extraData, METHOD.none, extraData.length))
  })

  it('圧縮の展開長が引数と一致しなければ no-data(不足も超過も)', () => {
    const raw = rawContainer([{ nameBytes: utf8('a.txt'), data: new Uint8Array(1000).fill(65) }])
    const stored = deflateSync(raw)
    expectNoData(() => unpackFiles(stored, METHOD.deflate, raw.length - 1))
    expectNoData(() => unpackFiles(stored, METHOD.deflate, raw.length + 1))
    const ok = unpackFiles(stored, METHOD.deflate, raw.length)
    expect(ok[0].data.length).toBe(1000)
  })

  it('fflate の例外も no-data に包む', () => {
    const garbage = bytes(0xff, 0xff, 0xff, 0xff)
    expectNoData(() => unpackFiles(garbage, METHOD.deflate, 10))
    const truncated = deflateSync(new Uint8Array(1000)).subarray(0, 2)
    expectNoData(() => unpackFiles(truncated, METHOD.deflate, 1000))
    const malformed = rawContainer([{ nameBytes: bytes(0x61), data: bytes(1) }])
    malformed[5] = 2 // サイズ不一致のコンテナを圧縮して渡す
    const deflatedMalformed = deflateSync(malformed)
    expectNoData(() => unpackFiles(deflatedMalformed, METHOD.deflate, malformed.length))
  })

  it('展開後の長さが不足または超過する圧縮データは no-data', () => {
    const under = deflateSync(new Uint8Array(10))
    expectNoData(() => unpackFiles(under, METHOD.deflate, 100))
    expectNoData(() => unpackFiles(under, METHOD.deflate, 11))
    // deflate の無圧縮ブロックでもバッファ超過を検出できる
    const storedBlock = deflateSync(new Uint8Array(1000), { level: 0 })
    expectNoData(() => unpackFiles(storedBlock, METHOD.deflate, 10))
  })

  it('展開爆弾は小さい unpackedLength で no-data になり出力を確保しすぎない', () => {
    const bomb = deflateSync(new Uint8Array(2_000_000))
    expect(bomb.length).toBeLessThan(2000)
    expectNoData(() => unpackFiles(bomb, METHOD.deflate, 1024))
    expectNoData(() => unpackFiles(bomb, METHOD.deflate, 0))
  })

  it('unpackedLength が不正な値なら no-data', () => {
    const raw = rawContainer([{ nameBytes: bytes(0x61), data: new Uint8Array(0) }])
    for (const length of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 0x1_0000_0000]) {
      expectNoData(() => unpackFiles(raw, METHOD.none, length))
      expectNoData(() => unpackFiles(raw, METHOD.deflate, length))
    }
    // 展開率の上限を超える宣言は大きなバッファを確保せずに拒否する
    const small = deflateSync(new Uint8Array(10))
    expectNoData(() => unpackFiles(small, METHOD.deflate, 1_000_000_000))
  })
})

describe('文章', () => {
  const roundTrip = (text: string) => {
    const packed = packContainer(text)
    expect(unpackContainer(packed.stored, packed.method, packed.unpackedLength)).toBe(text)
    return packed
  }

  it('改行、絵文字、BOM、制御文字を含めて、そのまま往復できる', () => {
    for (const text of ['a', 'あ', '\uFEFF先頭の BOM', '1 行目\n2 行目\r\n\t\0終わり', '写真 📷 👨‍👩‍👧', '\u{10FFFF}', 'あ'.repeat(5000), 'x'.repeat(70_000)]) roundTrip(text)
  })

  it('名前の付いたファイルより短い。長すぎる日本語は UTF-16 にしてから圧縮する', () => {
    const japanese = '明日の待ち合わせは駅前の時計台に十時です'
    const asFile = packContainer([file('memo.txt', utf8(japanese))])
    expect(asFile.stored.length).toBeGreaterThan(roundTrip(japanese).stored.length)
    // 珍しい漢字が続くと、UTF-16 のままのほうが短い
    expect(roundTrip('魑魅魍魎麒麟薔薇憂鬱').stored).toHaveLength(22)
    const random = pseudoRandomBytes(200_000)
    const long = Array.from({ length: 100_000 }, (_, i) => String.fromCharCode(0x4e00 + random[i * 2] * 16 + (random[i * 2 + 1] & 15))).join('')
    expect(roundTrip(long).unpackedLength).toBe(2 + long.length * 2)
  })

  it('空の文章、対にならないサロゲート、上限を超える長さは拒否する', () => {
    expectCode(() => packContainer(''), 'input')
    expectCode(() => packContainer('a\uD800'), 'input')
    expectCode(() => packContainer('a'.repeat(101), 100), 'limit')
    // UTF-16 だけが上限を超えるなら、UTF-8 を使う
    expect(packContainer('ab'.repeat(40), 100).unpackedLength).toBe(82)
  })

  it('壊れた UTF-8 と UTF-16 は no-data', () => {
    for (const raw of [bytes(0, 0, 0xff), bytes(0xff, 0xff, 0x41), bytes(0xff, 0xff, 0x00, 0xd8)]) {
      expectNoData(() => unpackContainer(raw, METHOD.none, raw.length))
    }
  })
})
