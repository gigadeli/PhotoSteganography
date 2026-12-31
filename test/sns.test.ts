import sharp from 'sharp'
import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { sharpCodec } from '../src/cli/sharp-codec.ts'
import { ascii, concat, join } from '../src/core/bytes.ts'
import { packContainer } from '../src/core/container.ts'
import { checkBeforeDecoding } from '../src/core/image-info.ts'
import { derive, masterKey, seal } from '../src/core/crypto.ts'
import { codedLength, convEncode, viterbi } from '../src/core/sns/conv.ts'
import { FRAME_OVERHEAD, FRAME_SIZES, frameSizes, hasValidChecksum, openFrame, withChecksum } from '../src/core/sns/frame.ts'
import { gridFor, lowCoefficients, planeFromCoefficients, resizePlane } from '../src/core/sns/grid.ts'
import { MAX_COEFFICIENTS, Projection } from '../src/core/sns/projection.ts'
import { measure, simulate, TRANSFORMS } from '../src/core/sns/simulate.ts'
import { demodulate, embedFrame, openCandidates, snsGrid, STEPS } from '../src/core/sns/sns-mode.ts'
import { capacitySns, embedSns, extract, inspectProbe, makeProbe } from '../src/core/stego.ts'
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
      expect(viterbi(soft, bits.length)).toEqual(bits)
    }
  })

  it('符号の先頭は生成多項式 2335, 3661 のインパルス応答になる', () => {
    const code = [...convEncode(Uint8Array.of(1))]
    const a = code.filter((_, i) => i % 2 === 0).join('')
    const b = code.filter((_, i) => i % 2 === 1).join('')
    expect([parseInt(a, 2).toString(8), parseInt(b, 2).toString(8)]).toEqual(['2335', '3661'])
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
        expect([0, -1, 1].map((offset) => gridFor(w, h, offset))).toContainEqual(gridFor(width, height))
      }),
      { numRuns: 2000 },
    )
  })

  it('射影は、どの長さでも行が正規直交し、転置で元に戻る', () => {
    for (const grid of [{ columns: 28, rows: 18 }, { columns: 6, rows: 28 }]) {
      for (const size of frameSizes(grid)) {
        const projection = new Projection(grid, codedLength(size * 8))
        const values = Float64Array.from({ length: projection.codeLength }, (_, i) => Math.sin(i * i))
        const back = projection.forward(projection.adjoint(values))
        for (let i = 0; i < values.length; i++) expect(Math.abs(back[i] - values[i])).toBeLessThan(1e-9)
        // 抽出側は、係数を多めに求めておいて使い回す
        const wide = Float64Array.from({ length: grid.columns * grid.rows * MAX_COEFFICIENTS }, (_, i) => Math.cos(i))
        const { coefficients: k } = projection
        const narrow = Float64Array.from({ length: grid.columns * grid.rows * k }, (_, i) => wide[Math.floor(i / k) * MAX_COEFFICIENTS + (i % k)])
        expect(projection.forward(wide, MAX_COEFFICIENTS)).toEqual(projection.forward(narrow))
      }
    }
  })

  it('格子の点へ動かした値は、運ぶビットの軟値が ±1 になる', () => {
    const grid = { columns: 28, rows: 18 }
    const code = convEncode(randomData(64 * 8).map((v) => v & 1))
    const projection = new Projection(grid, code.length)
    const values = Float64Array.from({ length: code.length }, (_, i) => 300 * Math.sin(i * 7))
    for (const step of STEPS) {
      const shift = projection.shiftTo(code, values, step)
      expect(Math.max(...shift.map(Math.abs))).toBeLessThanOrEqual(step / 2 + 1e-9)
      projection.soften(values.map((v, i) => v + shift[i]), step).forEach((v, i) => expect(v).toBeCloseTo(code[i] === 1 ? -1 : 1, 9))
    }
  })

  it('検査値は CRC-16/CCITT-FALSE で、どの 1 ビットの違いも見つける', () => {
    expect([...withChecksum(ascii('123456789')).subarray(9)]).toEqual([0xb1, 0x29])
    const frame = withChecksum(randomData(62))
    expect(hasValidChecksum(frame)).toBe(true)
    for (let bit = 0; bit < frame.length * 8; bit++) {
      const broken = frame.slice()
      broken[bit >> 3] ^= 1 << (bit & 7)
      expect(hasValidChecksum(broken)).toBe(false)
    }
  })
})

/** 明るさの変化の二乗平均の平方根 */
function brightnessChange(before: Uint8Array, after: Uint8Array): number {
  let sum = 0
  for (let i = 0; i < before.length; i += 3) {
    const change = [0.299, 0.587, 0.114].reduce((total, weight, c) => total + weight * (after[i + c] - before[i + c]), 0)
    sum += change * change
  }
  return Math.sqrt((sum * 3) / before.length)
}

describe('SNS モードの往復', () => {
  const shapes: [number, number][] = [
    [1600, 1000], [1000, 1600], [1200, 1200], [1201, 1200], [1200, 1201], [1500, 1000], [1600, 900], [1600, 667], [1333, 1000],
  ]
  it.each(shapes)('%i×%i: 縮小(短辺の切り捨てと切り上げ)と再圧縮の後に復元できる', async (width, height) => {
    const image = await photo(width, height)
    const input = files(120)
    for (const robust of [false, true]) {
      const { image: output } = await embedSns(image, input, { passphrase, codec, robust })
      expect(await extract(output, { passphrase, codec })).toEqual(input)
      const long = Math.max(width, height)
      for (const edge of robust ? [long, 1080, 720] : [long, 1080]) {
        const short = (Math.min(width, height) * edge) / long
        for (const s of new Set([Math.floor(short), Math.ceil(short)])) {
          const [w, h] = width >= height ? [edge, s] : [s, edge]
          const posted = await sharp(output).resize(w, h, { fit: 'fill' }).jpeg({ quality: 75 }).toBuffer()
          expect(await extract(posted, { passphrase, codec }), `${robust} ${w}×${h}`).toEqual(input)
        }
      }
    }
  })

  it('2048px を超える画像から、§9.7 の変換の後に復元できる。720px は、復元を優先した場合だけ保証する', async () => {
    const image = await photo(2600, 1733)
    for (const robust of [false, true]) {
      const { image: output, simulation } = await embedSns(image, files(120), { passphrase, codec, robust })
      expect(simulation.map((row) => row.name)).toEqual(TRANSFORMS.map((t) => t.name))
      for (const { name, transform } of TRANSFORMS) {
        const { maxEdge = 2600, quality, format } = transform
        if (!robust && maxEdge < 1080) continue
        const short = (1733 * maxEdge) / 2600
        for (const height of [Math.floor(short), Math.ceil(short)]) {
          const posted = await sharp(output).resize(maxEdge, height, { fit: 'fill' }).toFormat(format, { quality }).toBuffer()
          expect(await extract(posted, { passphrase, codec }), `${robust} ${name} ${height}`).toEqual(files(120))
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
    expect(difference).toBeLessThan(3)
    expect(await extract(output, { passphrase, codec })).toEqual(files(100))
  })

  it('PNG 入力、WebP と AVIF に変換された画像からの抽出に対応する', async () => {
    const { image } = await embedSns(await photo(1280, 800, 'png'), files(100), { passphrase, codec })
    for (const posted of [sharp(image).webp({ quality: 80 }), sharp(image).avif({ quality: 60 })]) {
      expect(await extract(await posted.toBuffer(), { passphrase, codec })).toEqual(files(100))
    }
  })

  it('長辺の下限(512 px)と、720〜2048 px の画像を扱える。小さすぎる画像と細長すぎる画像は拒否する', async () => {
    for (const edge of [512, 720, 768, 2048]) {
      const image = await photo(edge, Math.round(edge * 0.66))
      const { image: output } = await embedSns(image, files(50), { passphrase, codec })
      expect(await extract(output, { passphrase, codec })).toEqual(files(50))
    }
    for (const image of [await photo(511, 400), await photo(1600, 60)]) {
      expect(await failure(() => embedSns(image, files(1), { passphrase, codec }))).toBe('capacity')
      expect(await failure(() => capacitySns(image, { codec }))).toBe('capacity')
    }
  })

  it('上限ちょうどは入り、1 バイト超えると容量不足になる。フレームは、内容が入る最も短いものを使う', async () => {
    const image = await photo(1600, 1000)
    expect(await capacitySns(image, { codec })).toMatchObject({ capacity: 407, recommended: 183 })
    const exact = (stored: number) => [{ name: 'a', data: randomData(stored - 9) }]
    for (const [stored, size] of [[64 - FRAME_OVERHEAD, 64], [64 - FRAME_OVERHEAD + 1, 80], [183, 224], [407, 448]]) {
      const result = await embedSns(image, exact(stored), { passphrase, codec })
      expect(result.stored).toBe(stored)
      // 16 ビットの検査値は、ほかの長さでもまれに偶然合う。そのような候補は、この後の認証で外れる
      expect([...demodulate(await codec.decode(result.image))].map((c) => c.frame.length)).toContain(size)
      expect(result.notices.join().includes('埋め込む量が多い')).toBe(stored > 183)
      expect(await extract(result.image, { passphrase, codec })).toEqual(exact(stored))
    }
    expect(await failure(() => embedSns(image, exact(408), { passphrase, codec }))).toBe('capacity')
  })

  it('誤ったパスフレーズとデータなしは同じエラーになり、無関係な候補が先にあっても見つける', async () => {
    const image = await photo(1024, 768)
    const { image: output } = await embedSns(image, files(60), { passphrase, codec })
    expect(await failure(() => extract(output, { passphrase: '違う', codec }))).toBe('no-data')
    expect(await failure(() => extract(image, { passphrase, codec }))).toBe('no-data')
    const candidates = [...demodulate(await codec.decode(output))]
    expect(candidates).toHaveLength(1)
    // 検査値が偶然合った、無関係なフレーム
    const decoy = { ...candidates[0], frame: withChecksum(randomData(94)) }
    expect(await openCandidates([decoy, ...candidates], passphrase)).toEqual(files(60))
    expect(await failure(() => openCandidates([decoy], passphrase))).toBe('no-data')
  })

  it('検査値が合っても、改変したフレームは認証で拒否する', async () => {
    const { image: output } = await embedSns(await photo(1024, 768), files(60), { passphrase, codec })
    const [good] = demodulate(await codec.decode(output))
    for (const at of [0, 20, good.frame.length - 3]) {
      const body = good.frame.slice(0, -2)
      body[at] ^= 1
      expect(await openFrame(good.grid, withChecksum(body), passphrase)).toBeNull()
    }
    expect(await openFrame({ ...good.grid, rows: good.grid.rows + 1 }, good.frame, passphrase)).toBeNull()
  })

  it('認証できても、未知のフラグ、矛盾する長さ、非ゼロの埋め草を拒否する', async () => {
    const grid = { columns: 28, rows: 18 }
    const [salt, size] = [randomData(16), 96]
    const master = await masterKey(null, salt)
    const [key, nonce] = [derive(master, salt, 'sns-key', 32), derive(master, salt, 'sns-nonce', 24)]
    const aad = concat(ascii('PhotoSteganography/v1/sns'), Uint8Array.of(28, 0, 18, 0, size, 0), salt)
    const { stored } = packContainer([{ name: 'a', data: Uint8Array.of(1, 2, 3) }])
    const open = (change: (plain: Uint8Array) => void) => {
      const plain = new Uint8Array(size - 34)
      plain.set([0, stored.length, 0, stored.length, 0, 0, 0, ...stored])
      change(plain)
      return openFrame(grid, withChecksum(concat(salt, seal(key, nonce, aad, plain))), null)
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

  it('白と黒だけの画像でも、縮小に耐え、白地は白く、黒は黒いまま', async () => {
    const [width, height] = [1600, 1000]
    const pixels = new Uint8Array(width * height * 3)
    for (let i = 0; i < width * height; i++) {
      const [x, y] = [i % width, Math.floor(i / width)]
      pixels.fill(((x >> 4) * 7 + (y >> 5) * 13) % 5 === 0 ? 0 : 255, i * 3, i * 3 + 3)
    }
    const image = await sharp(pixels, { raw: { width, height, channels: 3 } }).png().toBuffer()
    const { image: output } = await embedSns(image, files(60), { passphrase, codec })
    const posted = await codec.transform(output, { maxEdge: 1080, format: 'jpeg', quality: 70 })
    expect(await extract(posted, { passphrase, codec })).toEqual(files(60))
    expect(brightnessChange(pixels, await sharp(output).raw().toBuffer())).toBeLessThan(1.5)
  })

  it('明るさをほとんど変えない。平坦な部分の色の変化も小さい', async () => {
    const [width, height] = [1600, 1000]
    // なだらかな空のような階調
    const pixels = Uint8Array.from({ length: width * height * 3 }, (_, i) => {
      const y = Math.floor(i / 3 / width)
      return [110, 150, 200][i % 3] + (y * 40) / height
    })
    const image = await sharp(pixels, { raw: { width, height, channels: 3 } }).png().toBuffer()
    const { image: output, strength } = await embedSns(image, files(60), { passphrase, codec })
    expect(strength).toBe(1)
    const after = await sharp(output).raw().toBuffer()
    expect(brightnessChange(pixels, after)).toBeLessThan(1)
    const blue = pixels.reduce((sum, v, i) => sum + (i % 3 === 2 ? (v - after[i]) ** 2 : 0), 0)
    expect(Math.sqrt(blue / (width * height))).toBeLessThan(3)
  })

  it('単色の小さな画像でも、強い色の斑点を作らない。再圧縮に耐えないことは知らせる', async () => {
    for (const background of ['#ffffff', '#000000', '#ff0000', '#0000ff']) {
      const image = await sharp({ create: { width: 512, height: 92, channels: 3, background } }).png().toBuffer()
      const { image: output, notices } = await embedSns(image, [{ name: 'a', data: randomData(78) }], { passphrase, codec, robust: true })
      const [before, after] = [await sharp(image).raw().toBuffer(), await sharp(output).raw().toBuffer()]
      expect(before.reduce((max, v, i) => Math.max(max, Math.abs(v - after[i])), 0), background).toBeLessThan(45)
      expect(notices.join()).toContain('再圧縮だけで取り出せなくなります')
    }
  })

  it('--max-edge で縮小してから埋め込む', async () => {
    const { image } = await embedSns(await photo(1600, 1000), files(20), { passphrase, codec, maxEdge: 1280 })
    expect(await sharp(image).metadata()).toMatchObject({ width: 1280, height: 800 })
  })
})

describe('模擬変換と probe', () => {
  it('模擬変換の結果は、実際に取り出せるかどうかと一致する', async () => {
    const { image, simulation } = await embedSns(await photo(1600, 1000), files(100), { passphrase, codec })
    for (const [i, { transform }] of TRANSFORMS.entries()) {
      const code = await failure(async () => extract(await codec.transform(image, transform), { passphrase, codec }))
      expect(code === undefined, simulation[i].name).toBe(simulation[i].result!.recovered)
      expect(simulation[i].result!.errorRate).toBeLessThan(0.3)
    }
  })

  it('必須の変換で復元できなければ、残りを試さずに null を返す', async () => {
    const image = await codec.decode(await photo(1600, 1000))
    const grid = snsGrid(image)!
    const embedded = { grid, step: STEPS[0], frame: randomData(FRAME_SIZES[0]) }
    const output = await codec.encodeJpeg(embedFrame(image, embedded))
    expect(measure(await codec.decode(output), embedded).recovered).toBe(true)
    const used: (number | undefined)[] = []
    const failing: typeof codec = {
      ...codec,
      transform: (bytes, transform) => (used.push(transform.maxEdge), codec.transform(transform.maxEdge === 1280 ? photoBytes : bytes, transform)),
    }
    const photoBytes = new Uint8Array(await photo(1600, 1000))
    expect(await simulate(output, (posted) => measure(posted, embedded), failing, ({ maxEdge }) => maxEdge === 1280)).toBeNull()
    expect(used).toEqual([720, 1080, 1080, 1280])
    expect((await simulate(output, (posted) => measure(posted, embedded), failing))!.map((row) => row.name)).toEqual(TRANSFORMS.map((t) => t.name))
  })

  it('埋め込みと違う強さでだけ読める場合も、復元できたと数える', async () => {
    const image = await codec.decode(await photo(1600, 1000))
    const frame = withChecksum(randomData(62))
    const output = embedFrame(image, { grid: snsGrid(image)!, step: STEPS[0], frame })
    for (const step of STEPS) expect(measure(output, { grid: snsGrid(image)!, step, frame }).recovered).toBe(true)
    expect(measure(output, { grid: snsGrid(image)!, step: STEPS[0], frame: withChecksum(randomData(62, 9)) }).recovered).toBe(false)
  })

  it('どの変換も試せない環境では、そのことを知らせる', async () => {
    const blind: typeof codec = { ...codec, transform: () => Promise.reject(new Error('変換できない')) }
    const { simulation, notices } = await embedSns(await photo(800, 600), files(30), { passphrase, codec: blind })
    expect(simulation.every((row) => row.result === null)).toBe(true)
    expect(notices.join()).toContain('試せない変換があり')
  })

  it('変換できない形式があっても、ほかの変換の結果を返す', async () => {
    const limited: typeof codec = {
      ...codec,
      transform: async (bytes, transform) => {
        if (transform.format === 'webp') throw new Error('この環境では WebP を書けない')
        return codec.transform(bytes, transform)
      },
    }
    const { simulation } = await embedSns(await photo(800, 600), files(30), { passphrase, codec: limited })
    expect(simulation.filter((row) => row.result === null).map((row) => row.name)).toEqual(['1080px WebP q75'])
  })

  it('probe は、試験画像の寸法、強さ、誤り率を報告する', async () => {
    const image = await photo(1600, 1000)
    for (const robust of [false, true]) {
      const probe = await makeProbe(image, { codec, robust })
      // 変換しなければ、違う強さでも誤りなく読めることがある
      expect(await inspectProbe(probe.image, codec)).toMatchObject({ strength: probe.strength, recovered: true })
      const posted = await codec.transform(probe.image, { maxEdge: 1080, format: 'jpeg', quality: 70 })
      const report = await inspectProbe(posted, codec)
      expect(report).toMatchObject({ width: 1080, height: 675, strength: probe.strength, recovered: true })
      expect(report.errorRate).toBeLessThan(0.2)
      expect(await failure(() => extract(posted, { passphrase: null, codec }))).toBe('no-data')
    }
    expect(await inspectProbe(image, codec)).toMatchObject({ strength: null, recovered: false })

    // 白地は再圧縮で色が薄まり、弱い強さとして読めるようになる。それでも、埋め込んだときの強さを答える
    const white = await sharp({ create: { width: 512, height: 512, channels: 3, background: '#fff' } }).png().toBuffer()
    const probe = await makeProbe(white, { codec, robust: true })
    const posted = await codec.transform(probe.image, { maxEdge: 1080, format: 'webp', quality: 75 })
    expect(await inspectProbe(posted, codec)).toMatchObject({ strength: probe.strength })
  })
})
