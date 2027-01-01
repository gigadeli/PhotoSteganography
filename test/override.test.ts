import * as fc from 'fast-check'
import sharp from 'sharp'
import { describe, expect, it } from 'vitest'
import { sharpCodec as codec } from '../src/cli/sharp-codec.ts'
import { decodeJpeg } from '../src/core/jpeg/codec.ts'
import { bitTable, extractOverride, LIMITS, nearest, overrideCapacity, Walk } from '../src/core/override.ts'
import { decodePixels, parsePng } from '../src/core/png/codec.ts'
import { TRANSFORMS } from '../src/core/sns/simulate.ts'
import { COARSE, demodulateOverride, FINE, overrideGrid, overrideSizes } from '../src/core/sns/override.ts'
import { capacity, capacitySns, embed, embedSns, extract } from '../src/core/stego.ts'
import { failure, randomData, samplePng, scene } from './helpers.ts'

const passphrase = 'うわがき'
const exact = (stored: number, seed = 4) => [{ name: 'a', data: randomData(stored - 9, seed) }]
const photo = (width: number, height: number, quality = 90) =>
  sharp(scene(width, height, 3, 3), { raw: { width, height, channels: 3 } }).jpeg({ quality }).toBuffer()

describe('オーバーライドの部品', () => {
  it('書き込む値は、範囲の中で余りが一致する最も近い値になる', () => {
    const range = fc.constantFrom([0, 255], [-1023, 1023])
    fc.assert(
      fc.property(range, fc.double({ min: 0, max: 1, noNaN: true }), fc.integer({ min: 1, max: 6 }), fc.nat(), ([min, max], at, bits, seed) => {
        const value = Math.round(min + at * (max - min))
        const symbol = seed % 2 ** bits
        const next = nearest(value, bits, symbol, min, max)
        const candidates = Array.from({ length: max - min + 1 }, (_, i) => min + i).filter((v) => (v & (2 ** bits - 1)) === symbol)
        expect(candidates).toContain(next)
        expect(Math.abs(next - value)).toBe(Math.min(...candidates.map((v) => Math.abs(v - value))))
      }),
    )
  })

  it('1 要素のビット数は、誤差の幅を超えない最大の数になる', () => {
    for (const limit of LIMITS) {
      const table = bitTable(limit)
      for (const scale of [...Array(256).keys(), 256, 1000, 65535]) {
        if (scale === 0) continue
        if (table[scale] > 0) expect(scale * 2 ** table[scale]).toBeLessThanOrEqual(limit)
        expect(scale * 2 ** (table[scale] + 1)).toBeGreaterThan(limit)
      }
    }
  })

  it.each([1, 2, 3, 385, 1000, 4096, 99_991])('n = %i の全要素を 1 回ずつ訪れる', (n) => {
    const order = new Walk(n)
    expect(new Set(Array.from({ length: n }, () => order.next())).size).toBe(n)
  })
})

describe('ファイルモードのオーバーライド', () => {
  const images: [string, () => Promise<Uint8Array>, number][] = [
    ['PNG RGB', async () => samplePng(120, 90), 10],
    ['PNG RGBA', async () => samplePng(120, 90, { channels: 4 }), 10],
    ['JPEG 4:2:0', async () => new Uint8Array(await photo(400, 300)), 5],
    ['JPEG グレー', async () => new Uint8Array(await sharp(await photo(400, 300)).grayscale().jpeg({ quality: 92 }).toBuffer()), 5],
    ['JPEG プログレッシブ', async () => new Uint8Array(await sharp(await photo(401, 299)).jpeg({ quality: 85, progressive: true }).toBuffer()), 5],
  ]
  it.each(images)('%s: 上限ちょうどまで入り、1 バイト超えると容量不足になる', async (_, make, times) => {
    const image = await make()
    const { capacity: limit } = capacity(image, { override: true })
    expect(limit).toBeGreaterThan(capacity(image).capacity * times)
    for (const stored of [9, 500, limit]) {
      const { image: output, notices } = await embed(image, exact(stored), { passphrase, override: true })
      expect(await extract(output, { passphrase, codec })).toEqual(exact(stored))
      expect(notices.join()).toContain('画質が下がっています')
      // ほかのデコーダーでも読める
      expect(await sharp(output).metadata()).toMatchObject(await sharp(image).metadata().then(({ width, height }) => ({ width, height })))
    }
    expect(await failure(() => embed(image, exact(limit + 1), { passphrase, override: true }))).toBe('capacity')
  })

  it('PNG は、内容が少ないほど変化が小さく、アルファ値と透明な画素を変えない', async () => {
    const image = samplePng(120, 90, { channels: 4 })
    const before = decodePixels(parsePng(image))
    const { capacity: limit } = capacity(image, { override: true })
    let previous = 0
    for (const share of [0.1, 0.3, 0.6, 1]) {
      const { image: output } = await embed(image, exact(Math.floor(limit * share)), { passphrase, override: true })
      const after = decodePixels(parsePng(output))
      let sum = 0
      for (let i = 0; i < before.length; i += 4) {
        expect(after[i + 3]).toBe(before[i + 3])
        for (let c = i; c < i + 3; c++) {
          if (before[i + 3] === 0) expect(after[c]).toBe(before[c])
          sum += (after[c] - before[c]) ** 2
        }
      }
      expect(sum).toBeGreaterThan(previous)
      previous = sum
    }
  })

  it('JPEG は、量子化表と DC 係数を変えず、変化を誤差の幅に収める', async () => {
    const image = new Uint8Array(await photo(400, 300))
    const { capacity: limit } = capacity(image, { override: true })
    const { image: output } = await embed(image, exact(Math.floor(limit / 3)), { passphrase, override: true })
    const [before, after] = [image, output].map((bytes) => decodeJpeg(bytes, () => {}))
    let largest = 0
    for (const [c, { quant, coefficients }] of before.components.entries()) {
      expect(after.components[c].quant).toEqual(quant)
      coefficients.forEach((value, i) => {
        const change = Math.abs(value - after.components[c].coefficients[i])
        if (i % 64 === 0) expect(change).toBe(0)
        // salt とヘッダの 1 ビットは、刻みの大きさによらず置く
        else if (change > 1) largest = Math.max(largest, change * quant[i % 64])
      })
    }
    expect(largest).toBeGreaterThan(1)
    expect(largest).toBeLessThanOrEqual(LIMITS.at(-1)! / 2)
  })

  it('文章も入れられ、誤ったパスフレーズ、改変、通常の画像は「データなし」になる', async () => {
    const image = samplePng(120, 90)
    const { image: output } = await embed(image, '上書きの文章', { passphrase, override: true })
    expect(await extract(output, { passphrase })).toBe('上書きの文章')
    expect(await failure(() => extract(output, { passphrase: '違う' }))).toBe('no-data')
    expect(await failure(() => extract(image, { passphrase }))).toBe('no-data')
    // 上限まで入れると、すべての画素の下位 6 ビットに意味がある
    const { image: full } = await embed(image, exact(capacity(image, { override: true }).capacity), { passphrase, override: true })
    const pixels = decodePixels(parsePng(full))
    for (const at of [0, 5000, 20_000]) {
      const broken = pixels.slice()
      broken[at] ^= 1
      expect(await failure(() => extract(samplePng(120, 90, { pixels: broken }), { passphrase }))).toBe('no-data')
    }
  })

  it('量子化幅が 16 bit の JPEG でも、必ず「データなし」で終わる', async () => {
    for (const scale of [256, 65535]) {
      const raw = { format: 2, count: 5000, min: -1023, max: 1023, read: () => 0, scale: () => scale, scales: new Map([[scale, 5000]]) }
      expect(overrideCapacity(raw)).toBeLessThan(0)
      expect(await failure(() => extractOverride(raw, null))).toBe('no-data')
    }
  })

  it('通常のほうが多く入る低画質の JPEG では、上限が減らず、通常の方法でも埋め込める', async () => {
    const noise = sharp(randomData(512 * 512 * 3, 5), { raw: { width: 512, height: 512, channels: 3 } })
    const image = new Uint8Array(await noise.jpeg({ quality: 16 }).toBuffer())
    const normal = capacity(image)
    expect(normal.overrideCapacity).toBe(normal.capacity)
    expect(capacity(image, { override: true }).capacity).toBe(normal.capacity)
    const { image: output, notices } = await embed(image, exact(normal.capacity), { passphrase, override: true })
    expect(await extract(output, { passphrase })).toEqual(exact(normal.capacity))
    expect(notices.join()).not.toContain('オーバーライド')
    // 少ない内容なら、オーバーライドの方法を使う
    expect((await embed(image, 'a', { passphrase, override: true })).notices.join()).toContain('オーバーライド')
  })

  it('オーバーライドには要素が多すぎる JPEG でも、通常の方法は使える', async () => {
    const patch = await sharp(scene(320, 320, 3, 3), { raw: { width: 320, height: 320, channels: 3 } }).png().toBuffer()
    const blank = sharp({ create: { width: 5120, height: 5000, channels: 3, background: '#fff' } }).composite([{ input: patch, left: 0, top: 0 }])
    const image = new Uint8Array(await blank.jpeg({ quality: 90, chromaSubsampling: '4:4:4' }).toBuffer())
    const { capacity: limit, overrideCapacity: extended } = capacity(image)
    expect(limit).toBeGreaterThan(0)
    expect(extended).toBe(limit)
    const { image: output } = await embed(image, 'a', { passphrase, override: true })
    expect(await extract(output, { passphrase })).toBe('a')
    expect(await failure(() => extract(image, { passphrase }))).toBe('no-data')
  }, 120_000)

  it('文章 1 文字だけが入る大きさから使える', async () => {
    const image = samplePng(137, 1)
    expect(capacity(image, { override: true }).capacity).toBe(4)
    const { image: output } = await embed(image, 'a', { passphrase, override: true })
    expect(await extract(output, { passphrase })).toBe('a')
    expect(await failure(() => embed(image, exact(9), { passphrase, override: true }))).toBe('capacity')
  })

  it('管理情報も入らない小さな画像は、容量 0 になる', async () => {
    const tiny = samplePng(11, 11)
    expect(capacity(tiny, { override: true }).capacity).toBe(0)
    expect(await failure(() => embed(tiny, 'a', { passphrase, override: true }))).toBe('capacity')
  })
})

describe('SNS モードのオーバーライド', () => {
  it('通常の 80 倍以上入り、上限まで入れても 1080px 以上の変換から復元できる', async () => {
    const image = await photo(1600, 1000)
    const [normal, { capacity: limit }] = [await capacitySns(image, { codec }), await capacitySns(image, { codec, override: true })]
    expect(limit).toBeGreaterThan(normal.capacity * 80)
    const { image: output, simulation } = await embedSns(image, exact(limit), { passphrase, codec, override: true })
    for (const [i, { transform }] of TRANSFORMS.entries()) {
      if ((transform.maxEdge ?? Infinity) < 1080) continue
      expect(simulation[i].result!.recovered).toBe(true)
      expect(await extract(await codec.transform(output, transform), { passphrase, codec })).toEqual(exact(limit))
    }
    expect(await failure(() => extract(output, { passphrase: '違う', codec }))).toBe('no-data')
    expect(await failure(() => embedSns(image, exact(limit + 1), { passphrase, codec, override: true }))).toBe('capacity')
  }, 240_000)

  it.each([[1600, 1000], [1000, 1600], [1201, 1200], [900, 600]])('%i×%i: robust なら、短辺の丸め方によらず 720px でも復元できる', async (width, height) => {
    const image = await photo(width, height)
    const { image: output } = await embedSns(image, exact(1500), { passphrase, codec, override: true, robust: true })
    const long = Math.max(width, height)
    const short = (Math.min(width, height) * 720) / long
    for (const s of new Set([Math.floor(short), Math.ceil(short)])) {
      const [w, h] = width >= height ? [720, s] : [s, 720]
      const posted = await sharp(output).resize(w, h, { fit: 'fill' }).jpeg({ quality: 70 }).toBuffer()
      expect(await extract(posted, { passphrase, codec }), `${w}×${h}`).toEqual(exact(1500))
    }
  }, 120_000)

  it('真っ白な画像でも復元できる。今の内容が入らない設定は勧めない', async () => {
    const image = await sharp({ create: { width: 1200, height: 800, channels: 3, background: '#fff' } }).png().toBuffer()
    const { capacity: robust } = await capacitySns(image, { codec, override: true, robust: true })
    const { image: heavy, notices, simulation } = await embedSns(image, exact(robust + 5000), { passphrase, codec, override: true })
    expect(simulation.at(-1)!.result!.recovered).toBe(false)
    expect(notices.join()).toContain(`中身を圧縮後で ${robust.toLocaleString('en-US')} バイトまでに減らして`)
    expect(await extract(heavy, { passphrase, codec })).toEqual(exact(robust + 5000))
    const { image: output } = await embedSns(image, exact(2000), { passphrase, codec, override: true })
    expect(await extract(await codec.transform(output, { maxEdge: 1080, format: 'webp', quality: 75 }), { passphrase, codec })).toEqual(exact(2000))
  }, 240_000)

  it('オーバーライドでない画像には、同期列を見つけない', async () => {
    const image = await photo(1200, 800)
    const { image: normal } = await embedSns(image, '通常の文章', { passphrase, codec })
    for (const bytes of [image, normal, await sharp({ create: { width: 800, height: 600, channels: 3, background: '#808080' } }).png().toBuffer()]) {
      expect([...demodulateOverride(await codec.decode(bytes))]).toEqual([])
    }
    expect(await extract(normal, { passphrase, codec })).toBe('通常の文章')
  })

  it('小さな画像では粗い格子に切り替え、小さすぎる画像は拒否する', async () => {
    expect(overrideGrid({ width: 1023, height: 700 }, FINE)).toBeNull()
    expect(overrideSizes(overrideGrid({ width: 1023, height: 700 }, COARSE)!, COARSE).length).toBeGreaterThan(5)
    expect(overrideGrid({ width: 1600, height: 300 }, COARSE)).toBeNull()
    // 細長い画像ではオーバーライドの格子を使えないので、通常の方法で埋め込む
    const banner = await photo(1600, 300)
    const normal = await capacitySns(banner, { codec, robust: true })
    expect(normal.overrideCapacity).toBe(normal.capacity)
    const { image: output } = await embedSns(banner, 'a', { passphrase, codec, override: true, robust: true })
    expect(await extract(output, { passphrase, codec })).toBe('a')
    // さらに細長いと、オーバーライドだけが使える
    const ribbon = await capacitySns(await photo(1024, 64), { codec })
    expect(ribbon.capacity).toBe(0)
    expect(ribbon.overrideCapacity).toBeGreaterThan(0)
    expect(await failure(async () => embedSns(await photo(500, 400), 'a', { passphrase, codec, override: true }))).toBe('capacity')
  })
})
