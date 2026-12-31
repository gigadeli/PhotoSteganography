import sharp from 'sharp'
import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { sharpCodec } from '../src/cli/sharp-codec.ts'
import { ascii, concat, join } from '../src/core/bytes.ts'
import { packContainer } from '../src/core/container.ts'
import { checkBeforeDecoding } from '../src/core/image-info.ts'
import { derive, masterKey, seal } from '../src/core/crypto.ts'
import { codedLength, convEncode, viterbi } from '../src/core/sns/conv.ts'
import { frameLength, openFrame } from '../src/core/sns/frame.ts'
import { gridFor, lowCoefficients, planeFromCoefficients, resizePlane } from '../src/core/sns/grid.ts'
import { LOW_RESOLUTION, STANDARD } from '../src/core/sns/qim.ts'
import { TRANSFORMS } from '../src/core/sns/simulate.ts'
import { demodulate, openCandidates } from '../src/core/sns/sns-mode.ts'
import { capacitySns, embedSns, extract, inspectProbe, makeProbe, simulate, type SnsProfile } from '../src/core/stego.ts'
import { failure, randomData, rawChunk, scene } from './helpers.ts'

const codec = sharpCodec
const passphrase = 'すてご'
const files = (size: number) => [{ name: 'メモ.txt', data: randomData(size, 4) }]

function photo(width: number, height: number, format: 'png' | 'jpeg' = 'jpeg') {
  const image = sharp(scene(width, height, 3), { raw: { width, height, channels: 3 } })
  return (format === 'png' ? image.png() : image.jpeg({ quality: 92 })).toBuffer()
}

describe('SNS モードの部品', () => {
  it('畳み込み符号は、軟判定で誤りを訂正して戻せる', () => {
    for (let trial = 0; trial < 20; trial++) {
      const bits = randomData(600, trial + 1).map((v) => v & 1)
      const code = convEncode(bits)
      expect(code.length).toBe(codedLength(bits.length))
      // 13 個に 1 個を逆向きにする
      const soft = Float64Array.from(code, (b, i) => (b === 1 ? -1 : 1) * ((i + trial) % 13 === 0 ? -1 : 1))
      expect(viterbi(soft, bits.length).bits).toEqual(bits)
    }
  })

  it('符号の先頭は生成多項式 171, 133 のインパルス応答になる', () => {
    const code = [...convEncode(Uint8Array.of(1))]
    const a = code.filter((_, i) => i % 2 === 0).join('')
    const b = code.filter((_, i) => i % 2 === 1).join('')
    expect([parseInt(a, 2).toString(8), parseInt(b, 2).toString(8)]).toEqual(['171', '133'])
  })

  it('DCT は正規直交で、差分から戻した画素が同じ係数になる', () => {
    const grid = { columns: 3, rows: 2 }
    const values = Float64Array.from(randomData(3 * 2 * 9), (v) => v - 128)
    const back = lowCoefficients(planeFromCoefficients(values, grid, 9), grid, 9)
    back.forEach((v, i) => expect(v).toBeCloseTo(values[i], 3))
  })

  it('リサイズは等倍で恒等、一定値を保ち、縮小は対称になる', () => {
    const plane = Float32Array.from(randomData(20 * 10))
    expect(resizePlane(plane, 20, 10, 20, 10)).toEqual(plane)
    for (const v of resizePlane(new Float32Array(200).fill(77), 20, 10, 7, 13)) expect(v).toBeCloseTo(77, 3)
    const forward = resizePlane(plane, 20, 10, 7, 3)
    const backward = resizePlane(plane.slice().reverse(), 20, 10, 7, 3).reverse()
    forward.forEach((v, i) => expect(v).toBeCloseTo(backward[i], 3))
  })

  it('縦横比を保った縮小では、短辺の丸め方によらず S±1 の候補に正しい格子が入る', () => {
    const side = fc.integer({ min: 720, max: 6000 })
    fc.assert(
      fc.property(side, side, fc.integer({ min: 720, max: 2048 }), fc.boolean(), (width, height, edge, up) => {
        const long = Math.max(width, height)
        const scale = Math.min(1, edge / long)
        const short = (Math.min(width, height) * scale) / 1
        const s = Math.max(1, up ? Math.ceil(short) : Math.floor(short))
        const l = Math.min(long, edge)
        const [w, h] = width >= height ? [l, s] : [s, l]
        for (const { longBlocks } of [STANDARD, LOW_RESOLUTION]) {
          const original = gridFor(width, height, longBlocks)
          expect([0, -1, 1].map((offset) => gridFor(w, h, longBlocks, offset))).toContainEqual(original)
        }
      }),
      { numRuns: 2000 },
    )
  })
})

describe('SNS モードの往復', () => {
  const shapes: [number, number][] = [
    [1600, 1000], [1000, 1600], [1200, 1200], [1201, 1200], [1200, 1201], [1500, 1000], [1600, 900], [1600, 667], [1333, 1000],
  ]
  it.each(shapes)('%i×%i: 縮小(短辺の切り捨てと切り上げ)と再圧縮の後に復元できる', async (width, height) => {
    const image = await photo(width, height)
    const input = files(300)
    for (const profile of ['standard', 'low-resolution'] as SnsProfile[]) {
      const { image: output } = await embedSns(image, input, { passphrase, codec, profile })
      expect(await extract(output, { passphrase, codec })).toEqual(input)
      const long = Math.max(width, height)
      for (const edge of [long, 1080, 768]) {
        const short = (Math.min(width, height) * edge) / long
        for (const s of new Set([Math.floor(short), Math.ceil(short)])) {
          const [w, h] = width >= height ? [edge, s] : [s, edge]
          const posted = await sharp(output).resize(w, h, { fit: 'fill' }).jpeg({ quality: 75 }).toBuffer()
          expect(await extract(posted, { passphrase, codec }), `${profile} ${w}×${h}`).toEqual(input)
        }
      }
    }
  })

  it('2048px を超える画像から、§9.7 のすべての変換の後に復元できる', async () => {
    const image = await photo(2600, 1733)
    for (const profile of ['standard', 'low-resolution'] as SnsProfile[]) {
      const { image: output } = await embedSns(image, files(300), { passphrase, codec, profile })
      for (const { name, transform } of TRANSFORMS) {
        const { maxEdge = 2600, quality, format } = transform
        const short = (1733 * maxEdge) / 2600
        for (const height of [Math.floor(short), Math.ceil(short)]) {
          const posted = await sharp(output).resize(maxEdge, height, { fit: 'fill' }).toFormat(format, { quality }).toBuffer()
          expect(await extract(posted, { passphrase, codec }), `${profile} ${name} ${height}`).toEqual(files(300))
        }
      }
    }
  })

  it.each([1, 2, 3, 4, 5, 6, 7, 8])('Orientation %i を画素に反映してから埋め込む', async (orientation) => {
    const image = await sharp(await photo(900, 600)).withMetadata({ orientation }).toBuffer()
    const { image: output } = await embedSns(image, files(100), { passphrase, codec })
    const { width, height, orientation: after } = await sharp(output).metadata()
    expect([width, height]).toEqual(orientation < 5 ? [900, 600] : [600, 900])
    expect(after).toBeUndefined()
    // 反転や回転を取り違えていないことを、向きを反映した元画像との差で確かめる
    const [before, now] = [await sharp(image).autoOrient().raw().toBuffer(), await sharp(output).raw().toBuffer()]
    const difference = before.reduce((sum, v, i) => sum + Math.abs(v - now[i]), 0) / before.length
    expect(difference).toBeLessThan(8)
    expect(await extract(output, { passphrase, codec })).toEqual(files(100))
  })

  it('PNG 入力、WebP と AVIF に変換された画像からの抽出に対応する', async () => {
    const { image, profile } = await embedSns(await photo(1280, 800, 'png'), files(200), { passphrase, codec })
    expect(profile).toBe('low-resolution')
    for (const posted of [sharp(image).webp({ quality: 80 }), sharp(image).avif({ quality: 60 })]) {
      expect(await extract(await posted.toBuffer(), { passphrase, codec })).toEqual(files(200))
    }
  })

  it('長辺の下限(512 / 768 px)と、720〜2048 px の画像を扱える', async () => {
    for (const edge of [512, 720, 768, 2048]) {
      const image = await photo(edge, Math.round(edge * 0.66))
      const { image: output } = await embedSns(image, files(50), { passphrase, codec })
      expect(await extract(output, { passphrase, codec })).toEqual(files(50))
    }
    expect(await capacitySns(await photo(767, 500), { codec })).toMatchObject({ standard: 0 })
    const small = await photo(511, 400)
    expect(await failure(() => embedSns(small, files(1), { passphrase, codec }))).toBe('capacity')
  })

  it('上限ちょうどは入り、1 バイト超えると容量不足になる。内容が多いと標準に切り替わる', async () => {
    const image = await photo(1600, 1000)
    const { kind: _, ...limits } = await capacitySns(image, { codec })
    expect(limits).toEqual({ standard: 1040, 'low-resolution': 680 })
    const exact = (stored: number) => [{ name: 'a', data: randomData(stored - 9) }]
    for (const [stored, profile] of [[680, 'low-resolution'], [681, 'standard'], [1040, 'standard']] as const) {
      const result = await embedSns(image, exact(stored), { passphrase, codec })
      expect([result.profile, result.stored]).toEqual([profile, stored])
      expect(await extract(result.image, { passphrase, codec })).toEqual(exact(stored))
    }
    expect(await failure(() => embedSns(image, exact(1041), { passphrase, codec }))).toBe('capacity')
    expect(await failure(() => embedSns(image, exact(681), { passphrase, codec, profile: 'low-resolution' }))).toBe('capacity')
  })

  it('誤ったパスフレーズとデータなしは同じエラーになり、正解が最下位でも見つける', async () => {
    const image = await photo(1024, 768)
    const { image: output } = await embedSns(image, files(60), { passphrase, codec })
    expect(await failure(() => extract(output, { passphrase: '違う', codec }))).toBe('no-data')
    expect(await failure(() => extract(image, { passphrase, codec }))).toBe('no-data')
    const candidates = demodulate(await codec.decode(output))
    expect(candidates.length).toBe(6)
    const opened = await Promise.all(candidates.map((c) => failure(() => openCandidates([c], passphrase))))
    const right = opened.indexOf(undefined)
    expect(opened.filter((code) => code === 'no-data')).toHaveLength(5)
    const last = [...candidates.filter((_, i) => i !== right), candidates[right]]
    expect(await openCandidates(last, passphrase)).toEqual(files(60))
  })

  it('認証できても、未知のフラグ、矛盾する長さ、非ゼロの埋め草を拒否する', async () => {
    const grid = { columns: 64, rows: 40 }
    const salt = randomData(16)
    const master = await masterKey(null, salt)
    const [key, nonce] = [derive(master, salt, 'sns-key', 32), derive(master, salt, 'sns-nonce', 24)]
    const aad = concat(ascii('PhotoSteganography/v1/sns'), Uint8Array.of(2, 64, 0, 40, 0), salt)
    const { stored } = packContainer([{ name: 'a', data: Uint8Array.of(1, 2, 3) }])
    const open = (change: (plain: Uint8Array) => void) => {
      const plain = new Uint8Array(frameLength(LOW_RESOLUTION, grid) - 32)
      plain.set([0, stored.length, 0, stored.length, 0, 0, 0, ...stored])
      change(plain)
      return openFrame(LOW_RESOLUTION, grid, concat(salt, seal(key, nonce, aad, plain)), null)
    }
    expect(await open(() => {})).toHaveLength(1)
    expect(await open((p) => (p[0] = 2))).toBeNull()
    expect(await open((p) => (p[3] += 1))).toBeNull()
    expect(await open((p) => p.fill(255, 1, 3))).toBeNull()
    expect(await open((p) => (p[p.length - 1] = 1))).toBeNull()
    expect(await open((p) => (p[7 + stored.length] = 1))).toBeNull()
    expect(await failure(() => open((p) => p.set([1, 255, 255, 255, 255], 0)))).toBeUndefined()
  })

  it('PNG に変換された画像では、ファイルモードと同じ構造の検査をする', async () => {
    const { image } = await embedSns(await photo(800, 600), files(40), { passphrase, codec })
    const png = new Uint8Array(await sharp(image).png().toBuffer())
    expect(await extract(png, { passphrase, codec })).toEqual(files(40))
    const broken = rawChunk('tEXt', ascii('a\0b'))
    broken[broken.length - 1] ^= 1
    const bad = concat(png.subarray(0, 33), broken, png.subarray(33))
    for (const run of [() => extract(bad, { passphrase, codec }), () => capacitySns(bad, { codec }), () => makeProbe(bad, { codec })]) {
      expect(await failure(run)).toBe('unsupported')
    }
  })

  it('復号器に渡す前に、JPEG の構造と、各形式の寸法を調べる', async () => {
    const { image } = await embedSns(await photo(800, 600), files(40), { passphrase, codec })
    const padded = (count: number) =>
      join([image.subarray(0, 2), ...Array(count).fill(Uint8Array.of(0xff, 0xfe, 0, 2)), image.subarray(2)])
    expect(await extract(padded(1900), { passphrase, codec })).toEqual(files(40))
    for (const run of [() => extract(padded(2001), { passphrase, codec }), () => capacitySns(padded(2001), { codec })]) {
      expect(await failure(run)).toBe('unsupported')
    }

    let decoded = 0
    const counting: typeof codec = { ...codec, decode: (bytes) => (decoded++, codec.decode(bytes)) }
    const huge = sharp({ create: { width: 12_000, height: 9_000, channels: 3, background: '#57a' }, limitInputPixels: false })
    const small = sharp(image).resize(640, 427, { fit: 'fill' })
    const encoders = [(i: typeof huge) => i.png(), (i: typeof huge) => i.jpeg(), (i: typeof huge) => i.webp({ effort: 0 }), (i: typeof huge) => i.webp({ lossless: true, effort: 0 })]
    for (const [i, encode] of encoders.entries()) {
      const bytes = new Uint8Array(await encode(huge.clone()).toBuffer())
      expect(await failure(() => inspectProbe(bytes, counting)), `${i}`).toBe('limit')
      expect(await inspectProbe(new Uint8Array(await encode(small.clone()).toBuffer()), codec)).toMatchObject({ width: 640, height: 427 })
    }
    expect(decoded).toBe(0)
  })

  it('走査の後のマーカーの前に埋め草があっても、JPEG の構造を正しくたどる', async () => {
    const { image } = await embedSns(await photo(800, 600), files(40), { passphrase, codec })
    // 走査の終わり(EOI)の前に埋め草を置き、その前にセグメントを足す
    const end = image.length - 2
    const withTail = (count: number) =>
      join([image.subarray(0, end), Uint8Array.of(0xff, 0xff), ...Array(count).fill(Uint8Array.of(0xff, 0xfe, 0, 2)), image.subarray(end)])
    expect(() => checkBeforeDecoding(withTail(10), 'JPEG')).not.toThrow()
    expect(() => checkBeforeDecoding(withTail(2001), 'JPEG')).toThrow('セグメントが多すぎます')
  })

  it('AVIF の寸法は、箱の構造をたどって読み、似た文字列に惑わされない', async () => {
    const make = async (width: number, height: number) =>
      new Uint8Array(await sharp({ create: { width, height, channels: 3, background: '#57a' } }).avif({ effort: 0 }).toBuffer())
    const box = (type: string, body: Uint8Array) => concat(u32be(body.length + 8), ascii(type), body)
    const u32be = (v: number) => Uint8Array.of(v >>> 24, v >>> 16, v >>> 8, v)
    /** ftyp の直後に箱を挟む。寸法を調べるだけなので、画像データの位置のずれは問わない */
    const inserted = (avif: Uint8Array, extra: Uint8Array) => {
      const at = (avif[2] << 8) | avif[3]
      return concat(avif.subarray(0, at), extra, avif.subarray(at))
    }
    const small = await make(64, 48)
    const decoy = (width: number, height: number) => box('free', concat(ascii('....ispe'), new Uint8Array(4), u32be(width), u32be(height)))
    expect(() => checkBeforeDecoding(inserted(small, decoy(60_000, 60_000)), 'AVIF')).not.toThrow()
    expect(() => checkBeforeDecoding(inserted(small, box('free', new Uint8Array(2 << 20))), 'AVIF')).not.toThrow()
    expect(() => checkBeforeDecoding(small.subarray(0, 60), 'AVIF')).toThrow('寸法')

    const huge = small.slice()
    const at = Buffer.from(huge).indexOf('ispe')
    huge.set([...u32be(12_000), ...u32be(9_000)], at + 8)
    expect(() => checkBeforeDecoding(inserted(huge, decoy(10, 10)), 'AVIF')).toThrow('大きすぎます')
  })

  it('主ブランドが avif でない AVIF も、互換ブランドで見分ける', async () => {
    const { image } = await embedSns(await photo(800, 600), files(40), { passphrase, codec })
    const avif = new Uint8Array(await sharp(image).avif({ quality: 70 }).toBuffer())
    avif.set(ascii('mif1'), 8)
    expect(String.fromCharCode(...avif.subarray(16, avif[3]))).toContain('avif')
    expect(await extract(avif, { passphrase, codec })).toEqual(files(40))
  })

  it('透過画像は拒否し、背景色を指定すれば合成して処理する', async () => {
    const [width, height] = [800, 600]
    const image = await sharp(scene(width, height, 4), { raw: { width, height, channels: 4 } }).png().toBuffer()
    expect(await failure(() => embedSns(image, files(9), { passphrase, codec }))).toBe('unsupported')
    const { image: output } = await embedSns(image, files(9), { passphrase, codec, background: [255, 255, 255] })
    expect(await extract(output, { passphrase, codec })).toEqual(files(9))
  })

  it('白と黒だけの画像でも、--headroom を使えば縮小に耐える', async () => {
    const [width, height] = [1600, 1000]
    const pixels = new Uint8Array(width * height * 3)
    for (let i = 0; i < width * height; i++) {
      const [x, y] = [i % width, Math.floor(i / width)]
      pixels.fill(((x >> 4) * 7 + (y >> 5) * 13) % 5 === 0 ? 0 : 255, i * 3, i * 3 + 3)
    }
    const image = await sharp(pixels, { raw: { width, height, channels: 3 } }).png().toBuffer()
    const { image: output } = await embedSns(image, files(200), { passphrase, codec, headroom: true })
    const posted = await codec.transform(output, { maxEdge: 1080, format: 'jpeg', quality: 70 })
    expect(await extract(posted, { passphrase, codec })).toEqual(files(200))
  })

  it('--max-edge で縮小してから埋め込む', async () => {
    const { image } = await embedSns(await photo(1600, 1000), files(20), { passphrase, codec, maxEdge: 1280 })
    expect(await sharp(image).metadata()).toMatchObject({ width: 1280, height: 800 })
  })
})

describe('模擬変換と probe', () => {
  it('模擬変換の結果は、実際に取り出せるかどうかと一致する', async () => {
    const { image, embedded } = await embedSns(await photo(1600, 1000), files(300), { passphrase, codec })
    const rows = await simulate(image, embedded, codec)
    expect(rows.map((row) => row.name)).toEqual(TRANSFORMS.map((t) => t.name))
    for (const [i, { transform }] of TRANSFORMS.entries()) {
      const code = await failure(async () => extract(await codec.transform(image, transform), { passphrase, codec }))
      expect(code === undefined, rows[i].name).toBe(rows[i].result!.recovered)
      expect(rows[i].result!.errorRate).toBeLessThan(0.3)
    }
  })

  it('変換できない形式があっても、ほかの変換の結果を返す', async () => {
    const { image, embedded } = await embedSns(await photo(800, 600), files(30), { passphrase, codec })
    const limited: typeof codec = {
      ...codec,
      transform: async (bytes, transform) => {
        if (transform.format === 'webp') throw new Error('この環境では WebP を書けない')
        return codec.transform(bytes, transform)
      },
    }
    const rows = await simulate(image, embedded, limited)
    expect(rows.filter((row) => row.result === null).map((row) => row.name)).toEqual(['1080px WebP q75'])
  })

  it('probe は、試験画像の寸法、プロファイル、誤り率を報告する', async () => {
    const image = await photo(1600, 1000)
    for (const profile of ['standard', 'low-resolution'] as SnsProfile[]) {
      const probe = await makeProbe(image, { codec, profile })
      const posted = await codec.transform(probe.image, { maxEdge: 1080, format: 'jpeg', quality: 70 })
      const report = await inspectProbe(posted, codec)
      expect(report).toMatchObject({ width: 1080, height: 675, profile, recovered: true })
      expect(report.errorRate).toBeLessThan(0.2)
    }
    expect(await inspectProbe(image, codec)).toMatchObject({ profile: null, recovered: false })
  })
})
