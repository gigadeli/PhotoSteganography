import { equal, toBits, u16le } from '../bytes.ts'
import { publicKey, Stream } from '../crypto.ts'
import { convEncode } from './conv.ts'
import { frameLength } from './frame.ts'
import type { Grid } from './grid.ts'
import type { ImageCodec, RgbaImage, Transform } from './image.ts'
import { spread, type Profile } from './qim.ts'
import { demodulate, type Candidate, type Embedded } from './sns-mode.ts'

export type { Embedded } from './sns-mode.ts'

/** §9.7 で測定した変換。実際のサイトでの成功を保証するものではない */
export const TRANSFORMS: { name: string; transform: Transform }[] = [
  { name: 'JPEG q75(縮小なし)', transform: { format: 'jpeg', quality: 75 } },
  { name: '2048px JPEG q85', transform: { maxEdge: 2048, format: 'jpeg', quality: 85 } },
  { name: '1440px JPEG q75', transform: { maxEdge: 1440, format: 'jpeg', quality: 75 } },
  { name: '1280px JPEG q70', transform: { maxEdge: 1280, format: 'jpeg', quality: 70 } },
  { name: '1080px JPEG q70', transform: { maxEdge: 1080, format: 'jpeg', quality: 70 } },
  { name: '1080px WebP q75', transform: { maxEdge: 1080, format: 'webp', quality: 75 } },
  { name: '720px JPEG q60', transform: { maxEdge: 720, format: 'jpeg', quality: 60 } },
]

export interface Measurement {
  /** 同じフレームを誤りなく復元できたか */
  recovered: boolean
  /** 誤り訂正の前に、要素が運ぶビットを読み違えた割合。無関係な画像では 0.5 付近になる */
  errorRate: number
}

/** 候補の要素ごとの硬判定を、埋め込んだはずのビットと比べる */
function errorRate({ soft, place }: Candidate, frame: Uint8Array): number {
  const bits = spread(convEncode(toBits(frame)), place)
  let wrong = 0
  for (let i = 0; i < bits.length; i++) if ((soft[i] < 0 ? 1 : 0) !== bits[i]) wrong++
  return wrong / bits.length
}

const sameGrid = (a: Embedded, b: Embedded) =>
  a.profile.id === b.profile.id && a.grid.columns === b.grid.columns && a.grid.rows === b.grid.rows

export function measure(image: RgbaImage, embedded: Embedded): Measurement {
  const candidate = demodulate(image).find((c) => sameGrid(c, embedded))
  if (candidate === undefined) return { recovered: false, errorRate: 0.5 }
  // フレーム全体が認証の対象なので、完全一致と認証の成功は同じ意味になる
  return { recovered: equal(candidate.frame, embedded.frame), errorRate: errorRate(candidate, embedded.frame) }
}

export interface SimulationRow {
  name: string
  /** この環境で変換を実行できなければ null */
  result: Measurement | null
}

/** 書き出したファイルに変換を適用し、どこまで復元できるかを調べる */
export async function simulate(image: Uint8Array, embedded: Embedded, codec: ImageCodec): Promise<SimulationRow[]> {
  const rows: SimulationRow[] = []
  for (const { name, transform } of TRANSFORMS) {
    let result: Measurement | null = null
    try {
      result = measure(await codec.decode(await codec.transform(image, transform)), embedded)
    } catch {
      // 測れなかったことを結果として返す。出力そのものは自己検証を終えている
    }
    rows.push({ name, result })
  }
  return rows
}

/** 試験画像に入れる既知のフレーム。格子とプロファイルだけから再現できる */
export function probeFrame(profile: Profile, grid: Grid): Uint8Array {
  const stream = new Stream(publicKey('probe', Uint8Array.of(profile.id), u16le(grid.columns), u16le(grid.rows)))
  return Uint8Array.from({ length: frameLength(profile, grid) }, () => stream.next())
}

export interface ProbeReading extends Measurement {
  profile: Profile
}

/** 誤り率がこれ以下なら、試験画像だったとみなす。数万要素の偶然の一致では起きない */
const PROBE_THRESHOLD = 0.45

/** 試験画像を読む。どのプロファイルの試験画像とも認められなければ null */
export function readProbe(image: RgbaImage): ProbeReading | null {
  let best: ProbeReading | null = null
  for (const candidate of demodulate(image)) {
    const { profile, grid, frame } = candidate
    const expected = probeFrame(profile, grid)
    const rate = errorRate(candidate, expected)
    if (rate <= (best?.errorRate ?? PROBE_THRESHOLD)) {
      best = { profile, errorRate: rate, recovered: equal(frame, expected) }
    }
  }
  return best
}
