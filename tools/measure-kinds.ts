/**
 * 画像の種類の判定と、SNS モードの復元率を、手元の画像で測り直す。
 *
 *     node tools/measure-kinds.ts <フォルダー>          種類の判定と、もとになる値
 *     node tools/measure-kinds.ts <フォルダー> --sns    SNS モードの強さと復元枚数(時間がかかる)
 *
 * フォルダーの下の photo、illustration、line-art を正解とみなす。しきい値を変えたら測り直すこと。
 */
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { sharpCodec as codec } from '../src/cli/sharp-codec.ts'
import { classify, measureTraits } from '../src/core/image-kind.ts'
import { TRANSFORMS } from '../src/core/sns/simulate.ts'
import { flatten } from '../src/core/sns/sns-mode.ts'
import { embedSns } from '../src/core/stego.ts'

const [folder, mode] = process.argv.slice(2)
if (folder === undefined) throw new Error('画像のフォルダーを指定してください')

const images = ['photo', 'illustration', 'line-art'].flatMap((expected) =>
  readdirSync(path.join(folder, expected))
    .filter((name) => /\.(png|jpe?g)$/i.test(name))
    .map((name) => ({ expected, name, bytes: new Uint8Array(readFileSync(path.join(folder, expected, name))) })),
)

if (mode !== '--sns') {
  const counts: Record<string, Record<string, number>> = {}
  for (const { expected, name, bytes } of images) {
    const traits = measureTraits(flatten(await codec.decode(bytes), [255, 255, 255]))
    const kind = classify(traits)
    counts[expected] ??= {}
    counts[expected][kind] = (counts[expected][kind] ?? 0) + 1
    const { flat, sharp, gray, clipped, colors } = traits
    const values = Object.entries({ flat, sharp, gray, clipped }).map(([key, value]) => `${key} ${value.toFixed(2)}`)
    console.log(`${expected}/${name}`.padEnd(32), kind.padEnd(13), values.join('  '), ` colors ${colors}`)
  }
  console.table(counts)
} else {
  const totals: Record<string, Record<string, number>> = {}
  for (const { expected, name, bytes } of images) {
    for (const size of [60, 200]) {
      const files = [{ name: 'a.txt', data: crypto.getRandomValues(new Uint8Array(size)) }]
      for (const robust of [false, true]) {
        const row = (totals[`${expected} ${size} B ${robust ? '復元を優先' : '既定'}`] ??= { 枚数: 0, 強さの平均: 0 })
        const { strength, simulation } = await embedSns(bytes, files, { passphrase: null, codec, robust, maxEdge: 2400, background: [255, 255, 255] })
        row.枚数++
        row.強さの平均 += (strength - row.強さの平均) / row.枚数
        for (const { name: transform, result } of simulation) row[transform] = (row[transform] ?? 0) + (result?.recovered ? 1 : 0)
      }
    }
    console.error(name)
  }
  console.table(totals, ['枚数', '強さの平均', ...TRANSFORMS.map((t) => t.name)])
}
