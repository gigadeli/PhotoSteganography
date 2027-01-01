/**
 * 固定テストベクトルを test/vectors に加える。
 *
 *     node tools/make-vectors.ts
 *
 * すでにあるベクトルは作り直さない。形式を変えたら、読めなくなったものを vectors.json から消して実行する。
 */
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import sharp from 'sharp'
import { sharpCodec } from '../src/cli/sharp-codec.ts'
import { packContainer } from '../src/core/container.ts'
import { embedOverride } from '../src/core/override.ts'
import { openPngCover } from '../src/core/png/cover.ts'
import { buildFrame } from '../src/core/sns/frame.ts'
import { COARSE, embedOverrideFrame, OVERRIDE_STEPS, overrideGrid } from '../src/core/sns/override.ts'
import { embedFrame, snsGrid, STEPS } from '../src/core/sns/sns-mode.ts'
import { randomData, samplePng, scene } from '../test/helpers.ts'
import { describeOverride, describeSns } from '../test/vectors.ts'

const folder = path.join(import.meta.dirname, '../test/vectors')
const list = path.join(folder, 'vectors.json')
const vectors: Record<string, { image: string }[]> = JSON.parse(readFileSync(list, 'utf8'))

const salt = (seed: number) => new Uint8Array(createHash('sha256').update(`vector salt ${seed}`).digest()).slice(0, 16)
const message = '明日の午後七時、駅前の時計台で待っています。赤い傘が目印です。'

async function pixels() {
  const image = sharp(scene(768, 512, 3), { raw: { width: 768, height: 512, channels: 3 } })
  return sharpCodec.decode(new Uint8Array(await image.jpeg({ quality: 85 }).toBuffer()))
}

async function add(group: string, image: string, make: () => Promise<[Uint8Array, object]>): Promise<void> {
  if (vectors[group].some((vector) => vector.image === image)) return
  const [output, expected] = await make()
  writeFileSync(path.join(folder, image), output)
  vectors[group].push({ image, ...expected })
  console.log(`追加: ${image}`)
}

await add('sns', 'sns-model.jpg', async () => {
  const image = await pixels()
  const grid = snsGrid(image)!
  const frame = await buildFrame(grid, 96, packContainer(message), null, salt(30))
  const output = await sharpCodec.encodeJpeg(embedFrame(image, { grid, step: STEPS[0], frame }))
  return [output, { passphrase: null, ...(await describeSns(output, null, sharpCodec)) }]
})

await add('override', 'override-model.png', async () => {
  const output = await openPngCover(samplePng(96, 64)).writeRaw(async (raw) => {
    await embedOverride(raw, packContainer(message), '上書き', salt(31))
  })
  return [output, { passphrase: '上書き', ...(await describeOverride(output, '上書き', sharpCodec)) }]
})

await add('override', 'override-sns.jpg', async () => {
  const image = await pixels()
  const grid = overrideGrid(image, COARSE)!
  const content = packContainer([{ name: 'random.bin', data: randomData(1500, 15) }])
  const frame = await buildFrame(grid, 2048, content, '上書き', salt(32))
  const output = await sharpCodec.encodeJpeg(embedOverrideFrame(image, { density: COARSE, grid, step: OVERRIDE_STEPS[3], frame }))
  return [output, { passphrase: '上書き', ...(await describeOverride(output, '上書き', sharpCodec)) }]
})

writeFileSync(list, `${JSON.stringify(vectors, null, 2)}\n`)
