import { unzlibSync, zlibSync } from 'fflate'
import sharp from 'sharp'
import { describe, expect, it } from 'vitest'
import { ascii, concat, join, view } from '../src/core/bytes.ts'
import { Stream } from '../src/core/crypto.ts'
import { decodePixels, encodePng, parsePng, PNG_SIGNATURE } from '../src/core/png/codec.ts'
import { hillCost } from '../src/core/png/cost-hill.ts'
import { openPngCover, readPngElements } from '../src/core/png/cover.ts'
import { failure, randomData, rawChunk, samplePng, scene } from './helpers.ts'

function header(fields: { width?: number; height?: number; depth?: number; color?: number; interlace?: number }) {
  const data = new Uint8Array(13)
  view(data).setUint32(0, fields.width ?? 40)
  view(data).setUint32(4, fields.height ?? 40)
  data[8] = fields.depth ?? 8
  data[9] = fields.color ?? 2
  data[12] = fields.interlace ?? 0
  return rawChunk('IHDR', data)
}
const end = rawChunk('IEND', new Uint8Array(0))
const pixelData = (raw: Uint8Array) => rawChunk('IDAT', zlibSync(raw))
const flat = pixelData(new Uint8Array(121 * 40))
const types = (bytes: Uint8Array) => {
  const file = parsePng(bytes)
  return [...file.beforeData, ...file.afterData].map((chunk) => chunk.type)
}

describe('PNG コーデック', () => {
  it.each([3, 4] as const)('libpng と画素が一致する(%i チャネル、全フィルター)', async (channels) => {
    const pixels = scene(97, 61, channels)
    for (const adaptiveFiltering of [false, true]) {
      const image = sharp(pixels, { raw: { width: 97, height: 61, channels } })
      const theirs = await image.png({ adaptiveFiltering, compressionLevel: 6 }).toBuffer()
      expect(decodePixels(parsePng(theirs))).toEqual(pixels)
    }
    const ours = encodePng({ width: 97, height: 61, channels, pixels, beforeData: [], afterData: [] })
    expect(decodePixels(parsePng(ours))).toEqual(pixels)
    expect(new Uint8Array(await sharp(ours).raw().toBuffer())).toEqual(pixels)
  })

  it('5 種類のフィルターを、行ごとの定義どおりに戻す', async () => {
    const raw = randomData((30 * 3 + 1) * 10, 5)
    for (let y = 0; y < 10; y++) raw[y * 91] = y % 5
    const file = concat(PNG_SIGNATURE, header({ width: 30, height: 10 }), pixelData(raw), end)
    expect(decodePixels(parsePng(file))).toEqual(new Uint8Array(await sharp(file).raw().toBuffer()))
  })

  it('IDAT の分割と、最小の 1×1 を扱える', () => {
    const idat = zlibSync(new Uint8Array(121 * 40).fill(1, 1, 121))
    const split = [idat.subarray(0, 3), new Uint8Array(0), idat.subarray(3)].map((d) => rawChunk('IDAT', d))
    expect(decodePixels(parsePng(concat(PNG_SIGNATURE, header({}), ...split, end)))[0]).toBe(1)
    expect(decodePixels(parsePng(samplePng(1, 1)))).toHaveLength(3)
  })

  const broken: [string, Uint8Array[]][] = [
    ['PLTE のないパレット', [header({ color: 3 }), pixelData(new Uint8Array(41 * 40)), end]],
    ['パレットの範囲を越える画素', [header({ color: 3 }), rawChunk('PLTE', new Uint8Array(3)), pixelData(new Uint8Array(41 * 40).fill(1, 1, 5)), end]],
    ['深度に対して長すぎるパレット', [header({ color: 3, depth: 1 }), rawChunk('PLTE', new Uint8Array(9)), pixelData(new Uint8Array(6 * 40)), end]],
    ['16bit', [header({ depth: 16 }), flat, end]],
    ['4bit の RGB', [header({ depth: 4 }), flat, end]],
    ['3bit のグレースケール', [header({ color: 0, depth: 3 }), flat, end]],
    ['色の種類 1', [header({ color: 1 }), flat, end]],
    ['インターレース', [header({ interlace: 1 }), flat, end]],
    ['長さの違う tRNS', [header({}), rawChunk('tRNS', new Uint8Array(5)), flat, end]],
    ['取りえない値を透明とする tRNS(1bit)', [header({ color: 0, depth: 1 }), rawChunk('tRNS', Uint8Array.of(0, 2)), pixelData(new Uint8Array(6 * 40)), end]],
    ['取りえない値を透明とする tRNS(8bit)', [header({}), rawChunk('tRNS', Uint8Array.of(0, 0, 1, 0, 0, 0)), flat, end]],
    ['PLTE より前の tRNS', [header({ color: 3 }), rawChunk('tRNS', Uint8Array.of(0)), rawChunk('PLTE', new Uint8Array(3)), pixelData(new Uint8Array(41 * 40)), end]],
    ['巨大な tRNS', [header({ color: 3 }), rawChunk('PLTE', new Uint8Array(3)), rawChunk('tRNS', new Uint8Array(1 << 20)), pixelData(new Uint8Array(41 * 40)), end]],
    ['グレースケールに付いた PLTE', [header({ color: 0 }), rawChunk('PLTE', new Uint8Array(3)), pixelData(new Uint8Array(41 * 40)), end]],
    ['RGBA に付いた tRNS', [header({ color: 6 }), rawChunk('tRNS', new Uint8Array(6)), pixelData(new Uint8Array(161 * 40)), end]],
    ['パレットより長い tRNS', [header({ color: 3 }), rawChunk('PLTE', new Uint8Array(3)), rawChunk('tRNS', new Uint8Array(2)), pixelData(new Uint8Array(41 * 40)), end]],
    ['APNG', [header({}), rawChunk('acTL', new Uint8Array(8)), flat, end]],
    ['未知の必須チャンク', [header({}), rawChunk('ABCD', new Uint8Array(1)), flat, end]],
    ['寸法 0', [header({ width: 0 }), flat, end]],
    ['IDAT なし', [header({}), end]],
    ['IDAT が不連続', [header({}), flat, rawChunk('tEXt', ascii('a\0b')), flat, end]],
    ['IEND なし', [header({}), flat]],
    ['IHDR なし', [flat, end]],
    ['画素が少ない', [header({}), pixelData(new Uint8Array(121 * 40 - 1)), end]],
    ['画素が多い(展開爆弾)', [header({}), pixelData(new Uint8Array(5_000_000)), end]],
    ['不正なフィルター', [header({}), pixelData(new Uint8Array(121 * 40).fill(5)), end]],
    ['zlib でないデータ', [header({}), rawChunk('IDAT', randomData(50)), end]],
  ]
  it.each(broken)('拒否する: %s', async (_, chunks) => {
    expect(await failure(() => readPngElements(concat(PNG_SIGNATURE, ...chunks)))).toBe('unsupported')
  })

  it('グレースケール、パレット、tRNS を、libpng と同じ画素に展開する', async () => {
    const width = 37
    const row = (bits: number) => Math.ceil((width * bits) / 8)
    /** フィルターも含めて無作為な行 */
    const rows = (bits: number, seed: number) => {
      const raw = randomData((row(bits) + 1) * 40, seed)
      for (let y = 0; y < 40; y++) raw[y * (row(bits) + 1)] = y % 5
      return pixelData(raw)
    }
    const palette = (depth: number) => rawChunk('PLTE', randomData(3 << depth, 8))
    const key = (...values: number[]) => rawChunk('tRNS', Uint8Array.from(values.flatMap((v) => [0, v])))
    const cases: [string, Uint8Array[]][] = [
      ...[1, 2, 4, 8].flatMap((depth): [string, Uint8Array[]][] => [
        [`グレー ${depth}bit`, [header({ width, color: 0, depth }), rows(depth, depth)]],
        [`グレー ${depth}bit + tRNS`, [header({ width, color: 0, depth }), key(1), rows(depth, depth)]],
        [`パレット ${depth}bit`, [header({ width, color: 3, depth }), palette(depth), rows(depth, depth)]],
        [`パレット ${depth}bit + tRNS`, [header({ width, color: 3, depth }), palette(depth), rawChunk('tRNS', randomData(2, 5)), rows(depth, depth)]],
      ]),
      ['グレー + アルファ', [header({ width, color: 4 }), rows(16, 3)]],
      ['RGB + tRNS', [header({ width }), key(0, 0, 0), pixelData(new Uint8Array(112 * 40).fill(9, 60, 100))]],
    ]
    for (const [name, chunks] of cases) {
      const bytes = concat(PNG_SIGNATURE, ...chunks, end)
      const file = parsePng(bytes)
      const image = sharp(bytes).toColourspace('srgb')
      const theirs = await (file.channels === 4 ? image.ensureAlpha() : image.removeAlpha()).raw().toBuffer()
      expect(decodePixels(file), name).toEqual(new Uint8Array(theirs))

      const cover = openPngCover(bytes)
      const output = cover.write(new Uint8Array(cover.parity.length), new Stream(new Uint8Array(32)))
      expect(decodePixels(parsePng(output)), name).toEqual(new Uint8Array(theirs))
      expect(cover.notices.join(), name).toContain('RGB に展開')
    }
  })

  it('CRC と Adler-32 の不一致、任意の位置での切り詰めを拒否する', async () => {
    const good = samplePng(20, 20)
    for (let length = 0; length < good.length; length += 7) {
      expect(await failure(() => readPngElements(good.subarray(0, length)))).toBe('unsupported')
    }
    const flipped = good.slice()
    flipped[60] ^= 1
    expect(await failure(() => readPngElements(flipped))).toBe('unsupported')

    const data = zlibSync(new Uint8Array(121 * 40))
    data[data.length - 1] ^= 1
    const file = concat(PNG_SIGNATURE, header({}), rawChunk('IDAT', data), end)
    expect(await failure(() => readPngElements(file))).toBe('unsupported')
  })

  it('細切れのチャンクや、終端のない iTXt でも、内部エラーにならない', async () => {
    const idat = zlibSync(new Uint8Array(121 * 40))
    const blank = rawChunk('IDAT', new Uint8Array(0))
    const many = join([PNG_SIGNATURE, header({}), ...Array(150_000).fill(blank), rawChunk('IDAT', idat), end])
    expect(readPngElements(many).parity.length).toBe(4800)
    // IDAT の上限はちょうど 200,000 個で、ほかのチャンクとは別に数える
    for (const [count, expected] of [[199_999, undefined], [200_000, 'unsupported']] as const) {
      const file = join([PNG_SIGNATURE, header({}), ...Array(count).fill(blank), rawChunk('IDAT', idat), end])
      expect(await failure(() => readPngElements(file))).toBe(expected)
    }
    const texts = Array(1000).fill(rawChunk('tEXt', ascii('a\0b')))
    expect(await failure(() => readPngElements(join([PNG_SIGNATURE, header({}), ...texts, flat, end])))).toBe('unsupported')
    const unterminated = rawChunk('iTXt', new Uint8Array(160_000).fill(65))
    expect(openPngCover(concat(PNG_SIGNATURE, header({}), unterminated, flat, end)).parity.length).toBe(4800)
  })

  it('zlib ストリームの後ろの余分なバイトを拒否する', async () => {
    const data = zlibSync(new Uint8Array(121 * 40))
    const file = concat(PNG_SIGNATURE, header({}), rawChunk('IDAT', concat(data, data.subarray(-4))), end)
    expect(await failure(() => readPngElements(file))).toBe('unsupported')
  })

  it('横に長い画像では、幅に比例する作業領域も見積もりに入れる', async () => {
    expect(await failure(() => openPngCover(samplePng(50_000, 1), { maxMemory: 6_000_000 }))).toBe('limit')
  })

  it('要素数の上限は、画素を展開する前に調べる', async () => {
    const file = concat(PNG_SIGNATURE, header({ width: 5001, height: 5000 }), flat, end)
    expect(() => readPngElements(file)).toThrow(/要素数/)
  })

  it('差分の小さいフィルターを選ぶ', () => {
    const png = encodePng({ width: 2, height: 1, channels: 3, pixels: Uint8Array.of(200, 200, 200, 0, 0, 0), beforeData: [], afterData: [] })
    expect(unzlibSync(parsePng(png).data)[0]).toBe(0)
  })

  it('巨大な寸法は、展開する前に上限エラーにする', async () => {
    const file = concat(PNG_SIGNATURE, header({ width: 60000, height: 60000 }), flat, end)
    expect(await failure(() => readPngElements(file))).toBe('limit')
    expect(await failure(() => openPngCover(file))).toBe('limit')
  })
})

describe('PNG のメタデータ', () => {
  const text = { type: 'tEXt', data: ascii('Comment\0hi') }
  const gamma = { type: 'gAMA', data: Uint8Array.of(0, 0, 177, 143) }
  // 表示方向 6 だけを持つ、ビッグエンディアンの EXIF
  const exif = { type: 'eXIf', data: Uint8Array.of(77, 77, 0, 42, 0, 0, 0, 8, 0, 1, 1, 18, 0, 3, 0, 0, 0, 1, 0, 6, 0, 0, 0, 0, 0, 0) }
  const xmp = (body: string) => ({ type: 'iTXt', data: ascii(`XML:com.adobe.xmp\0\0\0\0\0${body}`) })
  const rewritten = (bytes: Uint8Array, options = {}) => {
    const cover = openPngCover(bytes, options)
    return { cover, types: types(cover.write(new Uint8Array(cover.parity.length), new Stream(new Uint8Array(32)))) }
  }

  it('safe-to-copy と表示関連は残し、それ以外は除去して知らせる', () => {
    const time = { type: 'tIME', data: new Uint8Array(7) }
    const png = samplePng(20, 20, { beforeData: [gamma, text], afterData: [time, exif] })
    const result = rewritten(png)
    expect(result.types).toEqual(['gAMA', 'tEXt', 'eXIf'])
    expect(result.cover.notices.join()).toContain('tIME')
  })

  it('RGB に展開するときは、色の種類に依存するチャンクを引き継がない', () => {
    const gray = [header({ color: 0 }), rawChunk('gAMA', gamma.data), rawChunk('iCCP', ascii('x\0\0')), rawChunk('sBIT', Uint8Array.of(8)),
      rawChunk('bKGD', Uint8Array.of(0, 255)), rawChunk('tEXt', text.data), pixelData(new Uint8Array(41 * 40)), end]
    const result = rewritten(concat(PNG_SIGNATURE, ...gray))
    expect(result.types).toEqual(['gAMA', 'tEXt'])
    expect(result.cover.notices.join()).toContain('iCCP')
  })

  it('--strip-metadata は色と表示方向だけを残す', () => {
    const png = samplePng(20, 20, { beforeData: [gamma, text, exif, xmp('<x/>')] })
    expect(rewritten(png, { stripMetadata: true }).types).toEqual(['gAMA', 'eXIf'])
  })

  it('C2PA は --discard-provenance でしか解除できない', async () => {
    const strip = { stripMetadata: true, stripExtras: true }
    const packed = (body: Uint8Array) => ({ type: 'iTXt', data: concat(ascii('XML:com.adobe.xmp\0\x01\0\0\0'), body) })
    const marks = [
      { type: 'caBX', data: ascii('jumb') },
      xmp('<a dcterms:provenance="https://x"/>'),
      // 接頭辞は自由に選べる
      xmp('<a xmlns:dcx="http://purl.org/dc/terms/" dcx:provenance="https://x"/>'),
      packed(zlibSync(ascii('<a dcterms:provenance="https://x"/>'))),
      // 読み切れない XMP は、来歴がないとは言い切れない
      packed(zlibSync(new Uint8Array(17 * 1024 ** 2).fill(32))),
      packed(ascii('broken')),
      packed(zlibSync(ascii('<x/>')).map((b, i, all) => (i === all.length - 1 ? b ^ 1 : b))),
      { type: 'iTXt', data: concat(ascii('XML:com.adobe.xmp\0\0\0\0\0'), Uint8Array.of(0x3c, 0xff, 0x3e)) },
    ]
    for (const mark of marks) {
      const png = samplePng(20, 20, { beforeData: [mark, gamma] })
      expect(await failure(() => openPngCover(png, strip))).toBe('unsupported')
      expect(rewritten(png, { discardProvenance: true }).types).toEqual(['gAMA'])
    }
  })

  it('IEND の後のデータは --strip-extras で捨てる', async () => {
    const png = concat(samplePng(20, 20), ascii('extra'))
    expect(await failure(() => openPngCover(png))).toBe('unsupported')
    expect(parsePng(openPngCover(png, { stripExtras: true }).write(new Uint8Array(1200), new Stream(new Uint8Array(32)))).trailing).toBe(0)
  })
})

describe('PNG の要素', () => {
  it('変更は ±1 で、0 と 255 は内側へ動き、アルファと透明画素は変わらない', () => {
    const pixels = scene(80, 60, 4)
    const cover = openPngCover(samplePng(80, 60, { channels: 4, pixels }))
    const visible = pixels.filter((_, i) => i % 4 === 3 && pixels[i] !== 0).length
    expect(cover.parity.length).toBe(visible * 3)

    const change = new Uint8Array(cover.parity.length).fill(1)
    const output = cover.write(change, new Stream(new Uint8Array(32)))
    const after = decodePixels(parsePng(output))
    const steps = new Set<number>()
    for (let i = 0; i < pixels.length; i++) {
      if (i % 4 === 3 || pixels[i | 3] === 0) expect(after[i]).toBe(pixels[i])
      else steps.add(after[i] - pixels[i])
    }
    expect([...steps].sort()).toEqual([-1, 1])
    expect(readPngElements(output).parity).toEqual(cover.parity.map((p) => p ^ 1))
  })

  it('HILL は定義どおりの素朴な計算と一致する', () => {
    const [width, height] = [23, 19]
    const pixels = scene(width, height, 3)
    const clamp = (v: number, n: number) => Math.min(n - 1, Math.max(0, v))
    const box = (f: (x: number, y: number) => number, r: number) => (x: number, y: number) => {
      let sum = 0
      for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) sum += f(clamp(x + dx, width), clamp(y + dy, height))
      return sum / (2 * r + 1) ** 2
    }
    const kernel = [-1, 2, -1, 2, -4, 2, -1, 2, -1]
    const residual = (x: number, y: number) => {
      let sum = 0
      for (let k = 0; k < 9; k++) {
        sum += kernel[k] * pixels[(clamp(y + Math.floor(k / 3) - 1, height) * width + clamp(x + (k % 3) - 1, width)) * 3 + 1]
      }
      return Math.abs(sum)
    }
    const smooth = box(residual, 1)
    const cost = box((x, y) => 1 / (smooth(x, y) + 1e-4), 7)
    const actual = hillCost(pixels, width, height, 3, 1)
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) expect(actual[y * width + x] / cost(x, y)).toBeCloseTo(1, 3)
    }
  })
})
