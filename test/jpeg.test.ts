import sharp, { type JpegOptions } from 'sharp'
import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { ascii, concat, join, u16le, u32le } from '../src/core/bytes.ts'
import { Stream } from '../src/core/crypto.ts'
import { colorExif, readExif } from '../src/core/exif.ts'
import { decodeJpeg, isJpeg } from '../src/core/jpeg/codec.ts'
import { changeBlock, openJpegCover, readJpegElements } from '../src/core/jpeg/cover.ts'
import { capacity, embed, extract } from '../src/core/stego.ts'
import { failure, randomData, rng, scene } from './helpers.ts'

const key = new Uint8Array(32)
const decode = (bytes: Uint8Array) => decodeJpeg(bytes, () => {})

async function sampleJpeg(width: number, height: number, options: JpegOptions = {}, gray = false) {
  let image = sharp(scene(width, height, 3), { raw: { width, height, channels: 3 } })
  if (gray) image = image.toColourspace('b-w')
  return new Uint8Array(await image.jpeg({ quality: 88, ...options }).toBuffer())
}

const segment = (marker: number, ...parts: Uint8Array[]) => {
  const body = concat(...parts)
  return concat(Uint8Array.of(0xff, marker, (body.length + 2) >> 8, (body.length + 2) & 255), body)
}
/** SOI の直後にセグメントを挟む */
const insert = (jpeg: Uint8Array, ...segments: Uint8Array[]) => concat(jpeg.subarray(0, 2), ...segments, jpeg.subarray(2))
/** 指定したマーカーの本体の位置 */
function find(jpeg: Uint8Array, marker: number): number {
  let at = 2
  while (jpeg[at + 1] !== marker) at += 2 + (jpeg[at + 2] << 8) + jpeg[at + 3]
  return at + 4
}
const exact = (stored: number) => [{ name: 'a', data: randomData(stored - 9, 3) }]

describe('active-block 方式', () => {
  it('どの係数にどんな変更を要求しても、対象のブロックが変わらず、偶奇は要求どおりになる', () => {
    const coefficient = fc.oneof(
      { weight: 6, arbitrary: fc.constant(0) },
      { weight: 3, arbitrary: fc.integer({ min: -2, max: 2 }) },
      { weight: 1, arbitrary: fc.integer({ min: -1023, max: 1023 }) },
      { weight: 1, arbitrary: fc.constantFrom(-1023, 1023) },
    )
    const block = fc.array(coefficient, { minLength: 64, maxLength: 64 })
    const flags = fc.array(fc.boolean(), { minLength: 63, maxLength: 63 })
    const seed = fc.uint8Array({ minLength: 32, maxLength: 32 })
    fc.assert(
      fc.property(block, flags, seed, (values, change, streamKey) => {
        const before = Int16Array.from(values)
        if (!before.subarray(1).some((v) => v !== 0)) before[1 + (streamKey[0] % 63)] = 1
        const after = before.slice()
        changeBlock(after, 0, Uint8Array.from(change, Number), 0, new Stream(streamKey))
        expect(after[0]).toBe(before[0])
        expect(after.subarray(1).some((v) => v !== 0)).toBe(true)
        for (let k = 1; k < 64; k++) {
          expect(Math.abs(after[k] - before[k])).toBe(change[k - 1] ? 1 : 0)
          expect(Math.abs(after[k])).toBeLessThanOrEqual(1023)
        }
      }),
      { numRuns: 3000 },
    )
  })
})

describe('ファイルモード(JPEG)', () => {
  it('唯一の非ゼロ係数が ±1 で、その変更を求められたら、外側へ動かす', () => {
    for (const value of [1, -1]) {
      for (let k = 1; k < 64; k++) {
        for (let seed = 0; seed < 4; seed++) {
          const block = new Int16Array(64)
          block[k] = value
          const change = new Uint8Array(63)
          change[k - 1] = 1
          changeBlock(block, 0, change, 0, new Stream(new Uint8Array(32).fill(seed)))
          expect(block[k]).toBe(value * 2)
        }
      }
    }
  })

  it('最小のコンテナも入らない画像では、容量を 0 と表示する', async () => {
    const seen = new Set<boolean>()
    for (let quality = 20; quality <= 90; quality += 2) {
      const image = await sampleJpeg(120, 64, { quality })
      const { capacity: limit } = capacity(image)
      expect(limit === 0 || limit >= 3).toBe(true)
      const code = await failure(() => embed(image, 'a', { passphrase: null }))
      expect(code).toBe(limit === 0 ? 'capacity' : undefined)
      seen.add(limit === 0)
    }
    expect(seen.size).toBe(2)
  })

  const inputs: [string, () => Promise<Uint8Array>][] = [
    ['4:2:0', () => sampleJpeg(161, 119)],
    ['4:4:4', () => sampleJpeg(161, 119, { chromaSubsampling: '4:4:4' })],
    ['グレースケール', () => sampleJpeg(200, 150, {}, true)],
    ['プログレッシブ', () => sampleJpeg(161, 119, { progressive: true })],
    ['mozjpeg', () => sampleJpeg(200, 150, { mozjpeg: true })],
  ]
  it.each(inputs)('上限ちょうどまで入り、1 バイト超えると容量不足になる: %s', async (_, make) => {
    const image = await make()
    const { capacity: limit, notices } = capacity(image)
    const files = exact(limit)
    const result = await embed(image, files, { passphrase: 'ひみつ' })
    expect(isJpeg(result.image)).toBe(true)
    expect(decode(result.image).progressive).toBe(false)
    expect(notices.join().includes('プログレッシブ')).toBe(decode(image).progressive)
    expect(await extract(result.image, { passphrase: 'ひみつ' })).toEqual(files)
    expect(await failure(() => extract(result.image, { passphrase: '違う' }))).toBe('no-data')
    expect(await failure(() => embed(image, exact(limit + 1), { passphrase: 'ひみつ' }))).toBe('capacity')
    // 標準的なデコーダーでも読める
    expect((await sharp(result.image, { failOn: 'warning' }).raw().toBuffer({ resolveWithObject: true })).info.width).toBe(decode(image).width)
  })

  it.each(inputs)('0 バイトと 1 バイトのファイルが往復する: %s', async (_, make) => {
    for (const size of [0, 1]) {
      const files = [{ name: 'a', data: randomData(size) }]
      const { image } = await embed(await make(), files, { passphrase: 'x' })
      expect(await extract(image, { passphrase: 'x' })).toEqual(files)
    }
  })

  it('要素が 4,095 個(65 ブロック)では入らず、4,158 個(66 ブロック)なら入る', async () => {
    const next = rng(8)
    for (const [columns, fits] of [[65, false], [66, true]] as const) {
      // すべてのブロックを active にするため、強い雑音にする
      const pixels = Uint8Array.from({ length: columns * 8 * 8 }, () => next() * 256)
      const raw = { width: columns * 8, height: 8, channels: 1 as const }
      const image = new Uint8Array(await sharp(pixels, { raw }).toColourspace('b-w').jpeg({ quality: 97 }).toBuffer())
      expect(readJpegElements(image).parity.length).toBe(columns * 63)
      const { capacity: limit } = capacity(image)
      if (!fits) {
        expect(limit).toBe(0)
        expect(await failure(() => extract(image, { passphrase: null }))).toBe('no-data')
        continue
      }
      const files = exact(limit)
      expect(await extract((await embed(image, files, { passphrase: null })).image, { passphrase: null })).toEqual(files)
    }
  })

  it('平坦で AC 係数のない画像には入らない', async () => {
    const image = await sharp({ create: { width: 500, height: 500, channels: 3, background: '#888' } }).jpeg().toBuffer()
    expect(capacity(image).capacity).toBe(0)
    expect(await failure(() => embed(image, exact(20), { passphrase: null }))).toBe('capacity')
  })

  it('プログレッシブからベースラインへの変換で、要素列が変わらない', async () => {
    const progressive = await sampleJpeg(161, 119, { progressive: true })
    const cover = openJpegCover(progressive)
    const baseline = cover.write(new Uint8Array(cover.parity.length), new Stream(key))
    const [{ raw: after, ...elements }, { raw: before, ...expected }] = [readJpegElements(baseline), readJpegElements(progressive)]
    expect(elements).toEqual(expected)
    expect([after.count, after.scales]).toEqual([before.count, before.scales])
    for (let i = 0; i < before.count; i++) if (after.read(i) !== before.read(i)) throw new Error(`要素 ${i} が違う`)
  })
})

describe('JPEG の拒否', () => {
  it('対象外の形式を、理由を示して拒否する', async () => {
    const good = await sampleJpeg(64, 64)
    const sof = find(good, 0xc0)
    const patched = (at: number, ...bytes: number[]) => {
      const copy = good.slice()
      copy.set(bytes, at)
      return copy
    }
    const cmyk = await sharp(scene(64, 64, 3), { raw: { width: 64, height: 64, channels: 3 } }).toColourspace('cmyk').jpeg().toBuffer()
    const cases: [string, Uint8Array, RegExp][] = [
      ['算術符号', patched(sof - 3, 0xc9), /算術/],
      ['ロスレス', patched(sof - 3, 0xc3), /ロスレス/],
      ['12bit', patched(sof, 12), /12bit/],
      ['高さ 0', patched(sof + 1, 0, 0), /寸法/],
      ['CMYK', cmyk, /CMYK/],
      ['RGB(Adobe)', insert(good, segment(0xee, ascii('Adobe\0d\0\0\0\0\0'))), /RGB/],
    ]
    for (const [name, bytes, reason] of cases) {
      expect(() => openJpegCover(bytes), name).toThrow(reason)
      expect(await failure(() => readJpegElements(bytes)), name).toBe('unsupported')
    }
  })

  it('どこで切り詰めても拒否する', async () => {
    for (const options of [{}, { progressive: true }]) {
      const good = await sampleJpeg(80, 60, options)
      for (let length = 0; length < good.length; length += 13) {
        expect(await failure(() => readJpegElements(good.subarray(0, length)))).toBe('unsupported')
      }
    }
  })

  it('任意のバイトを壊しても、例外は StegoError だけで、無限に待たない', async () => {
    const next = rng(77)
    for (const options of [{}, { progressive: true }, { mozjpeg: true }]) {
      const good = await sampleJpeg(80, 60, options)
      for (let trial = 0; trial < 700; trial++) {
        const bad = good.slice()
        const flips = 1 + Math.floor(next() * 3)
        for (let i = 0; i < flips; i++) bad[Math.floor(next() * bad.length)] = next() * 256
        await failure(() => openJpegCover(bad, { stripExtras: true, discardProvenance: true }))
      }
    }
  }, 120_000)

  it('標準的なデコーダーが警告や拒否をするものは受け付けない', async () => {
    const good = await sampleJpeg(64, 64, { chromaSubsampling: '4:4:4' })
    const sof = find(good, 0xc0)
    const patch = (at: number, ...values: number[]) => {
      const copy = good.slice()
      copy.set(values, at)
      return copy
    }
    const cases: [string, Uint8Array][] = [
      ['Adobe の色変換が不正', insert(good, segment(0xee, ascii('Adobe\0d\0\0\0\0\x02')))],
      ['JFIF の版が未知', insert(good, segment(0xe0, ascii('JFIF\0\x04\x01\0\0\x01\0\x01\0\0')))],
      ['DC のハフマン記号が範囲外', insert(good, segment(0xc4, Uint8Array.of(3, 1, ...Array(15).fill(0), 17)))],
      ['標本化比が整数倍でない', patch(sof + 7, 0x31, 0, 2, 0x21, 1, 3, 0x11)],
      ['辺が長すぎる', patch(sof + 1, 0, 1, 0xff, 0xff)],
    ]
    for (const [name, bytes] of cases) expect(await failure(() => readJpegElements(bytes)), name).toBe('unsupported')
  })

  it('ベースラインで書けない画像は、容量を調べる時点で拒否する', async () => {
    const good = await sampleJpeg(200, 150)
    const at = find(good, 0xdb)
    const table = good.slice(at + 1, at + 65)
    const wide = (first: number) => {
      const values = Uint8Array.from({ length: 128 }, (_, i) => (i % 2 === 0 ? 0 : table[i >> 1]))
      values.set([first >> 8, first & 255])
      return concat(good.subarray(0, at - 4), segment(0xdb, Uint8Array.of(0x10), values), good.subarray(at + 65))
    }
    expect(capacity(wide(255)).capacity).toBeGreaterThan(0)
    expect(() => capacity(wide(256))).toThrow('ベースライン')
    // 読むだけなら問題ない
    expect(readJpegElements(wide(256)).parity).toEqual(readJpegElements(good).parity)
  })

  it('セグメントが多すぎるファイルは拒否し、内部エラーにしない', async () => {
    const good = await sampleJpeg(64, 64)
    for (const small of [segment(0xfe), segment(0xeb, ascii('JP'))]) {
      const many = join([good.subarray(0, 2), ...Array(140_000).fill(small), good.subarray(2)])
      expect(await failure(() => capacity(many))).toBe('unsupported')
    }
  })

  it('EXIF が同じ表を何度も指していても、処理が膨らまない', () => {
    const count = 2000
    const entries = (tag: number, at: number) =>
      Array.from({ length: count }, () => concat(u16le(tag), u16le(4), u32le(1), u32le(at)))
    const size = 2 + count * 12 + 4
    const ifd = (tag: number, at: number) => join([u16le(count), ...entries(tag, at), u32le(0)])
    const tiff = concat(ascii('II'), u16le(42), u32le(8), ifd(0x8769, 8 + size), ifd(0xa005, 8 + size * 2), ifd(1, 0))
    const start = performance.now()
    readExif(tiff)
    expect(performance.now() - start).toBeLessThan(200)
  })

  it('巨大な寸法は、係数を確保する前に上限エラーにする', async () => {
    const huge = (await sampleJpeg(64, 64)).slice()
    huge.set([0xf0, 0, 0xf0, 0], find(huge, 0xc0) + 1)
    expect(await failure(() => readJpegElements(huge))).toBe('limit')
  })
})

describe('JPEG のメタデータ', () => {
  const xmp = (body: string) => segment(0xe1, ascii('http://ns.adobe.com/xap/1.0/\0'), ascii(body))
  const icc = segment(0xe2, ascii('ICC_PROFILE\0\x01\x01'), randomData(100))
  const comment = segment(0xfe, ascii('hello'))
  const mpf = segment(0xe2, ascii('MPF\0'), new Uint8Array(20))
  const kinds = (bytes: Uint8Array) =>
    decode(bytes).segments.map(({ marker, data }) => `${marker.toString(16)}:${/^[\w.:/]*/.exec(String.fromCharCode(...data.subarray(0, 40)))![0]}`)
  const rewritten = (bytes: Uint8Array, options = {}) => {
    const cover = openJpegCover(bytes, options)
    return { notices: cover.notices.join('\n'), kinds: kinds(cover.write(new Uint8Array(cover.parity.length), new Stream(key))) }
  }
  /** GPS、サムネイル、Adobe RGB の色空間、表示方向 6 を持つ EXIF */
  const exif = (() => {
    const be16 = (v: number) => [v >> 8, v & 255]
    const be32 = (v: number) => [0, 0, ...be16(v)]
    const entry = (tag: number, type: number, value: number[]) => [...be16(tag), ...be16(type), ...be32(type === 2 ? 4 : 1), ...value]
    return Uint8Array.from([
      77, 77, 0, 42, ...be32(8),
      ...be16(3), ...entry(0x112, 3, [0, 6, 0, 0]), ...entry(0x8769, 4, be32(50)), ...entry(0x8825, 4, be32(98)), ...be32(98),
      ...be16(2), ...entry(0xa001, 3, [255, 255, 0, 0]), ...entry(0xa005, 4, be32(80)), ...be32(0),
      ...be16(1), ...entry(1, 2, [...ascii('R03'), 0]), ...be32(0),
      ...be16(0), ...be32(0),
    ])
  })()
  const app1 = segment(0xe1, ascii('Exif\0\0'), exif)

  it('EXIF、ICC、コメントを保ち、GPS とサムネイルが残ることを知らせる', async () => {
    const result = rewritten(insert(await sampleJpeg(80, 60), app1, icc, comment))
    expect(result.kinds).toEqual(['e1:Exif', 'e2:ICC_PROFILE', 'fe:hello'])
    expect(result.notices).toMatch(/GPS[^]*サムネイル/)
  })

  it('--strip-metadata は、表示方向、色空間、ICC だけを残す', async () => {
    const bytes = insert(await sampleJpeg(80, 60), app1, xmp('<x/>'), icc, comment)
    const result = rewritten(bytes, { stripMetadata: true })
    expect(result.kinds).toEqual(['e1:Exif', 'e2:ICC_PROFILE'])
    expect(result.notices).not.toContain('GPS')
    expect(readExif(colorExif(exif)!)).toEqual({
      orientation: 6, colorSpace: 0xffff, interoperability: 'R03', hasGps: false, hasThumbnail: false,
    })
    expect(colorExif(new Uint8Array(4))).toBeNull()
  })

  it('MPF、ゲインマップ、モーションフォト、EOI 後のデータは --strip-extras で除き、ICC は残す', async () => {
    const good = await sampleJpeg(80, 60)
    const cases = [
      insert(good, icc, mpf),
      insert(good, icc, xmp('<a hdrgm:Version="1.0"/>')),
      insert(good, icc, xmp('<a GCamera:MotionPhoto="1"/>')),
      insert(good, icc, segment(0xe2, ascii('urn:iso:std:iso:ts:21496:-1\0'))),
      concat(insert(good, icc), good),
    ]
    for (const [i, bytes] of cases.entries()) {
      expect(await failure(() => openJpegCover(bytes)), `${i}`).toBe('unsupported')
      const result = rewritten(bytes, { stripExtras: true })
      expect(result.kinds, `${i}`).toEqual(['e2:ICC_PROFILE'])
      expect(result.notices, `${i}`).toContain('削除しました')
      // 抽出では、画像を変更しないので無視して読む
      expect(readJpegElements(bytes).parity).toEqual(readJpegElements(good).parity)
    }
    expect(await failure(() => openJpegCover(concat(good, new Uint8Array(64))))).toBeUndefined()
  })

  it('分割された拡張 XMP は、つなぎ直してから来歴と副画像の有無を調べる', async () => {
    const good = await sampleJpeg(80, 60)
    const extended = (text: string, pieces: [number, number][], length = text.length) =>
      pieces.map(([from, to]) =>
        segment(0xe1, ascii('http://ns.adobe.com/xmp/extension/\0'), ascii('0123456789ABCDEF0123456789ABCDEF'),
          Uint8Array.of(0, 0, length >> 8, length & 255, 0, 0, from >> 8, from & 255), ascii(text.slice(from, to))))
    const provenance = '<a d:provenance="https://example.com"/>'
    const cut = provenance.indexOf('venance')
    const strip = { stripMetadata: true, stripExtras: true }
    // 断片の順番が入れ替わっていても、元に戻せる
    const whole: [number, number][] = [[cut, provenance.length], [0, cut]]
    const plain = '<a>ordinary</a>'
    const suspicious = [
      extended(provenance, whole),
      extended(plain, [[0, 5]]),
      extended(plain, [[0, 5], [6, plain.length]]),
      extended(plain, [[0, 6], [5, plain.length]]),
      [segment(0xe1, ascii('http://ns.adobe.com/xmp/extension/\0short'))],
      // 参照だけがあって本体がない、GUID が読めない、全長が 0
      [xmp('<a xmpNote:HasExtendedXMP="0123456789ABCDEF0123456789ABCDEF"/>')],
      [xmp('<xmpNote:HasExtendedXMP>?</xmpNote:HasExtendedXMP>')],
      [
        xmp('<a n:HasExtendedXMP="0123456789ABCDEF0123456789ABCDEF"/><a n:HasExtendedXMP="FF23456789ABCDEF0123456789ABCDEF"/>'),
        ...extended(plain, [[0, plain.length]]),
      ],
      extended('', [[0, 0]]),
      [xmp('\xff\xfe')],
      [xmp('<\0a\0/\0>\0')],
    ]
    for (const [i, segments] of suspicious.entries()) {
      expect(() => openJpegCover(insert(good, ...segments), strip), `${i}`).toThrow(/C2PA/)
      expect(rewritten(insert(good, ...segments), { ...strip, discardProvenance: true }).kinds).toEqual([])
    }
    const complete = extended(plain, [[0, 5], [5, plain.length]])
    expect(rewritten(insert(good, ...complete)).kinds).toHaveLength(2)
    for (const reference of [
      '<n:HasExtendedXMP>0123456789abcdef0123456789ABCDEF</n:HasExtendedXMP>',
      '<n:HasExtendedXMP xmlns:n="http://ns.adobe.com/xmp/note/">0123456789ABCDEF0123456789ABCDEF</n:HasExtendedXMP>',
      "<a n:HasExtendedXMP = '0123456789ABCDEF0123456789ABCDEF'/>",
    ]) {
      expect(rewritten(insert(good, xmp(reference), ...complete)).kinds, reference).toHaveLength(3)
    }
    const motion = '<a GCamera:MotionPhoto="1"/>'
    expect(() => openJpegCover(insert(good, ...extended(motion, [[0, 15], [15, motion.length]])))).toThrow(/strip-extras/)
  })

  it('入力のバッファを書き換えない', async () => {
    const jfif = segment(0xe0, ascii('JFIF\0\x01\x01\0\0\x01\0\x01\x01\x01'), new Uint8Array(3))
    const input = Buffer.from(insert(await sampleJpeg(80, 60), jfif))
    const copy = Buffer.from(input)
    openJpegCover(input, { stripMetadata: true })
    expect(input.equals(copy)).toBe(true)
  })

  it('C2PA は --discard-provenance でしか解除できず、副画像の除去より先に判定する', async () => {
    const good = await sampleJpeg(80, 60)
    const manifest = segment(0xeb, ascii('JP\0\x01\0\0\0\x01'), ascii('\0\0\0\x40jumb\0\0\0\x20jumdc2pa'))
    for (const mark of [manifest, xmp('<a dcterms:provenance="https://example.com/m.c2pa" hdrgm:Version="1"/>')]) {
      const bytes = insert(good, icc, mark, mpf)
      const strip = { stripExtras: true, stripMetadata: true }
      expect(() => openJpegCover(bytes, strip)).toThrow(/C2PA/)
      expect(() => openJpegCover(bytes)).toThrow(/C2PA/)
      expect(() => openJpegCover(bytes, { discardProvenance: true })).toThrow(/strip-extras/)
      expect(rewritten(bytes, { ...strip, discardProvenance: true }).kinds).toEqual(['e2:ICC_PROFILE'])
    }
  })
})
