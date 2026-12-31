/**
 * 画像の種類の判定と、種類に応じた SNS モードの処理を、手元の画像で測り直す。
 *
 *     node tools/measure-kinds.ts <フォルダー>          種類の判定と、もとになる値
 *     node tools/measure-kinds.ts <フォルダー> --sns    自動処理の有無ごとの復元率(時間がかかる)
 *
 * フォルダーの下の photo、illustration、line-art を正解とみなす。しきい値を変えたら測り直すこと。
 */
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { sharpCodec as codec } from '../src/cli/sharp-codec.ts'
import { classify, measureTraits } from '../src/core/image-kind.ts'
import { TRANSFORMS } from '../src/core/sns/simulate.ts'
import { flatten } from '../src/core/sns/sns-mode.ts'
import { embedSns, simulate, type SnsProfile } from '../src/core/stego.ts'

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
  const files = [{ name: 'a', data: crypto.getRandomValues(new Uint8Array(200)) }]
  const totals: Record<string, Record<string, number>> = {}
  for (const { name, bytes } of images) {
    for (const profile of ['low-resolution', 'standard'] as SnsProfile[]) {
      for (const headroom of [false, undefined]) {
        const options = { passphrase: null, codec, profile, headroom, maxEdge: 2400, background: [255, 255, 255] as const }
        const { image, embedded, kind } = await embedSns(bytes, files, options)
        const row = (totals[`${kind} ${profile} ${headroom === undefined ? '自動' : 'なし'}`] ??= { 枚数: 0 })
        row.枚数++
        for (const { name: transform, result } of await simulate(image, embedded, codec)) {
          row[transform] = (row[transform] ?? 0) + (result?.recovered ? 1 : 0)
        }
      }
    }
    console.error(name)
  }
  console.table(totals, ['枚数', ...TRANSFORMS.map((t) => t.name)])
}
