/**
 * 固定テストベクトルを test/vectors に作り直す。
 *
 *     node tools/make-vectors.ts
 *
 * 形式の凍結(設計書 §14)までは暫定。凍結した後に値が変わったら、互換性が壊れている。
 */
import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import sharp from 'sharp'
import { sharpCodec } from '../src/cli/sharp-codec.ts'
import { packContainer, type Content, type StegoFile } from '../src/core/container.ts'
import { Stream, type Passphrase } from '../src/core/crypto.ts'
import { embedElements } from '../src/core/file-mode.ts'
import { openJpegCover } from '../src/core/jpeg/cover.ts'
import { openPngCover } from '../src/core/png/cover.ts'
import { embedOverride } from '../src/core/override.ts'
import { buildFrame } from '../src/core/sns/frame.ts'
import { COARSE, embedOverrideFrame, overrideGrid } from '../src/core/sns/override.ts'
import { embedFrame, snsGrid, STEPS } from '../src/core/sns/sns-mode.ts'
import { randomData, samplePng, scene } from '../test/helpers.ts'
import { describeFile, describeOverride, describeSns } from '../test/vectors.ts'

const folder = path.join(import.meta.dirname, '../test/vectors')
mkdirSync(folder, { recursive: true })

const salt = (seed: number) => new Uint8Array(createHash('sha256').update(`vector salt ${seed}`).digest()).slice(0, 16)
const directions = () => new Stream(new Uint8Array(32).fill(7))
const text = (value: string) => new TextEncoder().encode(value)

const memo: StegoFile = { name: '日本語 📷.txt', data: text('固定テストベクトル。'.repeat(20)) }
const binary: StegoFile = { name: 'random.bin', data: randomData(700, 11) }
const empty: StegoFile = { name: 'empty', data: new Uint8Array(0) }

/** 圧縮しやすい、なだらかな画素 */
function smooth(width: number, height: number): Uint8Array {
  return Uint8Array.from({ length: width * height * 3 }, (_, i) => {
    const [x, y] = [Math.floor(i / 3) % width, Math.floor(i / 3 / width)]
    return ((x >> 3) + (y >> 3) * 2 + (i % 3) * 40) & 255
  })
}

async function photo(width: number, height: number): Promise<Uint8Array> {
  const image = sharp(scene(width, height, 3), { raw: { width, height, channels: 3 } })
  return new Uint8Array(await image.jpeg({ quality: 85 }).toBuffer())
}

const fileCases: { image: string; source: Uint8Array; files: Content; passphrase: Passphrase }[] = [
  { image: 'file-rgb.png', source: samplePng(96, 64), files: [memo, empty], passphrase: 'correct horse がぎぐ' },
  { image: 'file-rgba.png', source: samplePng(120, 80, { channels: 4 }), files: [binary], passphrase: null },
  // 本文の要素が 100 万を超え、2 つのセグメントに分かれる
  { image: 'file-segments.png', source: samplePng(700, 500, { pixels: smooth(700, 500) }), files: [binary, memo], passphrase: '区切り' },
  { image: 'file-420.jpg', source: await photo(240, 160), files: [memo, binary], passphrase: 'パスフレーズ' },
  { image: 'file-text.png', source: samplePng(96, 64), files: 'https://example.com/?q=stego', passphrase: '文章' },
]
const file = []
for (const [i, { image, source, files, passphrase }] of fileCases.entries()) {
  const cover = image.endsWith('.png') ? openPngCover(source) : openJpegCover(source)
  const change = await embedElements(cover, cover.costs(), packContainer(files), passphrase, salt(i))
  const output = cover.write(change, directions())
  writeFileSync(path.join(folder, image), output)
  file.push({ image, passphrase, ...(await describeFile(output, passphrase)) })
}

const sns = []
const snsCases: { size: number; step: number; content: Content }[] = [
  { size: 128, step: STEPS[0], content: [memo] },
  { size: 256, step: STEPS[1], content: [memo] },
  { size: 96, step: STEPS[0], content: '駅前の時計台に十時' },
]
for (const [i, { size, step, content }] of snsCases.entries()) {
  const image = `sns-${size}.jpg`
  const passphrase = i === 0 ? 'SNS の鍵' : null
  const pixels = await sharpCodec.decode(await photo(768, 512))
  const grid = snsGrid(pixels)!
  const frame = await buildFrame(grid, size, packContainer(content), passphrase, salt(10 + i))
  const output = await sharpCodec.encodeJpeg(embedFrame(pixels, { grid, step, frame }))
  writeFileSync(path.join(folder, image), output)
  sns.push({ image, passphrase, ...(await describeSns(output, passphrase, sharpCodec)) })
}

/** 誤差の幅が中くらいになる量を入れる */
const bulk: StegoFile = { name: 'bulk.bin', data: randomData(9000, 12) }
const override = []
for (const [i, [image, source, passphrase, content]] of ([
  ['override.png', samplePng(96, 64, { channels: 4 }), '上書き', [bulk, memo]],
  ['override.jpg', await photo(240, 160), null, [bulk, memo]],
  // 通常の方法には小さすぎる画像
  ['override-small.png', samplePng(24, 8), null, [{ name: 'a', data: randomData(60, 14) }]],
] as [string, Uint8Array, Passphrase, Content][]).entries()) {
  const cover = image.endsWith('.png') ? openPngCover(source) : openJpegCover(source)
  let limit = 0
  const output = await cover.writeRaw(async (raw) => {
    limit = await embedOverride(raw, packContainer(content), passphrase, salt(20 + i))
  })
  writeFileSync(path.join(folder, image), output)
  override.push({ image, passphrase, limit, ...(await describeOverride(output, passphrase, sharpCodec)) })
}
{
  const image = 'override-sns.jpg'
  const pixels = await sharpCodec.decode(await photo(768, 512))
  const grid = overrideGrid(pixels, COARSE)!
  const frame = await buildFrame(grid, 1024, packContainer([memo, { name: 'b', data: randomData(500, 13) }]), '上書き', salt(22))
  const output = await sharpCodec.encodeJpeg(embedOverrideFrame(pixels, { density: COARSE, grid, step: COARSE.steps[1], frame }))
  writeFileSync(path.join(folder, image), output)
  override.push({ image, passphrase: '上書き', ...(await describeOverride(output, '上書き', sharpCodec)) })
}

writeFileSync(path.join(folder, 'vectors.json'), `${JSON.stringify({ file, sns, override }, null, 2)}\n`)
