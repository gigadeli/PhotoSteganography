import { equal, fromBits, toBits } from '../bytes.ts'
import type { Content } from '../container.ts'
import type { Passphrase } from '../crypto.ts'
import { noData, StegoError } from '../errors.ts'
import { codedLength, convEncode, viterbi } from './conv.ts'
import { frameSizes, hasValidChecksum, openFrame } from './frame.ts'
import { gridFor, lowCoefficients, planeFromCoefficients, resizePlane, type Grid } from './grid.ts'
import type { RgbaImage } from './image.ts'
import { MAX_COEFFICIENTS, Projection } from './projection.ts'

/** 強さの段階。QIM の格子の周期で表し、大きいほど再圧縮に強いが、色の変化も大きい */
export const STEPS = [18, 24, 32]

/** 長辺がこれより短い画像には埋め込まない */
export const MIN_EDGE = 512

/** 縮小、丸め、打ち切りで失われる分を補うために、埋め込みを繰り返す回数 */
const PASSES = 3

/** 格子の 1 画素で、Cb を変えてよい幅の上限(強さに対する比)。これを超えないと埋め込めない画像では、埋め込みを失敗させる */
const PEAK_RATIO = 0.5

/** 共役勾配法の正則化。動かせる画素が減って解けなくなっても、解が発散しないようにする */
const DAMPING = 0.02

/** 埋め込みに使えない画像では null */
export function snsGrid({ width, height }: { width: number; height: number }): Grid | null {
  return Math.max(width, height) < MIN_EDGE ? null : gridFor(width, height)
}

/** R、G、B に重みを付けて足した平面 */
function weighted(data: RgbaImage['data'], r: number, g: number, b: number): Float32Array {
  const plane = new Float32Array(data.length / 4)
  for (let i = 0; i < plane.length; i++) plane[i] = r * data[i * 4] + g * data[i * 4 + 1] + b * data[i * 4 + 2]
  return plane
}

/** 青黄の色差 Cb(sRGB の符号値のまま、中心は 0) */
const blueDifference = (data: RgbaImage['data']) => weighted(data, -0.168736, -0.331264, 0.5)
export const luminance = (data: RgbaImage['data']) => weighted(data, 0.299, 0.587, 0.114)

/**
 * 明るさ Y と赤の色差 Cr を保ったまま、Cb を 1 増やすときの G と B の増分。
 * 白地や黒地では G が端で止まり、明るさも Cb の変化の 2 割ほど変わる。
 */
const GREEN_PER_CB = -0.344136
const BLUE_PER_CB = 1.772

/** 透過を背景色と合成する。背景色がなく、透過した画素があれば拒否する */
export function flatten(image: RgbaImage, background?: readonly [number, number, number]): RgbaImage {
  const { data } = image
  let opaque = true
  for (let i = 3; i < data.length && opaque; i += 4) opaque = data[i] === 255
  if (opaque) return image
  if (background === undefined) {
    throw new StegoError('unsupported', '透明な部分がある画像です。--background で塗る色を決めてください')
  }
  const out = new Uint8Array(data.length)
  for (let i = 0; i < data.length; i += 4) {
    const alpha = data[i + 3] / 255
    for (let c = 0; c < 3; c++) out[i + c] = Math.round(data[i + c] * alpha + background[c] * (1 - alpha))
    out[i + 3] = 255
  }
  return { ...image, data: out }
}

/** 縦横比を保って長辺を `maxEdge` 以下にする */
export function limitEdge(image: RgbaImage, maxEdge: number): RgbaImage {
  const long = Math.max(image.width, image.height)
  if (long <= maxEdge) return image
  const width = Math.max(1, Math.round((image.width * maxEdge) / long))
  const height = Math.max(1, Math.round((image.height * maxEdge) / long))
  const data = new Uint8Array(width * height * 4).fill(255)
  const plane = new Float32Array(image.width * image.height)
  for (let c = 0; c < 3; c++) {
    for (let i = 0; i < plane.length; i++) plane[i] = image.data[i * 4 + c]
    const resized = resizePlane(plane, image.width, image.height, width, height)
    for (let i = 0; i < resized.length; i++) data[i * 4 + c] = Math.round(resized[i])
  }
  return { width, height, data }
}

/** 埋め込んだ内容の控え。変換後に同じものが読めるかを調べるのにも使う */
export interface Embedded {
  grid: Grid
  step: number
  frame: Uint8Array
}

/**
 * 色の変化を、画素ごとにどれだけ許すか(相対値)。
 * 模様や輪郭のある所では目立ちにくいので増やし、暗い所では色の粒が目立つので減らす。
 */
function tolerance(luma: Float32Array, width: number, height: number): Float32Array {
  const out = new Float32Array(luma.length)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let sum = 0
      let squares = 0
      for (let dy = -1; dy <= 1; dy++) {
        const row = Math.min(height - 1, Math.max(0, y + dy)) * width
        for (let dx = -1; dx <= 1; dx++) {
          const value = luma[row + Math.min(width - 1, Math.max(0, x + dx))]
          sum += value
          squares += value * value
        }
      }
      const mean = sum / 9
      const deviation = Math.sqrt(Math.max(0, squares / 9 - mean * mean))
      out[y * width + x] = (1 + 0.1 * Math.min(deviation, 20)) * (1 - 0.5 * Math.max(0, 1 - mean / 96))
    }
  }
  return out
}

const dot = (a: Float64Array, b: Float64Array) => a.reduce((sum, value, i) => sum + value * b[i], 0)

/**
 * 射影を `target` だけ動かす変更のうち、許容量で割った値の二乗和が最小のものを、共役勾配法で求める。
 * `weight` は許容量の二乗。0 の画素は動かさない。
 */
function spreadChange(projection: Projection, grid: Grid, weight: Float32Array, target: Float64Array): Float32Array {
  const { coefficients } = projection
  const toPixels = (values: Float64Array) => {
    const plane = planeFromCoefficients(projection.adjoint(values), grid, coefficients)
    for (let i = 0; i < plane.length; i++) plane[i] *= weight[i]
    return plane
  }
  const solution = new Float64Array(target.length)
  const residual = target.slice()
  const direction = target.slice()
  let energy = dot(residual, residual)
  const goal = energy * 1e-3
  for (let i = 0; i < 30 && energy > goal; i++) {
    const image = projection.forward(lowCoefficients(toPixels(direction), grid, coefficients))
    for (let j = 0; j < image.length; j++) image[j] += DAMPING * direction[j]
    const rate = energy / dot(direction, image)
    for (let j = 0; j < solution.length; j++) {
      solution[j] += rate * direction[j]
      residual[j] -= rate * image[j]
    }
    const next = dot(residual, residual)
    for (let j = 0; j < solution.length; j++) direction[j] = residual[j] + (next / energy) * direction[j]
    energy = next
  }
  return toPixels(solution)
}

/** フレームを、明るさを変えずに青黄の色差へ埋め込む(§9.4) */
export function embedFrame(image: RgbaImage, { grid, step, frame }: Embedded): RgbaImage {
  const { width, height, data } = image
  const [gridWidth, gridHeight] = [grid.columns * 8, grid.rows * 8]
  const shrink = (plane: Float32Array) => resizePlane(plane, width, height, gridWidth, gridHeight)
  const code = convEncode(toBits(frame))
  const projection = new Projection(grid, code.length)
  const { coefficients } = projection
  const allowed = tolerance(shrink(luminance(data)), gridWidth, gridHeight).map((v) => v * v)
  // 丸め誤差を溜めないよう、差分は実数のまま持ち、毎回元の画素に加え直す
  const delta = new Float32Array(width * height)
  const total = new Float32Array(gridWidth * gridHeight)
  const peak = step * PEAK_RATIO
  const output = new Uint8Array(data)

  for (let pass = 0; pass < PASSES; pass++) {
    const projected = projection.forward(lowCoefficients(shrink(blueDifference(output)), grid, coefficients))
    const target = projection.shiftTo(code, projected, step)
    const blue = shrink(weighted(output, 0, 0, 1))
    const weight = allowed.slice()
    const change = new Float32Array(blue.length)
    let rest = target
    // 動かしきれない画素は端で止め、残りをほかの画素に回す
    for (let round = 0; round < 3; round++) {
      const extra = spreadChange(projection, grid, weight, rest)
      let clipped = false
      for (let i = 0; i < change.length; i++) {
        const wanted = change[i] + extra[i]
        const low = Math.min(0, Math.max(-blue[i] / BLUE_PER_CB, -peak - total[i]))
        const high = Math.max(0, Math.min((255 - blue[i]) / BLUE_PER_CB, peak - total[i]))
        change[i] = Math.min(high, Math.max(low, wanted))
        if (Math.abs(change[i] - wanted) > 0.01) {
          weight[i] = 0
          clipped = true
        }
      }
      if (!clipped) break
      const moved = projection.forward(lowCoefficients(change, grid, coefficients))
      rest = target.map((value, j) => value - moved[j])
    }
    for (let i = 0; i < total.length; i++) total[i] += change[i]
    const large = resizePlane(change, gridWidth, gridHeight, width, height)
    for (let i = 0; i < delta.length; i++) {
      delta[i] += large[i]
      const at = i * 4
      output[at + 1] = Math.min(255, Math.max(0, Math.round(data[at + 1] + GREEN_PER_CB * delta[i])))
      output[at + 2] = Math.min(255, Math.max(0, Math.round(data[at + 2] + BLUE_PER_CB * delta[i])))
    }
  }
  return { width, height, data: output }
}

/** 1 つの格子に縮めた画像。長さと強さを変えて何度も読む */
export class Reader {
  readonly grid: Grid
  readonly #values: Float64Array
  readonly #projections = new Map<number, { projection: Projection; projected: Float64Array }>()

  constructor(chroma: Float32Array, width: number, height: number, grid: Grid) {
    this.grid = grid
    const plane = resizePlane(chroma, width, height, grid.columns * 8, grid.rows * 8)
    this.#values = lowCoefficients(plane, grid, MAX_COEFFICIENTS)
  }

  soft(size: number, step: number): Float64Array {
    let entry = this.#projections.get(size)
    if (entry === undefined) {
      const projection = new Projection(this.grid, codedLength(size * 8))
      entry = { projection, projected: projection.forward(this.#values, MAX_COEFFICIENTS) }
      this.#projections.set(size, entry)
    }
    return entry.projection.soften(entry.projected, step)
  }

  read(size: number, step: number): Uint8Array {
    return fromBits(viterbi(this.soft(size, step), size * 8))
  }
}

/** 短辺のブロック数が S、S-1、S+1 の格子で読む準備をする。縮小後の寸法の丸め方が、サイトによって違うため */
export function* readers({ width, height, data }: RgbaImage): Generator<Reader> {
  const chroma = blueDifference(data)
  for (const offset of [0, -1, 1]) {
    const grid = gridFor(width, height, offset)
    if (grid !== null) yield new Reader(chroma, width, height, grid)
  }
}

/** 格子、強さ、長さの全候補を復調し、検査値の合うフレームだけを返す(§9.6) */
export function* demodulate(image: RgbaImage): Generator<Embedded> {
  for (const reader of readers(image)) {
    for (const size of frameSizes(reader.grid)) {
      const found: Uint8Array[] = []
      for (const step of STEPS) {
        const frame = reader.read(size, step)
        // 色の乏しい画像は違う強さでも同じように読めるので、同じフレームは 1 回だけ返す
        if (!hasValidChecksum(frame) || found.some((other) => equal(other, frame))) continue
        found.push(frame)
        yield { grid: reader.grid, step, frame }
      }
    }
  }
}

/** 候補を順に認証にかけ、最初に成功したものを受理する */
export async function openCandidates(
  candidates: Iterable<Pick<Embedded, 'grid' | 'frame'>>,
  passphrase: Passphrase,
  maxUnpacked?: number,
): Promise<Content> {
  for (const { grid, frame } of candidates) {
    const content = await openFrame(grid, frame, passphrase, maxUnpacked)
    if (content !== null) return content
  }
  throw noData()
}
