/** 符号の 1 ビットを、画像に散らばった係数の和 1 つに対応させる(§9.4) */
import { u16le } from '../bytes.ts'
import { publicKey, Stream } from '../crypto.ts'
import { shuffle } from '../layout.ts'
import type { Grid } from './grid.ts'

/** ブロックあたりに使う係数(ジグザグ 1 から)の数の上限 */
export const MAX_COEFFICIENTS = 15
const MIN_COEFFICIENTS = 3

/** この格子に置ける符号の最大ビット数 */
export function maxCodeLength(grid: Grid): number {
  return grid.columns * grid.rows * MAX_COEFFICIENTS
}

/** 縮小に強い低い周波数を優先し、符号の長さの約 1.5 倍の係数がそろうところまで使う */
function coefficientsFor(grid: Grid, codeLength: number): number {
  const count = Math.ceil((3 * codeLength) / (2 * grid.columns * grid.rows))
  return Math.max(MIN_COEFFICIENTS, Math.min(MAX_COEFFICIENTS, count))
}

/**
 * 係数の列から、符号のビットごとの値への直交射影。
 *
 * 要素(ブロック番号 * coefficients + ジグザグ順)を公開の順序で並べ、符号の長さごとに折り返す。
 * 同じビットに属する要素を、公開の符号を付けて足し、個数の平方根で割る。
 */
export class Projection {
  /** ブロックあたりに使う係数の数 */
  readonly coefficients: number
  readonly codeLength: number
  /** 符号のビットごとのずらし幅(0 以上 1 未満。格子の周期を 1 とする) */
  readonly dither: Float64Array
  readonly order: Uint32Array
  readonly #sign: Int8Array
  readonly #scale: Float64Array

  constructor(grid: Grid, codeLength: number) {
    if (codeLength > maxCodeLength(grid)) throw new RangeError('SNS: 符号が格子に入らない')
    this.codeLength = codeLength
    this.coefficients = coefficientsFor(grid, codeLength)
    const n = grid.columns * grid.rows * this.coefficients
    const stream = new Stream(
      publicKey('sns-layout', u16le(grid.columns), u16le(grid.rows), Uint8Array.of(this.coefficients)),
    )
    this.dither = Float64Array.from({ length: n }, () => stream.next() / 4294967296).subarray(0, codeLength)
    this.#sign = Int8Array.from({ length: n }, () => 1 - 2 * (stream.next() & 1))
    this.order = Uint32Array.from({ length: n }, (_, i) => i)
    shuffle(this.order, stream)
    this.#scale = Float64Array.from({ length: codeLength }, (_, j) => 1 / Math.sqrt(Math.ceil((n - j) / codeLength)))
  }

  /** `stride` は、`values` がブロックごとに持つ係数の数 */
  forward(values: Float64Array, stride = this.coefficients): Float64Array {
    const { order, coefficients, codeLength } = this
    const out = new Float64Array(codeLength)
    for (let i = 0, j = 0; i < order.length; i++) {
      const element = order[i]
      const k = element % coefficients
      out[j] += this.#sign[element] * values[((element - k) / coefficients) * stride + k]
      if (++j === codeLength) j = 0
    }
    for (let j = 0; j < codeLength; j++) out[j] *= this.#scale[j]
    return out
  }

  /** `forward` の転置 */
  adjoint(values: Float64Array): Float64Array {
    const { order, codeLength } = this
    const out = new Float64Array(order.length)
    for (let i = 0, j = 0; i < order.length; i++) {
      out[order[i]] = this.#sign[order[i]] * this.#scale[j] * values[j]
      if (++j === codeLength) j = 0
    }
    return out
  }

  /** 射影した値を、運ぶビットの格子 `(dither + bit / 2 + k) * step` の最も近い点へ動かすための差分 */
  shiftTo(code: Uint8Array, projected: Float64Array, step: number): Float64Array {
    return projected.map((value, j) => {
      const phase = value / step - this.dither[j] - code[j] / 2
      return (Math.round(phase) - phase) * step
    })
  }

  /** 軟値。正ならビット 0、負なら 1 を支持する */
  soften(projected: Float64Array, step: number): Float64Array {
    return projected.map((value, j) => Math.cos(2 * Math.PI * (value / step - this.dither[j])))
  }
}
