import { equal, toBits, u16le } from '../bytes.ts'
import { publicKey, Stream } from '../crypto.ts'
import { convEncode } from './conv.ts'
import { frameSizes } from './frame.ts'
import type { Grid } from './grid.ts'
import type { ImageCodec, RgbaImage, Transform } from './image.ts'
import { readers, STEPS, type Embedded, type Reader } from './sns-mode.ts'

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
  /** 誤り訂正の前に、符号のビットを読み違えた割合。無関係な画像では 0.5 付近になる */
  errorRate: number
}

/** 軟値を、埋め込んだはずのビットと比べる。`agreement` は軟値の一致度の平均で、最大 1 */
function compare(reader: Reader, step: number, frame: Uint8Array): { errorRate: number; agreement: number } {
  const soft = reader.soft(frame.length, step)
  const code = convEncode(toBits(frame))
  let wrong = 0
  let sum = 0
  for (let i = 0; i < code.length; i++) {
    const match = code[i] === 1 ? -soft[i] : soft[i]
    if (match < 0) wrong++
    sum += match
  }
  return { errorRate: wrong / code.length, agreement: sum / code.length }
}

/** フレームを誤りなく読める強さ。埋め込んだ強さを先に試し、どれでも読めなければ null */
function readableStep(reader: Reader, embedded: number, frame: Uint8Array): number | null {
  const steps = [embedded, ...STEPS.filter((step) => step !== embedded)]
  return steps.find((step) => equal(reader.read(frame.length, step), frame)) ?? null
}

export function measure(image: RgbaImage, { grid, step, frame }: Embedded): Measurement {
  for (const reader of readers(image)) {
    if (reader.grid.columns !== grid.columns || reader.grid.rows !== grid.rows) continue
    // 抽出側はすべての強さで読む。変換で色が薄まると、埋め込みと違う強さでだけ読めることがある
    const readable = readableStep(reader, step, frame)
    return { recovered: readable !== null, errorRate: compare(reader, readable ?? step, frame).errorRate }
  }
  return { recovered: false, errorRate: 0.5 }
}

export interface SimulationRow {
  name: string
  /** この環境で変換を実行できなければ null */
  result: Measurement | null
}

/**
 * 書き出したファイルに変換を適用し、どこまで復元できるかを調べる。
 * `isRequired` に当てはまる変換で復元できなければ、残りを試さずに null を返す。
 */
export async function simulate(
  image: Uint8Array,
  measureIn: (image: RgbaImage) => Measurement,
  codec: ImageCodec,
  isRequired: (transform: Transform) => boolean = () => false,
): Promise<SimulationRow[] | null> {
  const rows: SimulationRow[] = []
  // 厳しい変換から試す
  for (const { name, transform } of TRANSFORMS.toReversed()) {
    let result: Measurement | null = null
    try {
      result = measureIn(await codec.decode(await codec.transform(image, transform)))
    } catch {
      // 測れなかったことを結果として返す。出力そのものは自己検証を終えている
    }
    if (result?.recovered === false && isRequired(transform)) return null
    rows.unshift({ name, result })
  }
  return rows
}

/** 試験画像に入れる既知のフレーム。格子、長さ、強さだけから再現できる */
export function probeFrame(grid: Grid, size: number, step: number): Uint8Array {
  const stream = new Stream(publicKey('probe', u16le(grid.columns), u16le(grid.rows), u16le(size), u16le(step)))
  return Uint8Array.from({ length: size }, () => stream.next())
}

export interface ProbeReading extends Measurement {
  /** 埋め込んだときの強さ */
  step: number
}

/** 誤り率がこれ以下なら、試験画像だったとみなす。千個以上のビットの偶然の一致では起きない */
const PROBE_THRESHOLD = 0.35

/** 試験画像を読む。試験画像と認められなければ null */
export function readProbe(image: RgbaImage): ProbeReading | null {
  let best: { reader: Reader; step: number; frame: Uint8Array; errorRate: number; agreement: number } | null = null
  for (const reader of readers(image)) {
    for (const size of frameSizes(reader.grid)) {
      for (const step of STEPS) {
        const frame = probeFrame(reader.grid, size, step)
        for (const reading of STEPS) {
          const { errorRate, agreement } = compare(reader, reading, frame)
          if (errorRate <= PROBE_THRESHOLD && agreement > (best?.agreement ?? 0)) best = { reader, step, frame, errorRate, agreement }
        }
      }
    }
  }
  if (best === null) return null
  const { reader, step, frame } = best
  const readable = readableStep(reader, step, frame)
  return { step, recovered: readable !== null, errorRate: readable === null ? best.errorRate : compare(reader, readable, frame).errorRate }
}
