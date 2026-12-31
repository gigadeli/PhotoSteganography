import { zlibSync } from 'fflate'
import sharp from 'sharp'
import { describe, expect, it } from 'vitest'
import { sharpCodec as codec } from '../src/cli/sharp-codec.ts'
import { concat } from '../src/core/bytes.ts'
import { classify, headroomFor, measureTraits, type ImageKind } from '../src/core/image-kind.ts'
import { decodePixels, parsePng, PNG_SIGNATURE } from '../src/core/png/codec.ts'
import { openPngCover } from '../src/core/png/cover.ts'
import { capacity, capacitySns, embed, embedSns, extract, identify } from '../src/core/stego.ts'
import { randomData, rawChunk, samplePng, scene } from './helpers.ts'

const svg = (body: string, width = 1200, height = 900) =>
  Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${body}</svg>`)

/** 白地に黒い線 */
const lineArt = svg(`<rect width="1200" height="900" fill="#fff"/>
  <g fill="none" stroke="#000" stroke-width="9"><circle cx="600" cy="420" r="260"/><path d="M450 480 q150 140 300 0 M500 350 h40 M660 350 h40 M200 800 h800"/></g>`)

/** べた塗りの色と、くっきりした輪郭 */
const illustration = svg(`<rect width="1200" height="900" fill="#9fd4ee"/><rect y="600" width="1200" height="300" fill="#6cb35f"/>
  <g stroke="#3a2b2b" stroke-width="8"><circle cx="600" cy="420" r="230" fill="#ffdcc4"/><path d="M370 400 q230 -330 460 0 q-60 -90 -230 -90 t-230 90" fill="#e0486b"/>
  <ellipse cx="520" cy="440" rx="32" ry="48" fill="#3f6fc4"/><ellipse cx="680" cy="440" rx="32" ry="48" fill="#3f6fc4"/></g>`)

const png = (source: Buffer) => sharp(source).removeAlpha().png().toBuffer()
const photo = () => sharp(scene(1200, 900, 3), { raw: { width: 1200, height: 900, channels: 3 } }).jpeg({ quality: 90 }).toBuffer()

describe('画像の種類', () => {
  it('写真、べた塗りのイラスト、白黒の線画を見分ける。JPEG や縮小でも変わらない', async () => {
    const cases: [ImageKind, Buffer][] = [
      ['line-art', await png(lineArt)],
      ['illustration', await png(illustration)],
      ['photo', await photo()],
    ]
    for (const [kind, image] of cases) {
      const variants = [image, await sharp(image).jpeg({ quality: 80 }).toBuffer(), await sharp(image).resize(700).png().toBuffer()]
      for (const variant of variants) expect(await identify(variant, codec)).toBe(kind)
    }
  })

  it('グレースケールやパレットの PNG、透過した線画も線画と見分ける', async () => {
    expect(await identify(await sharp(lineArt).toColourspace('b-w').png().toBuffer(), codec)).toBe('line-art')
    expect(await identify(await sharp(lineArt).png({ palette: true, colours: 8 }).toBuffer(), codec)).toBe('line-art')
    const transparent = Buffer.from(String(lineArt).replace('<rect width="1200" height="900" fill="#fff"/>', ''))
    expect(await identify(await sharp(transparent).png().toBuffer(), codec)).toBe('line-art')
  })

  it('白黒写真は線画にしない。1 色だけの画像や 1 画素の画像でも値が求まる', async () => {
    expect(await identify(await sharp(await photo()).grayscale().jpeg().toBuffer(), codec)).toBe('photo')
    for (const [width, height] of [[1, 1], [1, 50], [40, 40]]) {
      const traits = measureTraits({ width, height, data: new Uint8Array(width * height * 4).fill(255) })
      expect(traits).toEqual({ flat: 1, sharp: 0, gray: 1, clipped: 1, colors: 1 })
      expect(classify(traits)).toBe('line-art')
    }
  })

  it('周期のある模様でも、模様の位置によって判定が変わらない', () => {
    const [width, height] = [2000, 2000]
    const kinds = [0, 1].flatMap((dx) => [0, 1].map((dy) => {
      const data = new Uint8Array(width * height * 4)
      for (let i = 0; i < width * height; i++) {
        const white = i % 2 === dx && Math.floor(i / width) % 2 === dy
        data.set(white ? [255, 255, 255, 255] : [40, 70, 180, 255], i * 4)
      }
      const traits = measureTraits({ width, height, data })
      expect(traits.clipped).toBeCloseTo(0.25, 1)
      return classify(traits)
    }))
    expect(new Set(kinds).size).toBe(1)
    expect(kinds[0]).not.toBe('line-art')
  })

  it('SNS モードの容量に添える種類は、埋め込むときの種類と一致する', async () => {
    // 透明な地に黒い帯。白い背景なら線画、色のある背景ならイラストになる
    const bands = svg('<g fill="#000"><rect y="100" width="1200" height="60"/><rect y="500" width="1200" height="60"/><rect x="300" width="40" height="900"/></g>')
    const image = await sharp(bands).png().toBuffer()
    const kinds: ImageKind[] = []
    for (const options of [{ background: [255, 255, 255] as const }, { background: [200, 40, 40] as const }, { background: [255, 255, 255] as const, maxEdge: 700 }]) {
      const { kind } = await capacitySns(image, { codec, ...options })
      expect((await embedSns(image, [{ name: 'a', data: randomData(50) }], { passphrase: null, codec, ...options })).kind).toBe(kind)
      kinds.push(kind)
    }
    expect(kinds.slice(0, 2)).toEqual(['line-art', 'illustration'])
  })

  it('復号できない画像では null を返し、例外にしない', async () => {
    expect(await identify(new Uint8Array(100), codec)).toBeNull()
  })

  it('明るさの余地は、線画と、白や黒の多いイラストにだけ作る', () => {
    const traits = { flat: 0.9, sharp: 0.3, gray: 0.5, colors: 9 }
    expect(headroomFor('line-art', { ...traits, clipped: 0.9 })).toBe(12)
    expect(headroomFor('illustration', { ...traits, clipped: 0.4 })).toBe(8)
    expect(headroomFor('illustration', { ...traits, clipped: 0.05 })).toBe(0)
    expect(headroomFor('photo', { ...traits, clipped: 0.3 })).toBe(0)
    expect(headroomFor('photo', { ...traits, clipped: 0.7 })).toBe(8)
  })
})

describe('種類に応じた処理', () => {
  const files = [{ name: 'a', data: randomData(200, 3) }]

  it('SNS モードは、線画を自動で調整し、縮小しても復元できる。写真は調整しない', async () => {
    const drawn = await embedSns(await png(lineArt), files, { passphrase: null, codec })
    expect(drawn.kind).toBe('line-art')
    expect(drawn.notices.join()).toContain('コントラスト')
    for (const maxEdge of [1080, 720]) {
      const posted = await codec.transform(drawn.image, { maxEdge, format: 'jpeg', quality: 60 })
      expect(await extract(posted, { passphrase: null, codec })).toEqual(files)
    }
    const { kind, notices } = await embedSns(await photo(), files, { passphrase: null, codec })
    expect(kind).toBe('photo')
    expect(notices.join()).not.toContain('コントラスト')
  })

  it('SNS モードの調整は、利用者の指定を優先する', async () => {
    const image = await png(lineArt)
    /** 白地の明るさ */
    const white = async (options: object) => {
      const { image: output } = await embedSns(image, files, { passphrase: null, codec, ...options })
      const { channels } = await sharp(output).extract({ left: 0, top: 0, width: 1200, height: 60 }).stats()
      return channels[0].mean
    }
    const [none, auto, strong, asPhoto] = [await white({ headroom: false }), await white({}), await white({ headroom: true }), await white({ kind: 'illustration' })]
    expect(none).toBeGreaterThan(auto)
    expect(asPhoto).toBeGreaterThan(auto)
    expect(auto).toBeGreaterThan(strong)
  })

  it('ファイルモードは、べた塗りの中をほとんど変えない', async () => {
    for (const source of [lineArt, illustration]) {
      const image = await png(source)
      const before = decodePixels(parsePng(image))
      const { image: output } = await embed(image, [{ name: 'a', data: randomData(600) }], { passphrase: null })
      const after = decodePixels(parsePng(output))
      let changed = 0
      let inFlat = 0
      for (let i = 0; i < before.length; i++) {
        if (before[i] === after[i]) continue
        changed++
        if ([i - 3, i + 3, i - 3600, i + 3600].every((k) => (before[k] ?? before[i]) === before[i])) inFlat++
      }
      // salt とヘッダは場所を選べないので、その分(期待値は数百個)は残る
      expect(changed).toBeGreaterThan(800)
      expect(inFlat).toBeLessThan(650)
    }
  })

  it('ファイルモードの目安は、模様のある部分の広さで決まる', () => {
    const [width, height] = [300, 200]
    const flat = new Uint8Array(width * height * 3).fill(200)
    // 下の 1/4 だけに模様がある
    const mixed = flat.map((v, i) => (i >= width * 150 * 3 ? randomByte(i) : v))
    const full = flat.map((_, i) => randomByte(i))
    const at = (pixels: Uint8Array) => capacity(samplePng(width, height, { pixels }))
    expect(at(full).capacity).toBe(at(mixed).capacity)
    expect(at(mixed).recommended).toBeLessThan(at(full).recommended)
    expect(at(flat).recommended).toBe(0)
    expect(openPngCover(samplePng(width, height, { pixels: full })).bitNotice).toBe(Math.floor(0.1 * full.length))
  })

  it('完全に透明な画素の色は、目安にもコストにも影響しない', () => {
    const [width, height] = [120, 100]
    const make = (hidden: (i: number) => number) => {
      const pixels = scene(width, height, 4)
      for (let i = 0; i < width * height; i++) {
        const clear = i % 3 === 0 || Math.floor(i / width) % 10 === 4
        pixels[i * 4 + 3] = clear ? 0 : 255
        if (clear) for (let c = 0; c < 3; c++) pixels[i * 4 + c] = hidden(i * 3 + c)
      }
      return openPngCover(samplePng(width, height, { channels: 4, pixels }))
    }
    const [white, black, noise] = [make(() => 255), make(() => 0), make(randomByte)]
    for (const other of [black, noise]) {
      expect(other.parity).toEqual(white.parity)
      expect(other.bitNotice).toBe(white.bitNotice)
      expect(other.costs()).toEqual(white.costs())
    }
  })

  it('ファイルモードは、線画と指定されたときに注意を加える', async () => {
    const image = await png(lineArt)
    const notices = async (kind: ImageKind | null) => (await embed(image, files, { passphrase: null, kind })).notices.join()
    expect(await notices('line-art')).toContain('写真のほうが向いています')
    expect(await notices(null)).not.toContain('写真のほうが向いています')
  })

  it('グレースケールの PNG に埋め込める', async () => {
    const gray = await sharp(lineArt).toColourspace('b-w').png().toBuffer()
    const { image, notices } = await embed(gray, files, { passphrase: 'x' })
    expect(notices.join()).toContain('RGB に展開')
    expect(await extract(image, { passphrase: 'x' })).toEqual(files)
  })

  it('画像最適化ツールが、画素を変えずにパレット形式へ直しても取り出せる', async () => {
    const twoTone = await sharp(lineArt).removeAlpha().threshold(128).toColourspace('srgb').png().toBuffer()
    const { image } = await embed(twoTone, files, { passphrase: 'x' })
    const { width, height, ...file } = parsePng(image)
    const pixels = decodePixels({ width, height, ...file })
    const palette: number[] = []
    const rows = new Uint8Array((width + 1) * height)
    for (let i = 0; i < width * height; i++) {
      const color = (pixels[i * 3] << 16) | (pixels[i * 3 + 1] << 8) | pixels[i * 3 + 2]
      if (!palette.includes(color)) palette.push(color)
      rows[Math.floor(i / width) * (width + 1) + 1 + (i % width)] = palette.indexOf(color)
    }
    expect(palette.length).toBeLessThanOrEqual(256)
    const header = new Uint8Array(13)
    header.set([width >> 8, width & 255], 2)
    header.set([height >> 8, height & 255], 6)
    header.set([8, 3], 8)
    const reduced = concat(
      PNG_SIGNATURE,
      rawChunk('IHDR', header),
      rawChunk('PLTE', Uint8Array.from(palette.flatMap((c) => [c >> 16, (c >> 8) & 255, c & 255]))),
      rawChunk('IDAT', zlibSync(rows)),
      rawChunk('IEND', new Uint8Array(0)),
    )
    expect(await extract(reduced, { passphrase: 'x' })).toEqual(files)
  })
})

function randomByte(i: number): number {
  return (Math.imul(i + 1, 2654435761) >>> 24) & 255
}
